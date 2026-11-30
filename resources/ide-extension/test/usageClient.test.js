// 桌面端数据桥客户端单测：令牌只放请求头、字段清单转换、键白名单，以及找不到或连不上数据桥时的如实回报
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { createUsageClient, listBridges } = require("../../desktop-plugin/usage-client.js");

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

test("数据桥客户端：令牌只放请求头；字段清单转成已勾选 id；只转发白名单键", async () => {
  const home = tmp("agp-uc-");
  const fake = await startFake((req) => (req.url === "/v1/usage" ? { status: 200, json: { usage: { available: true, marker: 1 } } } : { status: 200, json: { config: {} } }));
  writeRegistry(home, { port: fake.port });
  try {
    const client = createUsageClient({ home });
    assert.equal((await client.getUsage()).marker, 1);
    const r = await client.saveConfig({ style: "b", enabled: true, titleFields: [{ id: "io", on: true }, { id: "ctx", on: false }, "tps", null], prices: { a: { input: 1, cacheRead: 0, output: 0 } }, evil: "x" });
    assert.deepEqual(r, { ok: true });
    const post = fake.calls.find((c) => c.method === "POST");
    assert.equal(post.url, "/v1/config");
    assert.deepEqual(post.body, { enabled: true, style: "b", titleFields: ["io", "tps"], prices: { a: { input: 1, cacheRead: 0, output: 0 } } });
    assert.equal(fake.calls.every((c) => c.token === TOKEN), true);
  } finally {
    await stopFake(fake);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("数据桥客户端：登记缺失、进程已退出、令牌格式不对或端口没有服务时，如实返回不可用", async () => {
  const home = tmp("agp-uc-none-");
  try {
    const client = createUsageClient({ home });
    assert.deepEqual(await client.getUsage(), { available: false });
    assert.deepEqual(await client.saveConfig({ style: "b" }), { ok: false, reason: "noBridge" });
    // 进程已不存在 / 令牌不是十六进制：都不当作可用数据桥
    writeRegistry(home, { port: 4321, pid: 99999999 });
    writeRegistry(home, { port: 4321, token: "not-hex!" });
    assert.deepEqual(listBridges(home), []);
    // 登记有效但端口上已没有服务：getUsage 回 available=false，saveConfig 回 network
    const gone = await startFake(() => ({ status: 200, json: {} }));
    const port = gone.port;
    await stopFake(gone);
    writeRegistry(home, { port });
    const c2 = createUsageClient({ home });
    assert.deepEqual(await c2.getUsage(), { available: false });
    assert.deepEqual(await c2.saveConfig({ style: "b" }), { ok: false, reason: "network" });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("数据桥客户端：数据桥拒绝时回报 http 状态码，不当作成功", async () => {
  const home = tmp("agp-uc-401-");
  const fake = await startFake(() => ({ status: 401, json: { error: "token" } }));
  writeRegistry(home, { port: fake.port });
  try {
    const client = createUsageClient({ home });
    assert.deepEqual(await client.getUsage(), { available: false });
    assert.deepEqual(await client.saveConfig({ style: "b" }), { ok: false, reason: "http_401" });
  } finally {
    await stopFake(fake);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("数据桥客户端：最新登记的数据桥连不上时，改用下一个存活的数据桥", async () => {
  const home = tmp("agp-uc-next-");
  const dead = await startFake(() => ({ status: 200, json: {} }));
  const deadPort = dead.port;
  await stopFake(dead);
  const good = await startFake(() => ({ status: 200, json: { usage: { available: true, marker: 9 } } }));
  // 父进程一定存活，借它的 pid 登记第二个数据桥；失效的那个登记时间更新，会先被尝试
  writeRegistry(home, { port: deadPort, updatedAt: Date.now() + 1000 });
  writeRegistry(home, { port: good.port, pid: process.ppid, updatedAt: Date.now() });
  try {
    assert.deepEqual(listBridges(home).map((b) => b.port), [deadPort, good.port]);
    assert.equal((await createUsageClient({ home }).getUsage()).marker, 9);
  } finally {
    await stopFake(good);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
