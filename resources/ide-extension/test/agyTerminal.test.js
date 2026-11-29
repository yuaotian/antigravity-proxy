// 带代理的 agy 终端单元测试：node --test resources/ide-extension/test/agyTerminal.test.js
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { TERMINAL_NAME, buildProxyUrl, redactProxyUrl, buildProxyEnv, detectShell, buildPathEnv, buildTerminalSpec, prepareAgyLaunch, openAgyTerminal } = require("../lib/agyTerminal.js");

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

test("buildProxyUrl：socks5 用 socks5h，http 用 http，缺失或 port=0 返回空串", () => {
  assert.equal(buildProxyUrl({ type: "socks5", host: "127.0.0.1", port: 7890 }), "socks5h://127.0.0.1:7890");
  assert.equal(buildProxyUrl({ type: "http", host: "127.0.0.1", port: 7897 }), "http://127.0.0.1:7897");
  assert.equal(buildProxyUrl({ type: "socks5", host: "127.0.0.1", port: 0 }), "");
  assert.equal(buildProxyUrl({ type: "socks5", port: 7890 }), "");
  assert.equal(buildProxyUrl(null), "");
});

test("buildProxyUrl：凭据做 URL 编码，IPv6 地址加方括号", () => {
  assert.equal(
    buildProxyUrl({ type: "http", host: "h", port: 1, username: "a@b", password: "p@ss:w" }),
    "http://a%40b:p%40ss%3Aw@h:1",
  );
  assert.equal(buildProxyUrl({ type: "socks5", host: "::1", port: 1080 }), "socks5h://[::1]:1080");
});

test("redactProxyUrl：隐藏凭据，无凭据时原样返回", () => {
  assert.equal(redactProxyUrl("socks5h://u:p@127.0.0.1:7890"), "socks5h://***@127.0.0.1:7890");
  assert.equal(redactProxyUrl("http://127.0.0.1:7897"), "http://127.0.0.1:7897");
});

test("buildProxyEnv：设置 HTTP(S)_PROXY，NO_PROXY 合并本机地址，不设置 Go 不读取的 ALL_PROXY", () => {
  const env = /** @type {Record<string, string>} */ (
    buildProxyEnv({ type: "socks5", host: "127.0.0.1", port: 7890 }, { NO_PROXY: "corp.local, 10.0.0.0/8" })
  );
  assert.equal(env.HTTP_PROXY, "socks5h://127.0.0.1:7890");
  assert.equal(env.HTTPS_PROXY, env.HTTP_PROXY);
  assert.equal(env.NO_PROXY, "corp.local,10.0.0.0/8,localhost,127.0.0.1,::1");
  assert.equal("ALL_PROXY" in env, false);
  assert.equal(buildProxyEnv({ type: "socks5", host: "127.0.0.1", port: 0 }, {}), null);
});

test("prepareAgyLaunch：代理缺失 / 禁用、找不到 agy 时返回明确原因", () => {
  const home = mkTmp("agp-agy-home-");
  const env = { LOCALAPPDATA: path.join(home, "Local") };
  const proxy = { type: "socks5", host: "127.0.0.1", port: 7890 };
  assert.deepEqual(prepareAgyLaunch({ proxy: null, env, homeDir: home }), { ok: false, reason: "noProxy" });
  assert.deepEqual(prepareAgyLaunch({ proxy: { ...proxy, port: 0 }, env, homeDir: home }), { ok: false, reason: "noProxy" });
  assert.deepEqual(prepareAgyLaunch({ proxy, env, homeDir: home }), { ok: false, reason: "noAgy" });
});

test("prepareAgyLaunch：优先使用 ~/.gemini/bin/agy.exe，展示用代理地址不含凭据", () => {
  const home = mkTmp("agp-agy-home-");
  const bin = path.join(home, ".gemini", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "agy.exe"), "MZ");
  const r = /** @type {any} */ (prepareAgyLaunch({
    proxy: { type: "http", host: "127.0.0.1", port: 7897, username: "u", password: "secret" },
    env: { LOCALAPPDATA: path.join(home, "Local") },
    homeDir: home,
  }));
  assert.equal(r.ok, true);
  assert.equal(r.agyPath, path.join(bin, "agy.exe"));
  assert.equal(r.env.HTTPS_PROXY, "http://u:secret@127.0.0.1:7897");
  assert.ok(!r.proxyUrl.includes("secret"), "展示用地址不应包含密码");
});

test("openAgyTerminal：只传 name / shellPath / env，不改当前进程环境", () => {
  /** @type {any[]} */
  const calls = [];
  let shown = false;
  const vscode = /** @type {any} */ ({
    window: {
      createTerminal: (/** @type {any} */ options) => {
        calls.push(options);
        return { show: () => { shown = true; } };
      },
    },
  });
  const launch = /** @type {any} */ ({
    ok: true,
    agyPath: "C:/x/agy.exe",
    env: { HTTPS_PROXY: "http://127.0.0.1:7897" },
    proxyUrl: "http://127.0.0.1:7897",
  });
  const before = process.env.HTTPS_PROXY;
  openAgyTerminal(vscode, launch);
  assert.deepEqual(calls, [{ name: TERMINAL_NAME, shellPath: "C:/x/agy.exe", env: launch.env }]);
  assert.equal(shown, true);
  assert.equal(process.env.HTTPS_PROXY, before);
});

