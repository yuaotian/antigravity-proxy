// @ts-check
"use strict";

/**
 * 已保存账号的后台刷新（额度 / 套餐 / 头像）：
 * 宿主只采样当前登录的账号，其他账号没有额度快照；这里用每个账号保存的登录资料，按客户端相同的接口查询：
 *   1) 刷新令牌 → 临时访问令牌（oauth2 令牌端点，同一 OAuth 客户端）；
 *   2) Cloud Code `v1internal:loadCodeAssist` → 项目与套餐（paidTier / currentTier）；
 *   3) Cloud Code `v1internal:retrieveUserQuotaSummary` → Gemini / 第三方的 5 小时与周限（与客户端 2.38 二进制同名接口）；
 *   4) Google `userinfo` → 头像（宿主 GetUserStatus 不带头像地址时的补充来源）。
 * 安全边界：登录资料只在 vault.useStored 回调里短暂使用；访问令牌只在内存里，不落盘、不写日志、不回传页面。
 * 频率：非强制刷新 10 分钟内不重复；同一时间只跑一轮；账号之间串行；跑的时候再点单个账号会排到这一轮之后。
 * 刷新日志（logFile）：每个账号每一步的 HTTP 状态、原因码、分组与桶结构；只有短 ID 和项目哈希（8 位），
 * 不记令牌、邮箱与原始项目 ID。超过 64KB 清空重写。
 * 共用项目：实测同一订阅下的两个账号会拿到同一个项目，服务端对它们返回同一份第三方周限；
 * 这里按项目哈希比对，status() 只给出「与哪些账号共用」，哈希本身不回传页面、不写档案。
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const AccountLogin = require("./account-login.js");
const SummaryCore = require("./summary-core.js");

const CLOUD_CODE_BASE = "https://daily-cloudcode-pa.googleapis.com";
const MIN_INTERVAL_MS = 10 * 60 * 1000;
const ID_RE = /^[a-f0-9]{16}$/;
const LOG_MAX_BYTES = 64 * 1024;

/** 项目 ID → 8 位哈希（日志与共用比对用，不可还原） @param {string} project */
const projectKey = (project) => (project ? crypto.createHash("sha256").update(project).digest("hex").slice(0, 8) : "");

/** 日志里的额度分组：分组键 + 5 小时 / 周限剩余与周限重置时间 @param {any[]} groups */
function describeGroups(groups) {
  const frac = (/** @type {any} */ s) => (s && Number.isFinite(s.frac) ? String(Math.round(s.frac * 1000) / 1000) : "-");
  const reset = (/** @type {any} */ s) => (s && Number.isFinite(s.resetMs) ? new Date(s.resetMs).toISOString() : "-");
  return groups.length ? groups.map((g) => `${g.id}[5h=${frac(g.five)} 周=${frac(g.week)} 周重置=${reset(g.week)}]`).join(" ") : "无";
}
/** 与客户端相同的元数据：IDE 类型 / 平台 / 插件类型（版本号取已核验的 2.38） */
const METADATA = { ideName: "antigravity", ideType: "ANTIGRAVITY", ideVersion: "2.38.0", platform: "WINDOWS_AMD64", updateChannel: "stable", pluginType: "GEMINI" };
const USER_AGENT = "antigravity/2.38.0 windows/amd64";

/** 项目 ID：字符串或 { id } 两种返回 @param {any} v */
const projectOf = (v) => (typeof v === "string" ? v : v && typeof v.id === "string" ? v.id : "");
/** 套餐：付费档优先，其次当前档 @param {any} r */
function planOf(r) {
  const t = (r && (r.paidTier || r.currentTier)) || null;
  return t && typeof t.id === "string" ? { id: t.id, name: typeof t.name === "string" ? t.name : "", tier: t.id } : null;
}

/**
 * @param {{
 *   vault: { useStored: (id: string, fn: (stored: any) => Promise<any>) => Promise<any>, status: (email?: string) => Promise<any> },
 *   archive: { patch: (id: string, p: any) => any },
 *   avatars: { ensure: (id: string, url: unknown) => Promise<boolean> },
 *   request: (url: string, opts: any) => Promise<{ status: number, body: Buffer }>,
 *   getProxy?: () => any,
 *   secretSources?: () => { ideMain?: string[], lsExe?: string[] },
 *   now?: () => number,
 *   logFile?: string,
 *   logTag?: string,
 * }} opts
 * logFile：刷新日志文件（不传则不写，单测默认不写）；logTag：日志里的宿主标记（客户端 / IDE）。
 */
