// 临时用户目录和真实回环传输；不接触安装目录、实测会话或全局设置。
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createDesktopSummary, resolveDataDir, matchDesktopOwner } = require("../../desktop-plugin/desktop-summary");
const Core = require("../../shared/summary-core");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-summary-owner-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dataDir = path.join(home, "private-data");
  const root = path.join(home, ".gemini", "antigravity-proxy");
  const legacy = path.join(root, "client-hook.json");
  fs.mkdirSync(root, { recursive: true });
  return { home, dataDir, root, legacy };
}
const on = Core.serializeFields;
test("桌面所有者只认同安装根两跳：IDE、错误路径、循环、缺失、超出已知层级均不绑定", () => {
  const dir = "C:/Apps/Antigravity", pp = 91;
  const ls = { ProcessId: pp, ParentProcessId: 99, Name: "language_server.exe", ExecutablePath: dir + "/resources/bin/language_server.exe" };
  const ag = { ProcessId: 99, ParentProcessId: 2, Name: "Antigravity.exe", ExecutablePath: dir + "/Antigravity.exe" };
  const match = (rows) => matchDesktopOwner(rows, pp, [dir]);
  assert.equal(match([ls, ag]), 99);
  assert.equal(match([{ ...ls, Name: "agy.exe" }, { ...ag, Name: "Antigravity IDE.exe" }]), null);
  assert.equal(match([{ ...ls, ExecutablePath: "C:/Other/language_server.exe" }, ag]), null);
  assert.equal(match([ls, { ...ag, ExecutablePath: "C:/Other/Antigravity.exe" }]), null);
  assert.equal(match([ls, { ...ag, ProcessId: 100 }]), null);
  assert.equal(match([{ ...ls, ParentProcessId: pp }, { ...ag, ProcessId: pp }]), null);
  assert.equal(match([ls, ag, ag]), null); assert.equal(match([ls]), null); assert.equal(match(null), null);
});

test("不能证明真实桌面实例时无登记、无监听，同时保留本端设置读写", async (t) => {
  const f = fixture(t);
  let checked = 0;
  const d = createDesktopSummary({ ...f, inspectOwner: async () => { checked++; return null; } });
  assert.deepEqual(await Promise.all([d.start(), d.start()]), [0, 0]);
  assert.equal(checked, 1);
  assert.equal(fs.existsSync(path.join(f.root, "desktop-summary-bridge")), false);
  assert.equal(d.getHostMeta("session-a").quota.status, "unavailable");
  assert.equal((await d.saveConfig({ style: "b" })).ok, true);
  d.dispose();
});
test("独立迁移/重启：保留空勾选、顺序和用户价格，不冻结内置价目或再次导入旧配置", async (t) => {
  const f = fixture(t);
  const old = Core.sanitizeConfig({ style: "d", unit: "en", clientTitleFields: [], clientUsageFields: ["tps", "qw"], prices: { custom: { input: 4, cacheRead: 2, output: 3 } } });
  fs.writeFileSync(f.legacy, JSON.stringify({ summary: { config: old } }));
  const d = createDesktopSummary(f);
  const c = d.getConfig();
  assert.deepEqual(on(c.clientTitleFields), []);
  assert.deepEqual(on(c.clientUsageFields), ["tps", "qw"]);
  assert.equal(Object.hasOwn(c, "titleFields"), false);
  assert.deepEqual(d.getUsage().prices.user, { custom: { input: 4, cacheRead: 2, output: 3 } });
  assert.equal(Object.hasOwn(d.getUsage().config.defaults, "usageFields"), false);
  assert.equal(d.getUsage("en").config.names.title.ctx, Core.fieldName("title", "ctx", "en"));
  // 面板语言随设置下发（auto 的解析结果），不再依赖英文宿主的 locale
  assert.ok(["zh", "en", "ru"].includes(d.getConfig().lang));
  assert.equal(d.getConfig().clientUiLang, "auto");
  for (const k of ["titleFields", "usageFields", "__foreign__"]) {
    assert.equal((await d.saveConfig({ [k]: [], style: "b" })).ok, false);
    assert.equal(d.getConfig().style, "d");
  }
  fs.writeFileSync(f.legacy, JSON.stringify({ summary: { config: { style: "a", clientTitleFields: ["io"] } } }));
  assert.deepEqual(await d.saveConfig({ clientUsageFields: [{ id: "qw", on: true }, { id: "tps", on: false }] }), { ok: true });
  const fresh = createDesktopSummary(f).getConfig();
  assert.deepEqual(on(fresh.clientUsageFields), ["qw"]);
  assert.deepEqual(on(fresh.clientTitleFields), []);
  assert.equal(fresh.style, "d");
  assert.equal(resolveDataDir("$" + "{PLUGIN_DATA}", f.dataDir, f.home), f.dataDir);
  assert.notEqual(resolveDataDir("relative", undefined, f.home), f.dataDir);
  fs.writeFileSync(path.join(f.dataDir, "summary-settings.json"), "keep-broken");
  assert.deepEqual(await d.saveConfig({ style: "b" }), { ok: false, reason: "settings_io" });
  assert.equal(fs.readFileSync(path.join(f.dataDir, "summary-settings.json"), "utf8"), "keep-broken");
});

