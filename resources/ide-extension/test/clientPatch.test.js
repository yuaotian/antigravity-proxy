// 桌面客户端补丁检测与部署单元测试：node --test resources/ide-extension/test/clientPatch.test.js
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { findClientDirs, checkClientPatch, deployClientPatch, readPeMachine, compareClientDll, updateClientDll } = require("../lib/clientPatch.js");

const X64 = 0x8664;
const X86 = 0x014c;
const sha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

// 本文件创建的临时目录，全部用例结束后统一清理，避免在 %TEMP% 留下残留
/** @type {string[]} */
const tmpRoots = [];
const mkTmp = (/** @type {string} */ prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(d);
  return d;
};
test.after(() => {
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});

/** 构造最小 PE 头：e_lfanew=0x80，"PE\0\0" 签名后紧跟 Machine 字段 */
function makePe(/** @type {number} */ machine) {
  const buf = Buffer.alloc(512);
  buf.writeUInt32LE(0x80, 0x3c);
  Buffer.from([0x50, 0x45, 0x00, 0x00]).copy(buf, 0x80);
  buf.writeUInt16LE(machine, 0x84);
  return buf;
}

/** 构造：%LOCALAPPDATA%/Programs/antigravity（含 Antigravity.exe）、IDE 目录、插件 payload 目录 */
function fixture(clientMachine = X64) {
  const root = mkTmp("agp-client-");
  const localAppData = path.join(root, "Local");
  const clientDir = path.join(localAppData, "Programs", "antigravity");
  const ideDir = path.join(localAppData, "Programs", "Antigravity IDE");
  const payloadDir = path.join(root, "payload");
  for (const d of [clientDir, ideDir, payloadDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(clientDir, "Antigravity.exe"), makePe(clientMachine));
  return { env: { LOCALAPPDATA: localAppData }, clientDir, ideDir, payloadDir };
}

test("findClientDirs：找到含 Antigravity.exe 的客户端目录，并排除 IDE 自身目录", () => {
  const f = fixture();
  assert.deepEqual(findClientDirs({ env: f.env, ideInstallDir: f.ideDir }), [f.clientDir]);
  assert.deepEqual(findClientDirs({ env: f.env, ideInstallDir: f.clientDir }), []);
});

test("findClientDirs：所有用户安装（%ProgramFiles%\Antigravity）也能找到，且排在按用户安装之后", () => {
  const f = fixture();
  const programFiles = mkTmp("agp-client-pf-");
  const machineDir = path.join(programFiles, "Antigravity");
  fs.mkdirSync(machineDir, { recursive: true });
  fs.writeFileSync(path.join(machineDir, "Antigravity.exe"), makePe(X64));
  assert.deepEqual(findClientDirs({ env: { ...f.env, ProgramFiles: programFiles } }), [f.clientDir, machineDir]);
  fs.rmSync(f.clientDir, { recursive: true, force: true });
  assert.deepEqual(findClientDirs({ env: { ...f.env, ProgramFiles: programFiles } }), [machineDir]);
});

test("findClientDirs：目录里没有 Antigravity.exe 时不返回", () => {
  const root = mkTmp("agp-client-empty-");
  fs.mkdirSync(path.join(root, "Programs", "antigravity"), { recursive: true });
  assert.deepEqual(findClientDirs({ env: { LOCALAPPDATA: root } }), []);
});

test("checkClientPatch：缺失时列出缺失项，补齐后判定为齐全", () => {
  const f = fixture();
  const s = checkClientPatch(f.clientDir);
  assert.deepEqual(s.missing, ["version.dll", "config.json"]);
  assert.equal(s.needsPatch, true);
  fs.writeFileSync(s.dllPath, makePe(X64));
  fs.writeFileSync(s.configPath, "{}");
  const ok = checkClientPatch(f.clientDir);
  assert.deepEqual(ok.missing, []);
  assert.equal(ok.needsPatch, false);
});

test("deployClientPatch：按优先级选来源，复制后哈希一致且不留临时文件", () => {
  const f = fixture();
  const payloadDll = path.join(f.payloadDir, "version.dll");
  const ideDll = path.join(f.ideDir, "version.dll");
  const ideConfig = path.join(f.ideDir, "config.json");
  fs.writeFileSync(payloadDll, makePe(X64));
  fs.writeFileSync(ideDll, Buffer.concat([makePe(X64), Buffer.from("ide")]));
  fs.writeFileSync(ideConfig, JSON.stringify({ proxy: { port: 7897 } }));
  const r = deployClientPatch(f.clientDir, { dll: [payloadDll, ideDll], config: [ideConfig, path.join(f.payloadDir, "config.json")] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.restored, ["version.dll", "config.json"]);
  assert.equal(sha(path.join(f.clientDir, "version.dll")), sha(payloadDll));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.clientDir, "config.json"), "utf8")).proxy.port, 7897);
  assert.deepEqual(fs.readdirSync(f.clientDir).filter((n) => n.endsWith(".tmp")), []);
});

