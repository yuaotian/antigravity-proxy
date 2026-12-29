// 桌面客户端主进程钩子单测：钩子原文在 DLL 源码 src/ide/ClientHookJs.hpp 的原始字符串里，提取后用假的 electron 运行
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const REPO = path.resolve(__dirname, "..", "..", "..");

/** 提取函数返回的原始字符串；长脚本拆成多个相邻的原始字符串（编译期拼接），这里按同样顺序拼回 */
function rawString(name) {
  const src = fs.readFileSync(path.join(REPO, "src", "ide", "ClientHookJs.hpp"), "utf8");
  const start = src.indexOf(`inline const char* ${name}()`);
  assert.ok(start >= 0, `缺少 ${name}`);
  const OPEN = 'R"AGPJS(', CLOSE = ')AGPJS"';
  const parts = [];
  let open = src.indexOf(OPEN, start) + OPEN.length;
  for (;;) {
    const close = src.indexOf(CLOSE, open);
    parts.push(src.slice(open, close));
    // 相邻段之间只允许空白与 // 注释
    const next = /^(?:\s|\/\/[^\n]*\n)*R"AGPJS\(/.exec(src.slice(close + CLOSE.length));
    if (!next) break;
    open = close + CLOSE.length + next[0].length;
  }
  return parts.join("");
}

/** 假的 webContents：记录被注入的代码 */
function fakeWc(url, type = "window") {
  const handlers = {};
  const executed = [];
  return {
    handlers,
    executed,
    isDestroyed: () => false,
    getType: () => type,
    getURL: () => url,
    on: (ev, fn) => { handlers[ev] = fn; },
    mainFrame: { executeJavaScript: (code) => { executed.push(code); return Promise.resolve(); } },
  };
}

