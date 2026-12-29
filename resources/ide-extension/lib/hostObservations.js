// @ts-check
"use strict";

const crypto = require("node:crypto");

// 聊天页通常每分钟采一次。隐藏页面会暂停采样；过期后只显示明确标注的旧值，不当作当前额度。
// 账号信息随额度观测一起缓存：只存本机内存（重开桥即清空），只保留 account-core 白名单里的字段，不写日志、不写入磁盘。
const FRESH_MS = 2 * 60 * 1000;
const EXPIRE_MS = 10 * 60 * 1000;
const MAX_SOURCES = 16;
// 子智能体直系清单的有效期（毫秒）；与 server.js、activity-tools.js、summary-core.js 的同名常量保持一致
const SUBAGENT_CALLS_TTL_MS = 35000;
const SESSION_ID = /^[0-9a-zA-Z][0-9a-zA-Z_-]{5,80}$/;
const CALL_STATUS = new Set(["running", "stopping", "stopped", "done", "unknown"]);

/**
 * 账号白名单核心（UMD，页面注入脚本也用同一份）：
 * 打包后从插件 media/ 取，仓库内开发从 resources/shared/ 取，桌面插件里与本文件同在 shared/。
 */
const AccountCore = (() => {
  for (const p of ["../media/account-core.js", "../../shared/account-core.js", "./account-core.js"]) {
    try { return require(p); } catch { /* 换下一个位置 */ }
  }
  return null;
})();

/** 账号：页面只上报归一化产物，这里再校验一遍并再裁剪一次；空壳与非对象一律当没有。 @param {unknown} value */
function quotaAccount(value) {
  if (!AccountCore || !value || typeof value !== "object" || Array.isArray(value)) return null;
  const r = AccountCore.normalizeUserStatus({ userStatus: value });
  return r.ok ? r.account : null;
}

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

/** 只允许标准分组键及数值，不接收聊天文本或宿主响应整包；账号信息走单独的 account 白名单。 @param {unknown} rows */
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
    this.accountRevision = { ide: 0, desktop: 0 };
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
    const s = sources.get(key) || { at: 0, groups: [], quotaAt: 0, quotaSeq: 0, calls: null, callsAt: 0, callsSeq: 0, account: null, accountAt: 0 };
    if (seq <= (isQuota ? s.quotaSeq : s.callsSeq)) return true;
    s.at = this.now();
    if (isQuota) { s.groups = groups; s.quotaAt = s.at; s.quotaSeq = seq; }
    else { s.calls = subagentCalls(observation.calls); s.callsAt = s.at; s.callsSeq = seq; }
    // #210：省略账号的心跳不影响身份；显式 null 清除旧身份，迟到的跨通道消息不能将其恢复。
    if (Object.hasOwn(observation, "account") && seq > (s.accountSeq || 0)) {
      s.account = quotaAccount(observation.account);
      s.accountAt = s.at;
      s.accountSeq = seq;
      this.accountRevision[host]++;
    }
    sources.set(key, s);
    return true;
  }

  /** 单个来源的额度快照：沿用原来的新鲜度规则，过期即不可用。 */
  quotaOf(value) {
    const now = this.now();
    if (!value?.groups.length || now - value.quotaAt >= EXPIRE_MS) return { sampledAt: null, groups: [], status: "unavailable" };
    return { groups: value.groups, sampledAt: value.quotaAt, status: now - value.quotaAt < FRESH_MS ? "live" : "stale" };
  }

  /**
   * 按账号汇总来源：同一账号（小写邮箱）多次观测取最新的一条，每条带该来源自己的额度分组与新鲜度。
   * 没有邮箱的来源无法去重，不参与分组（多来源时仍按歧义处理，不猜归属）。
   */
  accountRows(sources) {
    const byKey = new Map();
    for (const s of sources.values()) {
      if (!s.account || !AccountCore) continue;
      const key = AccountCore.accountKey(s.account);
      if (!key) continue;
      const at = s.accountAt || s.quotaAt;
      const prev = byKey.get(key);
      if (prev && prev.sampledAt >= at) continue;
      const quota = this.quotaOf(s);
      // 与持久化档案共用稳定 ID，前端无需按脱敏邮箱猜测同一账号。
      const id = crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
      // avatarUrl 已经过 account-core 白名单（谷歌头像 CDN）；只供后台下载缓存，页面不直接引用
      byKey.set(key, { id, key, name: s.account.name, email: s.account.email, plan: s.account.plan, credits: s.account.credits,
        avatarUrl: s.account.avatarUrl || "", sampledAt: at, status: quota.status, groups: quota.groups });
    }
    return Array.from(byKey.values()).sort((a, b) => b.sampledAt - a.sampledAt);
  }

  /**
   * @param {'ide'|'desktop'} host @param {boolean} ambiguousBridge @param {string} [sessionId]
   * 返回每条观测的账号（account）与按账号汇总的 accounts。
   * 多个来源来自不同账号时不再一律 ambiguous，而是按账号分别返回；
   * 同一账号多来源、或无法区分归属（无邮箱、桥不唯一、来源溢出）时保持原有的 ambiguous 行为。
   */
  read(host, ambiguousBridge, sessionId = "") {
    const sources = this.active(host);
    const empty = { sampledAt: null, groups: [] };
    const accounts = this.accountRows(sources);
    // 每个来源都带邮箱且账号互不相同时，才认为可以按账号分别展示
    const split = sources.size > 1 && accounts.length === sources.size && accounts.length > 1;
    if (ambiguousBridge || this.overflowUntil[host] > this.now() || (sources.size > 1 && !split)) {
      return { quota: { ...empty, status: "ambiguous" }, subagentCalls: null, account: null, accounts };
    }
    if (split) {
      // 各账号的额度已经分到各自条目里，合并后的总量没有意义，所以不再给单一额度。
      return { quota: { groups: [], sampledAt: accounts[0].sampledAt, status: "split" }, subagentCalls: null, account: null, accounts };
    }
    const value = sources.values().next().value;
    const quota = this.quotaOf(value);
    // 原始账号白名单保持兼容；带分组、时间与稳定 ID 的投影统一放在 accounts 中。
    // 过期账号只保留在展示列表，不能作为切换或移除操作的身份依据。
    const account = value?.account && this.now() - value.accountAt < FRESH_MS ? { ...value.account } : null;
    const calls = host === "desktop" && value?.calls && value.calls.sessionId === sessionId && this.now() - value.callsAt < SUBAGENT_CALLS_TTL_MS
      ? { ...value.calls, sampledAt: value.callsAt } : null;
    return { quota, subagentCalls: calls, account, accounts, accountRevision: this.accountRevision[host] };
  }
}

module.exports = { HostObservations };