test("detectShell：按 PS7 → Windows PowerShell → cmd 顺序探测，PATH 与 WindowsApps 里的 pwsh 也算，都没有返回 null", () => {
  const W = (/** @type {string[]} */ ...p) => path.win32.join(...p);
  const env = { ProgramFiles: "C:/Program Files", SystemRoot: "C:/Windows", ComSpec: "C:/Windows/System32/cmd.exe", Path: "C:/tools", LOCALAPPDATA: "C:/Users/u/AppData/Local" };
  const pwsh7 = W("C:/Program Files", "PowerShell", "7", "pwsh.exe");
  const inPath = W("C:/tools", "pwsh.exe");
  const apps = W("C:/Users/u/AppData/Local", "Microsoft", "WindowsApps", "pwsh.exe");
  const ps5 = W("C:/Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const cmd = "C:/Windows/System32/cmd.exe";
  const has = (/** @type {string[]} */ ...files) => (/** @type {string} */ p) => files.includes(p);
  assert.deepEqual(detectShell({ env, exists: has(pwsh7, inPath, ps5, cmd) }), { kind: "pwsh", path: pwsh7 });
  assert.deepEqual(detectShell({ env, exists: has(inPath, ps5, cmd) }), { kind: "pwsh", path: inPath });
  assert.deepEqual(detectShell({ env, exists: has(apps, ps5, cmd) }), { kind: "pwsh", path: apps });
  assert.deepEqual(detectShell({ env, exists: has(ps5, cmd) }), { kind: "powershell", path: ps5 });
  assert.deepEqual(detectShell({ env, exists: has(cmd) }), { kind: "cmd", path: cmd });
  assert.equal(detectShell({ env, exists: has() }), null);
});

test("buildTerminalSpec：pwsh / powershell 用 & '路径'（单引号转义），cmd 用双引号，没有 shell 时直接运行 agy.exe", () => {
  const agy = "C:/Users/O'Neil/agy.exe";
  assert.deepEqual(buildTerminalSpec({ kind: "pwsh", path: "C:/p/pwsh.exe" }, agy), { shellPath: "C:/p/pwsh.exe", shellArgs: ["-NoLogo"], command: "& 'C:/Users/O''Neil/agy.exe'" });
  assert.deepEqual(buildTerminalSpec({ kind: "cmd", path: "C:/c/cmd.exe" }, agy), { shellPath: "C:/c/cmd.exe", shellArgs: undefined, command: `"${agy}"` });
  assert.deepEqual(buildTerminalSpec(null, agy), { shellPath: agy, shellArgs: undefined, command: "" });
});

test("buildPathEnv：把 agy 所在目录加到 PATH 最前，沿用 env 里实际的键名，已在 PATH 中则不改", () => {
  assert.deepEqual(buildPathEnv("C:/a/agy.exe", { Path: "C:/x;C:/y" }), { Path: "C:/a;C:/x;C:/y" });
  assert.deepEqual(buildPathEnv("C:/a/agy.exe", { PATH: "C:/X;c:/A" }), {});
  assert.deepEqual(buildPathEnv("C:/a/agy.exe", {}), { PATH: "C:/a" });
});

test("prepareAgyLaunch：带上探测到的 shell，并把 agy 目录加进终端 PATH，代理变量不受影响", () => {
  const home = mkTmp("agp-agy-home-");
  const bin = path.join(home, ".gemini", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "agy.exe"), "MZ");
  const shell = { kind: "cmd", path: "C:/Windows/System32/cmd.exe" };
  const r = /** @type {any} */ (prepareAgyLaunch({
    proxy: { type: "http", host: "127.0.0.1", port: 7897 },
    env: { LOCALAPPDATA: path.join(home, "Local"), Path: "C:/x" },
    homeDir: home,
    shell: /** @type {any} */ (shell),
  }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.shell, shell);
  assert.equal(r.env.Path, `${path.win32.dirname(path.join(bin, "agy.exe"))};C:/x`);
  assert.equal(r.env.HTTPS_PROXY, "http://127.0.0.1:7897");
});

test("openAgyTerminal：有 shell 时在该 shell 里启动并发送 agy 命令，终端级 env 原样传入", () => {
  /** @type {any[]} */
  const calls = [];
  /** @type {any[]} */
  const sent = [];
  const vscode = /** @type {any} */ ({
    window: {
      createTerminal: (/** @type {any} */ options) => {
        calls.push(options);
        return { show() {}, sendText: (/** @type {string} */ text, /** @type {boolean} */ nl) => sent.push([text, nl]) };
      },
    },
  });
  const launch = /** @type {any} */ ({
    ok: true,
    agyPath: "C:/x/agy.exe",
    env: { HTTPS_PROXY: "http://127.0.0.1:7897" },
    proxyUrl: "http://127.0.0.1:7897",
    shell: { kind: "powershell", path: "C:/w/powershell.exe" },
  });
  openAgyTerminal(vscode, launch);
  assert.deepEqual(calls, [{ name: TERMINAL_NAME, shellPath: "C:/w/powershell.exe", shellArgs: ["-NoLogo"], env: launch.env }]);
  assert.deepEqual(sent, [["& 'C:/x/agy.exe'", true]]);
});
