// 联网自检与修复（netDoctor.js）与数据桥 /v1/net-* 接口。
// 全部在临时目录里进行：网络探测、本机扫描、重启与 DLL 恢复都注入替身，不连任何端口、不启动或关闭进程。
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { createNetDoctor, CACHE_MS, PLAN_TTL_MS } = require("../lib/netDoctor");
const { ConfigStore } = require("../lib/configStore");
const { SummaryBridge } = require("../lib/summaryBridge");

/**
 * 替身探测：按「协议 → 结果」表返回；tcpOnly 单独控制端口是否可连。
 * @param {{ tcp?: boolean, socks5?: any, http?: any, byPort?: Record<number, any> }} plan
 */
function fakeProbe(plan) {
  const calls = [];
  const fn = async (proxy, opts = {}) => {
    calls.push({ ...proxy, tcpOnly: Boolean(opts.tcpOnly) });
    if (opts.tcpOnly) return plan.tcp === false ? { ok: false, stage: "tcp", latencyMs: 3, message: "ECONNREFUSED" } : { ok: true, stage: "tcp", latencyMs: 2, message: "tcp ok" };
    const byPort = plan.byPort && plan.byPort[proxy.port];
    const r = byPort || plan[proxy.type] || { ok: true, stage: "tunnel" };
    return { latencyMs: 40, message: r.ok ? "tunnel ok" : "failed", ...r };
  };
  fn.calls = calls;
  return fn;
}

function fixture(t, { config = "default", dll = true, probe = {}, scan, dllLoaded, readStatus, repairDll, restart } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agp-net-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "install");
  const storage = path.join(root, "storage");
  fs.mkdirSync(dir, { recursive: true });
  if (dll) fs.writeFileSync(path.join(dir, "version.dll"), "MZ");
  const file = path.join(dir, "config.json");
  if (config === "default") {
    fs.writeFileSync(file, JSON.stringify({
      proxy: { host: "127.0.0.1", port: 7890, type: "socks5", username: "u", password: "p" },
      fake_ip: { enabled: true, cidr: "198.18.0.0/15" },
      proxy_rules: { allowed_ports: [80, 443, 8443] },
      custom_key: "保留",
    }, null, 2));
  } else if (config !== null) {
    fs.writeFileSync(file, config);
  }
  const p = fakeProbe(probe);
  let clock = 1_000_000;
  const store = new ConfigStore(file, storage);
  const doctor = createNetDoctor({
    target: "client",
    getDir: () => dir,
    getStore: () => store,
    probe: p,
    scan: scan || (async () => ({ candidates: [], scanned: 0 })),
    readStatus: readStatus || (() => null),
    dllLoaded,
    repairDll,
    restart,
    now: () => clock,
  });
  return { dir, file, storage, probe: p, doctor, tick: (ms) => { clock += ms; } };
}

test("正常链路：四步全部通过，issue 为空；结果按 60 秒缓存，多次轮询只探测一次", async (t) => {
  const f = fixture(t, { readStatus: () => ({ success: true, time: 1 }) });
  const h = await f.doctor.health({ lang: "zh" });
  assert.equal(h.ok, true);
  assert.equal(h.issue, "");
  assert.deepEqual(h.steps.map((s) => [s.key, s.status, s.code]), [["dll", "ok", "loaded"], ["config", "ok", "configOk"], ["port", "ok", "portOk"], ["protocol", "ok", "tunnelOk"]]);
  assert.deepEqual(h.proxy, { host: "127.0.0.1", port: 7890, type: "socks5" });
  // 完整握手带上用户账密
  assert.equal(f.probe.calls[1].username, "u");
  const n = f.probe.calls.length;
  await f.doctor.health({});
  await f.doctor.health({ fresh: true }); // 10 秒内的 fresh 仍用缓存
  assert.equal(f.probe.calls.length, n);
  f.tick(CACHE_MS + 1);
  await f.doctor.health({});
  assert.equal(f.probe.calls.length, n * 2);
});

