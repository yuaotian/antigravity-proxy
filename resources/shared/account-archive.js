// @ts-check
"use strict";

/**
 * 多账号档案（本地只读快照）：
 * - 插件只能看到宿主当前登录账号，无法替用户切换 Google 登录；这里按脱敏邮箱归档观测到的账号，
 *   供账号页回看每个账号最近一次额度快照。
 * - 只存白名单字段：名字、脱敏邮箱、套餐、额度分组与采样时间；不存原始邮箱、令牌或任何凭据。
 * - 文件：<home>/.gemini/antigravity-proxy/account-archive.json（IDE 与桌面客户端共用）。
 * 纯逻辑 mergeAccounts 单独导出，便于单测；文件读写由 createAccountArchive 注入。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const AccountCore = require("./account-core.js");

const MAX_ACCOUNTS = 20;
const MAX_GROUPS = 8;

/** 单账号同样优先采用 accountRows 的完整投影；兼容旧桥仅返回 account + quota。 */
function accountsFromMeta(meta) {
  if (Array.isArray(meta?.accounts) && meta.accounts.length) return meta.accounts;
  return meta?.account ? [{ ...meta.account, groups: meta.quota?.groups || [], sampledAt: meta.quota?.sampledAt }] : [];
}

/** 稳定短 ID：不把邮箱明文当主键写入磁盘 */
function accountId(key) {
  return crypto.createHash("sha256").update(String(key)).digest("hex").slice(0, 16);
}

/** 只保留额度分组里可展示的字段（与账号页 realSlot 的形状一致） */
function sanitizeSlot(s) {
  return {
    disabled: s?.disabled === true,
    frac: Number.isFinite(s?.frac) ? s.frac : null,
    resetMs: Number.isFinite(s?.resetMs) ? s.resetMs : null,
  };
}
function sanitizeGroups(groups) {
  if (!Array.isArray(groups)) return [];
  return groups.slice(0, MAX_GROUPS).map((g) => ({
    id: typeof g?.id === "string" ? g.id.slice(0, 40) : "",
    five: sanitizeSlot(g?.five),
    week: sanitizeSlot(g?.week),
  })).filter((g) => g.id);
}

/**
 * 合并账号快照：同一账号（小写邮箱）取较新的一条；只保留最近 MAX_ACCOUNTS 个。
 * @param {any[]} prev 已有档案条目
 * @param {any[]} accounts 本次观测到的账号（宿主 hostMeta.account / accounts）
 * @param {number} now
 */
function mergeAccounts(prev, accounts, now) {
  const byId = new Map();
  for (const a of Array.isArray(prev) ? prev : []) {
    if (a && typeof a.id === "string" && a.id) byId.set(a.id, a);
  }
  for (const raw of Array.isArray(accounts) ? accounts : []) {
    const norm = AccountCore.normalizeUserStatus({ userStatus: raw });
    if (!norm.ok) continue;
    const a = norm.account;
    const key = AccountCore.accountKey(a);
    if (!key) continue;
    const id = accountId(key);
    const old = byId.get(id);
    const groups = sanitizeGroups(raw && raw.groups);
    const at = Number.isFinite(raw?.sampledAt) ? raw.sampledAt : now;
    if (old && Number(old.lastSeenAt) > at) continue;
    const plan = { id: a.plan?.id || "", name: a.plan?.name || "", tier: a.plan?.tier || "" };
    byId.set(id, {
      id,
      name: a.name || "",
      email: AccountCore.maskEmail(a.email || ""),
      // 宿主观测没带套餐时（如浏览器添加账号只有名字邮箱）保留已有套餐，不清空
      plan: plan.id || plan.name || plan.tier ? plan : old?.plan || plan,
      lastSeenAt: at,
      groups: groups.length ? groups : old?.groups || [],
      // 快照来源：host = 宿主采样；api = 插件后台用该账号保存的登录查询（account-refresh.js）
      source: groups.length ? "host" : old?.source || "host",
    });
  }
  return Array.from(byId.values()).sort((a, b) => Number(b.lastSeenAt) - Number(a.lastSeenAt)).slice(0, MAX_ACCOUNTS);
}

