// @ts-check
"use strict";

/**
 * IDE 侧会话监控服务（宿主侧唯一数据协调器）。
 *
 * 职责边界（SOLID）：
 * - 维护只读 SessionReader 与代理健康快照读取；
 * - 维护每个视图的可见性，仅在有可见视图时轮询本地会话；
 * - 不将 logsAppend / logsReset 当作会话或额度事件；所有监控消息走独立订阅通道。
 */

const { MonitorCore, SessionReaderMod } = require("./monitorShared");

/** 只有侧栏可见时的会话轮询下限（秒）：侧栏只显示计数，不需要监控页的秒级刷新 */
const SIDEBAR_ONLY_POLL_SECONDS = 30;

class MonitorService {
  /**
   * @param {{
   *   getProxyHealth: () => any,
   *   sessionReader?: any,
   * }} deps
   */
  constructor(deps) {
    this.deps = deps;
    this.reader = deps.sessionReader || new SessionReaderMod.SessionReader({ metadataOnly: true });
    /** @type {Map<string, boolean>} 面板可见性表（按 surfaceId 区分监控页与侧栏） */
    this.visibleSurfaces = new Map();
    /** @type {Set<(event: any) => void>} */
    this.listeners = new Set();
    /** @type {any[]} */
    this.candidates = [];
    /** @type {NodeJS.Timeout | undefined} */
    this.pollTimer = undefined;
    this.pollSeconds = 5;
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
   * 视图从隐藏变为可见时立即刷新一次会话，并按需启停轮询。
   * @param {string} surfaceId
   * @param {boolean} visible
   */
  setSurfaceVisible(surfaceId, visible) {
    const next = Boolean(visible);
    const prev = Boolean(this.visibleSurfaces.get(surfaceId));
    this.visibleSurfaces.set(surfaceId, next);
    if (next && !prev) this.refreshSessions();
    this.syncSessionPolling();
  }

  /** 是否存在任一可见视图（原「挑选庆祝目标视图」已随公开公告功能移除） */
  hasVisibleSurface() {
    for (const vis of this.visibleSurfaces.values()) {
      if (vis) return true;
    }
    return false;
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

  /** 配置会话轮询间隔（秒） */
  configureTimers({ pollSeconds = 5 } = {}) {
    this.pollSeconds = Number(pollSeconds) || 0;
    this.syncSessionPolling();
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
    this.pollTimer = undefined;
    this.visibleSurfaces.clear();
    this.listeners.clear();
  }
}

module.exports = { MonitorService };
