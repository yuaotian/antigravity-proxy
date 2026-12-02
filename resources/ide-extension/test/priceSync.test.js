// @ts-check
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const PriceSync = require("../../shared/price-sync.js");

const H = 3600000;
// 每个用例一个独立临时目录；缓存文件放在尚不存在的子目录里，顺便验证写缓存会自动建目录
const makeFile = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agp-price-sync-"));
  return { root, file: path.join(root, "sub", "prices.json") };
};
const clean = (root) => fs.rmSync(root, { recursive: true, force: true });
// 合成目录：只用虚构型号，不依赖真实价目
const catalog = () => {
  const c = {
    google: { models: { "gemini-x-1": { cost: { input: 3, output: 15, cache_read: 0.15, input_audio: 3 } }, "gemini-nocache": { cost: { input: 1, output: 2 } }, "gemini-noout": { cost: { input: 1 } } } },
    anthropic: { models: { "acme-model-5-5": { cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 } }, "bad-neg": { cost: { input: -1, output: 1 } } } },
    ofox: { models: { "reseller-only": { cost: { input: 9, output: 9, cache_read: 9 } }, "gemini-x-1": { cost: { input: 99, output: 99, cache_read: 99 } } } },
  };
  // 以自有属性写入 __proto__：对象字面量写法只会改原型，起不到测试作用
  Object.defineProperty(c.google.models, "__proto__", { value: { cost: { input: 1, output: 1 } }, enumerable: true, configurable: true });
  return c;
};

test("价目同步：只采用官方 google / anthropic 条目，转售商与残缺条目不采用", () => {
  const out = PriceSync.extractPrices(catalog());
  assert.deepEqual(out["gemini-x-1"], { input: 3, cacheRead: 0.15, output: 15 });
  assert.deepEqual(out["gemini-nocache"], { input: 1, cacheRead: 0, output: 2 });
  assert.equal(out["gemini-noout"], undefined);
  assert.equal(out["bad-neg"], undefined);
  assert.equal(out["reseller-only"], undefined);
  assert.equal(Object.hasOwn(out, "__proto__"), false);
  // 同名条目以官方为准，转售商的 99 不得覆盖
  assert.equal(out["gemini-x-1"].input, 3);
  // 5-5 同时登记 5.5 写法，价目匹配才能命中宿主界面上的名称
  assert.deepEqual(out["acme-model-5-5"], { input: 4, cacheRead: 0.2, output: 20 });
  assert.deepEqual(out["acme-model-5.5"], out["acme-model-5-5"]);
  assert.deepEqual(PriceSync.extractPrices(null), {});
  assert.deepEqual(PriceSync.extractPrices({ google: { models: "x" } }), {});
});

test("价目同步：到期判定（无缓存必同步；24 小时到期；失败后 1 小时内不重试；时钟回拨视为到期）", () => {
  const now = 100 * 24 * H;
  const c = (fetchedAt, triedAt) => ({ fetchedAt, triedAt, prices: {} });
  assert.equal(PriceSync.isDue(null, now), true);
  assert.equal(PriceSync.isDue(c(now - 2 * H, now - 2 * H), now), false);
  assert.equal(PriceSync.isDue(c(now - 25 * H, now - 25 * H), now), true);
  assert.equal(PriceSync.isDue(c(now - 25 * H, now - 10 * 60000), now), false);
  assert.equal(PriceSync.isDue(c(now - 25 * H, now - 2 * H), now), true);
  assert.equal(PriceSync.isDue(c(now + H, now - 2 * H), now), true);
});

test("价目同步：到期才联网，成功写精简缓存，失败保留旧价目并记录尝试时间", async () => {
  const { root, file } = makeFile();
  try {
    let calls = 0;
    let seen = null;
    const ok = async (url, opts) => { calls++; seen = { url, opts }; return { status: 200, body: Buffer.from(JSON.stringify(catalog())) }; };
    const bad = async () => { calls++; throw new Error("net"); };
    let t = 1000000;
    const first = await PriceSync.syncIfDue({ file, fetcher: ok, now: () => t, proxy: { host: "127.0.0.1", port: 1 } });
    assert.equal(first.status, "updated");
    assert.equal(calls, 1);
    assert.equal(seen.url, PriceSync.CATALOG_URL);
    assert.deepEqual(seen.opts.proxy, { host: "127.0.0.1", port: 1 });
    // 目录全文数 MB，默认的 4MB 响应上限不够，必须调高
    assert.ok(seen.opts.maxBytes >= 8 * 1024 * 1024);
    assert.deepEqual(PriceSync.loadPrices(file)["gemini-x-1"], { input: 3, cacheRead: 0.15, output: 15 });
    // 缓存只存精简后的官方价目，不含转售商和整份目录
    assert.ok(!fs.readFileSync(file, "utf8").includes("reseller-only"));
    // 未到期不联网
    t += H;
    assert.equal((await PriceSync.syncIfDue({ file, fetcher: ok, now: () => t })).status, "fresh");
    assert.equal(calls, 1);
    // 到期但联网失败：保留旧价目
    t += 24 * H;
    const failed = await PriceSync.syncIfDue({ file, fetcher: bad, now: () => t });
    assert.equal(failed.status, "failed");
    assert.deepEqual(failed.prices["gemini-x-1"], { input: 3, cacheRead: 0.15, output: 15 });
    assert.equal(calls, 2);
    // 失败后 1 小时内不重试
    assert.equal((await PriceSync.syncIfDue({ file, fetcher: bad, now: () => t + 60000 })).status, "fresh");
    assert.equal(calls, 2);
    // force 无视到期与重试间隔
    const forced = await PriceSync.syncIfDue({ file, fetcher: ok, now: () => t + 120000, force: true });
    assert.equal(forced.status, "updated");
    assert.equal(calls, 3);
  } finally { clean(root); }
});

test("价目同步：非 200 与空目录视为失败；缓存损坏或被篡改时只保留合法条目", async () => {
  const { root, file } = makeFile();
  try {
    const t = 1700000000000;
    const r1 = await PriceSync.syncIfDue({ file, fetcher: async () => ({ status: 500, body: Buffer.alloc(0) }), now: () => t });
    assert.deepEqual(r1, { status: "failed", prices: {} });
    const r2 = await PriceSync.syncIfDue({ file, fetcher: async () => ({ status: 200, body: Buffer.from("{}") }), now: () => t + 2 * H });
    assert.equal(r2.status, "failed");
    assert.deepEqual(PriceSync.loadPrices(file), {});
    fs.writeFileSync(file, "{坏");
    assert.deepEqual(PriceSync.loadPrices(file), {});
    const good = { input: 1, cacheRead: 0, output: 2 };
    fs.writeFileSync(file, JSON.stringify({ v: 1, fetchedAt: 1, prices: { ok: good, "bad key": good, neg: { input: -1, cacheRead: 0, output: 2 }, str: { input: "1", cacheRead: 0, output: 2 } } }));
    assert.deepEqual(PriceSync.loadPrices(file), { ok: good });
    assert.deepEqual(PriceSync.loadPrices(path.join(root, "missing.json")), {});
  } finally { clean(root); }
});
