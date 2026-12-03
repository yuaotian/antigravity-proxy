// @ts-check
"use strict";

/**
 * IDE 侧会话监控与公开公告服务（宿主侧唯一数据协调器）。
 *
 * 职责边界（SOLID）：
 * - 维护只读 SessionReader、跨进程 AnnouncementStore 与代理健康快照读取；
 * - 仅在宿主侧发起 HTTPS 请求拉取公开公告（经本地代理优先、直连兜底），前端不直连外网；
 * - 维护每个视图的可见性，确保只有可见窗口才尝试原子认领新公告并收到庆祝事件；
 * - 不将 logsAppend / logsReset 当作会话或额度事件；所有监控消息走独立订阅通道。
 */

const { request, describeNetworkError } = require("./httpClient");
const { MonitorCore, AnnouncementCore, SessionReaderMod } = require("./monitorShared");

const ANNOUNCEMENT_TIMEOUT_MS = 10000;
/** 只有侧栏可见时的会话轮询下限（秒）：侧栏只显示计数，不需要监控页的秒级刷新 */
const SIDEBAR_ONLY_POLL_SECONDS = 30;

class MonitorService {
  /**
   * @param {{
   *   getProxy: () => any,
   *   getProxyHealth: () => any,
   *   t: (key: string, params?: Record<string, any>) => string,
   *   log: (level: "debug" | "info" | "warn" | "error", text: string) => void,
   *   stateDir?: string,
   *   sessionReader?: any,
   *   fetcher?: (url: string, opts: any) => Promise<any>,
   *   hostId?: string,
   *   now?: () => number,
   * }} deps
   */
  constructor(deps) {
    this.deps = deps;
    this.now = deps.now || Date.now;
    this.fetcher = deps.fetcher || request;
    this.reader = deps.sessionReader || new SessionReaderMod.SessionReader({ metadataOnly: true });
    this.announcements = new AnnouncementCore.AnnouncementStore({
      stateDir: deps.stateDir,
      hostId: deps.hostId || `ide-${process.pid}`,
      now: this.now,
    });
    /** @type {Map<string, boolean>} 面板可见性表（按 surfaceId 区分监控页与侧栏） */
    this.visibleSurfaces = new Map();
    /** @type {Set<(event: any) => void>} */
    this.listeners = new Set();
    /** @type {any[]} */
    this.candidates = [];
    this.announcementInFlight = false;
    /** @type {NodeJS.Timeout | undefined} */
    this.pollTimer = undefined;
    /** @type {NodeJS.Timeout | undefined} */
    this.announcementTimer = undefined;
    this.pollSeconds = 5;
    this.announcementSeconds = 900;
  }

  /** 为单个面板创建独立的 D2 绑定控制器 */
  createBindingController(initial) {
    return MonitorCore.createBindingController(initial);
  }

  /** @param {(event: any) => void} cb */
  subscribe(cb) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** @param {any} event */
  emit(event) {
    for (const cb of this.listeners) {
      try { cb(event); } catch { /* 单个监听器异常不影响其它订阅者 */ }
    }
  }

  /**
   * 更新某视图（如 ide-monitor / ide-sidebar）的可见状态；
   * 当存在可见窗口时自动检查是否有未过期且尚未认领的新 regular 公告，并按需启停轮询。
   * @param {string} surfaceId
   * @param {boolean} visible
   */
  setSurfaceVisible(surfaceId, visible) {
    const next = Boolean(visible);
    const prev = Boolean(this.visibleSurfaces.get(surfaceId));
    this.visibleSurfaces.set(surfaceId, next);
    if (next && !prev) {
      this.refreshSessions();
      const claim = this.announcements.claimVisibleIfPending({
        isPanelVisible: true,
        hostId: `${this.announcements.hostId}:${surfaceId}`,
      });
      if (claim.shouldCelebrate) {
        this.emit({
          type: "announcement",
          announcement: claim.viewModel,
          celebration: {
            effectId: claim.effectId,
            claimKey: claim.claimKey,
            targetSurfaceId: surfaceId,
          },
        });
      }
    }
    this.syncSessionPolling();
  }

  /** 返回当前优先承接庆祝动效的可见视图 ID（优先完整监控页，其次侧栏） */
  pickVisibleTargetSurface() {
    if (this.visibleSurfaces.get("ide-monitor")) return "ide-monitor";
    if (this.visibleSurfaces.get("ide-sidebar")) return "ide-sidebar";
    for (const [id, vis] of this.visibleSurfaces.entries()) {
      if (vis) return id;
    }
    return "";
  }

  hasVisibleSurface() {
    return Boolean(this.pickVisibleTargetSurface());
  }

  /** 刷新本地会话候选项并通知所有订阅面板按各自绑定键独立对齐 */
  refreshSessions() {
    try {
      this.candidates = this.reader.listCandidates();
    } catch {
      this.candidates = [];
    }
    this.emit({ type: "sessions", candidates: this.candidates });
    return this.candidates;
  }

  /** 按精确绑定键读取会话快照 */
  readSessionSnapshot(hostSource, sessionId) {
    return this.reader.readSessionSnapshot(hostSource, sessionId);
  }

  /** 获取当前代理健康快照（与会话性能严格分开标注） */
  getProxyHealth() {
    try {
      return this.deps.getProxyHealth() || null;
    } catch {
      return null;
    }
  }

  /** 外部状态刷新（代理探测 / 出口 IP / Gemini）后通知监控视图同步代理卡片 */
  notifyProxyHealthChanged() {
    this.emit({ type: "proxyHealth", proxyHealth: this.getProxyHealth() });
  }

  /** 获取当前公告视图模型（不发网络请求） */
  getAnnouncementViewModel() {
    return this.announcements.getViewModel();
  }