test("并发进程写不同配置键：持锁重读保留相邻字段；中途退出的锁可恢复", async (t) => {
  const f = fixture(t);
  const d = createDesktopSummary(f);
  d.getConfig();
  const file = path.join(f.dataDir, "summary-settings.json");
  fs.writeFileSync(file + ".lock", "99999999");
  const { execFile } = require("node:child_process");
  const script = 'require(process.argv[1]).createDesktopSummary(JSON.parse(process.argv[2])).saveConfig(JSON.parse(process.argv[3])).then(r => process.exit(r.ok ? 0 : 1))';
  const run = (patch) => new Promise((resolve, reject) => execFile(process.execPath, ["-e", script, require.resolve("../../desktop-plugin/desktop-summary"), JSON.stringify(f), JSON.stringify(patch)], { windowsHide: true }, e => e ? reject(e) : resolve()));
  await Promise.all([run({ style: "c" }), run({ unit: "en" }), run({ clientTitleFields: [] }), run({ clientUsageFields: ["qOther"] })]);
  const cfg = d.getConfig();
  assert.equal(cfg.style, "c"); assert.equal(cfg.unit, "en");
  assert.deepEqual(on(cfg.clientTitleFields), []); assert.deepEqual(on(cfg.clientUsageFields), ["qOther"]);
  assert.deepEqual(fs.readdirSync(f.dataDir), ["summary-settings.json"]);
});

test("活动只跟随已证实的桌面面板绑定：阻止未绑定、同 ID 异宿主、失联、暂停和切换迟到读取", async (t) => {
  const f = fixture(t), hostSource = "desktop", sessionId = "session-a";
  let present = false;
  const reader = { listCandidates: () => present ? [{hostSource, sessionId, status: "active"}] : [],
    readSessionSnapshot: () => ({hostSource, sessionId, status: "active", totals: {}, requests: []}) };
  const srv = require("../../desktop-plugin/server").createDesktopMcpServer({ ...f, stateDir: path.join(f.home, "state"), sessionReader: reader, proxyInfoProvider: () => ({}) });
  const selection = { panelId: "p-1", hostSource, sessionId };
  const call = async (name, patch = {}) => (await srv.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { ...selection, ...patch } } })).result.structuredContent;
  const act = async (p = {}) => (await call("monitor_get_session_activity", p)).activity;
  // 模型能打开全局视图，但即使猜到 panelId 也不能用额外参数改已有面板绑定。
  const clash = await srv.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "open_session_monitor", arguments: selection } });
  assert.equal(clash.error.code, -32602);
  assert.equal(await act(), null);
  await call("monitor_get_snapshot");
  assert.equal(await act(), null, "仅调用 bind 但没有匹配候选不能启用读取");
  present = true;
  await call("monitor_get_snapshot");
  assert.equal((await act()).sessionId, sessionId);
  assert.equal(await act({ panelId: "p-2" }), null);
  assert.equal(await act({ hostSource: "ide" }), null);
  assert.equal(await act({ sessionId: "session-b" }), null);
  await call("monitor_get_snapshot", { paused: true });
  assert.equal(await act(), null);
  present = false;
  await call("monitor_get_snapshot", { paused: false });
  assert.equal(await act(), null, "失联时保留的旧快照不表示当前仍有观测");
});

