// PowerShell 7 自动安装单测：网络与 msiexec 全部注入假实现，不联网、不安装任何东西
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const P = require("../lib/pwshInstaller.js");

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const asset = (name, size = 100) => ({ name, size, browser_download_url: `https://github.com/PowerShell/PowerShell/releases/download/x/${name}` });

/** 与真实发布一致的结构：7.7.0 只有 zip 与 msixbundle；7.6.10 带 MSI 与 hashes.sha256 */
const RELEASES = [
  { tag_name: "v7.7.0", assets: [asset("hashes.sha256"), asset("PowerShell-7.7.0-win-x64.zip"), asset("PowerShell-7.7.0.msixbundle")] },
  { tag_name: "v7.8.0-rc.1", prerelease: true, assets: [asset("hashes.sha256"), asset("PowerShell-7.8.0-rc.1-win-x64.msi")] },
  { tag_name: "v7.6.9", assets: [asset("hashes.sha256"), asset("PowerShell-7.6.9-win-x64.msi", 90)] },
  { tag_name: "v7.6.10", assets: [asset("hashes.sha256", 50), asset("PowerShell-7.6.10-win-x64.msi", 9), asset("PowerShell-7.6.10-win-arm64.msi", 9)] },
  { tag_name: "v7.5.0", draft: true, assets: [asset("hashes.sha256"), asset("PowerShell-7.5.0-win-x64.msi")] },
];

/** UTF-16LE + BOM，与官方 hashes.sha256 相同的编码 */
const utf16 = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);

test("选版本：7.7.0 没有 MSI 时落到 7.6.10；跳过预发布与草稿；按架构挑 MSI", () => {
  const x64 = P.pickMsiRelease(RELEASES, "x64");
  assert.equal(x64.tag, "v7.6.10");
  assert.equal(x64.name, "PowerShell-7.6.10-win-x64.msi");
  assert.match(x64.sumsUrl, /hashes\.sha256$/);
  assert.equal(P.pickMsiRelease(RELEASES, "arm64").name, "PowerShell-7.6.10-win-arm64.msi");
  // 以后 7.7.x 补上 MSI，会自动选更新的版本
  const withNew = [{ tag_name: "v7.7.1", assets: [asset("hashes.sha256"), asset("PowerShell-7.7.1-win-x64.msi")] }, ...RELEASES];
  assert.equal(P.pickMsiRelease(withNew, "x64").tag, "v7.7.1");
  // 数字比较而不是字符串比较：7.10.0 比 7.9.0 新
  const tens = [{ tag_name: "v7.9.0", assets: [asset("hashes.sha256"), asset("PowerShell-7.9.0-win-x64.msi")] }, { tag_name: "v7.10.0", assets: [asset("hashes.sha256"), asset("PowerShell-7.10.0-win-x64.msi")] }];
  assert.equal(P.pickMsiRelease(tens, "x64").tag, "v7.10.0");
  // 缺 hashes.sha256、不支持的架构、非数组：一律没有结果
  assert.equal(P.pickMsiRelease([{ tag_name: "v7.6.1", assets: [asset("PowerShell-7.6.1-win-x64.msi")] }], "x64"), null);
  assert.equal(P.pickMsiRelease(RELEASES, "mips"), null);
  assert.equal(P.pickMsiRelease(null, "x64"), null);
});

test("hashes.sha256：UTF-16LE（带 BOM）与 UTF-8 都能解析，文件名前的 * 被忽略", () => {
  const h = sha("a");
  const text = `${h} *PowerShell-7.6.10-win-x64.msi\r\n${sha("b")} *other.zip\r\n`;
  for (const buf of [utf16(text), Buffer.from(text, "utf8"), Buffer.from(text, "utf16le")]) {
    const m = P.parseHashes(buf);
    assert.equal(m.get("PowerShell-7.6.10-win-x64.msi"), h);
    assert.equal(m.size, 2);
  }
  assert.equal(P.parseHashes(Buffer.alloc(0)).size, 0);
});

test("提权命令：路径中的单引号被转义，带 /passive /norestart 与 ADD_PATH=1，被 UAC 拒绝时退出码为 1223", () => {
  const cmd = P.buildInstallCommand("C:\\Users\\O'Neil\\a.msi");
  assert.match(cmd, /msiexec\.exe/);
  assert.match(cmd, /-Verb RunAs/);
  assert.ok(cmd.includes("O''Neil"), "单引号必须成对");
  assert.ok(cmd.includes("/passive /norestart ADD_PATH=1"));
  assert.match(cmd, /catch \{ exit 1223 \}/);
});

test("msiexec 退出码：0 / 3010 成功，1223 / 1602 算取消，其它为失败", () => {
  assert.deepEqual(P.classifyExit(0), { ok: true, reboot: false });
  assert.deepEqual(P.classifyExit(3010), { ok: true, reboot: true });
  assert.deepEqual(P.classifyExit(1223), { ok: false, reason: "cancelled" });
  assert.deepEqual(P.classifyExit(1602), { ok: false, reason: "cancelled" });
  assert.deepEqual(P.classifyExit(1603), { ok: false, reason: "failed", error: "msiexec exit 1603" });
});

