// @ts-check
"use strict";

/**
 * 会话监控单例标签页（WebviewPanel 宿主侧，参照 lib/configPanel.js 单例模式）。
 *
 * 边界约束：
 * - 复用 lib/webviewHtml.js 的严格 CSP（default-src 'none'、nonce 脚本、零内联样式）；
 * - 独立快照/增量消息协议，绝不复用 logsAppend / logsReset；
 * - 每个 MonitorPanel 拥有独立的 D2 BindingController，后台其他会话更新不会抢占当前选择；
 * - 设置/日志导航直接打开已有 ConfigPanel / LogViewProvider，不并行维护第二套配置表单或日志流。
 */

const { renderWebviewHtml } = require("./webviewHtml");
const { AnnouncementCore, SummaryDataMod } = require("./monitorShared");
const { buildUsageView } = require("./usageView");

const VIEW_TYPE = "antigravityProxy.monitor";
const SURFACE_ID = "ide-monitor";

class MonitorPanel {
  /** @type {MonitorPanel | undefined} */
  static current;

  /**
   * @typedef {Object} MonitorPanelDeps
   * @property {typeof import("vscode")} vscode
   * @property {import("vscode").Uri} extensionUri
   * @property {import("./monitorService").MonitorService} monitorService
   * @property {() => void} openSettings
   * @property {() => void} openLogsWindow
   * @property {() => Promise<void>} pickLanguage
   * @property {(key: string, params?: Record<string, any>) => string} t
   * @property {() => string} lang
   * @property {() => any} [getHostMeta]
   * @property {(id: string) => any} [getActivity]
   * @property {any} [summaryData]
   * @property {() => any} [getSummaryConfig]
   * @property {(patch: Record<string, any>) => Promise<void>} [updateSummaryConfig]
   * @property {() => any} [getUserPrices]
   * @property {(prices: any) => any} [getOptimizerUsage] 语义优化用量（本机账本）：概览「语义优化」卡与热力图日详情
   * @property {(date: string) => any} [getRequestsDay] 「请求事件」按天的聊天请求元数据（不读正文列）
   * @property {(sessionId: string, gen: number) => any} [getChatTurn] 单轮聊天轨迹（用户输入、思考摘要、工具调用与错误）
   * @property {(sessionId: string) => Promise<any>} [getAgentState] 语言服务器会话内容（用户输入与助手最终回复）
   * @property {() => any[]} [getAccountArchive] 多账号档案（只读快照，脱敏邮箱）
   * @property {() => void} [clearAccountArchive] 清空多账号档案
   * @property {() => any} [requestLogDays] 语义优化请求日志：有记录的日期
   * @property {() => any} [getRequestsIndex] 近 30 天聊天与语义优化的合并计数
   * @property {(date: string, opts: any) => any} [requestLogList] 语义优化请求日志：某天的摘要列表
   * @property {(date: string, id: string) => any} [requestLogItem] 语义优化请求日志：单条完整请求与响应
   * @property {string} version
   */

  /**
   * @param {MonitorPanelDeps} deps
   * @param {{ hostSource?: string, sessionId?: string, showRequests?: boolean }} [opts]
   */
  static show(deps, opts = {}) {
    if (MonitorPanel.current) {
      MonitorPanel.current.panel.reveal();
      if (opts && opts.sessionId) {
        MonitorPanel.current.binding.applyLaunchParams(opts, "ide");
        if (opts.showRequests) {
          MonitorPanel.current.binding.setPaused(false);
          MonitorPanel.current.detailKey = MonitorPanel.current.binding.getState().bound?.key;
        }
        MonitorPanel.current.pushMonitorState();
      }
      return;
    }
    MonitorPanel.current = new MonitorPanel(deps, opts);
  }

