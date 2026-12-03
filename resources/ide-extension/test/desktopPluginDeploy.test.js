// 所有场景只写临时目录、使用模拟 CLI，不启动或探测真实桌面客户端。
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const D = require("../lib/desktopPluginDeploy");
const listed = (rows) => ({ ok: true, output: JSON.stringify({ plugins: rows }) });
const entry = { name: D.PLUGIN_NAME };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agp (mock)+"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const src = path.join(root, "src");
  const dst = path.join(D.pluginsDir(home), D.PLUGIN_NAME);
  const write = (dir, rel, body) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); };
  const config = { mcpServers: { agp: { command: "node", args: ["${PLUGIN_ROOT}/server.js"] } } };
  write(src, "plugin.json", JSON.stringify({ ...entry, version: "1.2.3" }));
  write(src, "mcp_config.json", JSON.stringify(config));
  for (const f of ["server.js", "ui-builder.js", "desktop-bridge.js", "assets/logo.svg", "media/monitor.js", "shared/monitor-core.js", "shared/extra.js"]) write(src, f, "// " + f);
  const opts = { home, srcDir: src, agyPath: "agy.exe", platform: "win32" };
  const deny = "Error: failed to copy plugin: installing the plugin to " + dst + ": rename " + path.join(D.pluginsDir(home), ".install-868810745", "plugin").split(path.sep).join("/") + " " + dst.split(path.sep).join("/") + ": Access is denied.";
  const publish = () => fs.cpSync(src, dst, { recursive: true });
  const use = (handler) => ({ ...opts, runAgy: async (_, args) => handler(args[1], args) });
  return { root, home, src, dst, write, opts, deny, publish, use };
}

test("只有同名、完整且 CLI 列出的插件才算安装；描述、近似名、残缺文件均不算", async (t) => {
  const f = fixture(t);
  const state = async (rows) => D.detectDesktopPlugin(f.use(() => listed(rows)));
  const absent = [{ name: D.PLUGIN_NAME + "-old", description: D.PLUGIN_NAME }];
  assert.equal((await state(absent)).status, "missing");
  assert.equal((await state([entry])).status, "unconfirmed");
  f.write(f.dst, "plugin.json", fs.readFileSync(path.join(f.src, "plugin.json")));
  assert.equal((await state([entry])).status, "partial");
  f.publish();
  assert.deepEqual(await state([entry]), { installed: true, via: "agy", status: "installed", version: "1.2.3", enabled: null });
  assert.equal((await state([{ ...entry, enabled: true }])).enabled, true);
  assert.deepEqual(await state(absent), { installed: false, via: "dir", status: "unconfirmed" });
  const bad = f.use(() => ({ ok: true, output: JSON.stringify({ description: D.PLUGIN_NAME }) }));
  assert.equal((await D.detectDesktopPlugin(bad)).status, "unconfirmed");
  f.write(f.dst, "shared/extra.js", "corrupt");
  assert.equal((await state([entry])).status, "conflict");
});

test("禁用记录即使本地缺文件也不触发安装/启用；列表失败不是未安装", async (t) => {
  const f = fixture(t);
  for (const row of [{ ...entry, enabled: false }, { ...entry, status: "disabled" }]) {
    const o = f.use((cmd) => { assert.equal(cmd, "list"); return listed([row]); });
    assert.equal((await D.installDesktopPlugin(o)).reason, "disabled");
  }
  const o = f.use(() => ({ ok: false, output: "list access denied" }));
  assert.deepEqual(await D.detectDesktopPlugin(o), { installed: false, status: "listUnknownMissing", via: "", error: "list access denied" });
  assert.equal(fs.existsSync(f.dst), false);
});