test("协议配错（配置 socks5、端口实际是 http）：识别为 protocolMismatch；方案只改协议，凭方案 ID 写回且只能用一次", async (t) => {
  const f = fixture(t, { probe: { socks5: { ok: false, stage: "handshake" }, http: { ok: true, stage: "tunnel" } } });
  const h = await f.doctor.health({});
  assert.equal(h.ok, false);
  assert.equal(h.issue, "protocolMismatch");
  assert.equal(h.altType, "http");
  assert.equal(h.fixable, true);
  const step = h.steps.find((s) => s.key === "protocol");
  assert.deepEqual(step.params, { type: "socks5", alt: "http" });

  const plan = await f.doctor.plan({});
  assert.equal(plan.proposal.kind, "proxy");
  assert.equal(plan.proposal.reason, "protocol");
  assert.deepEqual(plan.proposal.proxy, { host: "127.0.0.1", port: 7890, type: "http" });
  assert.match(plan.id, /^[0-9a-f]{24}$/);

  // 伪造 ID 被拒绝，文件不变
  const before = fs.readFileSync(f.file, "utf8");
  assert.deepEqual(await f.doctor.apply("deadbeef"), { ok: false, reason: "expired" });
  assert.equal(fs.readFileSync(f.file, "utf8"), before);

  const r = await f.doctor.apply(plan.id);
  assert.equal(r.ok, true);
  assert.equal(r.restart, true);
  assert.ok(r.backupPath && fs.existsSync(r.backupPath));
  const saved = JSON.parse(fs.readFileSync(f.file, "utf8"));
  // 只改协议：同一端点保留账密，其余配置原样保留
  assert.deepEqual(saved.proxy, { host: "127.0.0.1", port: 7890, type: "http", username: "u", password: "p" });
  assert.equal(saved.custom_key, "保留");
  assert.deepEqual(saved.proxy_rules.allowed_ports, [80, 443, 8443]);
  assert.equal((await f.doctor.health({})).pendingRestart, true);
  // 同一个方案不能重复执行
  assert.equal((await f.doctor.apply(plan.id)).reason, "expired");
});

test("端口不通：扫描本机代理取第一个与当前不同的可用端点；换端点时清空旧账密", async (t) => {
  const seen = [];
  const f = fixture(t, {
    probe: { tcp: false },
    scan: async (o) => { seen.push(o); return { scanned: 3, candidates: [{ host: "127.0.0.1", port: 7897, type: "http", sources: ["port"], latencyMs: 12, message: "" }] }; },
  });
  const h = await f.doctor.health({});
  assert.equal(h.issue, "portClosed");
  // 没有加载记录时 DLL 一步为「注意」，不算异常
  assert.deepEqual(h.steps.map((s) => s.status), ["warn", "ok", "fail", "skip"]);
  const plan = await f.doctor.plan({});
  // 扫描只带当前端点地址，不把账密交给扫描模块
  assert.deepEqual(seen[0].current, { host: "127.0.0.1", port: 7890 });
  assert.equal(plan.proposal.reason, "scan");
  assert.equal(plan.candidates.length, 1);
  const r = await f.doctor.apply(plan.id);
  assert.equal(r.ok, true);
  const saved = JSON.parse(fs.readFileSync(f.file, "utf8"));
  assert.deepEqual(saved.proxy, { host: "127.0.0.1", port: 7897, type: "http", username: "", password: "" });
});

test("扫描结果只有当前失败的端点时没有方案；方案过期后不能执行", async (t) => {
  const f = fixture(t, {
    probe: { socks5: { ok: false, stage: "tunnel" } },
    scan: async () => ({ scanned: 1, candidates: [{ host: "127.0.0.1", port: 7890, type: "socks5", sources: ["current"], latencyMs: 9, message: "" }] }),
  });
  const h = await f.doctor.health({});
  assert.equal(h.issue, "tunnel");
  const plan = await f.doctor.plan({});
  assert.equal(plan.proposal, null);
  assert.equal(plan.id, "");

  const g = fixture(t, {
    probe: { tcp: false },
    scan: async () => ({ scanned: 1, candidates: [{ host: "127.0.0.1", port: 10808, type: "socks5", sources: ["port"], latencyMs: 9, message: "" }] }),
  });
  const p2 = await g.doctor.plan({});
  g.tick(PLAN_TTL_MS + 1);
  assert.equal((await g.doctor.apply(p2.id)).reason, "expired");
});

