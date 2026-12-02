// 桌面插件「客户端补丁守护」单测：客户端更新清掉 version.dll / config.json 后，插件在客户端会话开始时恢复并提示重启
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createPatchGuard, moduleLoaded, TEXT } = require("../../desktop-plugin/patch-guard");
const ClientPatch = require("../../shared/client-patch-core");

/** 最小 PE 文件：MZ 头 + e_lfanew → "PE\0\0" + Machine（0x8664 = x64） */
function pe(machine = 0x8664, tag = "") {
  const b = Buffer.alloc(0x100 + tag.length);
  b.write("MZ", 0, "latin1");
  b.writeUInt32LE(0x80, 0x3c);
  b.writeUInt32LE(0x00004550, 0x80);
  b.writeUInt16LE(machine, 0x84);
  b.write(tag, 0x100, "latin1");
  return b;
}

/**
 * 布置临时环境：客户端目录（可选 DLL / config / 加载状态文件）、插件自带 DLL、守护目录。
 * loaded：模拟「客户端主进程的模块列表里有没有 version.dll」，按 PID 返回 true / false / null，默认都已加载。
 * @param {{ dll?: boolean, config?: any, statusPid?: number, loaded?: (pid: number) => boolean | null, payloadMachine?: number }} [o]
 */
function setup(o = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agp-guard-"));
  const client = path.join(root, "client");
  fs.mkdirSync(path.join(client, "logs"), { recursive: true });
  fs.writeFileSync(path.join(client, "Antigravity.exe"), pe());
  if (o.dll) fs.writeFileSync(path.join(client, "version.dll"), pe(0x8664, "old"));
  if (o.config !== undefined) fs.writeFileSync(path.join(client, "config.json"), typeof o.config === "string" ? o.config : JSON.stringify(o.config));
  if (o.statusPid) fs.writeFileSync(path.join(client, "logs", "load-status.json"), JSON.stringify({ v: 1, identity: "x", success: true, time: Date.now(), pid: o.statusPid }));
  const payload = path.join(root, "plugin", "payload", "version.dll");
  fs.mkdirSync(path.dirname(payload), { recursive: true });
  fs.writeFileSync(payload, pe(o.payloadMachine || 0x8664, "payload"));
  const calls = { dialogs: [], restarts: [], logs: [], loadChecks: [] };
  const answers = [];
  const guard = createPatchGuard({
    clientDir: () => client,
    payloadDll: payload,
    guardDir: path.join(root, "guard"),
    ClientPatch,
    defaultConfig: () => ({ proxy: { host: "127.0.0.1", port: 7890, type: "socks5" }, _default: true }),
    restart: async (dir) => { calls.restarts.push(dir); return { ok: true }; },
    lang: () => "zh-cn",
    dialog: async (kind, title, text) => { calls.dialogs.push({ kind, title, text }); return answers.shift() || (kind === "ask" ? "no" : "ok"); },
    isDllLoaded: async (pid, dll) => { calls.loadChecks.push([pid, dll]); return o.loaded ? o.loaded(pid) : true; },
    log: (m) => calls.logs.push(m),
  });
  return { root, client, payload, guard, calls, answers, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("补丁守护：DLL 与配置都被更新清掉时，用插件自带 DLL 与配置快照恢复，提示重启；选「是」调用重启器", async (t) => {
  const f = setup({ dll: true, config: { proxy: { port: 7891 }, mine: 1 } });
  t.after(f.cleanup);
  // 第一个会话：补丁正常 → 只存配置快照
  assert.deepEqual(await f.guard.run(4242), { action: "ok", snapshot: true });
  assert.equal(f.calls.dialogs.length, 0);
  // 模拟客户端更新：整个目录重建，DLL / config / 日志都没了
  fs.rmSync(path.join(f.client, "version.dll"));
  fs.rmSync(path.join(f.client, "config.json"));
  fs.rmSync(path.join(f.client, "logs"), { recursive: true });
  f.answers.push("yes");
  const r = await f.guard.run(5555);
  assert.equal(r.action, "restored");
  assert.deepEqual(r.restored, ["version.dll", "config.json"]);
  assert.equal(r.restart, true);
  // DLL 换成插件自带的那份；配置恢复为快照（不是默认配置）
  assert.ok(fs.readFileSync(path.join(f.client, "version.dll")).equals(fs.readFileSync(f.payload)));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.client, "config.json"), "utf8")), { proxy: { port: 7891 }, mine: 1 });
  assert.equal(f.calls.dialogs.length, 1);
  assert.equal(f.calls.dialogs[0].kind, "ask");
  assert.match(f.calls.dialogs[0].text, /已自动恢复（version\.dll, config\.json）/);
  assert.deepEqual(f.calls.restarts, [f.client]);
});