/** 在临时用户目录里布置常驻登记、语言偏好、数据桥登记与插件脚本，返回临时用户目录 */
function setup({ lang = "zh-cn", summary = true, scripts, bridges = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-client-hook-"));
  const root = path.join(home, ".gemini", "antigravity-proxy");
  const ext = path.join(home, "ext", "yuaotian.antigravity-proxy-9.9.9");
  const shared = path.join(ext, "lib", "shared");
  const media = path.join(ext, "media");
  fs.mkdirSync(path.join(root, "summary-bridge"), { recursive: true });
  // IDE 遗留登记保留作负对照，只有桌面自带资源与桌面桥能驱动当前浮窗。
  const desktop = path.join(home, ".gemini", "config", "plugins", "antigravity-proxy-monitor");
  fs.mkdirSync(path.join(root, "desktop-summary-bridge"), { recursive: true });
  fs.mkdirSync(path.join(desktop, "shared"), { recursive: true });
  fs.mkdirSync(path.join(desktop, "media"), { recursive: true });
  fs.writeFileSync(path.join(desktop, "shared", "summary-core.js"), "window.DESKTOP_CORE_LOADED=1;");
  // 账号白名单核心（可选）：存在时必须排在页面之前，页面启动时就地读取 window.AGPAccountCore
  fs.writeFileSync(path.join(desktop, "shared", "account-core.js"), "window.DESKTOP_ACCOUNT_LOADED=1;");
  fs.writeFileSync(path.join(desktop, "media", "summary-page.js"), "window.DESKTOP_PAGE_LOADED=1;");
  fs.mkdirSync(path.join(shared, "i18n-dict"), { recursive: true });
  fs.mkdirSync(media, { recursive: true });
  fs.writeFileSync(path.join(shared, "i18n-engine-core.js"), "/*CORE*/");
  fs.writeFileSync(path.join(shared, "dom-translator.js"), "globalThis.__AGP_I18N_ENGINE__={start(){},stopActive(){}};");
  fs.writeFileSync(path.join(shared, "i18n-dict", "zh-cn.json"), JSON.stringify({ exact: { Settings: "设置" }, templates: [] }));
  fs.writeFileSync(path.join(media, "summary-core.js"), "window.CORE_LOADED=1;");
  fs.writeFileSync(path.join(media, "summary-page.js"), "window.PAGE_LOADED=1;");
  const reg = {
    v: 1,
    i18n: { core: path.join(shared, "i18n-engine-core.js"), engine: path.join(shared, "dom-translator.js"), dictDir: path.join(shared, "i18n-dict") },
    summary: { enabled: summary, scripts: scripts || [path.join(media, "summary-core.js"), path.join(media, "summary-page.js")], config: { clientPlacement: "dock", lang: "zh-cn" } },
  };
  fs.writeFileSync(path.join(root, "client-hook.json"), JSON.stringify(reg));
  if (lang) fs.writeFileSync(path.join(root, "i18n-pref.json"), JSON.stringify({ lang }));
  for (const b of bridges) {
    fs.writeFileSync(path.join(root, "desktop-summary-bridge", `bridge-${b.pid}.json`), JSON.stringify({ v: 1, kind: "desktop", desktopOwnerPid: process.pid, token: "ac".repeat(24), updatedAt: Date.now(), ...b }));
    fs.writeFileSync(path.join(root, "summary-bridge", `bridge-${b.pid}.json`), JSON.stringify({ v: 1, token: "ab".repeat(24), updatedAt: Date.now(), ...b }));
  }
  return home;
}

/** 用假的 electron 运行钩子；fs.watch 换成空实现，避免测试进程被目录监听挂住 */
function runHook(home, { ready = false, preset = [], clock = {} } = {}) {
  const handlers = {};
  const wcs = [];
  // 记录钩子追加的 Chromium 命令行开关；preset 模拟启动参数里已有的开关
  const appended = [];
  const commandLine = { appendSwitch: (k, v) => appended.push([k, v]), hasSwitch: (k) => preset.includes(k) };
  const fakeElectron = {
    app: { on: (ev, fn) => { handlers[ev] = fn; }, whenReady: () => Promise.resolve(), getAppPath: () => "asar", getVersion: () => "2.36.0", isReady: () => ready, commandLine },
    webContents: { getAllWebContents: () => wcs },
  };
  // 隔离：homedir / tmpdir 指向临时目录；execPath 指向临时“客户端目录”，钩子读取客户端 logs 里的加载状态时不会碰到真实机器上的文件
  const fakeOs = { ...os, homedir: () => home, tmpdir: () => path.join(home, "tmp") };
  const fakeProcess = new Proxy(process, { get: (t, k) => (k === "execPath" ? path.join(home, "client", "Antigravity.exe") : Reflect.get(t, k)) });
  const fakeFs = { ...fs, watch: () => ({ on() {} }) };
  const req = (m) => (m === "electron" ? fakeElectron : m === "os" ? fakeOs : m === "fs" ? fakeFs : require(m));
  const intervals = [];
  vm.runInNewContext(rawString("HookScript"), {
    require: req,
    process: fakeProcess,
    console,
    Buffer,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => { const h = setInterval(fn, ms); intervals.push(h); return h; },
    ...clock,
  }, { filename: "agp-client-hook.cjs" });
  return {
    handlers,
    appended,
    open: (wc) => { wcs.push(wc); handlers["web-contents-created"]({}, wc); },
    domReady: (wc) => wc.handlers["dom-ready"](),
    stop: () => intervals.forEach(clearInterval),
  };
}

/** 在临时客户端目录写 config.json（undefined 表示不写），运行钩子，返回追加的开关、login 处理器与钩子日志 */
function proxyRun(config, opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agp-client-proxy-"));
  try {
    fs.mkdirSync(path.join(home, "client"), { recursive: true });
    if (config !== undefined) fs.writeFileSync(path.join(home, "client", "config.json"), (opts.bom ? "\uFEFF" : "") + JSON.stringify(config));
    const hook = runHook(home, opts);
    hook.stop();
    let log = "";
    try { log = fs.readFileSync(path.join(home, ".gemini", "antigravity-proxy", "desktop-summary-bridge", "client-hook.log"), "utf8"); } catch { /* 没写日志 */ }
    return { switches: Object.fromEntries(hook.appended), login: hook.handlers.login, log };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** 与安装默认值一致的客户端配置（SOCKS5 127.0.0.1:7890，路由开启、默认走代理、私网直连） */
const baseConfig = (over = {}) => ({
  proxy: { host: "127.0.0.1", port: 7890, type: "socks5", username: "", password: "", ...(over.proxy || {}) },
  proxy_rules: { routing: { enabled: true, default_action: "proxy", use_default_private: true, rules: [], ...(over.routing || {}) } },
});

/** 打开一个主界面并触发 dom-ready，返回被注入的代码列表（临时目录用完即删） */
function loadHub(opts) {
  const home = setup(opts);
  const hook = runHook(home);
  try {
    const hub = fakeWc("https://127.0.0.1:14119/");
    hook.open(hub);
    hook.domReady(hub);
    return hub.executed;
  } finally {
    hook.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("客户端钩子：主界面下发翻译与摘要；webview、非回环地址一律不碰", () => {
  const home = setup({ bridges: [{ pid: process.pid, port: 51234 }, { pid: 999999, port: 1 }] });
  const hook = runHook(home);
  try {
    const hub = fakeWc("https://127.0.0.1:14119/");
    // 客户端 2.40 起主界面改为 http（#221），同样要下发
    const httpHub = fakeWc("http://127.0.0.1:17653/");
    const others = [
      fakeWc("https://127.0.0.1:14119/", "webview"),
      fakeWc("http://127.0.0.1:17653/", "webview"),
      fakeWc("http://localhost:17653/"),
      fakeWc("https://example.com/"),
      fakeWc("https://127.0.0.1.evil.com:1234/"),
      fakeWc("http://127.0.0.1.evil.com:1234/"),
    ];
    for (const wc of [hub, httpHub, ...others]) { hook.open(wc); hook.domReady(wc); }
    for (const wc of others) assert.equal(wc.executed.length, 0);
    assert.equal(hub.executed.length, 2);
    assert.deepEqual(httpHub.executed, hub.executed, "http 主界面与 https 主界面下发内容一致");
    const [i18n, summary] = hub.executed;
    assert.match(i18n, /start\(p\.dict,p\.opts\)/);
    assert.ok(i18n.includes("设置") && i18n.includes("/*CORE*/"));
    assert.ok(i18n.includes('"key":"zh-cn:n:1:0"'));
    assert.match(summary, /__AGP_SUMMARY_HOST=\{"kind":"client"/);
    assert.doesNotMatch(summary, /clientPlacement|window.CORE_LOADED|window.PAGE_LOADED/);
    assert.ok(summary.includes("DESKTOP_CORE_LOADED") && summary.indexOf("DESKTOP_CORE_LOADED") < summary.indexOf("DESKTOP_PAGE_LOADED"), "桌面包 core 必须先于 page");
    assert.ok(summary.indexOf("DESKTOP_CORE_LOADED") < summary.indexOf("DESKTOP_ACCOUNT_LOADED") && summary.indexOf("DESKTOP_ACCOUNT_LOADED") < summary.indexOf("DESKTOP_PAGE_LOADED"), "桌面包 core → account → page");
    assert.ok(!summary.includes("ab".repeat(24)), "不把 IDE 登记的令牌交给桌面");
    assert.ok(summary.includes('"port":51234'));
    // 登记里进程已退出的数据桥不下发
    assert.doesNotMatch(summary, /"port":1[,}]/);
    const log = fs.readFileSync(path.join(home, ".gemini", "antigravity-proxy", "desktop-summary-bridge", "client-hook.log"), "utf8");
    assert.match(log, /主界面加载完成/);
  } finally {
    hook.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("客户端钩子：语言偏好为 off 或缺失时只下发还原脚本，不启动翻译引擎", () => {
  for (const lang of ["off", null]) {
    const codes = loadHub({ lang });
    assert.match(codes[0], /stopActive\(true\)/);
    assert.doesNotMatch(codes[0], /\.start\(/);
  }
});

test("客户端钩子：登记的服务进程存活但不属于当前桌面主进程时，不下发其令牌", () => {
  const list = loadHub({ lang: "off", bridges: [{ pid: process.pid, port: 51234, desktopOwnerPid: 1 }] });
  assert.match(list.at(-1), /__agpSummary.destroy/);
  assert.doesNotMatch(list.at(-1), /51234|DESKTOP_PAGE_LOADED/);
});

test("#216：同端口桥归属变化或令牌更新时刷新摘要，普通心跳不重挂", async (t) => {
  const pid = process.pid;
  const home = setup({ bridges: [{ pid, port: 51234, desktopOwnerPid: pid + 1 }] });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".gemini", "antigravity-proxy", "desktop-summary-bridge");
  const regPath = path.join(dir, 'bridge-' + pid + '.json');
  const reg = JSON.parse(fs.readFileSync(regPath, "utf8"));
  let poll, flush;
  const hook = runHook(home, { clock: {
    setInterval: (fn) => { poll = fn; }, setTimeout: (fn) => { flush = fn; },
  } });
  await new Promise(setImmediate);
  const hub = fakeWc("http://127.0.0.1:4000/");
  hook.open(hub);
  hook.domReady(hub);
  assert.match(hub.executed.at(-1), /__agpSummary.destroy/);
  const update = (fields) => {
    fs.writeFileSync(regPath, JSON.stringify(Object.assign(reg, fields)));
    poll(); flush();
  };
  update({ desktopOwnerPid: pid });
  assert.match(hub.executed.at(-1), /DESKTOP_PAGE_LOADED/);
  const count = hub.executed.length;
  update({ updatedAt: reg.updatedAt + 1 });
  assert.equal(hub.executed.length, count);
  update({ token: "de".repeat(24) });
  assert.ok(hub.executed.at(-1).includes(reg.token));
  update({ desktopOwnerPid: pid + 1 });
  assert.match(hub.executed.at(-1), /__agpSummary.destroy/);
  const log = fs.readFileSync(path.join(dir, "client-hook.log"), "utf8");
  assert.match(log, /无本端数据桥/);
  assert.doesNotMatch(log, /51234|(?:de){24}|(?:ac){24}/);
});

test("#216：摘要资源缺失与零桥分开记录，日志不带资源路径或认证信息", (t) => {
  const home = setup({ bridges: [{ pid: process.pid, port: 51234 }] });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.unlinkSync(path.join(home, ".gemini", "config", "plugins", "antigravity-proxy-monitor", "media", "summary-page.js"));
  const hook = runHook(home);
  const hub = fakeWc("http://127.0.0.1:4000/");
  hook.open(hub);
  hook.domReady(hub);
  hook.stop();
  assert.match(hub.executed.at(-1), /__agpSummary.destroy/);
  const log = fs.readFileSync(path.join(home, ".gemini", "antigravity-proxy", "desktop-summary-bridge", "client-hook.log"), "utf8");
  assert.match(log, /数据桥 1 个.*摘要页面缺失/);
  assert.doesNotMatch(log, /summary-page[.]js|51234|(?:ac){24}/);
});

test("客户端钩子：没有活跃桌面桥时只清理旧界面，不接受旧 IDE 登记的配置或脚本路径", () => {
  for (const opts of [{ summary: false }, { scripts: ["C:/evil/summary-core.js", "C:/evil/summary-page.js"] }]) {
    const codes = loadHub({ lang: "off", ...opts });
    const summary = codes[codes.length - 1];
    assert.match(summary, /__agpSummary\.destroy/);
    assert.doesNotMatch(summary, /CORE_LOADED|PAGE_LOADED/);
  }
});

/** 在临时“客户端目录”的 logs 里写 DLL 的加载状态（与 DLL 的真实位置一致） */
function writeStatus(home, o) {
  const dir = path.join(home, "client", "logs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "load-status.json"), JSON.stringify({ v: 1, identity: "C:/x/version.dll|size=0:1", success: true, pid: 1, process: "Antigravity.exe", time: 1000, ...o }));
}

/** 打开主界面并触发 dom-ready，返回其中的加载提示代码（没有则 undefined） */
function toastOf(hook) {
  const hub = fakeWc("https://127.0.0.1:14119/");
  hook.open(hub);
  hook.domReady(hub);
  return hub.executed.find((c) => c.includes("agp-load-toast"));
}

test("客户端钩子：加载状态在主界面用页面内提示，成功按版本只提示一次，失败按时间戳每个新状态提示一次", () => {
  const home = setup({ lang: "zh-cn" });
  const hook = runHook(home);
  try {
    assert.equal(toastOf(hook), undefined, "没有状态文件时不提示");
    writeStatus(home, {});
    const ok = toastOf(hook);
    assert.ok(ok);
    assert.doesNotThrow(() => new vm.Script(ok, { filename: "agp-load-toast.js" }));
    assert.ok(ok.includes("代理补丁已生效") && ok.includes("#22c55e"));
    assert.ok(ok.includes("setTimeout(function(){d.remove()},8000)"), "成功提示自动消失");
    const seenFile = path.join(home, ".gemini", "antigravity-proxy", "client-load-seen.json");
    assert.equal(JSON.parse(fs.readFileSync(seenFile, "utf8")).identity, "C:/x/version.dll|size=0:1");
    assert.equal(toastOf(hook), undefined, "同一版本不重复提示");
    writeStatus(home, { identity: "C:/x/version.dll|size=0:2", time: 2000 });
    assert.ok(toastOf(hook), "换了新版 DLL 再提示一次");

    writeStatus(home, { identity: "C:/x/version.dll|size=0:2", success: false, time: 5000 });
    const fail = toastOf(hook);
    assert.ok(fail && fail.includes("BYPASS") && fail.includes("#ef4444"));
    assert.ok(!fail.includes("setTimeout"), "失败提示需要手动关闭");
    assert.equal(toastOf(hook), undefined, "同一次失败不重复提示");
    writeStatus(home, { identity: "C:/x/version.dll|size=0:2", success: false, time: 6000 });
    assert.ok(toastOf(hook), "新的失败状态再提示");
    writeStatus(home, { identity: "C:/x/version.dll|size=0:2", time: 7000 });
    assert.equal(toastOf(hook), undefined, "失败后恢复成功，已提示过的版本不重复提示");
  } finally {
    hook.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("客户端钩子：界面语言为 off 时提示用英文；格式不符的状态文件一律忽略", () => {
  const home = setup({ lang: "off" });
  const hook = runHook(home);
  try {
    for (const bad of [{ v: 2 }, { identity: "" }, { success: "yes" }, { time: "1" }]) {
      writeStatus(home, bad);
      assert.equal(toastOf(hook), undefined, JSON.stringify(bad));
    }
    writeStatus(home, {});
    const t = toastOf(hook);
    assert.ok(t && t.includes("loaded successfully"));
  } finally {
    hook.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("入口模板与钩子：先改回 AppPath 再加载钩子和原入口；钩子不联网、不起子进程", () => {
  const entry = rawString("EntryTemplate").split("{{MAIN}}").join("dist/main.js");
  assert.doesNotThrow(() => new vm.Script(entry, { filename: "agp-client-entry.cjs" }));
  const a = entry.indexOf("setAppPath(asarDir)");
  const b = entry.indexOf('require("./agp-client-hook.cjs")');
  const c = entry.indexOf('require(path.join(asarDir, "dist/main.js"))');
  assert.ok(a > 0 && a < b && b < c, "加载顺序应为：改回 AppPath → 钩子 → 原入口");
  assert.match(entry, /agp-original-main: dist\/main\.js/);
  const hook = rawString("HookScript");
  assert.doesNotThrow(() => new vm.Script(hook, { filename: "agp-client-hook.cjs" }));
  assert.doesNotMatch(hook, /require\("(?:https?|net|tls|child_process)"\)/);
});

test("钩子源码：每段原始字符串不超过 16000 字节（MSVC 单个字符串字面量上限约 16 KB，超了要再拆段）", () => {
  for (const f of ["ClientHookJs.hpp", "ConversationSummaryHookJs.hpp"]) {
    const src = fs.readFileSync(path.join(REPO, "src", "ide", f), "utf8");
    for (const m of src.matchAll(/R"AGPJS\(([\s\S]*?)\)AGPJS"/g)) assert.ok(Buffer.byteLength(m[1]) < 16000, `${f} 有一段 ${Buffer.byteLength(m[1])} 字节`);
  }
});

test("渲染端代理：默认 SOCKS5 配置在就绪前加 proxy-server 与直连名单（<local> + 与 DLL 一致的私网网段），容忍 BOM", () => {
  const r = proxyRun(baseConfig(), { bom: true });
  assert.equal(r.switches["proxy-server"], "socks5://127.0.0.1:7890");
  const bypass = r.switches["proxy-bypass-list"].split(";");
  for (const x of ["<local>", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "169.254.0.0/16", "fc00::/7", "fe80::/10", "::1/128"]) assert.ok(bypass.includes(x), x);
  assert.equal(r.login, undefined);
  assert.match(r.log, /渲染端网络经 socks5:\/\/127\.0\.0\.1:7890/);
  // IPv6 地址加方括号；路由关闭时不加私网网段，只留 <local>
  const v6 = proxyRun(baseConfig({ proxy: { host: "::1" }, routing: { enabled: false } }));
  assert.equal(v6.switches["proxy-server"], "socks5://[::1]:7890");
  assert.equal(v6.switches["proxy-bypass-list"], "<local>");
});

test("渲染端代理：端口为 0、路由默认直连、SOCKS5 带认证、缺少或损坏的 config.json 时不设开关，并写明原因（不写密码）", () => {
  for (const [cfg, why] of [
    [baseConfig({ proxy: { port: 0 } }), /已禁用代理/],
    [baseConfig({ routing: { default_action: "direct" } }), /默认动作为直连/],
    [baseConfig({ proxy: { username: "u", password: "s3cret" } }), /SOCKS5 代理带认证/],
    [baseConfig({ proxy: { type: "https" } }), /不支持的代理类型/],
    [undefined, /读取 .*config\.json 失败/],
  ]) {
    const r = proxyRun(cfg);
    assert.deepEqual(r.switches, {});
    assert.match(r.log, why);
    assert.doesNotMatch(r.log, /s3cret/);
  }
});

test("渲染端代理：启动参数已指定代理、或客户端已就绪时不覆盖", () => {
  const preset = proxyRun(baseConfig(), { preset: ["proxy-server"] });
  assert.deepEqual(preset.switches, {});
  assert.match(preset.log, /启动参数已指定代理/);
  assert.deepEqual(proxyRun(baseConfig(), { ready: true }).switches, {});
});

test("渲染端代理：HTTP 代理带认证时只应答本代理的认证质询，日志不含密码", () => {
  const r = proxyRun(baseConfig({ proxy: { type: "http", port: 8080, username: "u", password: "s3cret" } }));
  assert.equal(r.switches["proxy-server"], "http://127.0.0.1:8080");
  assert.doesNotMatch(r.log, /s3cret/);
  const call = (info) => {
    let prevented = false, creds = null;
    r.login({ preventDefault: () => { prevented = true; } }, null, {}, info, (u, p) => { creds = [u, p]; });
    return { prevented, creds };
  };
  assert.deepEqual(call({ isProxy: false, host: "127.0.0.1", port: 8080 }), { prevented: false, creds: null });
  assert.deepEqual(call({ isProxy: true, host: "10.0.0.2", port: 8080 }), { prevented: false, creds: null });
  assert.deepEqual(call({ isProxy: true, host: "127.0.0.1", port: 8080 }), { prevented: true, creds: ["u", "s3cret"] });
});

test("渲染端代理：路由规则里的直连域名 / CIDR 按 DLL 语义映射；代理规则、停用规则、非法项与 ? 通配一律不进直连名单", () => {
  const r = proxyRun(baseConfig({ routing: { use_default_private: false, rules: [
    { action: "direct", domains: [".corp.example.com", "intranet.local", "*.cdn.test", "bad;evil.com", "a?.com"], ip_cidrs_v4: ["100.64.0.0/10"], ip_cidrs_v6: ["2001:db8::/32"] },
    { action: "proxy", domains: ["x.com"] },
    { action: "direct", enabled: false, domains: ["off.com"] },
  ] } }));
  assert.deepEqual(r.switches["proxy-bypass-list"].split(";"), ["<local>", "corp.example.com", "*.corp.example.com", "intranet.local", "*.cdn.test", "100.64.0.0/10", "2001:db8::/32"]);
});

test("客户端钩子：提示词优化页面存在才加载，排在摘要之前、单独 try 包住并下发自己的数据桥变量；缺失时只清理旧界面", () => {
  const run = (withOpt) => {
    const home = setup({ bridges: [{ pid: process.pid, port: 51234 }] });
    const media = path.join(home, ".gemini", "config", "plugins", "antigravity-proxy-monitor", "media");
    if (withOpt) fs.writeFileSync(path.join(media, "prompt-optimizer-page.js"), "window.DESKTOP_OPT_LOADED=1;");
    const hook = runHook(home);
    try {
      const hub = fakeWc("https://127.0.0.1:14119/");
      hook.open(hub);
      hook.domReady(hub);
      return hub.executed[1];
    } finally {
      hook.stop();
      fs.rmSync(home, { recursive: true, force: true });
    }
  };
  const code = run(true);
  assert.match(code, /__AGP_OPT_HOST=\{"kind":"client"\};window\.__AGP_OPT_BRIDGES=\[[^\]]*"port":51234/);
  assert.ok(code.indexOf("DESKTOP_OPT_LOADED") < code.indexOf("DESKTOP_CORE_LOADED"), "优化页面排在摘要之前");
  assert.match(code, /try\{\nwindow\.DESKTOP_OPT_LOADED=1;\n\}catch\(e\)\{\}/);
  const without = run(false);
  assert.match(without, /__agpOptimizer\.destroy/);
  assert.doesNotMatch(without, /__AGP_OPT_BRIDGES/);
  // 没有活跃桌面桥：两个界面都清理
  assert.match(loadHub({ summary: false })[1], /__agpOptimizer\.destroy[\s\S]*__agpSummary\.destroy/);
});