test("桌面桥独立鉴权、宿主身份、会话选择、生命周期与禁用跨端动作", async (t) => {
  const f = fixture(t), ids = [];
  const data = { session: (id, _, host) => { ids.push([id, host]); return { id }; }, periods: () => ({}), today: () => ({}), daily: () => ({} ) };
  const d = createDesktopSummary({ ...f, data, inspectOwner: async () => 60480 });
  t.after(() => d.dispose());
  const [p, p2] = await Promise.all([d.start(), d.start()]);
  assert.equal(p, p2);
  const registry = path.join(f.root, "desktop-summary-bridge", "bridge-" + process.pid + ".json");
  const reg = JSON.parse(fs.readFileSync(registry, "utf8"));
  assert.equal(reg.kind, "desktop");
  assert.equal(reg.desktopOwnerPid, 60480);
  assert.equal(reg.port, p);
  const call = (route, opts = {}) => fetch("http://127.0.0.1:" + p + route, { method: opts.body ? "POST" : "GET", headers: { "x-agp-token": opts.token ?? reg.token, origin: opts.origin || "https://127.0.0.1:30000", "content-type": "application/json" }, body: opts.body && JSON.stringify(opts.body) });
  // 客户端 2.40 起主界面改为 http（#221）：桌面桥两种协议都接受，非回环来源仍拒绝；宿主隔离靠令牌
  assert.equal((await call("/v1/config", { origin: "http://127.0.0.1:30000" })).status, 200);
  assert.equal((await call("/v1/config", { origin: "http://localhost:30000" })).status, 403);
  assert.equal((await call("/v1/config", { origin: "https://example.com" })).status, 403);
  assert.equal((await call("/v1/config", { origin: "http://127.0.0.1:30000", token: "wrong" })).status, 401);
  assert.equal((await call("/v1/config", { token: "wrong" })).status, 401);
  assert.equal((await call("/v1/config", { body: { clientTitleFields: [], titleFields: [] } })).status, 400);
  assert.equal((await call("/v1/config", { body: { clientTitleFields: [] } })).status, 200);
  assert.deepEqual(on(d.getConfig().clientTitleFields), []);
  // 面板语言经桥写入后，回包与 GET 都带解析后的 lang
  const saved = await (await call("/v1/config", { body: { clientUiLang: "ru" } })).json();
  assert.equal(saved.config.clientUiLang, "ru");
  assert.equal(saved.config.lang, "ru");
  assert.equal((await (await call("/v1/config")).json()).config.lang, "ru");
  assert.equal((await call("/v1/session?id=sess-001")).status, 200);
  assert.deepEqual(ids, [["sess-001", "desktop"]]);
  assert.equal((await call("/v1/action", { body: { type: "openMonitor" } })).status, 404);
  assert.equal(fs.existsSync(path.join(f.root, "summary-bridge")), false);
  d.dispose();
  assert.equal(fs.existsSync(registry), false);
});

test("普通父进程仍提供完整 stdio 与 --data-dir 配置，但绝不公布桌面桥", { timeout: 10000 }, async (t) => {
  const f = fixture(t), state = path.join(f.home, "notice"), envData = path.join(f.home, "env-data");
  const proc = require("node:child_process").spawn(process.execPath, [require.resolve("../../desktop-plugin/server"), "--data-dir=" + f.dataDir, "--state-dir=" + state], {
    env: { ...process.env, HOME: f.home, USERPROFILE: f.home, PLUGIN_DATA: envData }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  const done = require("node:events").once(proc, "close");
  t.after(async () => { if (proc.exitCode === null && !proc.killed) proc.kill(); await done; });
  const reader = require("node:readline").createInterface({ input: proc.stdout });
  const next = require("node:events").once(reader, "line");
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "monitor_save_config", arguments: { style: "c" } } }) + "\n");
  assert.equal(JSON.parse((await next)[0]).result.structuredContent.configSaved.ok, true);
  const reg = path.join(f.root, "desktop-summary-bridge", "bridge-" + proc.pid + ".json");
  assert.equal(fs.existsSync(reg), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dataDir, "summary-settings.json"), "utf8")).settings.style, "c");
  assert.equal(fs.existsSync(path.join(state, "summary-settings.json")), false);
  assert.equal(fs.existsSync(envData), false);
  proc.stdin.end();
  const [code] = await done;
  assert.equal(code, 0);
  assert.equal(fs.existsSync(reg), false);
});

