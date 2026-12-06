// @ts-check
"use strict";

/**
 * 账号服务（IDE 与桌面客户端共用的编排层，单一来源，避免两端各写一份）：
 * 把账号档案（account-archive）、切换保险库（account-vault）、头像缓存（account-avatar）与浏览器登录（account-login）
 * 拼成界面需要的入口：
 * - status()：保险库状态 + 已保存账号的名称 / 脱敏邮箱 / 套餐 / 头像 + 当前账号头像 + 浏览器登录进度；
 * - action(action, id)：save 保存当前登录 / switch 切换 / restore 恢复切换前登录 / remove 移除 / login 浏览器添加账号 / loginCancel /
 *   refresh、refreshAuto 后台刷新已保存账号的额度、套餐与头像（account-refresh.js）；
 * - record(meta)：读到宿主账号时写档案、补头像、核验上一次切换；
 * - archiveList()：账号档案 + 头像（账号页卡片用）。
 * 返回给页面的内容不含任何令牌；头像只有 data: 图片。
 */

const AccountArchive = require("./account-archive.js");
const AccountAvatar = require("./account-avatar.js");
const AccountLogin = require("./account-login.js");
const AccountCore = require("./account-core.js");
const AccountRefresh = require("./account-refresh.js");

/**
 * 紧凑视图（IDE 侧栏账号卡）：当前账号的名字、邮箱、首字、套餐档位与两项周限剩余百分比；不含令牌。
 * @param {any} meta 宿主观测（hostMeta）
 */
function currentCard(meta) {
  const a = AccountArchive.accountsFromMeta(meta)[0];
  if (!a) return null;
  const norm = AccountCore.normalizeUserStatus({ userStatus: a });
  if (!norm.ok) return null;
  const groups = Array.isArray(a.groups) ? a.groups : [];
  const pct = (/** @type {any} */ g) => { const w = g && g.week; return w && !w.disabled && Number.isFinite(w.frac) ? Math.round(w.frac * 100) : null; };
  const reset = (/** @type {any} */ g) => (g && g.week && Number.isFinite(g.week.resetMs) ? g.week.resetMs : null);
  const gemini = groups.find((g) => g && g.id === "gemini");
  // Claude 周限：宿主新版本归在第三方共享分组（3p）里
  const claude = groups.find((g) => g && (g.id === "3p" || g.id === "claude"));
  return { name: norm.account.name, email: norm.account.email, initial: norm.account.initial, tier: AccountCore.planTier(norm.account.plan),
    weeks: [{ id: "gemini", p: pct(gemini), resetMs: reset(gemini) }, { id: "claude", p: pct(claude), resetMs: reset(claude) }],
    sampledAt: Number.isFinite(a.sampledAt) ? a.sampledAt : null };
}

/**
 * @param {{
 *   archive: ReturnType<typeof AccountArchive.createAccountArchive>,
 *   vault: any,
 *   currentEmail: () => string,
 *   home?: string,
 *   avatars?: ReturnType<typeof AccountAvatar.createAvatarStore>,
 *   request?: (url: string, opts: any) => Promise<any>,
 *   getProxy?: () => any,
 *   openUrl?: (url: string) => void,
 *   secretSources?: () => { ideMain?: string[], lsExe?: string[] },
 *   login?: any,
 *   refresher?: any,
 *   readMeta?: () => any,
 *   now?: () => number,
 *   logFile?: string,
 *   logTag?: string,
 * }} opts
 * readMeta：读宿主当前观测（账号 + 额度）；status() 先用它记录档案、补头像，
 * 这样只打开左下角浮层、没开过监控页时也能拿到头像。
 */
