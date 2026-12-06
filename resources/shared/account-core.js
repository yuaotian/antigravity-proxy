/*
 * 账号信息共享核心（纯函数、零依赖、UMD）：
 * 供 IDE 插件宿主侧（摘要桥、单测）与注入到 Agent 聊天页面的脚本共用，避免两份白名单逻辑漂移。
 *
 * 内容：宿主 GetUserStatus 响应的白名单归一化、账号分组键、额度档位、日志用邮箱脱敏。
 * 约定：
 * - 只保留下列字段，未列出的字段一律丢弃，绝不透传宿主响应（响应里还有订阅、功能开关等无关内容）；
 * - 字符串统一去控制字符并限长，数字一律为非负整数（缺失为 null），升级链接只接受 https；
 * - 宿主不返回到期日期，所以这里也不提供，界面只能说「状态」，不能编造「到期时间」。
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.AGPAccountCore = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // 各字段的长度上限：够显示完整名称 / 邮箱，又不至于被异常响应撑爆界面
  const LIMITS = { name: 80, email: 160, planId: 40, planName: 40, tier: 40, upgradeText: 200, upgradeUrl: 300 };
  // 额度数字上限：宿主实测是 50000 / 150000 量级，1e9 只用来挡住异常值
  const MAX_NUM = 1e9;

  /** 只读取自有属性：避免 { "__proto__": { ... } } 之类通过原型链混进白名单字段 */
  function own(obj, key) {
    return obj && typeof obj === "object" && !Array.isArray(obj) && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
  }

  /** 只接受普通对象（数组、null、函数都不算） */
  function obj(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  }

  /** 字符串白名单：去控制字符、去首尾空白、限长；非字符串一律当缺失 */
  function text(value, max) {
    if (typeof value !== "string") return "";
    // eslint-disable-next-line no-control-regex
    return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
  }

  /** 非负整数：接受数字与 protobuf JSON 的十进制字符串（int64 会编码成字符串），其余当缺失 */
  function int(value) {
    let n = NaN;
    if (typeof value === "number") n = value;
    else if (typeof value === "string" && /^\d{1,13}$/.test(value.trim())) n = Number(value.trim());
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.min(Math.floor(n), MAX_NUM);
  }

  /** 取第一个有效数字（0 也算有效，不能被 || 吃掉） */
  function firstNum(values) {
    for (const v of values) {
      const n = int(v);
      if (n !== null) return n;
    }
    return null;
  }

  /** 升级链接：只接受 https 且不超过 300 字符，其它协议（javascript:、data:）一律丢弃 */
  function httpsUrl(value) {
    const s = text(value, LIMITS.upgradeUrl);
    return /^https:\/\//i.test(s) ? s : "";
  }

  /**
   * 头像地址：只接受谷歌头像 CDN（https://*.googleusercontent.com，无端口 / 账号信息），其余一律视为没有头像。
   * 地址只交给插件后台下载缓存（account-avatar.js），页面始终只显示 data: 图片，不直接访问外部域名。
   */
  function avatarUrl(value) {
    if (typeof value !== "string" || !value.trim() || value.length > 1024) return "";
    let u;
    try { u = new URL(value.trim()); } catch (e) { return ""; }
    if (u.protocol !== "https:" || u.username || u.password || u.port || !/(^|\.)googleusercontent\.com$/i.test(u.hostname)) return "";
    return u.toString();
  }

  /** 首字母：优先取显示名首字（中文即首字），否则取邮箱首字母大写；都没有则为空串 */
  function initialOf(name, email) {
    const n = Array.from(name || "");
    if (n.length) return n[0].toUpperCase();
    const e = Array.from(email || "");
    return e.length ? e[0].toUpperCase() : "";
  }

  /**
   * 把宿主 GetUserStatus 的响应归一化成白名单账号对象。
   * 同时接受宿主原始响应（{ userStatus: {...} } 或 userStatus 本身）与已归一化的账号
   * （{ name, email, plan, credits }）：桥收到页面观测后用它再校验一遍，保证只有白名单字段落进缓存。
   * @param {unknown} json
   * @returns {{ ok: true, account: any } | { ok: false, reason: string }}
   */
  function normalizeUserStatus(json) {
    const body = obj(json);
    if (!body) return { ok: false, reason: "shape" };
    const u = obj(own(body, "userStatus")) || body;
    const status = obj(own(u, "planStatus"));
    const info = obj(own(status, "planInfo"));
    const tier = obj(own(u, "userTier"));
    // 已归一化形态（再次校验时走这里）：plan / credits 都在顶层
    const nplan = obj(own(u, "plan"));
    const ncredits = obj(own(u, "credits"));

    const name = text(own(u, "name"), LIMITS.name);
    const email = text(own(u, "email"), LIMITS.email);
    const plan = {
      // 套餐档位 id：优先 userTier.id（如 g1-pro-tier），其次 teamsTier（如 TEAMS_TIER_PRO）
      id: text(own(nplan, "id") || own(tier, "id") || own(info, "teamsTier"), LIMITS.planId),
      name: text(own(nplan, "name") || own(info, "planName") || own(tier, "name"), LIMITS.planName),
      tier: text(own(nplan, "tier") || own(info, "teamsTier") || own(tier, "id"), LIMITS.tier),
      // 升级提示：只作为提示文字，不做链接跳转的来源
      upgradeText: text(own(nplan, "upgradeText") || own(tier, "upgradeSubscriptionText") || own(tier, "upgradeButtonText"), LIMITS.upgradeText),
      upgradeUrl: httpsUrl(own(nplan, "upgradeUrl") || own(tier, "upgradeSubscriptionUri")),
    };
    const nprompt = obj(own(ncredits, "prompt"));
    const nflow = obj(own(ncredits, "flow"));
    const credits = {
      prompt: {
        monthly: firstNum([own(nprompt, "monthly"), own(info, "monthlyPromptCredits")]),
        available: firstNum([own(nprompt, "available"), own(status, "availablePromptCredits")]),
      },
      flow: {
        monthly: firstNum([own(nflow, "monthly"), own(info, "monthlyFlowCredits")]),
        available: firstNum([own(nflow, "available"), own(status, "availableFlowCredits")]),
      },
    };
    // 头像地址（谷歌 CDN 白名单）：只用于插件后台下载缓存；页面显示的是后台给的 data: 图片，不会因此访问外部域名
    const avatar = avatarUrl(own(u, "profilePictureUrl")) || avatarUrl(own(u, "avatarUrl"));
    const profile = own(u, "profile") === true || avatar !== "" || text(own(u, "profilePictureUrl"), LIMITS.upgradeUrl) !== "";
    // 一项可识别信息都没有时当作未取到，界面继续显示「账号」占位
    const known = Boolean(name || email || plan.id || plan.name || profile)
      || [credits.prompt.monthly, credits.prompt.available, credits.flow.monthly, credits.flow.available].some((n) => n !== null);
    if (!known) return { ok: false, reason: "empty" };
    return { ok: true, account: { name, email, initial: initialOf(name, email), plan, credits, profile, avatarUrl: avatar } };
  }

  /** 账号分组键：小写邮箱；没有邮箱时为空串（无法区分来源时不参与分组） */
  function accountKey(account) {
    return account && typeof account.email === "string" ? account.email.trim().toLowerCase() : "";
  }

  /** 套餐只看身份字段，升级到 Ultra 的营销文案不参与当前档位判断。 */
  function planTier(plan) {
    const value = [plan && plan.id, plan && plan.tier, plan && plan.name].filter((s) => typeof s === "string").join(" ").replace(/[_-]/g, " ");
    if (/\bultra\b/i.test(value)) return "ultra";
    if (/\bpro\b/i.test(value)) return "pro";
    if (/\bfree\b|\bunpaid\b/i.test(value)) return "free";
    return "unknown";
  }

  /** 展示投影合并实时与历史，同 ID 只留一张卡；旧额度明确为快照，不冒充本次采样。 */
  function accountViews(meta, archive) {
    const rows = new Map();
    for (const a of Array.isArray(archive) ? archive : []) {
      if (a && a.id) rows.set(a.id, { ...a, status: "stale", sampledAt: a.lastSeenAt || null, current: false });
    }
    const live = Array.isArray(meta && meta.accounts) && meta.accounts.length ? meta.accounts
      : meta && meta.account ? [{ ...meta.account, groups: meta.quota && meta.quota.groups, sampledAt: meta.quota && meta.quota.sampledAt, status: meta.quota && meta.quota.status }] : [];
    const currentKey = accountKey(meta && meta.account);
    for (const a of live) {
      if (!a) continue;
      const id = a.id || accountKey(a);
      if (!id) continue;
      const old = rows.get(id);
      const hasQuota = Array.isArray(a.groups) && a.groups.length > 0;
      rows.set(id, { ...old, ...a, id, current: Boolean(currentKey && currentKey === accountKey(a)),
        groups: hasQuota ? a.groups : old && old.groups || [],
        sampledAt: hasQuota ? a.sampledAt : old && old.sampledAt || a.sampledAt || null,
        status: hasQuota ? a.status || "live" : old && old.groups && old.groups.length ? "stale" : "unavailable" });
    }
    return Array.from(rows.values()).sort((a, b) => Number(b.current) - Number(a.current) || (b.sampledAt || 0) - (a.sampledAt || 0));
  }

  /**
   * 提示词额度档位：剩余 < 20% 告急、< 50% 偏低、其余正常。
   * 月度总额缺失或为 0（无从算比例）时返回 null，界面不显示档位。
   */
  function accountTone(account) {
    const prompt = account && account.credits ? account.credits.prompt : null;
    const monthly = prompt && Number.isFinite(prompt.monthly) ? prompt.monthly : null;
    const available = prompt && Number.isFinite(prompt.available) ? prompt.available : null;
    if (!monthly || available === null) return null;
    const ratio = Math.max(0, available) / monthly;
    return ratio < 0.2 ? "crit" : ratio < 0.5 ? "low" : "ok";
  }

  /** 邮箱脱敏（只用于日志）：本地部分保留前 2 位，如 ab***@gmail.com；无法识别时返回空串 */
  function maskEmail(email) {
    const s = typeof email === "string" ? email.trim() : "";
    const at = s.lastIndexOf("@");
    if (at < 1 || at === s.length - 1 || s.length > 320 || s.indexOf("@") !== at) return "";
    return s.slice(0, at).slice(0, 2) + "***" + s.slice(at);
  }

  return Object.freeze({ LIMITS, normalizeUserStatus, accountKey, planTier, accountViews, accountTone, maskEmail, avatarUrl });
});