test("补丁守护：没有配置快照时写默认配置；选「否」不重启；同一客户端会话只处理一次", async (t) => {
  const f = setup({});
  t.after(f.cleanup);
  const r = await f.guard.run(100);
  assert.equal(r.action, "restored");
  assert.equal(r.restart, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.client, "config.json"), "utf8"))._default, true);
  assert.deepEqual(f.calls.restarts, []);
  assert.deepEqual(await f.guard.run(100), { action: "skip", reason: "done" });
  assert.equal(f.calls.dialogs.length, 1);
});

test("补丁守护：文件齐全但客户端主进程模块里没有 DLL 时只提示重启；以模块列表为准，不看 load-status.json 里的旧 pid", async (t) => {
  // 加载状态文件写着 PID 2 成功（DLL 对同一版本只写一次，可能是旧会话留下的），但主进程模块里没有 DLL
  const f = setup({ dll: true, config: {}, statusPid: 2, loaded: () => false });
  t.after(f.cleanup);
  f.answers.push("yes");
  const r = await f.guard.run(2);
  assert.equal(r.action, "notLoaded");
  assert.equal(r.restart, true);
  assert.deepEqual(f.calls.loadChecks, [[2, path.join(f.client, "version.dll")]]);
  assert.match(f.calls.dialogs[0].text, /没有加载它/);
  // 没有恢复任何文件：DLL 仍是原来的
  assert.ok(fs.readFileSync(path.join(f.client, "version.dll")).includes("old"));
});

test("补丁守护：恢复失败（架构不一致 / 插件没带 DLL）时弹失败提示，写明原因与客户端目录，不重启", async (t) => {
  const arch = setup({ config: {}, payloadMachine: 0x014c });
  t.after(arch.cleanup);
  assert.deepEqual(await arch.guard.run(7), { action: "failed", reason: "archMismatch" });
  assert.equal(arch.calls.dialogs[0].kind, "info");
  assert.match(arch.calls.dialogs[0].text, /架构不一致/);
  assert.ok(arch.calls.dialogs[0].text.includes(arch.client));
  assert.deepEqual(arch.calls.restarts, []);
  assert.equal(fs.existsSync(path.join(arch.client, "version.dll")), false);

  const none = setup({ config: {} });
  t.after(none.cleanup);
  fs.rmSync(none.payload);
  assert.deepEqual(await none.guard.run(8), { action: "failed", reason: "noDllSource" });
  assert.match(none.calls.dialogs[0].text, /没有可用的 version\.dll 副本/);
});

test("补丁守护：模块里有 DLL 时不提示（即使 load-status.json 的 pid 是旧会话）；查不到模块列表时只记日志、不打扰", async (t) => {
  const f = setup({ dll: true, config: { a: 1 }, statusPid: 1, loaded: (pid) => (pid === 3 ? null : true) });
  t.after(f.cleanup);
  assert.deepEqual(await f.guard.run(2), { action: "ok", snapshot: true });
  assert.deepEqual(await f.guard.run(3), { action: "ok", snapshot: false });
  assert.equal(f.calls.dialogs.length, 0);
  assert.ok(f.calls.logs.some((m) => /无法确认客户端（PID 3）/.test(m)));
});

test("默认加载检测：读取真实进程模块列表（Windows）；没加载返回 false，进程不存在返回 null", { skip: process.platform !== "win32" }, async () => {
  assert.equal(await moduleLoaded(process.pid, process.execPath.toUpperCase()), true);
  assert.equal(await moduleLoaded(process.pid, path.join(os.tmpdir(), "agp-none", "version.dll")), false);
  const gone = require("child_process").spawnSync(process.execPath, ["-e", "0"]).pid;
  assert.equal(await moduleLoaded(gone, process.execPath), null);
  assert.equal(await moduleLoaded(0, process.execPath), null);
});

test("补丁守护：宿主不是桌面客户端（没有主进程 PID）或找不到客户端目录时不动作；配置无效时不覆盖快照", async (t) => {
  const f = setup({ dll: true, config: "{ broken" });
  t.after(f.cleanup);
  assert.deepEqual(await f.guard.run(0), { action: "skip", reason: "noOwner" });
  assert.deepEqual(await f.guard.run(9), { action: "ok", snapshot: false });
  assert.equal(fs.existsSync(f.guard.snapshotPath), false);
  assert.equal(f.calls.dialogs.length, 0);
});

test("补丁守护：三种语言的提示文案齐全且占位符一致", () => {
  for (const key of ["restored", "notLoaded", "failed"]) {
    const ph = (s) => (s.match(/\{\w+\}/g) || []).sort().join(",");
    assert.equal(ph(TEXT[key].en), ph(TEXT[key]["zh-cn"]), key);
    assert.equal(ph(TEXT[key].ru), ph(TEXT[key]["zh-cn"]), key);
  }
  for (const r of Object.values(TEXT.reason)) assert.ok(r["zh-cn"] && r.en && r.ru);
});
