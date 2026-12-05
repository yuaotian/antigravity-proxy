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
    byId.set(id, {
      id,
      name: a.name || "",
      email: AccountCore.maskEmail(a.email || ""),
      plan: { id: a.plan?.id || "", name: a.plan?.name || "", tier: a.plan?.tier || "" },
      lastSeenAt: at,
      groups: groups.length ? groups : old?.groups || [],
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
    if (cache) return cache;
    try {
      cache = sanitizeArchive(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch {
      cache = { version: 1, accounts: [] };
    }
    return cache;
  }

  function write(archive) {
    cache = archive;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(archive, null, 1));
      fs.renameSync(tmp, file);
    } catch { /* 写失败不影响本次展示，下次再试 */ }
  }

  return {
    list: () => read().accounts.slice(),
    /** 记录本次观测到的账号；没有可识别账号时原样返回 */
    record(accounts) {
      const merged = mergeAccounts(read().accounts, accounts, now());
      const before = JSON.stringify(read().accounts);
      if (JSON.stringify(merged) !== before) write({ version: 1, accounts: merged });
      return merged;
    },
    clear() { write({ version: 1, accounts: [] }); },
    file,
  };
}

module.exports = { createAccountArchive, mergeAccounts, sanitizeArchive, accountId, MAX_ACCOUNTS };
