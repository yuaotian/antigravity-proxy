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
const { AnnouncementCore } = require("./monitorShared");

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
   * @property {string} version
   */

  /**
   * @param {MonitorPanelDeps} deps
   * @param {{ hostSource?: string, sessionId?: string }} [opts]
   */
  static show(deps, opts = {}) {
    if (MonitorPanel.current) {
      MonitorPanel.current.panel.reveal();
      if (opts && opts.sessionId) {
        MonitorPanel.current.binding.applyLaunchParams(opts, "ide");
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

  /** @param {MonitorPanelDeps} deps @param {{ hostSource?: string, sessionId?: string }} [opts] */
  constructor(deps, opts = {}) {
    this.deps = deps;
    this.binding = deps.monitorService.createBindingController();
    this.binding.applyLaunchParams(opts, "ide");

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
      scripts: ["i18n.js", "monitor-core.js", "celebration.js", "monitor.js"],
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
    this.post({ type: "monitorUpdate", monitor });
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
      lang: this.deps.lang(),
      monitor,
      announcement: svc.getAnnouncementViewModel(),
      proxyHealth: svc.getProxyHealth(),
    });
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

  /** @param {any} msg */
  async onMessage(msg) {
    const { vscode, monitorService, t } = this.deps;
    switch (String(msg?.type || "")) {
      case "ready":
        this.postInit();
        break;
      case "selectSession":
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