test("仅目标缺失且列表未知时允许显式官方安装；再次读取未知仍仅报告文件就位", async (t) => {
  const f = fixture(t); const calls = []; const raw = '{"new_format":true}';
  const o = f.use((cmd) => { calls.push(cmd); return cmd === "list" ? { ok: true, output: raw } : { ok: cmd === "validate", output: f.deny }; });
  // 缺目标目录时不读/不依赖 VSIX 内部的文件；这一步不能隐式发起安装。
  assert.deepEqual(await D.detectDesktopPlugin({ ...o, srcDir: path.join(f.root, "does-not-exist") }), { installed: false, via: "", status: "listUnknownMissing", error: raw });
  assert.deepEqual(calls, ["list"]);
  const r = await D.installDesktopPlugin(o);
  assert.equal(r.reason, "unconfirmed"); assert.equal(r.copied.at(-1), "plugin.json");
  assert.ok(r.error.includes(f.deny)); assert.ok(r.error.includes(raw));
  assert.deepEqual(calls, ["list", "list", "validate", "install", "list", "list"]);
  assert.deepEqual(await D.detectDesktopPlugin(o), { installed: false, via: "dir", status: "unconfirmed", error: raw });
});

test("目标缺失但 CLI 明确列出同名记录（含未知/重复状态）时保留现场", async (t) => {
  const f = fixture(t);
  for (const rows of [[entry], [{ ...entry, state: "unrecognized" }], [entry, entry], [null, { ...entry, disabled: true }]]) {
    const o = f.use((cmd) => { assert.equal(cmd, "list"); return listed(rows); });
    const state = await D.detectDesktopPlugin(o);
    assert.ok(["disabled", "unconfirmed"].includes(state.status));
    assert.equal((await D.installDesktopPlugin(o)).reason, state.status);
    assert.equal(fs.existsSync(f.dst), false);
  }
});

test("无冲突的空目录或残缺目录且列表未知：只读检测不写，手动补缺后仍待确认", async (t) => {
  const f = fixture(t); const raw = "list unavailable"; const calls = [];
  const o = f.use((cmd) => { calls.push(cmd); return cmd === "list" ? { ok: false, output: raw } : { ok: cmd === "validate", output: f.deny }; });
  fs.mkdirSync(f.dst, { recursive: true });
  const partial = { installed: false, via: "", status: "listUnknownPartial", error: raw };
  assert.deepEqual(await D.detectDesktopPlugin(o), partial);
  assert.deepEqual(fs.readdirSync(f.dst), []);
  f.write(f.dst, "server.js", fs.readFileSync(path.join(f.src, "server.js")));
  assert.deepEqual(await D.detectDesktopPlugin(o), partial);
  assert.deepEqual(calls, ["list", "list"]);
  const r = await D.installDesktopPlugin(o);
  assert.equal(r.reason, "unconfirmed"); assert.equal(r.copied.at(-1), "plugin.json"); assert.ok(!r.copied.includes("server.js"));
  assert.ok(r.error.includes(f.deny)); assert.ok(r.error.includes(raw));
  assert.deepEqual(await D.detectDesktopPlugin(o), { installed: false, via: "dir", status: "unconfirmed", error: raw });
});

test("官方命令先 strict 校验再安装，成功须有落盘及 CLI 后验；重复点击不写入", async (t) => {
  const f = fixture(t); const calls = []; let installed = false;
  const o = f.use((cmd, args) => {
    calls.push(cmd);
    if (cmd === "list") return listed(installed ? [entry] : []);
    if (cmd === "validate") assert.equal(args[3], "--strict");
    if (cmd === "install") { f.publish(); installed = true; }
    assert.ok(fs.existsSync(path.join(args[2], "shared/extra.js")));
    return { ok: true, output: "" };
  });
  assert.deepEqual(await D.installDesktopPlugin(o), { ok: true, method: "agy", copied: [] });
  assert.deepEqual(await D.installDesktopPlugin(o), { ok: true, method: "already", copied: [] });
  assert.deepEqual(calls, ["list", "validate", "install", "list", "list"]);
});

test("原生 DLL 只放行补丁守护用的 payload/version.dll：随插件一起安装；其它位置或其它名字的 DLL 一律拒绝", async (t) => {
  const f = fixture(t);
  f.write(f.src, "payload/version.dll", "MZ-guard");
  let installed = false;
  const o = f.use((cmd) => {
    if (cmd === "list") return listed(installed ? [entry] : []);
    if (cmd === "install") { f.publish(); installed = true; }
    return { ok: true, output: "" };
  });
  assert.deepEqual(await D.installDesktopPlugin(o), { ok: true, method: "agy", copied: [] });
  assert.equal(fs.readFileSync(path.join(f.dst, "payload", "version.dll"), "utf8"), "MZ-guard");
  for (const rel of ["payload/other.dll", "version.dll", "shared/payload/version.dll", "payload/VERSION.DLL"]) {
    const g = fixture(t);
    g.write(g.src, rel, "MZ");
    const r = await D.installDesktopPlugin(g.use((cmd) => cmd === "list" ? listed([]) : { ok: true, output: "" }));
    assert.equal(r.reason, "noSource", rel);
    assert.equal(fs.existsSync(g.dst), false, rel);
  }
});

