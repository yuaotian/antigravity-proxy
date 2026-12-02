// @ts-check
"use strict";

/**
 * 左侧活动栏视图（WebviewView 宿主侧：负责 HTML/CSP、状态模型下发与消息路由；不做 IO）。
 *
 * 为什么从 TreeView 改为 WebviewView：
 * - 需求要的实时日志、级别筛选、关键字搜索、IP/运营商卡片、Gemini 置信度都不是 TreeView 能表达的；
 * - WebviewView 仍是 IDE 原生视图：view/title 菜单、拖动、快捷键与主题变量都保持不变。
 *
 * 消息协议（webview → host）：
 *   ready | action{action} | copy{text} | openAnnouncementLink{url} | markAnnouncementRead{claimKey}
 * 消息协议（host → webview）：
 *   init{lang, model, logs, settings, monitorSummary, announcement} | model{model} | lang{lang}
 *   logsAppend{lines} | logsReset{snapshot} | monitorSummary{summary} | announcement{announcement, celebration?} | settings{settings} | toast{kind, text}
 */

const { renderWebviewHtml } = require("./webviewHtml");
const { AnnouncementCore } = require("./monitorShared");

const SIDEBAR_SURFACE_ID = "ide-sidebar";

class ProxySidebarProvider {
  /**
   * @param {{
   *   vscode: typeof import("vscode"),
   *   extensionUri: import("vscode").Uri,
   *   logService: import("./logService").LogService,
   *   monitorService?: import("./monitorService").MonitorService,
   *   t: (key: string, params?: Record<string, any>) => string,
   *   lang: () => string,
   *   version: string,
   *   getSettings: () => Record<string, any>,
   *   openActiveSession?: (candidate:any) => void,
   *   actions: Record<string, (shown?:string, targetRevision?:number) => any>,
   * }} deps
   */
  constructor(deps) {
    this.deps = deps;
    this.vscode = deps.vscode;
    /** @type {any} */
    this.model = null;
    /** @type {import("vscode").WebviewView | null} */
    this.view = null;
    this.unsubscribeLogs = deps.logService.subscribe((event) => {
      if (!this.view) return;
      if (event.type === "append") this.post({ type: "logsAppend", lines: event.lines });
      else if (event.type === "file") this.post({ type: "logsFile", file: event.file });
      else this.post({ type: "logsReset", snapshot: event.snapshot });
    });
    // 监控摘要与公开公告走独立订阅通道，不与 logsAppend / logsReset 混用
    this.unsubscribeMonitor = deps.monitorService
      ? deps.monitorService.subscribe((event) => {
          if (!this.view || !event) return;
          if (event.type === "sessions") {
            this.post({ type: "monitorSummary", summary: this.buildMonitorSummary() });
          } else if (event.type === "announcement") {
            const celebration = event.celebration && event.celebration.targetSurfaceId === SIDEBAR_SURFACE_ID
              ? { effectId: event.celebration.effectId, claimKey: event.celebration.claimKey }
              : null;
            this.post({ type: "announcement", announcement: event.announcement, celebration });
          }
        })
      : () => {};
  }

  /** 构建窄侧栏所需的轻量会话摘要（不猜当前窗口，只汇总候选数与最近可用提示） */
  buildMonitorSummary() {
    const svc = this.deps.monitorService;
    if (!svc) return { candidateCount: 0, activeCount: 0, activeSessions: [] };
    const list = Array.isArray(svc.candidates) ? svc.candidates : [];
    // 窄栏只发送路由键与匿名短 ID，不复制标题、路径或聊天正文。
    const activeSessions = list.filter((c) => c && c.status === "active").map(({ hostSource, sessionId, shortId }) => ({ hostSource, sessionId, shortId }));
    return {
      candidateCount: list.length,
      activeCount: activeSessions.length,
      activeSessions,
    };
  }

