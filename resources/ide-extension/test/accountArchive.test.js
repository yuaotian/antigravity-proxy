// 多账号档案：合并去重、白名单字段、持久化与清空
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { mergeAccounts, sanitizeArchive, createAccountArchive, accountsFromMeta } = require("../../shared/account-archive.js");

const account = (email, name, planId, extra = {}) => ({
  name,
  email,
  plan: { id: planId, name: planId === "g1-ultra" ? "Ultra" : "Pro", tier: planId },
  credits: { prompt: { available: 500, monthly: 50000 }, flow: { available: 100, monthly: 150000 } },
  groups: [{ id: "gemini", five: { frac: 0.4, resetMs: 1000 }, week: { frac: 0.8, resetMs: 2000 } }],
  ...extra,
});

test("多账号档案：两个宿主交替记录后刷新能读到新快照，重建实例不丢数据", () => {
  const tempRoot = path.resolve(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(tempRoot, "agp-acc-refresh-"));
  try {
    const file = path.join(dir, "account-archive.json");
    const ide = createAccountArchive({ file, now: () => 1000 });
    const desktop = createAccountArchive({ file, now: () => 2000 });
    assert.deepEqual(ide.list(), []);
    desktop.record([account("one@example.test", "One", "g1-pro")]);
    assert.equal(ide.list().length, 1);
    ide.record([account("two@example.test", "Two", "g1-ultra")]);
    assert.equal(desktop.list().length, 2);
    assert.equal(createAccountArchive({ file }).list().length, 2);
    fs.writeFileSync(file, "{broken");
    assert.equal(desktop.list().length, 2, "读取失败保留旧快照");
    ide.clear();
    assert.deepEqual(desktop.list(), [], "另一宿主显式清空后及时更新");
  } finally {
    if (path.dirname(path.resolve(dir)) === tempRoot && path.basename(dir).startsWith("agp-acc-refresh-")) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("单账号归档：采用带额度与时间的 accounts，兼容旧桥 account + quota", () => {
  const raw = { name: "One", email: "one@example.test", plan: { id: "g1-pro" } };
  const rich = { ...raw, sampledAt: 1000, groups: account(raw.email, raw.name, "g1-pro").groups };
  const selected = accountsFromMeta({ account: raw, accounts: [rich] });
  assert.equal(selected[0], rich);
  const saved = mergeAccounts([], selected, 3000)[0];
  assert.equal(saved.lastSeenAt, 1000);
  assert.equal(saved.groups[0].week.frac, 0.8);
  assert.deepEqual(accountsFromMeta({ account: raw, quota: { groups: rich.groups, sampledAt: 1000 } }), [rich]);
});

test("多账号档案：按脱敏邮箱去重、新快照覆盖旧快照、只保留白名单字段", () => {
  const merged = mergeAccounts([], [account("A@Example.com", "甲", "g1-pro"), account("b@example.com", "乙", "g1-ultra")], 1000);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map((x) => x.email).sort(), ["A***@Example.com", "b***@example.com"]);
  assert.equal(merged[0].groups[0].id, "gemini");
  assert.deepEqual(merged[0].groups[0].five, { disabled: false, frac: 0.4, resetMs: 1000 });
  // 不落原始邮箱、令牌等字段
  const text = JSON.stringify(merged);
  assert.ok(!text.includes("A@Example.com") && !text.includes("b@example.com"));
  assert.ok(!("credits" in merged[0]));
  // 更新的快照覆盖，更旧的快照被忽略
  const newer = mergeAccounts(merged, [account("a@example.com", "甲改名", "g1-pro", {
    sampledAt: 2000, groups: [{ id: "gemini", five: { frac: 0.1, resetMs: 3000 }, week: { frac: 0.5, resetMs: 4000 } }],
  })], 2500);
  const a = newer.find((x) => x.email.startsWith("a"));
  assert.equal(a.name, "甲改名");
  assert.equal(a.lastSeenAt, 2000);
  assert.equal(a.groups[0].five.frac, 0.1);
  const stale = mergeAccounts(newer, [account("a@example.com", "旧", "g1-pro", { sampledAt: 500 })], 2600);
  assert.equal(stale.find((x) => x.email.startsWith("a")).name, "甲改名");
  // 没有邮箱的账号不参与归档
  assert.equal(mergeAccounts([], [{ name: "无邮箱" }], 1).length, 0);
  // 上限
  const many = Array.from({ length: 25 }, (_, i) => account(`u${i}@e.com`, `U${i}`, "g1-pro"));
  assert.equal(mergeAccounts([], many, 1).length, 20);
});

test("多账号档案：读取时清洗损坏条目；记录、列出与清空会落盘", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agp-acc-arc-"));
  try {
    const file = path.join(dir, "account-archive.json");
    const arc = createAccountArchive({ file, now: () => 5000 });
    assert.deepEqual(arc.list(), []);
    const list = arc.record([account("a@example.com", "甲", "g1-pro")]);
    assert.equal(list.length, 1);
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(onDisk.version, 1);
    // 重新打开：从磁盘读到同一账号
    assert.equal(createAccountArchive({ file }).list().length, 1);
    arc.clear();
    assert.deepEqual(arc.list(), []);
    assert.deepEqual(createAccountArchive({ file }).list(), []);
    // 损坏文件按空档案处理，不抛错
    fs.writeFileSync(file, "{not json");
    assert.deepEqual(createAccountArchive({ file }).list(), []);
    // 白名单清洗：非法 id、超长字段、非对象分组一律丢弃或截断
    const clean = sanitizeArchive({ accounts: [
      { id: "bad", name: "x" },
      { id: "0123456789abcdef", name: "n".repeat(200), email: "e".repeat(300), plan: { id: 1 }, lastSeenAt: "x", groups: [null, { id: "g", five: { frac: "a" } }] },
    ] });
    assert.equal(clean.accounts.length, 1);
    assert.equal(clean.accounts[0].name.length, 80);
    assert.equal(clean.accounts[0].email.length, 160);
    assert.equal(clean.accounts[0].lastSeenAt, 0);
    assert.deepEqual(clean.accounts[0].groups, [{ id: "g", five: { disabled: false, frac: null, resetMs: null }, week: { disabled: false, frac: null, resetMs: null } }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