function createAccountService(opts) {
  const { archive, vault, currentEmail } = opts;
  const avatars = opts.avatars || AccountAvatar.createAvatarStore({ home: opts.home, request: opts.request, getProxy: opts.getProxy, now: opts.now });
  // 浏览器登录：没有联网能力（单测或旧宿主）时不提供，界面隐藏「添加账号」
  const login = opts.login || (opts.request ? AccountLogin.createAccountLogin({
    request: opts.request, getProxy: opts.getProxy, openUrl: opts.openUrl || AccountLogin.openInBrowser, secretSources: opts.secretSources, now: opts.now,
    onToken: async ({ stored, email, name, picture }) => {
      const r = await vault.saveStored(stored);
      if (!r.ok) return r;
      // 档案里还没有这个账号时补一条（名字与脱敏邮箱）；套餐与额度等切换后由宿主采样，不覆盖已有快照
      try { if (!archive.list().some((a) => a.id === r.id)) archive.record([{ name, email }]); } catch { /* 档案写失败不影响保存 */ }
      if (picture) void avatars.ensure(r.id, picture);
      return r;
    },
  }) : null);

  // 已保存账号的后台刷新（额度 / 套餐 / 头像）：同样需要联网能力；与浏览器登录共用 secret 来源
  // 刷新日志（logFile / logTag）由宿主给出路径：两端写同一个文件，行内标注来自客户端还是 IDE
  const refresher = opts.refresher || (opts.request ? AccountRefresh.createAccountRefresher({ vault, archive, avatars, request: opts.request,
    getProxy: opts.getProxy, secretSources: opts.secretSources, now: opts.now, logFile: opts.logFile, logTag: opts.logTag }) : null);

  /** 本进程里从宿主观测到过头像地址的账号短 ID（只用于排查，不落盘） */
  const avatarSeen = new Set();

  async function status() {
    if (opts.readMeta) { try { record(opts.readMeta()); } catch { /* 观测读不到时只看保险库 */ } }
    const email = currentEmail();
    try { vault.verify(email); } catch { /* 核验失败下次再试 */ }
    const st = await vault.status(email);
    // 浮层要显示其他账号的名称 / 脱敏邮箱 / 套餐：按短 ID 与账号档案合并（档案本身只存白名单字段）
    let list = [];
    try { list = archive.list(); } catch { /* 档案读不到时只给短 ID */ }
    const byId = new Map(list.map((a) => [a.id, a]));
    // 当前账号已保存登录、却还没有头像（宿主 GetUserStatus 不带头像地址）：后台用该账号的登录补一次（每个账号每进程最多一次）
    if (refresher && st.currentId && st.saved.some((/** @type {any} */ s) => s.id === st.currentId) && !avatars.dataUrl(st.currentId)) {
      try { refresher.refresh({ ids: [st.currentId] }); } catch { /* 下次再补 */ }
    }
    return {
      ...st,
      accounts: st.saved.map((/** @type {{ id: string, savedAt: number }} */ s) => {
        const a = byId.get(s.id);
        // groups：账号档案里的额度快照（宿主采样或接口实测），浮层按额度排序 / 显示一行额度用；不含令牌
        return { id: s.id, savedAt: s.savedAt, name: a?.name || "", email: a?.email || "", plan: a?.plan || null, avatar: avatars.dataUrl(s.id), groups: Array.isArray(a?.groups) ? a.groups : [] };
      }),
      currentAvatar: st.currentId ? avatars.dataUrl(st.currentId) : "",
      // 头像排查：是否从宿主收到过头像地址、最近一次下载失败原因（不含地址本身）
      avatarDiag: st.currentId ? { seen: avatarSeen.has(st.currentId), error: typeof avatars.error === "function" ? avatars.error(st.currentId) : "" } : null,
      login: login ? login.status() : null,
      // 后台刷新进度与每个账号的结果原因码（页面据此显示「接口实测」或失败原因）
      refresh: refresher ? refresher.status() : null,
    };
  }

  /** @param {string} action @param {string} [id] */
  async function action(action, id = "") {
    const email = currentEmail();
    let result;
    if (action === "save") result = await vault.saveCurrent(email);
    else if (action === "switch") result = await vault.switchTo(id, email);
    else if (action === "restore") result = await vault.restore();
    else if (action === "remove") {
      // 当前登录的账号不能移除（移除后无法切回，也会让账号页与实际登录不一致）
      const current = email ? AccountArchive.accountId(email.trim().toLowerCase()) : "";
      result = id && id === current ? { ok: false, reason: "isCurrent" } : vault.remove(id);
      if (result.ok) {
        try { archive.remove(id); } catch { /* 档案写失败不影响保险库 */ }
        avatars.remove(id);
      }
    } else if (action === "login") result = login ? await login.start() : { ok: false, reason: "noLogin" };
    else if (action === "loginCancel") result = login ? login.cancel() : { ok: false, reason: "noLogin" };
    // 刷新已保存账号的额度 / 套餐 / 头像：refresh 立即查（点「刷新」），refreshAuto 10 分钟节流（打开账号页时）；
    // 带 id 时只查这一个账号（账号卡上的单卡刷新）
    else if (action === "refresh" || action === "refreshAuto") result = refresher ? refresher.refresh({ force: action === "refresh", ids: id ? [id] : undefined }) : { ok: false, reason: "noNetwork" };
    else result = { ok: false, reason: "action" };
    return { result, vault: await status() };
  }

  /** 读到宿主账号：写入档案（只存白名单与脱敏邮箱）、后台补头像、核验切换结果 @param {any} meta */
  function record(meta) {
    const accs = AccountArchive.accountsFromMeta(meta);
    if (accs.length) {
      try { archive.record(accs); } catch { /* 档案写失败不影响面板 */ }
      for (const a of accs) {
        const key = typeof a?.email === "string" ? a.email.trim().toLowerCase() : "";
        if (key && a.avatarUrl) {
          const id = AccountArchive.accountId(key);
          avatarSeen.add(id);
          void avatars.ensure(id, a.avatarUrl);
        }
      }
    }
    try { vault.verify(currentEmail()); } catch { /* 下次再核验 */ }
  }

  const archiveList = () => { try { return avatars.attach(archive.list()); } catch { return []; } };

  return { status, action, record, archiveList, avatars, dispose: () => { if (login) login.dispose(); } };
}

module.exports = { createAccountService, currentCard };
