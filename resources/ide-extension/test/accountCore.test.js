// 账号白名单归一化的离线回归：只用合成响应，不联网、不读取真实账号。
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Account = require("../../shared/account-core.js");

test("套餐徽标：身份字段区分 Pro / Ultra，升级提示不改变套餐，缺值保持未知", () => {
  assert.equal(Account.planTier({ id: "g1-pro-tier", upgradeText: "Upgrade to Ultra" }), "pro");
  assert.equal(Account.planTier({ tier: "TEAMS_TIER_ULTRA" }), "ultra");
  assert.equal(Account.planTier({ name: "Google AI Pro" }), "pro");
  assert.equal(Account.planTier({ id: "free-tier" }), "free");
  assert.equal(Account.planTier({ name: "Prompt credits" }), "unknown");
  assert.equal(Account.planTier(null), "unknown");
});

test("账号展示：按稳定 ID 合并档案与实时，保留旧额度时标为快照", () => {
  const old = { id: "0123456789abcdef", name: "旧名", email: "on***@example.test", lastSeenAt: 100, groups: [{ id: "gemini", week: { frac: 0 } }] };
  const current = { id: old.id, name: "新名", email: "one@example.test", sampledAt: 200, groups: [], status: "unavailable" };
  const view = Account.accountViews({ account: current, accounts: [current] }, [old]);
  assert.equal(view.length, 1);
  assert.equal(view[0].current, true);
  assert.equal(view[0].status, "stale");
  assert.equal(view[0].groups[0].week.frac, 0);
  assert.equal(view[0].sampledAt, 100);
  const fresh = Account.accountViews({ account: current, accounts: [{ ...current, groups: [{ id: "gemini", week: { frac: 1 } }], status: "live" }] }, [old]);
  assert.equal(fresh[0].status, "live");
  assert.equal(fresh[0].sampledAt, 200);
});

/** 宿主实测响应形状（字段取自 GetUserStatus 的 userStatus；到期日期字段不存在） */
function sample() {
  return {
    responseContext: { notAContent: true },
    userStatus: {
      name: "测试用户",
      email: "Tester@Gmail.com",
      password: "omit-me",
      profilePictureUrl: "https://lh3.googleusercontent.com/a/demo",
      planStatus: {
        planInfo: { planName: "Pro", teamsTier: "TEAMS_TIER_PRO", monthlyPromptCredits: 50000, monthlyFlowCredits: 150000, canBuyMoreCredits: true },
        availablePromptCredits: 500,
        availableFlowCredits: 100,
      },
      userTier: {
        id: "g1-pro-tier", name: "Google AI Pro", description: "Pro 订阅",
        upgradeSubscriptionUri: "https://antigravity.google/upgrade",
        upgradeSubscriptionText: "升级到 Ultra", upgradeButtonText: "升级", canBuyMoreCredits: true,
      },
      cascadeModelConfigData: { clientModelConfigs: [{ quotaInfo: { remainingFraction: 0.7 } }] },
    },
  };
}

test("白名单：只保留约定字段，未知字段（密码、模型配置等）一律不透传", () => {
  const r = Account.normalizeUserStatus(sample());
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.account).sort(), ["avatarUrl", "credits", "email", "initial", "name", "plan", "profile"]);
  assert.equal(r.account.avatarUrl, "https://lh3.googleusercontent.com/a/demo", "头像地址进入白名单，只供后台下载缓存");
  assert.deepEqual(Object.keys(r.account.plan).sort(), ["id", "name", "tier", "upgradeText", "upgradeUrl"]);
  assert.deepEqual(r.account.credits, {
    prompt: { monthly: 50000, available: 500 },
    flow: { monthly: 150000, available: 100 },
  });
  assert.equal(r.account.name, "测试用户");
  assert.equal(r.account.email, "Tester@Gmail.com");
  assert.equal(r.account.initial, "测");
  assert.equal(r.account.plan.id, "g1-pro-tier");
  assert.equal(r.account.plan.name, "Pro");
  assert.equal(r.account.plan.tier, "TEAMS_TIER_PRO");
  assert.equal(r.account.plan.upgradeText, "升级到 Ultra");
  assert.equal(r.account.plan.upgradeUrl, "https://antigravity.google/upgrade");
  assert.equal(r.account.profile, true);
  // 头像地址是唯一允许保留的外部地址（谷歌 CDN 白名单，只供后台下载缓存）；其余字段仍一律不透传
  const text = JSON.stringify({ ...r.account, avatarUrl: "" });
  assert.doesNotMatch(text, /omit-me|password|lh3\.googleusercontent|remainingFraction|responseContext/);
});

test("限长：名称 80、邮箱 160、套餐 40、升级文案 200、链接 300；链接只接受 https", () => {
  const r = Account.normalizeUserStatus({ userStatus: {
    name: "姓".repeat(120), email: "a".repeat(200) + "@x.com",
    planStatus: { planInfo: { planName: "P".repeat(60) } },
    userTier: { id: "t".repeat(60), upgradeSubscriptionText: "u".repeat(300) },
  } });
  assert.equal(r.ok, true);
  assert.equal(r.account.name.length, 80);
  assert.equal(r.account.email.length, 160);
  assert.equal(r.account.plan.name.length, 40);
  assert.equal(r.account.plan.upgradeText.length, 200);
  assert.equal(r.account.plan.id.length, 40);
  for (const uri of ["javascript:alert(1)", "data:text/html,x", "http://insecure.example", "//protocol-relative"]) {
    assert.equal(Account.normalizeUserStatus({ userStatus: { name: "n", userTier: { upgradeSubscriptionUri: uri } } }).account.plan.upgradeUrl, "");
  }
  assert.equal(Account.normalizeUserStatus({ userStatus: { name: "n", userTier: { upgradeSubscriptionUri: "https://ok.example/" + "x".repeat(400) } } }).account.plan.upgradeUrl.length, 300);
});

