// 带代理的 agy 终端单元测试：node --test resources/ide-extension/test/agyTerminal.test.js
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { TERMINAL_NAME, buildProxyUrl, redactProxyUrl, buildProxyEnv, prepareAgyLaunch, openAgyTerminal } = require("../lib/agyTerminal.js");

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
