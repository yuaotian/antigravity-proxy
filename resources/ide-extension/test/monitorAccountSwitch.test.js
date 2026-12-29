"use strict";

// 账号页的切换交互：只验证界面状态与发出的消息，不连接宿主、不读写任何登录资料。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Core = require("../../shared/monitor-core.js");
const AccountCore = require("../../shared/account-core.js");
const { createT } = require("../media/i18n.js");

const A = "aaaaaaaaaaaaaaaa", B = "bbbbbbbbbbbbbbbb", C = "cccccccccccccccc";
const card = (id, current, extra = {}) => ({ id, name: "User " + id[0], email: id[0] + "***@e.com", plan: { id: "g1-pro-tier" }, groups: [], sampledAt: 1, status: current ? "live" : "stale", lastSeenAt: 1, ...extra });

function harness(vault, archive = [card(B, false), card(C, false)]) {
  const window = { AGPAccountCore: AccountCore };
  const document = { documentElement: { lang: "en" }, querySelector: () => null, querySelectorAll: () => [] };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../media/monitor-pages.js"), "utf8"), { window, document, Intl, Date });
  const h = (tag, props, ...kids) => ({ tag, props: props || {}, children: kids.flat(Infinity).filter((c) => c != null && c !== false) });
  const sent = [];
  const state = { page: "ac", monitor: { bindState: "unbound" }, accountArchive: archive, accountVault: vault, accountVaultResult: null,
    hostMeta: { account: { name: "User a", email: "a@e.com", plan: { id: "g1-pro-tier" } }, accounts: [card(A, true, { email: "a@e.com" })], quota: { status: "live", groups: [], sampledAt: 1 } } };
  let tree;
  const api = window.AGPMonitorPages.create({ host: "desktop", h, svgEl: h, Core, t: createT("en"), state, post: (m) => sent.push(m), rerender: () => { tree = api.builders.ac(); } });
  const render = () => { tree = api.builders.ac(); };
  render();
  const nodes = (pred, n = tree) => n && typeof n === "object" ? (pred(n) ? [n] : []).concat(...n.children.map((c) => nodes(pred, c))) : [];
  const find = (key) => nodes((n) => n.props["data-f"] === key)[0];
  const click = (key) => { assert.ok(find(key), "缺少控件 " + key); find(key).props.on.click(); };
  const last = () => JSON.parse(JSON.stringify(sent.at(-1)));
  return { api, state, sent, last, render, find, click, text: () => JSON.stringify(tree) };
}

const vault = (over = {}) => ({ supported: true, reason: "", version: "2.38.0.0", saved: [{ id: A, savedAt: 1 }, { id: B, savedAt: 1 }], currentId: A, busy: false, last: null, backup: null, accounts: [], ...over });

test("#210：身份未知时撤销原确认；核验退出后可切换，重新识别后保护当前账号", () => {
  const p = harness(vault());
  p.click("ac:switch:" + B);
  p.state.accountVault = vault({ identityState: "unknown", currentId: "", canVerify: true });
  p.state.accountMetaFailed = true;
  p.render();
  assert.equal(p.find("ac:confirm:" + B), undefined);
  assert.equal(p.find("ac:remove:" + A), undefined);
  assert.equal(p.find("ac:switch:" + A), undefined);
  assert.match(p.text(), /Verify and save/);
  p.click("ac:saveTop");
  assert.deepEqual(p.last(), { type: "accountVaultAction", action: "save", id: "" });
  p.api.onAccountVault({ action: "save", result: { ok: true, signedOut: true } });
  p.state.accountVault = vault({ identityState: "signedOut", currentId: "" });
  p.render();
  assert.ok(p.find("ac:switch:" + A));
  assert.ok(p.find("ac:switch:" + B));
  assert.equal(p.find("ac:saveTop"), undefined);
  p.click("ac:remove:" + B);
  p.state.accountVault = vault({ identityState: "identified", currentId: B });
  p.render();
  assert.equal(p.find("ac:remove:" + B), undefined);
  assert.equal(p.find("ac:switch:" + B), undefined);
  assert.ok(p.find("ac:remove:" + A));
  p.state.accountVault = vault({ currentId: "" });
  p.render();
  assert.equal(p.find("ac:switch:" + B), undefined, "旧桥空 ID 也不是明确退出");
  assert.equal(p.find("ac:saveTop"), undefined, "未声明可核验时不显示保存动作");
  p.state.accountVault = vault({ identityState: "signedOut", currentId: "", accounts: [{ id: B, name: "Stored" }] });
  p.state.accountArchive = []; p.state.hostMeta = {};
  p.render();
  assert.ok(p.find("ac:switch:" + B), "无额度快照时，已退出用户仍能切换到已保存账号");
});

