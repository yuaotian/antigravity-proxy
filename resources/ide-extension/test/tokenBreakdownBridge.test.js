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
    // 非法会话 ID 一律 400（IDE 桥同样校验）
    assert.equal(await status(bridges[2], "/v1/token-breakdown?id=../../etc"), 400);
  } finally {
    for (const b of bridges) b.dispose();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
});