  /** 语言切换：更新标签页标题并通知前端重绘（保留当前绑定与暂停态） */
  static relocalizeIfOpen() {
    const p = MonitorPanel.current;
    if (!p) return;
    p.panel.title = p.deps.t("mon.panelTitle");
    p.post({ type: "lang", lang: p.deps.lang() });
  }

  /** @param {MonitorPanelDeps} deps @param {{ hostSource?: string, sessionId?: string, showRequests?: boolean }} [opts] */
  constructor(deps, opts = {}) {
    this.deps = deps;
    this.binding = deps.monitorService.createBindingController();
    this.binding.applyLaunchParams(opts, "ide");
    // 窄栏点选只在首份对应快照到达时打开明细，不在后续轮询中抢走用户的页面。
    this.detailKey = opts.showRequests ? this.binding.getState().bound?.key : undefined;
    this.webviewReady = false;

    const { vscode, extensionUri } = deps;
    const mediaUri = vscode.Uri.joinPath(extensionUri, "media");
    this.panel = vscode.window.createWebviewPanel(VIEW_TYPE, deps.t("mon.panelTitle"), vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [mediaUri],
    });
    this.panel.iconPath = vscode.Uri.joinPath(mediaUri, "icon.png");
    this.panel.webview.html = renderWebviewHtml({
      vscode,
      webview: this.panel.webview,
      mediaUri,
      title: deps.t("mon.panelTitle"),
      lang: deps.lang(),
      data: {
        host: "ide",
        version: deps.version || "",
        icon: this.panel.webview.asWebviewUri(vscode.Uri.joinPath(mediaUri, "icon.png")).toString(),
      },
      styles: ["codicons/codicon.css", "monitor.css"],
      scripts: ["i18n.js", "account-core.js", "monitor-core.js", "celebration.js", "monitor-pages.js", "monitor.js"],
      bodyClass: "monitor-body host-ide",
    });

    this.unsubscribe = deps.monitorService.subscribe((event) => this.onServiceEvent(event));
    const msgSub = this.panel.webview.onDidReceiveMessage((m) => void this.onMessage(m));
    const visSub = this.panel.onDidChangeViewState((e) => {
      deps.monitorService.setSurfaceVisible(SURFACE_ID, Boolean(e.webviewPanel.visible));
    });

    deps.monitorService.setSurfaceVisible(SURFACE_ID, Boolean(this.panel.visible));