test("无载荷、strict 校验失败、其他 rename 或非 Windows 均不回退", async (t) => {
  const f = fixture(t);
  const noSrc = await D.installDesktopPlugin({ ...f.opts, srcDir: path.join(f.root, "bad") });
  assert.equal(noSrc.reason, "noSource");
  const cases = [
    ["validate", f.deny, "win32", "validateFailed"],
    ["install", f.deny.replace(/antigravity-proxy-monitor: Access/, "unrelated: Access"), "win32", "agyInstallFailed"],
    ["install", f.deny.replace(".install-868810745/plugin", "unrelated/plugin"), "win32", "agyInstallFailed"],
    ["install", "Access is denied.", "win32", "agyInstallFailed"],
    ["install", f.deny, "linux", "agyInstallFailed"],
  ];
  for (const [step, message, platform, reason] of cases) {
    const o = f.use((cmd) => cmd === "list" ? listed([]) : { ok: cmd !== step, output: message });
    const r = await D.installDesktopPlugin({ ...o, platform });
    assert.equal(r.reason, reason); assert.equal(r.error, message); assert.equal(fs.existsSync(f.dst), false);
  }
});

test("CLI 返回成功但未落盘，不提前宣布成功或执行文件回退", async (t) => {
  const f = fixture(t);
  const o = f.use((cmd) => cmd === "list" ? listed([]) : { ok: true, output: "" });
  const r = await D.installDesktopPlugin(o);
  assert.equal(r.reason, "unconfirmed"); assert.equal(fs.existsSync(f.dst), false);
});

test("精确 Windows rename 拒绝时只补缺，manifest 最后发布，校验后才成功", async (t) => {
  const f = fixture(t);
  f.write(f.dst, "shared/extra.js", fs.readFileSync(path.join(f.src, "shared/extra.js")));
  f.write(f.dst, "my-notes.txt", "keep");
  const o = f.use((cmd) => cmd === "list" ? listed(fs.existsSync(path.join(f.dst, "plugin.json")) ? [entry] : []) : { ok: cmd === "validate", output: f.deny });
  const r = await D.installDesktopPlugin(o);
  assert.equal(r.ok, true); assert.equal(r.method, "copy"); assert.equal(r.copied.at(-1), "plugin.json");
  assert.ok(!r.copied.includes("shared/extra.js")); assert.equal(fs.readFileSync(path.join(f.dst, "my-notes.txt"), "utf8"), "keep");
});

test("CLI 同时安装成功则不重写；其他窗口发布冲突内容则保留原始错误与冲突路径", async (t) => {
  const f = fixture(t); let mode = "conflict";
  const o = f.use((cmd) => {
    if (cmd === "list") return listed(fs.existsSync(path.join(f.dst, "plugin.json")) ? [entry] : []);
    if (cmd === "validate") return { ok: true, output: "" };
    if (mode === "conflict") f.write(f.dst, "server.js", "user content"); else f.publish();
    return { ok: false, output: f.deny };
  });
  const r = await D.installDesktopPlugin(o);
  assert.equal(r.reason, "conflict"); assert.ok(r.error.includes(f.deny)); assert.ok(r.error.includes(path.join(f.dst, "server.js")));
  assert.equal(fs.readFileSync(path.join(f.dst, "server.js"), "utf8"), "user content");
  fs.unlinkSync(path.join(f.dst, "server.js")); mode = "concurrent";
  assert.deepEqual(await D.installDesktopPlugin(o), { ok: true, method: "already", copied: [] });
});