test("已保存的其他账号可「切换并重启」，需内联二次确认；未保存的账号只给说明、不放禁用按钮", () => {
  const p = harness(vault());
  assert.equal(p.find("ac:switch:" + B).props.disabled, false);
  assert.equal(p.find("ac:switch:" + C), undefined, "未保存登录资料的账号不放点不了的按钮");
  assert.match(p.text(), /Sign-in not saved yet/);
  assert.equal(p.find("ac:switch:" + A), undefined, "当前账号不出现切换按钮");
  p.click("ac:switch:" + B);
  assert.equal(p.sent.some((m) => m.type === "accountVaultAction"), false, "第一次点击只展开确认，不直接切换");
  assert.match(p.text(), /will close and reopen/);
  p.click("ac:confirm:" + B);
  assert.deepEqual(p.last(), { type: "accountVaultAction", action: "switch", id: B });
  assert.equal(p.find("ac:confirm:" + B).props.disabled, true, "等待回执期间不能重复提交");
  assert.match(p.text(), /Switching: the client will close/);
});

test("当前账号未保存时提供「保存当前登录」；移除需要按两次且当前账号不可移除", () => {
  const p = harness(vault({ saved: [{ id: B, savedAt: 1 }] }));
  assert.ok(p.find("ac:saveTop"));
  p.click("ac:save");
  assert.deepEqual(p.last(), { type: "accountVaultAction", action: "save", id: "" });
  p.api.onAccountVault({ action: "save", result: { ok: true } });
  p.state.accountVault = vault();
  p.render();
  assert.equal(p.find("ac:saveTop"), undefined, "已保存后不再显示保存入口");
  assert.equal(p.find("ac:remove:" + A), undefined);
  p.click("ac:remove:" + B);
  assert.equal(p.sent.at(-1).action, "save", "第一次只是武装确认");
  assert.match(p.text(), /Confirm \(deletes the saved sign-in/);
  p.click("ac:remove:" + B);
  assert.deepEqual(p.last(), { type: "accountVaultAction", action: "remove", id: B });
});

test("切换结果：核验一致显示目标名称；不一致或失败给恢复入口；操作失败显示可读原因", () => {
  const p = harness(vault({ last: { kind: "switch", phase: "verified", targetId: B, fromId: A, at: 1 } }));
  assert.match(p.text(), /Switched to User b/);
  p.state.accountVault = vault({ last: { kind: "switch", phase: "mismatch", targetId: B, fromId: A, at: 1 }, backup: { fromId: A, at: 1 } });
  p.render();
  p.click("ac:restore");
  assert.deepEqual(p.last(), { type: "accountVaultAction", action: "restore", id: "" });
  p.state.accountVaultResult = { action: "switch", ok: false, reason: "saveCurrent:identityMismatch" };
  p.render();
  assert.match(p.text(), /does not match the displayed account/);
});

test("不支持时只显示原因、不出现任何切换按钮（IDE 面板 / 未核验版本）", () => {
  const ide = harness({ supported: false, reason: "ideHost", saved: [], currentId: "", busy: false, last: null, backup: null });
  assert.match(ide.text(), /needs the IDE agy backend/, "IDE 没有 agy 后台时说明原因");
  assert.equal(ide.find("ac:switch:" + B), undefined);
  assert.equal(ide.find("ac:saveTop"), undefined);
  const old = harness(vault({ supported: false, reason: "unverifiedVersion", version: "2.39.0.0" }));
  assert.match(old.text(), /client 2\.39\.0\.0 has not been verified/);
  // 首次进入账号页会同时请求档案与切换状态
  const fresh = harness(undefined);
  assert.ok(fresh.sent.some((m) => m.type === "getAccountVault"));
});
