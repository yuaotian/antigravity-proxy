// 只用本机回环的临时桥和内存替身验证 /v1/token-breakdown 的宿主分流，不碰任何真实会话库。
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Core = require("../../shared/summary-core.js");
const { SummaryBridge } = require("../lib/summaryBridge");

const status = (b, p) => new Promise((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port: b.port, path: p, headers: { host: `127.0.0.1:${b.port}`, "x-agp-token": b.token } }, (res) => {
    res.resume();
    res.on("end", () => resolve(res.statusCode));
  });
  req.on("error", reject);
  req.end();
});

test("Token 统计路由：桌面桥固定读 desktop 根并按 clientMcpDetail 决定是否读正文；IDE 桥不传范围且恒不读正文", async () => {
  const seen = [];
  const dirs = [];
  const make = (host, cfg) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agp-bridge-tkide-"));
    dirs.push(dir);
    return new SummaryBridge({
      host,
      data: {
        session: () => ({}), today: () => ({}), periods: () => ({}),
        tokenBreakdown: (_id, scope, opts) => { seen.push([host, scope, opts && opts.readBodies]); return { total: 1, categories: { system: 1 }, sampledAt: 1 }; },
      },
      getConfig: () => Core.sanitizeConfig(cfg),
      updateConfig: async () => {},
      onAction: () => ({ handled: true }),
      scripts: [],
      log: () => {},
      registryDir: dir,
    });
  };
  const bridges = [make("desktop", {}), make("desktop", { clientMcpDetail: false }), make("ide", {})];
  for (const b of bridges) await b.start();
  try {
    for (const b of bridges) assert.equal(await status(b, "/v1/token-breakdown?id=0a1b2c3d-1111"), 200);
    assert.deepEqual(seen, [["desktop", "desktop", true], ["desktop", "desktop", false], ["ide", undefined, false]]);
    seen.length = 0;
    for (const b of bridges) assert.equal(await status(b, "/v1/token-breakdown?id=0a1b2c3d-1111&metadataOnly=1"), 200);
    assert.deepEqual(seen, [["desktop", "desktop", false], ["desktop", "desktop", false], ["ide", undefined, false]]);
    // 非法会话 ID 一律 400（IDE 桥同样校验）
    assert.equal(await status(bridges[2], "/v1/token-breakdown?id=../../etc"), 400);
  } finally {
    for (const b of bridges) b.dispose();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("吐字速度明细路由 /v1/turns：两端都提供，桌面桥固定读 desktop 根、IDE 桥不传范围；旧数据层没有方法时 404；非法 ID 400", async () => {
  const seen = [];
  const dirs = [];
  const make = (host, withTurns) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agp-bridge-turns-"));
    dirs.push(dir);
    const data = { session: () => ({}), today: () => ({}), periods: () => ({}) };
    if (withTurns) data.speedTurns = (id, scope) => { seen.push([host, id, scope]); return { id, total: 1, truncated: false, rows: [{ n: 1, tps: 50 }] }; };
    return new SummaryBridge({ host, data, getConfig: () => Core.sanitizeConfig({}), updateConfig: async () => {}, onAction: () => ({ handled: true }), scripts: [], log: () => {}, registryDir: dir });
  };
  const bridges = [make("desktop", true), make("ide", true), make("ide", false)];
  for (const b of bridges) await b.start();
  try {
    assert.equal(await status(bridges[0], "/v1/turns?id=0a1b2c3d-1111"), 200);
    assert.equal(await status(bridges[1], "/v1/turns?id=0a1b2c3d-1111"), 200);
    assert.deepEqual(seen, [["desktop", "0a1b2c3d-1111", "desktop"], ["ide", "0a1b2c3d-1111", undefined]]);
    assert.equal(await status(bridges[2], "/v1/turns?id=0a1b2c3d-1111"), 404);
    assert.equal(await status(bridges[1], "/v1/turns?id=../../etc"), 400);
  } finally {
    for (const b of bridges) b.dispose();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});