  /**
   * @param {import("vscode").WebviewView} webviewView
   */
  resolveWebviewView(webviewView) {
    const { vscode, extensionUri, monitorService } = this.deps;
    this.view = webviewView;
    const mediaUri = vscode.Uri.joinPath(extensionUri, "media");
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [mediaUri],
    };
    webviewView.webview.html = renderWebviewHtml({
      vscode,
      webview: webviewView.webview,
      mediaUri,
      title: this.deps.t("side.title"),
      lang: this.deps.lang(),
      data: {
        icon: webviewView.webview.asWebviewUri(vscode.Uri.joinPath(mediaUri, "icon.png")).toString(),
        version: this.deps.version,
      },
      styles: ["codicons/codicon.css", "sidebar.css"],
      scripts: ["i18n.js", "celebration.js", "sidebar.js"],
      bodyClass: "sidebar-body",
    });
    const sub = webviewView.webview.onDidReceiveMessage((msg) => void this.onMessage(msg));
    const visSub = webviewView.onDidChangeVisibility(() => {
      monitorService?.setSurfaceVisible(SIDEBAR_SURFACE_ID, Boolean(webviewView.visible));
    });
    monitorService?.setSurfaceVisible(SIDEBAR_SURFACE_ID, Boolean(webviewView.visible));
    webviewView.onDidDispose(() => {
      monitorService?.setSurfaceVisible(SIDEBAR_SURFACE_ID, false);
      sub.dispose();
      visSub.dispose();
      this.view = null;
    });
  }

  /**
   * 更新状态模型：视图存在时即时下发，否则等下次 resolve 的 init 回放。
   * @param {any} model
   */
  render(model) {
    this.model = model;
    this.post({ type: "model", model });
  }

  /** 语言切换：前端按 data-lang/消息重建文案（探测结果由宿主重新探测后随 model 下发） */
  relocalize() {
    this.post({ type: "lang", lang: this.deps.lang(), languagePref: this.deps.getSettings().languagePref });
  }

  postInit() {
    const svc = this.deps.monitorService;
    if (svc) svc.refreshSessions();
    this.post({
      type: "init",
      lang: this.deps.lang(),
      model: this.model,
      logs: this.deps.logService.snapshot(),
      settings: this.deps.getSettings(),
      monitorSummary: this.buildMonitorSummary(),
      announcement: svc ? svc.getAnnouncementViewModel() : null,
    });
  }

  /** @param {any} msg */
  post(msg) {
    if (!this.view) return;
    void this.view.webview.postMessage(msg);
  }

  /** @param {"info" | "warn" | "error"} kind @param {string} text */
  toast(kind, text) {
    this.post({ type: "toast", kind, text });
  }

  /** @param {any} msg */
  async onMessage(msg) {
    const type = String(msg?.type || "");
    if (type === "ready") {
      this.postInit();
      // 侧栏首帧先显示缓存，打开后静默检测；不会触发安装或重启。
      void this.deps.actions.refreshDesktopMonitor?.();
      return;
    }
    if (type === "copy") {
      await this.vscode.env.clipboard.writeText(String(msg.text ?? ""));
      this.toast("info", this.deps.t("host.copied"));
      return;
    }
    if (type === "markAnnouncementRead") {
      this.deps.monitorService?.markAnnouncementRead(String(msg.claimKey || ""));
      return;
    }
    if (type === "openActiveSession") {
      // 只接受本机候选中的精确宿主与 ID，不接受来自 Webview 的文件或命令。
      const candidate = this.deps.monitorService?.candidates.find((c) => c.status === "active" && c.hostSource === msg.hostSource && c.sessionId === msg.sessionId);
      if (candidate) this.deps.openActiveSession?.(candidate);
      else this.toast("info", this.deps.t("mon.g.sdChanged"));
      return;
    }
    if (type === "openAnnouncementLink") {
      const safeUrl = AnnouncementCore.validateHttpsUrl(msg.url);
      if (!safeUrl) {
        this.toast("warn", this.deps.t("ann.invalidLink"));
        return;
      }
      await this.vscode.env.openExternal(this.vscode.Uri.parse(safeUrl));
      return;
    }
    if (type === "action") {
      const name = String(msg.action || "");
      const fn = this.deps.actions[name];
      if (!fn) return;
      try {
        // 仅监控卡传递显示状态和目标代次，不接受 Webview 提供的客户端路径或命令参数。
        if (name === "desktopMonitorAction") await fn(typeof msg.shown === "string" ? msg.shown : undefined,
          Number.isSafeInteger(msg.targetRevision) ? msg.targetRevision : undefined);
        // 打开 agy 终端：方式只认 external / internal 两个值，不接受 Webview 传入的其它参数
        else if (name === "openAgyTerminal") await fn(msg.mode === "external" ? "external" : "internal");
        else await fn();
      } catch (e) {
        this.toast("error", /** @type {Error} */ (e).message || String(e));
      }
    }
  }

  dispose() {
    this.unsubscribeLogs();
    this.unsubscribeMonitor();
    this.view = null;
  }
}

module.exports = { ProxySidebarProvider };