test("数字：非负整数，缺失为 null；接受 protobuf 十进制字符串，负数与非法值丢弃", () => {
  const read = (status) => Account.normalizeUserStatus({ userStatus: { name: "n", planStatus: status } }).account.credits;
  assert.deepEqual(read({ availablePromptCredits: "500" }), { prompt: { monthly: null, available: 500 }, flow: { monthly: null, available: null } });
  assert.deepEqual(read({ availablePromptCredits: -5, planInfo: { monthlyPromptCredits: -1 } }), { prompt: { monthly: null, available: null }, flow: { monthly: null, available: null } });
  assert.deepEqual(read({ availablePromptCredits: 12.9 }), { prompt: { monthly: null, available: 12 }, flow: { monthly: null, available: null } });
  assert.equal(read({ availablePromptCredits: 1e15 }).prompt.available, 1e9);
  assert.equal(read({ availablePromptCredits: "1e5" }).prompt.available, null);
  assert.equal(read({ availablePromptCredits: NaN }).prompt.available, null);
  // 0 是实测值，必须原样保留而不是被当成缺失
  assert.equal(read({ availablePromptCredits: 0 }).prompt.available, 0);
});

test("缺失字段与非对象：不编造，返回明确原因", () => {
  for (const bad of [null, undefined, 0, "", "x", [], [{}], true]) {
    const r = Account.normalizeUserStatus(bad);
    assert.deepEqual(r, { ok: false, reason: "shape" });
  }
  for (const empty of [{}, { userStatus: {} }, { userStatus: { name: "  ", email: "" } }, { userStatus: { name: null } }]) {
    assert.deepEqual(Account.normalizeUserStatus(empty), { ok: false, reason: "empty" });
  }
  // 只有邮箱也算取到账号
  const onlyMail = Account.normalizeUserStatus({ userStatus: { email: "a@b.co" } });
  assert.equal(onlyMail.ok, true);
  assert.equal(onlyMail.account.initial, "A");
  // 只有额度也算取到账号
  assert.equal(Account.normalizeUserStatus({ userStatus: { planStatus: { availablePromptCredits: 0 } } }).ok, true);
});

test("恶意字段：__proto__ 不污染原型链，也不进入结果", () => {
  const injected = JSON.parse('{"userStatus":{"__proto__":{"name":"evil","email":"evil@x.com"},"name":"ok"}}');
  const r = Account.normalizeUserStatus(injected);
  assert.equal(r.account.name, "ok");
  assert.equal(r.account.email, "");
  assert.equal({}.name, undefined);
  assert.equal(Object.prototype.name, undefined);
  // 字面量写法会把原型设成对象，同样读不到
  const literal = { userStatus: { __proto__: { name: "proto", email: "proto@x.com" } } };
  assert.deepEqual(Account.normalizeUserStatus(literal), { ok: false, reason: "empty" });
  // 已归一化形态再校验时也必须丢掉多余字段
  const again = Account.normalizeUserStatus({ userStatus: { ...r.account, extra: "omit", plan: { ...r.account.plan, secret: 1 } } });
  assert.equal(again.account.extra, undefined);
  assert.equal(again.account.plan.secret, undefined);
});

test("已归一化形态可以重复校验（桥收到页面观测后再次裁剪）", () => {
  const first = Account.normalizeUserStatus(sample()).account;
  const second = Account.normalizeUserStatus({ userStatus: first });
  assert.equal(second.ok, true);
  assert.deepEqual(second.account, first);
  // 直接传账号对象（不带 userStatus 包装）同样成立
  assert.deepEqual(Account.normalizeUserStatus(first).account, first);
});

test("档位：月额度按 20% / 50% 分档；缺月额度或余额未知时为 null", () => {
  const tone = (monthly, available) => Account.accountTone({ credits: { prompt: { monthly, available } } });
  assert.equal(tone(100, 0), "crit");
  assert.equal(tone(100, 19), "crit");
  assert.equal(tone(100, 20), "low");
  assert.equal(tone(100, 49), "low");
  assert.equal(tone(100, 50), "ok");
  assert.equal(tone(100, 100), "ok");
  assert.equal(tone(100, 500), "ok");
  assert.equal(tone(0, 0), null);
  assert.equal(tone(null, 10), null);
  assert.equal(tone(undefined, undefined), null);
  assert.equal(tone(100, null), null);
  assert.equal(Account.accountTone(null), null);
  assert.equal(Account.accountTone({}), null);
  // 50000 额度下 500 剩余 = 1% → 告急（宿主实测示例）
  assert.equal(Account.accountTone(Account.normalizeUserStatus(sample()).account), "crit");
});

test("分组键与邮箱脱敏", () => {
  assert.equal(Account.accountKey({ email: "AbC@Gmail.com" }), "abc@gmail.com");
  assert.equal(Account.accountKey({ email: "  x@y.z " }), "x@y.z");
  assert.equal(Account.accountKey({}), "");
  assert.equal(Account.accountKey(null), "");
  assert.equal(Account.accountKey({ email: 42 }), "");
  assert.equal(Account.maskEmail("abc@gmail.com"), "ab***@gmail.com");
  assert.equal(Account.maskEmail("a@b.co"), "a***@b.co");
  assert.equal(Account.maskEmail(" Abc@Gmail.com "), "Ab***@Gmail.com");
  assert.equal(Account.maskEmail(""), "");
  assert.equal(Account.maskEmail("no-at-sign"), "");
  assert.equal(Account.maskEmail("a@b@c"), "");
  assert.equal(Account.maskEmail("@x.com"), "");
  assert.equal(Account.maskEmail(null), "");
});