    this.panel.onDidDispose(() => {
      deps.monitorService.setSurfaceVisible(SURFACE_ID, false);
      this.unsubscribe();
      msgSub.dispose();
      visSub.dispose();
      MonitorPanel.current = undefined;
    });
  }

  /** @param {any} msg */
  post(msg) {
    void this.panel.webview.postMessage(msg);
  }

  /** 对齐本面板独立绑定状态并下发监控快照 */
  pushMonitorState() {
    const svc = this.deps.monitorService;
    const monitor = this.binding.reconcile({
      candidates: svc.candidates,
      resolveSnapshot: (hostSource, sessionId) => svc.readSessionSnapshot(hostSource, sessionId),
    });
    this.post({ type: "monitorUpdate", monitor: this.withCosts(monitor), detailKey: this.webviewReady ? this.detailKey : undefined });
    if (this.webviewReady) this.detailKey = undefined;
  }

  /**
   * 给快照里的逐请求记录补上折算费用 costUsd（价目 = 内置默认 + 用户自定义，同名以用户为准）。
   * 必须放在 reconcile 之后做：reconcile 内部会再规范化一遍请求记录，规范化不认识 costUsd，会把它丢掉。
   * 返回新对象，不修改绑定控制器里缓存的快照；没有快照或取价目失败时原样返回。
   * @param {any} monitor
   */
  withCosts(monitor) {
    const snap = monitor && monitor.snapshot;
    const { getSummaryConfig } = this.deps;
    if (!snap || !Array.isArray(snap.requests) || !getSummaryConfig) return monitor;
    try {
      const prices = getSummaryConfig().prices;
      return { ...monitor, snapshot: { ...snap, requests: SummaryDataMod.annotateRequestCosts(snap.requests, prices) } };
    } catch {
      return monitor;
    }
  }

  /** 收到宿主服务事件时仅更新相关分片 */
  onServiceEvent(event) {
    if (!event) return;
    if (event.type === "sessions") {
      this.pushMonitorState();
      return;
    }
    if (event.type === "proxyHealth") {
      this.post({ type: "proxyHealthUpdate", proxyHealth: event.proxyHealth });
      return;
    }
    if (event.type === "announcement") {
      const celebration = event.celebration && event.celebration.targetSurfaceId === SURFACE_ID
        ? { effectId: event.celebration.effectId, claimKey: event.celebration.claimKey }
        : null;
      this.post({
        type: "announcementUpdate",
        announcement: event.announcement,
        celebration,
      });
    }
  }

  postInit() {
    const svc = this.deps.monitorService;
    svc.refreshSessions();
    const monitor = this.binding.reconcile({
      candidates: svc.candidates,
      resolveSnapshot: (hostSource, sessionId) => svc.readSessionSnapshot(hostSource, sessionId),
    });
    this.post({
      type: "init",
      host: "ide",
      detailKey: this.detailKey,
      lang: this.deps.lang(),
      monitor: this.withCosts(monitor),
      announcement: svc.getAnnouncementViewModel(),
      proxyHealth: svc.getProxyHealth(),
    });
    this.webviewReady = true;
    this.detailKey = undefined;
    // 若面板可见且缓存中有尚未认领的新 regular 公告，首帧就绪后立即尝试一次原子认领
    if (this.panel.visible) {
      const claim = svc.announcements.claimVisibleIfPending({
        isPanelVisible: true,
        hostId: `${svc.announcements.hostId}:${SURFACE_ID}`,
      });
      if (claim.shouldCelebrate) {
        this.post({
          type: "announcementUpdate",
          announcement: claim.viewModel,
          celebration: { effectId: claim.effectId, claimKey: claim.claimKey },
        });
      }
    }
  }

  /**
   * 组装 G 方案概览 / 价格 / 设置页所需的只读数据：按自然日用量、区间汇总、内置价目与用户价目、摘要设置。
   * 读库失败不抛出，只返回 available=false，由前端显示「暂无数据」，绝不填假数据。
   */
  buildUsage() {
    // 桌面和 IDE 各自在本端运行同一个视图构建器。
    const { summaryData, getSummaryConfig, getUserPrices, getOptimizerUsage } = this.deps;
    return buildUsageView({ summaryData, getSummaryConfig, getUserPrices, getOptimizerUsage });
  }

  /** 把最新用量与设置推给前端 */
  pushUsage() {
    this.post({ type: "usageUpdate", usage: this.buildUsage() });
  }

  /**
   * 写回摘要设置（价目 / 样式 / 单位等）：校验由宿主的 updateSummaryConfig 统一完成；
   * 无论成功失败都用 toast 告知结果，并重新推送用量，让页面立即显示写入后的真实状态。
   * @param {Record<string, any>} patch
   */
  async saveConfig(patch) {
    const { updateSummaryConfig, t } = this.deps;
    if (!updateSummaryConfig) {
      this.post({ type: "toast", kind: "warn", text: t("mon.g.saveFailed") });
      return;
    }
    try {
      await updateSummaryConfig(patch);
      this.post({ type: "toast", kind: "info", text: t("mon.g.saved") });
    } catch {
      this.post({ type: "toast", kind: "error", text: t("mon.g.saveFailed") });
    }
    this.pushUsage();
    // 价目变了，请求页的逐条费用也要跟着重算
    this.pushMonitorState();
  }

  /** @param {any} msg */
  async onMessage(msg) {
    const { vscode, monitorService, t } = this.deps;
    switch (String(msg?.type || "")) {
      case "ready":
        this.postInit();
        break;
      case "selectSession":
        if (msg.showRequests === true) this.binding.setPaused(false);
        this.binding.bind(msg.hostSource, msg.sessionId);
        monitorService.refreshSessions();
        this.pushMonitorState();
        break;
      case "unbindSession":
        this.binding.unbind();
        this.pushMonitorState();
        break;
      case "togglePause":
        this.binding.setPaused(!this.binding.getState().paused);
        this.pushMonitorState();
        break;
      case "refreshSessions":
        monitorService.refreshSessions();
        this.pushMonitorState();
        break;
      case "refreshAnnouncement":
        await monitorService.fetchAnnouncement({ manual: true });
        break;
      case "markAnnouncementRead":
        monitorService.markAnnouncementRead(String(msg.claimKey || ""));
        break;
      case "openAnnouncementLink": {
        const safeUrl = AnnouncementCore.validateHttpsUrl(msg.url);
        if (!safeUrl) {
          this.post({ type: "toast", kind: "warn", text: t("ann.invalidLink") });
          break;
        }
        await vscode.env.openExternal(vscode.Uri.parse(safeUrl));
        break;
      }
      case "openSettings":
        this.deps.openSettings();
        break;
      case "openLogs":
        this.deps.openLogsWindow();
        break;
      case "pickLanguage":
        await this.deps.pickLanguage();
        break;
      case "getUsage":
        // G 方案概览 / 价格 / 设置页取数：只读，读库失败时前端显示「暂无数据」
        this.pushUsage();
        break;
      case "getHostMeta":
        // 数据桥未启用时与无采样具有同一只读空态。
        this.post({ type: "hostMetaUpdate", hostSource: String(msg.hostSource || ""), sessionId: String(msg.sessionId || ""), childId: String(msg.childId || ""), hostMeta: this.deps.getHostMeta?.() || null });
        break;
      case "getSessionActivity": {
        // 不信任页面传入的会话 ID，只查询当前绑定且属于 IDE 的活动。
        const { bound, bindState, snapshot } = this.binding.getState();
        const { hostSource, sessionId } = msg;
        const matches = bindState === "bound" && hostSource === "ide" && bound?.hostSource === hostSource && bound.sessionId === sessionId && snapshot?.hostSource === hostSource && snapshot.sessionId === sessionId;
        this.post({ type: "activityUpdate", hostSource, sessionId, activity: matches ? this.deps.getActivity?.(sessionId) || null : null });
        break;
      }
      case "getRequestsDay": {
        // 「请求事件」全部会话模式：聊天请求元数据与语义优化请求日志按天取数；取不到只回空，不虚构。
        const date = String(msg.date || "").replace(/-/g, "").slice(0, 8);
        const q = String(msg.q || "").slice(0, 200);
        const kind = msg.kind === "chat" || msg.kind === "optimizer" ? msg.kind : "";
        const ok = msg.ok === "ok" || msg.ok === "err" ? msg.ok : "";
        const chat = kind === "optimizer" ? null : this.deps.getRequestsDay?.(date) || null;
        const opt = kind === "chat" ? null : this.deps.requestLogList?.(date, { q, ok: ok === "ok" ? true : ok === "err" ? false : undefined, limit: 500 }) || null;
        const index = this.deps.getRequestsIndex?.() || null;
        const days = index?.days || this.deps.requestLogDays?.() || null;
        this.post({ type: "requestsDayUpdate", date, q, kind, ok, chat, opt, days,
          daysPartial: !index || index.truncated === true, optTruncated: opt?.length >= 500,
          requestId: Number.isSafeInteger(msg.requestId) ? msg.requestId : undefined });
        break;
      }
      case "getRequestLogItem": {
        const date = String(msg.date || "").replace(/-/g, "").slice(0, 8);
        const id = String(msg.id || "").slice(0, 16);
        let item = null;
        try { item = this.deps.requestLogItem?.(date, id) || null; } catch { item = null; }
        this.post({ type: "requestItemUpdate", date, id, item });
        break;
      }
      case "getChatTurn": {
        // 单轮聊天轨迹：只读本地库；会话 ID 与生成序号做白名单校验，读不到按未知处理
        const sessionId = String(msg.sessionId || "");
        const gen = Number(msg.gen);
        const okId = /^[a-f0-9-]{8,64}$/i.test(sessionId);
        const item = okId && Number.isSafeInteger(gen) && gen >= 0 ? this.deps.getChatTurn?.(sessionId, gen) || null : null;
        this.post({ type: "chatTurnUpdate", sessionId, gen: Number.isSafeInteger(gen) ? gen : null, item });
        break;
      }
      case "getAccountArchive": {
        // 多账号档案：宿主侧只读快照；没有档案时返回空数组，不虚构
        let archive = [];
        let ok = true;
        try { archive = this.deps.getAccountArchive?.() || []; } catch { ok = false; }
        this.post({ type: "accountArchiveUpdate", archive, ok });
        break;
      }
      case "getAgentState": {
        // 语言服务器会话内容：只读回环接口；未接线或读取失败时返回不可用，页面不填假数据
        const sessionId = String(msg.sessionId || "");
        const startMs = Number(msg.startMs);
        const endMs = Number(msg.endMs);
        const okId = /^[a-f0-9-]{8,64}$/i.test(sessionId);
        let state = null;
        if (okId) {
          try {
            state = (await this.deps.getAgentState?.(sessionId, Number.isFinite(startMs) ? startMs : undefined, Number.isFinite(endMs) ? endMs : undefined)) || null;
          } catch { state = null; }
        }
        this.post({ type: "agentStateUpdate", sessionId, state: state || { ok: false, reason: "unavailable" } });
        break;
      }
      case "clearAccountArchive": {
        // 清空失败保留页面快照，不发一个伪造的空档案覆盖它。
        let ok = true;
        try { this.deps.clearAccountArchive?.(); } catch { ok = false; }
        this.post({ type: "accountArchiveUpdate", archive: ok ? [] : null, ok });
        break;
      }
      case "getAccountVault":
      case "accountVaultAction":
        // 切换账号只作用于桌面客户端的登录资料：IDE 面板明确回「此处不支持」，页面据此显示说明而不是可点按钮
        this.post({ type: "accountVaultUpdate", action: msg.type === "getAccountVault" ? "status" : String(msg.action || ""),
          vault: { supported: false, reason: "ideHost", saved: [], currentId: "", busy: false, last: null, backup: null },
          result: msg.type === "getAccountVault" ? null : { ok: false, reason: "ideHost" } });
        break;
      case "savePrices":
        // 价目只写用户自定义项；校验由宿主 updateSummaryConfig 统一完成
        await this.saveConfig({ prices: msg.prices });
        break;
      case "saveSetting": {
        // 设置键白名单：只接受摘要的样式、单位、放置位置与字段清单，其余键一律丢弃
        const ALLOWED = ["enabled", "style", "unit", "titleFields", "usageFields"]; // IDE 面板不代写桌面配置。
        const patch = {};
        const src = msg.patch && typeof msg.patch === "object" ? msg.patch : {};
        if (Object.keys(src).some(k => !ALLOWED.includes(k))) {
          this.post({ type: "toast", kind: "warn", text: t("mon.g.saveFailed") });
          break;
        }
        for (const k of ALLOWED) if (src[k] !== undefined) patch[k] = src[k];
        await this.saveConfig(patch);
        break;
      }
      case "copy":
        await vscode.env.clipboard.writeText(String(msg.text ?? ""));
        this.post({ type: "toast", kind: "info", text: t("host.copied") });
        break;
      default:
        break;
    }
  }
}

module.exports = { MonitorPanel, VIEW_TYPE, SURFACE_ID };