test("deployClientPatch：已存在的文件不覆盖，只补缺失的", () => {
  const f = fixture();
  const dllSrc = path.join(f.payloadDir, "version.dll");
  fs.writeFileSync(dllSrc, makePe(X64));
  fs.writeFileSync(path.join(f.clientDir, "config.json"), "user-config");
  const r = deployClientPatch(f.clientDir, { dll: [dllSrc], config: [path.join(f.payloadDir, "config.json")] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.restored, ["version.dll"]);
  assert.equal(fs.readFileSync(path.join(f.clientDir, "config.json"), "utf8"), "user-config");
});

test("deployClientPatch：CPU 架构不一致时拒绝复制，目录保持原样", () => {
  const f = fixture(X64);
  const dllSrc = path.join(f.payloadDir, "version.dll");
  const cfgSrc = path.join(f.payloadDir, "config.json");
  fs.writeFileSync(dllSrc, makePe(X86));
  fs.writeFileSync(cfgSrc, "{}");
  const r = deployClientPatch(f.clientDir, { dll: [dllSrc], config: [cfgSrc] });
  assert.equal(r.ok, false);
  assert.equal(/** @type {any} */ (r).reason, "archMismatch");
  assert.match(/** @type {any} */ (r).error, /0x8664.*0x14c/);
  assert.equal(fs.existsSync(path.join(f.clientDir, "version.dll")), false);
  assert.equal(fs.existsSync(path.join(f.clientDir, "config.json")), false);
});

test("deployClientPatch：没有任何来源 / 缺 config 来源时不做半复制", () => {
  const f = fixture();
  const none = deployClientPatch(f.clientDir, { dll: [], config: [] });
  assert.equal(none.ok, false);
  assert.equal(/** @type {any} */ (none).reason, "noDllSource");

  const dllSrc = path.join(f.payloadDir, "version.dll");
  fs.writeFileSync(dllSrc, makePe(X64));
  const noCfg = deployClientPatch(f.clientDir, { dll: [dllSrc], config: [path.join(f.payloadDir, "missing.json")] });
  assert.equal(noCfg.ok, false);
  assert.equal(/** @type {any} */ (noCfg).reason, "noConfigSource");
  // 缺 config.json 时 DLL 会进入 BYPASS，所以宁可什么都不复制
  assert.equal(fs.existsSync(path.join(f.clientDir, "version.dll")), false);
});

test("readPeMachine：识别 x64 / x86，非 PE 或不存在的文件返回 null", () => {
  const root = mkTmp("agp-pe-");
  const x64 = path.join(root, "a.dll");
  const x86 = path.join(root, "b.dll");
  const txt = path.join(root, "c.txt");
  fs.writeFileSync(x64, makePe(X64));
  fs.writeFileSync(x86, makePe(X86));
  fs.writeFileSync(txt, "not a pe file");
  assert.equal(readPeMachine(x64), X64);
  assert.equal(readPeMachine(x86), X86);
  assert.equal(readPeMachine(txt), null);
  assert.equal(readPeMachine(path.join(root, "missing.dll")), null);
});

test("compareClientDll：区分 noPayload / missing / same / different", () => {
  const f = fixture();
  const payload = path.join(f.payloadDir, "version.dll");
  assert.equal(compareClientDll(f.clientDir, payload).status, "noPayload");
  assert.equal(compareClientDll(f.clientDir, "").status, "noPayload");
  fs.writeFileSync(payload, makePe(X64));
  assert.equal(compareClientDll(f.clientDir, payload).status, "missing");
  fs.copyFileSync(payload, path.join(f.clientDir, "version.dll"));
  assert.equal(compareClientDll(f.clientDir, payload).status, "same");
  fs.writeFileSync(path.join(f.clientDir, "version.dll"), Buffer.concat([makePe(X64), Buffer.from("old")]));
  const r = compareClientDll(f.clientDir, payload);
  assert.equal(r.status, "different");
  assert.notEqual(r.installedSha, r.payloadSha);
});

test("updateClientDll：不同则旧 DLL 改名保留、新 DLL 换入，哈希一致且不留临时文件", () => {
  const f = fixture();
  const payload = path.join(f.payloadDir, "version.dll");
  const dll = path.join(f.clientDir, "version.dll");
  fs.writeFileSync(payload, Buffer.concat([makePe(X64), Buffer.from("new")]));
  fs.writeFileSync(dll, Buffer.concat([makePe(X64), Buffer.from("old")]));
  const oldSha = sha(dll);
  const r = updateClientDll(f.clientDir, payload);
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.equal(sha(dll), sha(payload));
  assert.ok(r.backupPath && path.basename(r.backupPath).startsWith("version.dll.agp-old-"));
  assert.equal(sha(r.backupPath), oldSha);
  assert.deepEqual(fs.readdirSync(f.clientDir).filter((n) => n.endsWith(".tmp")), []);
});

test("updateClientDll：内容相同不改动；客户端目录没有 DLL 时直接放入且没有备份", () => {
  const f = fixture();
  const payload = path.join(f.payloadDir, "version.dll");
  const dll = path.join(f.clientDir, "version.dll");
  fs.writeFileSync(payload, makePe(X64));
  const first = updateClientDll(f.clientDir, payload);
  assert.deepEqual([first.ok, first.changed, first.backupPath], [true, true, undefined]);
  assert.equal(sha(dll), sha(payload));
  const second = updateClientDll(f.clientDir, payload);
  assert.deepEqual([second.ok, second.changed], [true, false]);
  assert.deepEqual(fs.readdirSync(f.clientDir).filter((n) => n.startsWith("version.dll.agp-old-")), []);
});

test("updateClientDll：架构不一致或没有内置 DLL 时拒绝，已安装的 DLL 保持原样", () => {
  const f = fixture(X64);
  const payload = path.join(f.payloadDir, "version.dll");
  const dll = path.join(f.clientDir, "version.dll");
  fs.writeFileSync(dll, Buffer.concat([makePe(X64), Buffer.from("keep")]));
  const keep = sha(dll);
  const none = updateClientDll(f.clientDir, path.join(f.payloadDir, "missing.dll"));
  assert.equal(none.ok, false);
  assert.equal(none.reason, "noDllSource");
  fs.writeFileSync(payload, makePe(X86));
  const bad = updateClientDll(f.clientDir, payload);
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "archMismatch");
  assert.equal(sha(dll), keep);
  assert.deepEqual(fs.readdirSync(f.clientDir).filter((n) => n.endsWith(".tmp") || n.startsWith("version.dll.agp-old-")), []);
});

test("updateClientDll：只保留最近 3 份旧 DLL，清理不碰用户自己命名的备份", () => {
  const f = fixture();
  const payload = path.join(f.payloadDir, "version.dll");
  const dll = path.join(f.clientDir, "version.dll");
  fs.writeFileSync(payload, Buffer.concat([makePe(X64), Buffer.from("new")]));
  fs.writeFileSync(dll, Buffer.concat([makePe(X64), Buffer.from("old")]));
  for (let i = 1; i <= 4; i++) fs.writeFileSync(path.join(f.clientDir, `version.dll.agp-old-2020010100000${i}`), "x");
  fs.writeFileSync(path.join(f.clientDir, "version.dll.bak-mine"), "mine");
  const r = updateClientDll(f.clientDir, payload);
  assert.equal(r.ok, true);
  const olds = fs.readdirSync(f.clientDir).filter((n) => n.startsWith("version.dll.agp-old-"));
  assert.equal(olds.length, 3);
  assert.ok(olds.includes(path.basename(r.backupPath)));
  assert.equal(fs.readFileSync(path.join(f.clientDir, "version.dll.bak-mine"), "utf8"), "mine");
});