test("面板语言：clientUiLang 持久保存；auto 跟随界面翻译偏好；非法取值整笔拒绝", async (t) => {
  const f = fixture(t);
  const d = createDesktopSummary(f);
  // auto + 翻译偏好 zh-cn → 中文；ru → 俄文（与系统语言无关）
  fs.writeFileSync(path.join(f.root, "i18n-pref.json"), JSON.stringify({ lang: "zh-cn" }));
  assert.equal(d.getConfig().lang, "zh");
  fs.writeFileSync(path.join(f.root, "i18n-pref.json"), JSON.stringify({ lang: "ru" }));
  assert.equal(d.getConfig().lang, "ru");
  // 显式选择优先于翻译偏好，并在新实例（模拟重启）里保留
  assert.deepEqual(await d.saveConfig({ clientUiLang: "en" }), { ok: true });
  const fresh = createDesktopSummary(f).getConfig();
  assert.equal(fresh.clientUiLang, "en");
  assert.equal(fresh.lang, "en");
  assert.equal((await d.saveConfig({ clientUiLang: "fr" })).ok, false);
  assert.equal(createDesktopSummary(f).getConfig().clientUiLang, "en");
  d.dispose();
});

test("设置读取逐键容错：单个坏键回落默认值，其余设置照常生效，下一次保存后文件自愈", async (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.dataDir, { recursive: true });
  const file = path.join(f.dataDir, "summary-settings.json");
  // style 合法、clientTitleFields 含已不存在的字段、clientUiLang 非法
  fs.writeFileSync(file, JSON.stringify({ v: 1, settings: { style: "d", unit: "en", clientTitleFields: ["io", "gone-field"], clientUiLang: "xx", clientRailPinned: true } }));
  const d = createDesktopSummary(f);
  const c = d.getConfig();
  assert.equal(c.style, "d");
  assert.equal(c.unit, "en");
  assert.equal(c.clientRailPinned, true);
  assert.equal(c.clientUiLang, "auto");
  assert.deepEqual(on(c.clientTitleFields), on(Core.sanitizeConfig({}).clientTitleFields));
  // 之前整份校验失败会拒绝保存；现在可以保存，且坏键被清理
  assert.deepEqual(await d.saveConfig({ unit: "cn" }), { ok: true });
  const saved = JSON.parse(fs.readFileSync(file, "utf8")).settings;
  assert.equal(saved.style, "d");
  assert.equal(saved.unit, "cn");
  assert.equal(Object.hasOwn(saved, "clientUiLang"), false);
  assert.equal(Object.hasOwn(saved, "clientTitleFields"), false);
  d.dispose();
});

test("resolveUiLang：显式选择优先，auto 依次看翻译偏好、系统语言，最后回落中文", () => {
  assert.equal(Core.resolveUiLang("en", "zh-cn", "ru-RU"), "en");
  assert.equal(Core.resolveUiLang("auto", "zh-cn", "en-US"), "zh");
  assert.equal(Core.resolveUiLang("auto", "ru", "en-US"), "ru");
  assert.equal(Core.resolveUiLang("auto", "off", "en-US"), "en");
  assert.equal(Core.resolveUiLang("auto", "off", ""), "zh");
  assert.equal(Core.resolveUiLang(undefined, undefined, undefined), "zh");
  assert.equal(Core.sanitizeConfig({ clientUiLang: "fr" }).clientUiLang, "auto");
});