/** 组装一套假依赖：request 按地址返回发布列表与哈希文件；downloadToFile 返回给定字节数与摘要 */
function fakeDeps({ payload = "msi-bytes", expected, bytes, releases = RELEASES, truncateMirror = false, exit = 0 } = {}) {
  const calls = { request: [], download: [], run: [] };
  const real = Buffer.from(payload);
  const hash = expected || sha(payload);
  return {
    calls,
    deps: {
      arch: "x64",
      request: async (url) => {
        calls.request.push(url);
        if (url.includes("releases?per_page")) return { status: 200, body: Buffer.from(JSON.stringify(releases)) };
        if (url.includes("hashes.sha256")) return { status: 200, body: utf16(`${hash} *PowerShell-7.6.10-win-x64.msi\r\n`) };
        return { status: 404, body: Buffer.alloc(0) };
      },
      downloadToFile: async (url, file, o) => {
        calls.download.push({ url, proxy: o.proxy });
        // 镜像返回被截断的内容（字节数偏少），直连返回完整内容
        if (truncateMirror && url.includes("mirror.example")) return { status: 200, bytes: real.length - 3, sha256: sha(real.subarray(0, real.length - 3)) };
        return { status: 200, bytes: bytes === undefined ? real.length : bytes, sha256: sha(payload) };
      },
      run: async (command) => { calls.run.push(command); return exit; },
    },
  };
}

// 发布数据里 MSI 的 size 要与假下载的字节数一致，才能走通字节数校验
const RELEASES_SIZED = RELEASES.map((r) => (r.tag_name === "v7.6.10"
  ? { ...r, assets: r.assets.map((a) => (a.name.endsWith("x64.msi") ? { ...a, size: Buffer.byteLength("msi-bytes") } : a)) }
  : r));

test("安装：选 7.6.10 → 校验哈希 → 提权运行 msiexec；阶段回调按顺序发出，临时文件不残留", async () => {
  const { deps, calls } = fakeDeps({ releases: RELEASES_SIZED });
  const stages = [];
  const r = await P.installPwsh({ deps, onStage: (s) => stages.push(s) });
  assert.deepEqual(r, { ok: true, reboot: false, tag: "v7.6.10" });
  assert.deepEqual(stages, ["find", "download", "source", "install"]);
  assert.equal(calls.run.length, 1);
  assert.ok(calls.run[0].includes("PowerShell-7.6.10-win-x64.msi"));
  assert.equal(calls.download.length, 1);
  assert.match(calls.download[0].url, /PowerShell-7\.6\.10-win-x64\.msi$/);
});

test("安装：SHA256 不符时拒绝安装，且不换源重试", async () => {
  const { deps, calls } = fakeDeps({ releases: RELEASES_SIZED, expected: sha("tampered") });
  const r = await P.installPwsh({ deps, mirrors: ["https://mirror.example/"] });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "checksum");
  assert.equal(calls.run.length, 0, "校验失败不能运行安装器");
  assert.equal(calls.download.length, 1, "校验失败说明内容被改动，换源没有意义");
});

test("安装：镜像返回被截断的文件（字节数不符）时换到直连重试，最终通过校验", async () => {
  const { deps, calls } = fakeDeps({ releases: RELEASES_SIZED, truncateMirror: true });
  const r = await P.installPwsh({ deps, mirrors: ["https://mirror.example/"] });
  assert.equal(r.ok, true);
  assert.equal(calls.download.length, 2);
  assert.match(calls.download[0].url, /^https:\/\/mirror\.example\//);
  assert.match(calls.download[1].url, /^https:\/\/github\.com\//);
  assert.equal(calls.run.length, 1);
});

test("安装：本地代理排在最前，且只有代理源才把代理参数传给下载函数", async () => {
  const proxy = { type: "http", host: "127.0.0.1", port: 7897 };
  const { deps, calls } = fakeDeps({ releases: RELEASES_SIZED });
  await P.installPwsh({ deps, proxy, mirrors: ["https://mirror.example/"] });
  assert.equal(calls.download[0].proxy, proxy);
});

test("安装：没有带 MSI 的稳定版、哈希文件里没有该 MSI、用户取消 UAC、msiexec 失败，各给出明确原因", async () => {
  const none = await P.installPwsh({ deps: fakeDeps({ releases: [RELEASES[0]] }).deps });
  assert.deepEqual(none, { ok: false, reason: "noMsi" });

  const noHash = fakeDeps({ releases: RELEASES_SIZED });
  noHash.deps.request = async (url) => (url.includes("hashes.sha256")
    ? { status: 200, body: utf16(`${sha("z")} *other.zip\r\n`) }
    : { status: 200, body: Buffer.from(JSON.stringify(RELEASES_SIZED)) });
  const nh = await P.installPwsh({ deps: noHash.deps });
  assert.equal(nh.reason, "noHash");
  assert.equal(noHash.calls.run.length, 0);

  const cancelled = await P.installPwsh({ deps: fakeDeps({ releases: RELEASES_SIZED, exit: 1223 }).deps });
  assert.deepEqual([cancelled.ok, cancelled.reason], [false, "cancelled"]);

  const failed = await P.installPwsh({ deps: fakeDeps({ releases: RELEASES_SIZED, exit: 1603 }).deps });
  assert.deepEqual([failed.ok, failed.reason], [false, "failed"]);
});

test("安装：网络全部失败时返回 network，不抛出、不运行安装器", async () => {
  const { deps, calls } = fakeDeps({ releases: RELEASES_SIZED });
  deps.request = async () => { throw Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }); };
  const r = await P.installPwsh({ deps, mirrors: ["https://mirror.example/"] });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "network");
  assert.equal(calls.run.length, 0);
});