/** 读取时也做一次白名单清洗：文件可能被手工改坏 */
function sanitizeArchive(value) {
  const accounts = Array.isArray(value?.accounts) ? value.accounts : [];
  const clean = [];
  for (const a of accounts.slice(0, MAX_ACCOUNTS)) {
    if (!a || typeof a.id !== "string" || !/^[a-f0-9]{16}$/.test(a.id)) continue;
    clean.push({
      id: a.id,
      name: typeof a.name === "string" ? a.name.slice(0, 80) : "",
      email: typeof a.email === "string" ? a.email.slice(0, 160) : "",
      plan: {
        id: typeof a.plan?.id === "string" ? a.plan.id.slice(0, 40) : "",
        name: typeof a.plan?.name === "string" ? a.plan.name.slice(0, 40) : "",
        tier: typeof a.plan?.tier === "string" ? a.plan.tier.slice(0, 40) : "",
      },
      lastSeenAt: Number.isFinite(a.lastSeenAt) ? a.lastSeenAt : 0,
      groups: sanitizeGroups(a.groups),
      source: a.source === "api" ? "api" : "host",
    });
  }
  return { version: 1, accounts: clean };
}

/**
 * @param {{ file?: string, now?: () => number }} [opts]
 */
function createAccountArchive(opts = {}) {
  const file = opts.file || path.join(os.homedir(), ".gemini", "antigravity-proxy", "account-archive.json");
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  let cache = null;

  function read() {
    // IDE 与桌面进程共用文件：每次重读这个最多 20 条的小档案，避免永久内存缓存遮住另一端更新。
    try {
      cache = sanitizeArchive(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch (err) {
      // 临时读失败保留最后有效快照；文件确已移除或尚未创建时恢复为空档案。
      if (!cache || err.code === "ENOENT") cache = { version: 1, accounts: [] };
    }
    return cache;
  }

  function write(archive) {
    cache = archive;
    const tmp = file + ".tmp-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(archive, null, 1));
      fs.renameSync(tmp, file);
    } finally {
      // 每个写者使用独立临时文件，失败时只清理本次产物，不触碰别的宿主。
      try { fs.unlinkSync(tmp); } catch { /* 已原子替换或未创建 */ }
    }
  }

  return {
    list: () => read().accounts.slice(),
    /** 记录本次观测到的账号；没有可识别账号时原样返回 */
    record(accounts) {
      const previous = read().accounts;
      const merged = mergeAccounts(previous, accounts, now());
      const before = JSON.stringify(previous);
      if (JSON.stringify(merged) !== before) write({ version: 1, accounts: merged });
      return merged;
    },
    clear() { write({ version: 1, accounts: [] }); },
    /**
     * 按短 ID 写入后台查询结果（account-refresh.js）：套餐与额度分组；只在比已有快照新时覆盖，不存在的账号不新建。
     * @param {string} id @param {{ plan?: any, groups?: any[], at: number }} patch
     */
    patch(id, patch) {
      const previous = read().accounts;
      const i = previous.findIndex((a) => a.id === id);
      if (i < 0 || !Number.isFinite(patch?.at) || Number(previous[i].lastSeenAt) > patch.at) return previous;
      const groups = sanitizeGroups(patch.groups);
      const p = patch.plan || {};
      const plan = { id: typeof p.id === "string" ? p.id.slice(0, 40) : "", name: typeof p.name === "string" ? p.name.slice(0, 40) : "", tier: typeof p.tier === "string" ? p.tier.slice(0, 40) : "" };
      const next = previous.slice();
      next[i] = { ...previous[i], plan: plan.id || plan.name ? plan : previous[i].plan, groups: groups.length ? groups : previous[i].groups,
        lastSeenAt: groups.length ? patch.at : previous[i].lastSeenAt, source: groups.length ? "api" : previous[i].source || "host" };
      write({ version: 1, accounts: next });
      return next;
    },
    /** 移除单个账号（账号卡「移除此账号」）；不存在时不写文件 @param {string} id */
    remove(id) {
      const previous = read().accounts;
      const next = previous.filter((a) => a.id !== id);
      if (next.length !== previous.length) write({ version: 1, accounts: next });
      return next;
    },
    file,
  };
}

module.exports = { createAccountArchive, mergeAccounts, sanitizeArchive, accountsFromMeta, accountId, MAX_ACCOUNTS };