test("配置缺失：扫描到代理后按默认模板生成 config.json；配置损坏：不提供自动方案，也绝不覆盖", async (t) => {
  const f = fixture(t, {
    config: null,
    scan: async () => ({ scanned: 2, candidates: [{ host: "127.0.0.1", port: 7891, type: "socks5", sources: ["port"], latencyMs: 5, message: "" }] }),
  });
  const h = await f.doctor.health({});
  assert.equal(h.issue, "configMissing");
  assert.equal(h.proxy, null);
  const plan = await f.doctor.plan({});
  const r = await f.doctor.apply(plan.id);
  assert.equal(r.ok, true);
  const saved = JSON.parse(fs.readFileSync(f.file, "utf8"));
  assert.equal(saved.proxy.port, 7891);
  assert.equal(saved.proxy.type, "socks5");
  assert.ok(saved.fake_ip && saved.timeout, "按默认模板生成完整配置");

  const g = fixture(t, { config: "{ not json" });
  const hg = await g.doctor.health({});
  assert.equal(hg.issue, "configInvalid");
  assert.equal(hg.fixable, false);
  assert.ok(hg.steps[1].message);
  assert.equal((await g.doctor.plan({})).proposal, null);
  assert.equal(fs.readFileSync(g.file, "utf8"), "{ not json");
});

test("proxy.port 为 0 视为用户关闭了代理：判定正常，不探测端口", async (t) => {
  const f = fixture(t, { config: JSON.stringify({ proxy: { host: "127.0.0.1", port: 0, type: "socks5" } }) });
  const h = await f.doctor.health({});
  assert.equal(h.ok, true);
  assert.deepEqual(h.steps.map((s) => s.code), ["unknown", "proxyOff", "skipped", "skipped"]);
  assert.equal(f.probe.calls.length, 0);
});

test("DLL：缺失时有恢复能力才可自动修复；IDE 未加载只需重启；BYPASS 记录早于配置修改时提示待重启，否则判定失败", async (t) => {
  let repaired = 0;
  const a = fixture(t, { dll: false, repairDll: async () => { repaired++; return { ok: true }; } });
  const ha = await a.doctor.health({});
  assert.equal(ha.issue, "dllMissing");
  assert.equal(ha.fixable, true);
  const pa = await a.doctor.plan({});
  assert.equal(pa.proposal.kind, "dll");
  assert.deepEqual(await a.doctor.apply(pa.id), { ok: true, restart: true });
  assert.equal(repaired, 1);

  const b = fixture(t, { dll: false });
  assert.equal((await b.doctor.health({})).fixable, false);

  let restarted = 0;
  const c = fixture(t, { dllLoaded: () => false, restart: async () => { restarted++; return { ok: true }; } });
  const hc = await c.doctor.health({});
  assert.equal(hc.issue, "dllNotLoaded");
  const pc = await c.doctor.plan({});
  assert.equal(pc.proposal.kind, "restart");
  assert.deepEqual(await c.doctor.apply(pc.id), { ok: true, restart: true });
  assert.deepEqual(await c.doctor.restart(), { ok: true });
  assert.equal(restarted, 1);

  const d = fixture(t, { readStatus: () => ({ success: false, time: 0 }) });
  const hd = await d.doctor.health({});
  assert.equal(hd.ok, true);
  assert.equal(hd.issue, "needRestart");
  const e = fixture(t, { readStatus: () => ({ success: false, time: Date.now() + 3600000 }) });
  assert.equal((await e.doctor.health({})).issue, "dllBypass");

  // 没有注入重启能力时如实返回
  assert.deepEqual(await a.doctor.restart(), { ok: false, reason: "unsupported" });
});

