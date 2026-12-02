// @ts-check
"use strict";

// 聊天页通常每分钟采一次。隐藏页面会暂停采样；过期后只显示明确标注的旧值，不当作当前额度。
const FRESH_MS = 2 * 60 * 1000;
const EXPIRE_MS = 10 * 60 * 1000;
const MAX_SOURCES = 16;
// 子智能体直系清单的有效期（毫秒）；与 server.js、activity-tools.js、summary-core.js 的同名常量保持一致
const SUBAGENT_CALLS_TTL_MS = 35000;
const SESSION_ID = /^[0-9a-zA-Z][0-9a-zA-Z_-]{5,80}$/;
const CALL_STATUS = new Set(["running", "stopping", "stopped", "done", "unknown"]);

/** 可选适配器也只允许上传父子 ID、状态、计数和已证实的时间；字段缺失不填零。 @param {any} value */
function subagentCalls(value) {
  if (!value || typeof value.sessionId !== "string" || !SESSION_ID.test(value.sessionId) || value.partial !== true || !Array.isArray(value.rows) || value.rows.length > 64) return null;
  const rows = [];
  const seen = new Set([value.sessionId]);
  const stamp = (/** @type {any} */ n) => Number.isSafeInteger(n) && n > 0 && n <= 8640000000000000 ? n : null;
  for (const row of value.rows) {
    if (!row || typeof row.id !== "string" || !SESSION_ID.test(row.id) || seen.has(row.id)) return null;
    seen.add(row.id);
    rows.push({ id: row.id, status: CALL_STATUS.has(row.status) ? row.status : "unknown", createdMs: stamp(row.createdMs), completedMs: null,
      stepCount: Number.isSafeInteger(row.stepCount) && row.stepCount >= 0 ? row.stepCount : null });
  }
  return { sessionId: value.sessionId, rows, hostSource: "desktop", partial: true };
}

/** @param {unknown} value */
function slot(value) {
  if (!value || typeof value !== "object") return null;
  const v = /** @type {{frac?:unknown,resetMs?:unknown,disabled?:unknown}} */ (value);
  const frac = typeof v.frac === "number" && Number.isFinite(v.frac) && v.frac >= 0 && v.frac <= 1 ? v.frac : null;
  const resetMs = typeof v.resetMs === "number" && Number.isSafeInteger(v.resetMs) && v.resetMs > 0 && v.resetMs <= 8640000000000000 ? v.resetMs : null;
  return { frac, resetMs, disabled: v.disabled === true };
}

/** 只允许标准分组键及数值，不接收邮箱、显示名称、聊天文本或宿主响应整包。 @param {unknown} rows */
function quotaGroups(rows) {
  if (!Array.isArray(rows) || rows.length > 32) return null;
  const groups = [];
  const seen = new Set();
  for (const g of rows) {
    if (!g || typeof g.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(g.id) || seen.has(g.id)) continue;
    const five = slot(g.five), week = slot(g.week);
    if (!five && !week) continue;
    seen.add(g.id);
    groups.push({ id: g.id, five, week });
  }
  return groups;
}

/** 每个桥实例只在内存保留短期观测；读端若未能辨明当前窗口，宁可返回未知。 */
class HostObservations {
  constructor(now = Date.now) {
    this.now = now;
    this.sources = { ide: new Map(), desktop: new Map() };
    this.overflowUntil = { ide: 0, desktop: 0 };
  }

  /** @param {'ide'|'desktop'} host */
  active(host) {
    const sources = this.sources[host];
    const now = this.now();
    for (const [key, s] of sources) if (now - s.at >= EXPIRE_MS) sources.delete(key);
    return sources;
  }

  /** @param {'ide'|'desktop'} host @param {any} observation */
  observe(host, observation) {
    const key = observation?.source;
    if (typeof key !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(key)) return false;
    // 独立采样通道：子任务的心跳绝不使旧额度重新变成实时额度。
    const isQuota = Array.isArray(observation.groups);
    const seq = observation.seq;
    if (!Number.isSafeInteger(seq) || seq < 1 || (!isQuota && !(host === "desktop" && "calls" in observation))) return false;
    const groups = isQuota ? quotaGroups(observation.groups) : null;
    if (isQuota && !groups) return false;
    const sources = this.active(host);
    if (sources.size >= MAX_SOURCES && !sources.has(key)) {
      this.overflowUntil[host] = this.now() + EXPIRE_MS;
      return true;
    }
    const s = sources.get(key) || { at: 0, groups: [], quotaAt: 0, quotaSeq: 0, calls: null, callsAt: 0, callsSeq: 0 };
    if (seq <= (isQuota ? s.quotaSeq : s.callsSeq)) return true;
    s.at = this.now();
    if (isQuota) { s.groups = groups; s.quotaAt = s.at; s.quotaSeq = seq; }
    else { s.calls = subagentCalls(observation.calls); s.callsAt = s.at; s.callsSeq = seq; }
    sources.set(key, s);
    return true;
  }

  /** @param {'ide'|'desktop'} host @param {boolean} ambiguousBridge @param {string} [sessionId] */
  read(host, ambiguousBridge, sessionId = "") {
    const sources = this.active(host);
    const empty = { sampledAt: null, groups: [] };
    if (ambiguousBridge || this.overflowUntil[host] > this.now() || sources.size > 1) return { quota: { ...empty, status: "ambiguous" }, subagentCalls: null };
    const value = sources.values().next().value;
    const quota = !value?.groups.length || this.now() - value.quotaAt >= EXPIRE_MS ? { ...empty, status: "unavailable" }
      : { groups: value.groups, sampledAt: value.quotaAt, status: this.now() - value.quotaAt < FRESH_MS ? "live" : "stale" };
    const calls = host === "desktop" && value?.calls && value.calls.sessionId === sessionId && this.now() - value.callsAt < SUBAGENT_CALLS_TTL_MS
      ? { ...value.calls, sampledAt: value.callsAt } : null;
    return { quota, subagentCalls: calls };
  }
}

module.exports = { HostObservations };