test("无 CLI 或 CLI 不承认落盘：只报告待确认，不当作成功；有原始错误时保留", async (t) => {
  const f = fixture(t);
  const o = f.use((cmd) => cmd === "list" ? listed([]) : { ok: cmd === "validate", output: f.deny });
  const r = await D.installDesktopPlugin(o);
  assert.equal(r.reason, "unconfirmed"); assert.ok(r.error.includes(f.deny)); assert.ok(r.copied.length);
  const noAgy = { ...f.opts, agyPath: "" };
  assert.equal((await D.detectDesktopPlugin(noAgy)).via, "dir");
  fs.rmSync(f.dst, { recursive: true });
  assert.equal((await D.detectDesktopPlugin(noAgy)).status, "missing");
  const local = await D.installDesktopPlugin(noAgy);
  assert.equal(local.reason, "unconfirmed"); assert.equal(local.copied.at(-1), "plugin.json");
  assert.deepEqual((await D.installDesktopPlugin(noAgy)).copied, []);
});

test("不通过目录联接写入；同名非目录、不同版本、本机受修改文件原样保留", async (t) => {
  const f = fixture(t); const noAgy = { ...f.opts, agyPath: "" };
  const outside = path.join(f.root, "unrelated"); fs.mkdirSync(outside);
  fs.mkdirSync(f.home, { recursive: true });
  const gemini = path.join(f.home, ".gemini");
  fs.symlinkSync(outside, gemini, "junction");
  assert.equal((await D.installDesktopPlugin(noAgy)).reason, "conflict");
  assert.deepEqual(fs.readdirSync(outside), []); fs.unlinkSync(gemini);
  f.write(D.pluginsDir(f.home), D.PLUGIN_NAME, "foreign file");
  assert.equal((await D.installDesktopPlugin(noAgy)).reason, "conflict"); fs.unlinkSync(f.dst);
  f.publish(); const different = JSON.stringify({ ...entry, version: "2.0.0" });
  f.write(f.dst, "plugin.json", different);
  assert.equal((await D.installDesktopPlugin(noAgy)).reason, "conflict");
  assert.equal(fs.readFileSync(path.join(f.dst, "plugin.json"), "utf8"), different);
});

test("发布瞬间的并发冲突不会覆盖别人写入的文件或提前发布 manifest", async (t) => {
  const f = fixture(t); const link = fs.linkSync;
  const winner = path.join(f.dst, "desktop-bridge.js");
  t.mock.method(fs, "linkSync", (temp, to) => {
    if (to === winner) fs.writeFileSync(to, "new user data", { flag: "wx" });
    return link(temp, to);
  });
  const r = await D.installDesktopPlugin({ ...f.opts, agyPath: "" });
  assert.equal(r.reason, "conflict"); assert.equal(fs.readFileSync(winner, "utf8"), "new user data");
  assert.equal(fs.existsSync(path.join(f.dst, "plugin.json")), false);
});

test("冲突自动修复：先完整备份再覆盖，用户额外文件保留，复核后才算成功；失败日志含步骤且隐去家目录", async (t) => {
  const f = fixture(t);
  f.publish();
  f.write(f.dst, "server.js", "user content");
  f.write(f.dst, "my-notes.txt", "keep");
  const r = await D.repairDesktopPlugin({ home: f.home, srcDir: f.src });
  assert.equal(r.ok, true);
  assert.deepEqual(r.replaced, ["server.js"]);
  assert.equal(fs.readFileSync(path.join(f.dst, "server.js"), "utf8"), "// server.js");
  assert.equal(fs.readFileSync(path.join(f.dst, "my-notes.txt"), "utf8"), "keep");
  assert.equal(fs.readFileSync(path.join(r.backupDir, D.PLUGIN_NAME, "server.js"), "utf8"), "user content");
  assert.equal((await D.detectDesktopPlugin({ ...f.opts, agyPath: "" })).status, "unconfirmed");
  const bad = await D.repairDesktopPlugin({ home: f.home, srcDir: path.join(f.root, "none") });
  assert.equal(bad.ok, false); assert.equal(bad.reason, "noSource");
  assert.ok(bad.error.includes("step:")); assert.ok(!bad.error.includes(f.home));
});

