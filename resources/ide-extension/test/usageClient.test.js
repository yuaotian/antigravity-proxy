// 跨宿主探测只读在线状态，不读取或写入另一端配置。
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { detectIdeActivity } = require("../../desktop-plugin/usage-client.js");

const TOKEN = "ab".repeat(24);
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/** 在临时 home 下写一份数据桥登记文件（updatedAt 越新越优先） */
function writeRegistry(home, { port, pid = process.pid, token = TOKEN, updatedAt = Date.now() }) {
  const dir = path.join(home, ".gemini", "antigravity-proxy", "summary-bridge");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `bridge-${pid}.json`), JSON.stringify({ v: 1, pid, port, token, updatedAt }));
}

/** 启动假数据桥：记录每次请求的方法、路径、令牌头与请求体，响应由 reply 决定 */
function startFake(reply) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      calls.push({ method: req.method, url: req.url, token: req.headers["x-agp-token"], body: raw ? JSON.parse(raw) : null });
      const r = reply(req);
      res.writeHead(r.status, { "content-type": "application/json" });
      res.end(JSON.stringify(r.json));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, calls, port: server.address().port })));
}

/** 关闭假数据桥：先断开 keep-alive 连接，否则 close 会一直等 */
const stopFake = (f) => new Promise((resolve) => {
  if (f.server.closeAllConnections) f.server.closeAllConnections();
  f.server.close(() => resolve());
});

test("IDE 互检只读认证 status：不读取配置、用量或会话，无活跃信号一律未知", async () => {
  const home = tmp("agp-uc-");
  let reply = { status: 200, json: { host: "ide", active: true } };
  const fake = await startFake(() => reply);
  try {
    assert.equal(await detectIdeActivity(home), null);
    writeRegistry(home, { port: fake.port, updatedAt: Date.now() - 180000 });
    assert.equal(await detectIdeActivity(home), null);
    assert.equal(fake.calls.length, 0);
    writeRegistry(home, { port: fake.port });
    assert.equal(await detectIdeActivity(home), true);
    assert.deepEqual(fake.calls[0], { method: "GET", url: "/v1/status", token: TOKEN, body: null });
    reply = { status: 200, json: { host: "desktop", active: true } };
    assert.equal(await detectIdeActivity(home), null);
    reply = { status: 401, json: { host: "ide", active: true } };
    assert.equal(await detectIdeActivity(home), null);
    writeRegistry(home, { port: fake.port, token: "wrong" });
    assert.equal(await detectIdeActivity(home), null);
    assert.equal(fake.calls.length, 3);
  } finally { await stopFake(fake); fs.rmSync(home, { recursive: true, force: true }); }
});