  /** 标记公告已读（与动效认领状态严格分离） */
  markAnnouncementRead(claimKey) {
    const viewModel = this.announcements.markRead(claimKey);
    this.emit({ type: "announcement", announcement: viewModel, celebration: null });
    return viewModel;
  }

  /**
   * 拉取 Antigravity Resets 公开状态索引（仅 HTTPS；代理优先，代理失败回退直连）。
   * 失败时保留上次可信缓存并标离线，绝不清空基线游标。
   * @param {{ manual?: boolean }} [opts]
   */
  async fetchAnnouncement(opts = {}) {
    if (this.announcementInFlight) return this.getAnnouncementViewModel();
    this.announcementInFlight = true;
    try {
      return await this._fetchAnnouncementInner(opts);
    } catch (e) {
      // 兜底：ingestPayload / recordFetchFailure 等抛错时不外溢（定时器以 void 调用，避免未处理 rejection）
      this.deps.log("warn", `公开重置公告处理异常（已保留缓存）：${String(/** @type {any} */ (e)?.message || e)}`);
      try { return this.getAnnouncementViewModel(); } catch { return null; }
    } finally {
      // 无论成功、失败或抛错都复位，避免 in-flight 标志永久为 true 导致后续自动/手动刷新被短路（审计 P1-3）
      this.announcementInFlight = false;
    }
  }

  /**
   * 公告拉取主体（in-flight 标志由 fetchAnnouncement 统一管理与复位）。
   * @param {{ manual?: boolean }} [opts]
   */
  async _fetchAnnouncementInner(opts = {}) {
    const url = AnnouncementCore.RESETS_API_URL;
    const proxy = this.deps.getProxy ? this.deps.getProxy() : null;
    let rawJson = null;
    let lastErr = "";

    const tryOnce = async (useProxy) => {
      const res = await this.fetcher(url, {
        proxy: useProxy ? proxy : null,
        timeoutMs: ANNOUNCEMENT_TIMEOUT_MS,
        maxBytes: 256 * 1024,
        headers: { accept: "application/json" },
      });
      if (res.status !== 200) {
        throw Object.assign(new Error(`HTTP ${res.status}`), { code: `http_${res.status}` });
      }
      const text = Buffer.isBuffer(res.body) ? res.body.toString("utf8") : String(res.body || "");
      return JSON.parse(text);
    };

    try {
      if (proxy && proxy.port > 0) {
        try {
          rawJson = await tryOnce(true);
        } catch (e) {
          lastErr = describeNetworkError(e, this.deps.t);
          rawJson = await tryOnce(false);
        }
      } else {
        rawJson = await tryOnce(false);
      }
    } catch (e) {
      const msg = describeNetworkError(e, this.deps.t);
      const errText = lastErr ? `${lastErr}; ${msg}` : msg;
      const fail = this.announcements.recordFetchFailure(errText);
      if (opts.manual) {
        this.deps.log("warn", `公开重置公告拉取失败（保留缓存）：${errText}`);
      }
      this.emit({ type: "announcement", announcement: fail.viewModel, celebration: null });
      this.announcementInFlight = false;
      return fail.viewModel;
    }

    const targetSurfaceId = this.pickVisibleTargetSurface();
    const res = this.announcements.ingestPayload({
      payload: rawJson,
      isPanelVisible: Boolean(targetSurfaceId),
      hostId: targetSurfaceId ? `${this.announcements.hostId}:${targetSurfaceId}` : this.announcements.hostId,
    });
    if (res.shouldCelebrate) {
      this.deps.log("info", `公开重置公告已同步并认领庆祝：${res.claimKey}（动效 ${res.effectId}）`);
    }
    this.emit({
      type: "announcement",
      announcement: res.viewModel,
      celebration: res.shouldCelebrate
        ? { effectId: res.effectId, claimKey: res.claimKey, targetSurfaceId }
        : null,
    });
    this.announcementInFlight = false;
    return res.viewModel;
  }

  /** 配置定时轮询参数 */
  configureTimers({ pollSeconds = 5, announcementSeconds = 900 } = {}) {
    this.pollSeconds = Number(pollSeconds) || 0;
    this.announcementSeconds = Number(announcementSeconds) || 0;
    this.syncSessionPolling();
    if (this.announcementTimer) clearInterval(this.announcementTimer);
    this.announcementTimer = undefined;
    if (this.announcementSeconds > 0) {
      const intervalMs = Math.max(120, this.announcementSeconds) * 1000;
      this.announcementTimer = setInterval(() => void this.fetchAnnouncement({ manual: false }), intervalMs);
      if (typeof this.announcementTimer.unref === "function") this.announcementTimer.unref();
    }
  }

  /** 仅在有可见监控视图时轮询本地会话，隐藏后自动停表以零开销待机 */
  syncSessionPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    if (this.pollSeconds > 0 && this.hasVisibleSurface()) {
      // 除侧栏外没有其它可见视图时放慢到不短于 30 秒；监控页等可见时保持原频率
      const onlySidebar = !Array.from(this.visibleSurfaces).some(([id, vis]) => vis && id !== "ide-sidebar");
      const intervalMs = Math.max(onlySidebar ? SIDEBAR_ONLY_POLL_SECONDS : 2, this.pollSeconds) * 1000;
      this.pollTimer = setInterval(() => this.refreshSessions(), intervalMs);
      if (typeof this.pollTimer.unref === "function") this.pollTimer.unref();
    }
  }

  dispose() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.announcementTimer) clearInterval(this.announcementTimer);
    this.pollTimer = undefined;
    this.announcementTimer = undefined;
    this.visibleSurfaces.clear();
    this.listeners.clear();
  }
}

module.exports = { MonitorService };