test("安装包缺少桌面插件载荷：目标目录存在时报 noSource，不再笼统归为未确认", async (t) => {
  const f = fixture(t);
  f.publish();
  const o = { ...f.opts, agyPath: "", srcDir: path.join(f.root, "no-payload") };
  const r = await D.detectDesktopPlugin(o);
  assert.equal(r.status, "noSource");
  assert.equal(r.installed, false);
});

test("版本方向：已安装版本早于安装包才标为可升级（按数字段比较，2.6.9 早于 2.6.10）；更新版本或同版本内容被改动的冲突不带升级标记", async (t) => {
  const f = fixture(t);
  const state = async () => D.detectDesktopPlugin(f.use(() => listed([entry])));
  f.write(f.dst, "plugin.json", JSON.stringify({ ...entry, version: "1.2.0" }));
  let r = await state();
  assert.equal(r.status, "conflict");
  assert.deepEqual(r.versionMismatch, { installed: "1.2.0", packaged: "1.2.3", outdated: true });
  f.write(f.dst, "plugin.json", JSON.stringify({ ...entry, version: "1.3.0" }));
  r = await state();
  assert.deepEqual(r.versionMismatch, { installed: "1.3.0", packaged: "1.2.3", outdated: false });
  // 数字段按数值比较，不能按字符串比较
  f.write(f.src, "plugin.json", JSON.stringify({ ...entry, version: "2.6.10" }));
  f.write(f.dst, "plugin.json", JSON.stringify({ ...entry, version: "2.6.9" }));
  r = await state();
  assert.equal(r.versionMismatch.outdated, true);
  // 同版本但内容被改动：仍是冲突，但没有版本信息，不会被当成可升级
  f.write(f.src, "plugin.json", JSON.stringify({ ...entry, version: "1.2.3" }));
  f.publish();
  f.write(f.dst, "shared/extra.js", "corrupt");
  r = await state();
  assert.equal(r.status, "conflict");
  assert.equal("versionMismatch" in r, false);
});

test("残留清理：冲突修复备份按两种命名各留最近 3 份；暂存目录只清闲置超过 1 小时的旧 key，其它名字一律不碰", async (t) => {
  const f = fixture(t);
  const backups = path.join(f.home, ".gemini", "antigravity-proxy", "plugin-backup");
  const old = ["20260101000000-aaaa", "20260102000000-bbbb", "20260103000000-cccc", "20260104000000-dddd"];
  const doc = ["doctor-20260101-000000", "doctor-20260102-000000", "doctor-20260103-000000", "doctor-20260104-000000"];
  for (const n of [...old, ...doc, "my-own-backup"]) fs.mkdirSync(path.join(backups, n), { recursive: true });
  f.publish();
  f.write(f.dst, "server.js", "user content");
  const r = await D.repairDesktopPlugin({ home: f.home, srcDir: f.src });
  assert.equal(r.ok, true);
  const left = fs.readdirSync(backups).sort();
  // 本次备份 + 最近 2 份旧备份；doctor 的最近 3 份；用户自己的目录保留
  assert.deepEqual(left, [...old.slice(2), path.basename(r.backupDir), ...doc.slice(1), "my-own-backup"].sort());

  // 暂存目录：旧 key 闲置超过 1 小时才删；刚用过的旧 key 与非 key 名称保留
  const stage = D.stageDir(f.home);
  const idle = path.join(stage, "a".repeat(64));
  const busy = path.join(stage, "b".repeat(64));
  const other = path.join(stage, "notes");
  for (const d of [idle, busy, other]) fs.mkdirSync(d, { recursive: true });
  const past = new Date(Date.now() - 2 * 3600000);
  fs.utimesSync(idle, past, past);
  fs.utimesSync(other, past, past);
  let installed = false;
  const o = f.use((cmd) => {
    if (cmd === "list") return listed(installed ? [entry] : []);
    if (cmd === "install") installed = true;
    return { ok: true, output: "" };
  });
  fs.rmSync(f.dst, { recursive: true, force: true });
  await D.installDesktopPlugin(o);
  const names = fs.readdirSync(stage);
  assert.equal(names.includes(path.basename(idle)), false);
  assert.ok(names.includes(path.basename(busy)));
  assert.ok(names.includes("notes"));
  assert.equal(names.filter((n) => /^[0-9a-f]{64}$/.test(n)).length, 2);
});