function request(port, { method = "GET", path: p = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers }, (res) => {
      let text = "";
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("数据桥 /v1/net-*：需要令牌；修复只接受带 Origin 的 JSON POST；未注入 netDoctor 时 404", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agp-net-bridge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const netDoctor = {
    health: async (o) => { calls.push(["health", o]); return { ok: false, issue: "portClosed", steps: [] }; },
    plan: async (o) => { calls.push(["plan", o]); return { id: "abc", proposal: null }; },
    apply: async (id, o) => { calls.push(["apply", id, o]); return { ok: false, reason: "expired" }; },
    restart: async () => { calls.push(["restart"]); return { ok: true }; },
  };
  const mk = (nd) => new SummaryBridge({
    data: { session: () => ({}), today: () => ({}), periods: () => ({}) },
    getConfig: () => ({ prices: {} }), updateConfig: async () => {}, onAction: async () => ({ handled: true }),
    scripts: [], log: () => {}, registryDir: dir, netDoctor: nd,
  });
  const bridge = mk(netDoctor);
  const port = await bridge.start();
  t.after(() => bridge.dispose());
  const host = `127.0.0.1:${port}`;
  // IDE 桥只接受 IDE 聊天页的 http 回环来源
  const origin = "http://127.0.0.1:14826";
  const ok = { host, "x-agp-token": bridge.token };

  assert.equal((await request(port, { path: "/v1/net-health", headers: { host } })).status, 401);
  const hres = await request(port, { path: "/v1/net-health?fresh=1&lang=ru", headers: ok });
  assert.equal(hres.status, 200);
  assert.equal(hres.json.health.issue, "portClosed");
  assert.deepEqual(calls.at(-1), ["health", { fresh: true, lang: "ru" }]);
  // 非法语言参数被忽略
  await request(port, { path: "/v1/net-health?lang=xx", headers: ok });
  assert.deepEqual(calls.at(-1), ["health", { fresh: false, lang: "" }]);

  const post = (body, extra = {}) => request(port, { method: "POST", path: "/v1/net-repair", headers: { ...ok, origin, "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
  // 没有 Origin（非页面发起）拒绝
  assert.equal((await request(port, { method: "POST", path: "/v1/net-repair", headers: { ...ok, "content-type": "application/json" }, body: "{}" })).status, 403);
  assert.equal((await post({ action: "plan" }, { "content-type": "text/plain" })).status, 415);
  assert.equal((await post({ action: "rm -rf" })).status, 400);
  assert.equal((await post({ action: "plan", lang: "en" })).json.plan.id, "abc");
  assert.deepEqual(calls.at(-1), ["plan", { lang: "en" }]);
  // apply 只把 ID 字符串交给 netDoctor，页面传来的代理地址等字段一律不用
  await post({ action: "apply", id: "abc", proxy: { host: "evil", port: 1 } });
  assert.deepEqual(calls.at(-1), ["apply", "abc", { lang: "" }]);
  await post({ action: "apply", id: 42 });
  assert.deepEqual(calls.at(-1), ["apply", "", { lang: "" }]);
  assert.equal((await post({ action: "restart" })).json.result.ok, true);

  const bare = mk(undefined);
  const p2 = await bare.start();
  t.after(() => bare.dispose());
  assert.equal((await request(p2, { path: "/v1/net-health", headers: { host: `127.0.0.1:${p2}`, "x-agp-token": bare.token } })).status, 404);
});

test("备用代理地址：主地址超时但备用地址可用时判定健康，不误报联网异常；全部不可达才报 portClosed", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agp-net-backup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "install");
  const storage = path.join(root, "storage");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "version.dll"), "MZ");
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({
    proxy: { host: "192.168.3.5", port: 7890, type: "socks5", backup_hosts: ["127.0.0.1"] },
  }, null, 2));

  const store = new ConfigStore(file, storage);
  const doctorOk = createNetDoctor({
    target: "client",
    getDir: () => dir,
    getStore: () => store,
    readStatus: () => ({ success: true, time: 1 }),
    probe: async (proxy, opts = {}) => {
      if (proxy.host === "192.168.3.5") {
        return { ok: false, stage: "tcp", latencyMs: 2000, message: "连接 192.168.3.5:7890 超时" };
      }
      return opts.tcpOnly
        ? { ok: true, stage: "tcp", latencyMs: 3, message: "tcp ok" }
        : { ok: true, stage: "tunnel", latencyMs: 35, message: "tunnel ok" };
    },
  });
  const hOk = await doctorOk.health({ lang: "zh" });
  assert.equal(hOk.ok, true);
  assert.equal(hOk.issue, "");
  assert.deepEqual(hOk.proxy, { host: "127.0.0.1", port: 7890, type: "socks5" });
  assert.deepEqual(hOk.steps.map((s) => [s.key, s.status, s.code]), [
    ["dll", "ok", "loaded"],
    ["config", "ok", "configOk"],
    ["port", "ok", "portOk"],
    ["protocol", "ok", "tunnelOk"],
  ]);

  const doctorFail = createNetDoctor({
    target: "client",
    getDir: () => dir,
    getStore: () => store,
    readStatus: () => ({ success: true, time: 1 }),
    probe: async (proxy) => ({ ok: false, stage: "tcp", latencyMs: 5, message: `无法连接 ${proxy.host}:${proxy.port}` }),
  });
  const hFail = await doctorFail.health({ lang: "zh" });
  assert.equal(hFail.ok, false);
  assert.equal(hFail.issue, "portClosed");
});