function createAccountRefresher(opts) {
  const now = opts.now || Date.now;
  const net = { request: opts.request, getProxy: opts.getProxy, secretSources: opts.secretSources };
  /**
   * running：是否在跑；at：上一轮完成时间；active：正在查询的账号（卡片上转圈）；
   * results：每个账号的结果（只有原因码）
   */
  let st = { running: false, at: 0, active: "", results: /** @type {Record<string, { ok: boolean, reason: string, at: number }>} */ ({}) };
  /** 账号 → 项目哈希（只在内存里，用于判断哪些账号共用同一份额度） @type {Map<string, string>} */
  const projectKeys = new Map();
  /** 这一轮还在跑时点了单个账号：记下来，这一轮结束后接着查 @type {Set<string>} */
  const queued = new Set();
  /** @type {Promise<any> | null} */
  let job = null;

  /** 追加一行刷新日志（失败静默：日志不能影响刷新本身） @param {string} msg */
  function log(msg) {
    if (!opts.logFile) return;
    try {
      fs.mkdirSync(path.dirname(opts.logFile), { recursive: true });
      try { if (fs.statSync(opts.logFile).size > LOG_MAX_BYTES) fs.truncateSync(opts.logFile, 0); } catch { /* 首次写入 */ }
      fs.appendFileSync(opts.logFile, `${new Date(now()).toISOString()} [${opts.logTag || "账号刷新"} ${process.pid}] ${msg}\n`);
    } catch { /* 忽略 */ }
  }

  /** POST JSON 到 Cloud Code（带访问令牌）；失败的 reason 带 HTTP 状态，step 标明是哪一步 @param {string} path @param {any} body @param {string} token */
  async function cloud(path, body, token) {
    const step = path.replace(/^v1internal:/, "");
    let r;
    try {
      r = await AccountLogin.sendVia(net, `${CLOUD_CODE_BASE}/${path}`, { method: "POST", body: JSON.stringify(body),
        headers: { "content-type": "application/json", accept: "application/json", authorization: "Bearer " + token, "user-agent": USER_AGENT } });
    } catch { throw Object.assign(new Error("network"), { reason: "network", step }); }
    if (r.status === 401) throw Object.assign(new Error("auth"), { reason: "reauth", step });
    if (r.status === 403) throw Object.assign(new Error("forbidden"), { reason: "forbidden", step });
    if (r.status !== 200) throw Object.assign(new Error("http"), { reason: "http" + r.status, step });
    return AccountLogin.json(r) || {};
  }

  /** 单个账号：令牌 → 套餐与项目 → 额度 → 头像；结果写档案，返回原因码 @param {string} id */
  async function one(id) {
    const started = now();
    const r = await opts.vault.useStored(id, async (stored) => {
      let token;
      try { token = await AccountLogin.refreshAccessToken(net, String(stored.token.refresh_token)); }
      catch (e) {
        const reason = /** @type {any} */ (e).reason === "invalidGrant" ? "reauth" : /** @type {any} */ (e).reason || "token";
        log(`账号 ${id}: 刷新令牌失败 reason=${reason}`);
        return { ok: false, reason };
      }
      try {
        const load = await cloud("v1internal:loadCodeAssist", { metadata: METADATA, mode: "FULL_ELIGIBILITY_CHECK" }, token);
        const project = projectOf(load.cloudaicompanionProject);
        const plan = planOf(load);
        const pk = projectKey(project);
        if (pk) projectKeys.set(id, pk); else projectKeys.delete(id);
        log(`账号 ${id}: loadCodeAssist http=200 当前档=${(load.currentTier && load.currentTier.id) || "-"} 付费档=${(load.paidTier && load.paidTier.id) || "-"} 项目=${pk || "无"}`);
        // 从未在 Antigravity 用过的账号没有项目：额度接口查不到，等切换后由客户端初始化
        let groups = [];
        if (project) {
          const summary = await cloud("v1internal:retrieveUserQuotaSummary", { project }, token);
          groups = SummaryCore.normalizeQuota(summary).map((g) => ({ id: g.id, five: g.five, week: g.week }));
          const buckets = (Array.isArray(summary.groups) ? summary.groups : []).flatMap((/** @type {any} */ g) => (Array.isArray(g && g.buckets) ? g.buckets : []).map((/** @type {any} */ b) => String((b && b.bucketId) || "?")));
          log(`账号 ${id}: retrieveUserQuotaSummary http=200 桶=${buckets.join(",") || "无"} 分组=${describeGroups(groups)}${groups.some((g) => g.id === "gemini") ? "" : "（服务端未返回 gemini 分组）"}`);
        }
        // 头像：userinfo 失败不影响额度结果；等下载完成再结束，页面看到「刷新完成」时头像已可用
        try {
          const u = AccountLogin.json(await AccountLogin.sendVia(net, AccountLogin.USERINFO_URL, { headers: { authorization: "Bearer " + token, accept: "application/json" } }));
          const got = u && typeof u.picture === "string" ? await opts.avatars.ensure(id, u.picture) : false;
          log(`账号 ${id}: 头像 ${got ? "已缓存" : "未取到"}`);
        } catch { log(`账号 ${id}: 头像 请求失败`); }
        opts.archive.patch(id, { plan, groups, at: now() });
        return { ok: true, reason: project ? (groups.length ? "" : "noQuota") : "noProject" };
      } catch (e) {
        const err = /** @type {any} */ (e);
        log(`账号 ${id}: ${err.step || "请求"} 失败 reason=${err.reason || "network"}`);
        return { ok: false, reason: err.reason || "network" };
      }
    });
    const out = r && typeof r.ok === "boolean" ? r : { ok: false, reason: (r && r.reason) || "unknown" };
    log(`账号 ${id}: 结果 ok=${out.ok} reason=${out.reason || "-"} 用时=${now() - started}ms`);
    return out;
  }

  /**
   * 刷新已保存的账号。force=false 时距上一轮不足 10 分钟直接返回；ids 为空时刷新全部已保存账号。
   * 不等待完成：返回时已在后台运行，页面轮询 status() 看进度。
   * 这一轮还在跑时再点单个账号（ids 非空）：排到这一轮之后，不丢弃。
   * @param {{ force?: boolean, ids?: string[] }} [o]
   */
  function refresh(o = {}) {
    const asked = (o.ids || []).filter((id) => ID_RE.test(id));
    if (job) {
      for (const id of asked) queued.add(id);
      return { ok: true, running: true, queued: asked.length > 0 };
    }
    if (!o.force && now() - st.at < MIN_INTERVAL_MS && !(asked.length && asked.some((id) => !st.results[id]))) return { ok: true, running: false, skipped: true };
    st = { ...st, running: true };
    job = (async () => {
      let ids = asked;
      if (!ids.length) { try { ids = ((await opts.vault.status()).saved || []).map((/** @type {any} */ s) => s.id); } catch { ids = []; } }
      log(`开始刷新 ${ids.length} 个账号（${o.force ? "立即" : "自动"}）：${ids.join(", ") || "无"}`);
      const results = { ...st.results };
      for (const id of ids) {
        st = { ...st, active: id };
        let r;
        try { r = await one(id); } catch { r = { ok: false, reason: "unknown" }; log(`账号 ${id}: 内部错误`); }
        results[id] = { ok: r.ok, reason: r.reason || "", at: now() };
        // 每个账号查完就更新结果：页面轮询时卡片逐个变化，不必等整轮结束
        st = { ...st, results: { ...results } };
      }
      st = { running: false, at: now(), active: "", results };
    })().finally(() => {
      job = null;
      if (st.running) st = { ...st, running: false, active: "" };
      // 这一轮期间点过的单个账号：接着查一次
      if (queued.size) { const next = Array.from(queued); queued.clear(); refresh({ force: true, ids: next }); }
    });
    return { ok: true, running: true };
  }

  /** 与哪些账号共用同一个项目（同一份服务端额度）；只给短 ID，不给项目哈希 @param {string} id */
  function sharedWith(id) {
    const pk = projectKeys.get(id);
    if (!pk) return [];
    return Array.from(projectKeys).filter(([other, k]) => other !== id && k === pk).map(([other]) => other);
  }

  return {
    refresh,
    /** 当前进度与每个账号的结果（只有原因码与共用账号短 ID，不含令牌和项目信息） */
    status: () => {
      /** @type {Record<string, { ok: boolean, reason: string, at: number, sharedWith: string[] }>} */
      const results = {};
      for (const [id, r] of Object.entries(st.results)) results[id] = { ...r, sharedWith: sharedWith(id) };
      return { running: st.running, at: st.at, active: st.active, queued: Array.from(queued), results };
    },
    /** 单测用：等待当前一轮（含排队的单个账号）结束 */
    wait: async () => { while (job) await job; },
  };
}

module.exports = { createAccountRefresher, planOf, projectOf, projectKey, CLOUD_CODE_BASE };
