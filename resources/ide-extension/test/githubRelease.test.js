// 纯逻辑单测：node --test resources/ide-extension/test/githubRelease.test.js
// 覆盖版本比较、Release 解析、按架构选 VSIX、镜像拼接与 SHA256SUMS 解析。
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const R = require("../lib/githubRelease.js");

test("版本比较：忽略 v 前缀，缺位按 0，非数字部分忽略", () => {
  assert.equal(R.compareVersions("2.6.0", "2.6"), 0);
  assert.equal(R.compareVersions("v2.6", "2.6.0"), 0);
  assert.equal(R.compareVersions("2.6", "2.7"), -1);
  assert.equal(R.compareVersions("2.10.1", "2.9.9"), 1);
  assert.equal(R.compareVersions("2.6.0-beta", "2.6.0"), 0);
  assert.equal(R.compareVersions("dev", "2.6"), 0);
  assert.equal(R.isNewer("2.6.0", "v2.7"), true);
  assert.equal(R.isNewer("2.7.0", "v2.6"), false);
  assert.equal(R.isNewer("2.7.0", "v2.7.0"), false);
});

test("Release 解析：只保留 https 资产，字段缺失时返回 null", () => {
  const info = R.parseRelease({
    tag_name: "v2.6",
    name: "v2.6",
    body: "notes",
    html_url: "https://github.com/yuaotian/antigravity-proxy/releases/tag/v2.6",
    published_at: "2026-11-07T12:00:47Z",
    assets: [
      { name: "antigravity-proxy-v2.6-ide-extension-win-x64.vsix", size: 531380, browser_download_url: "https://github.com/a/x64.vsix" },
      { name: "antigravity-proxy-v2.6-ide-extension-win-x86.vsix", size: 489467, browser_download_url: "https://github.com/a/x86.vsix" },
      { name: "SHA256SUMS.txt", size: 652, browser_download_url: "https://github.com/a/SHA256SUMS.txt" },
      { name: "bad.vsix", browser_download_url: "http://insecure.example/bad.vsix" },
    ],
  });
  assert.equal(info.tag, "v2.6");
  assert.equal(info.version, "2.6");
  assert.equal(info.assets.length, 3);

  assert.equal(R.parseRelease(null), null);
  assert.equal(R.parseRelease({}), null);
  assert.equal(R.parseRelease({ tag_name: "  " }), null);
});

test("按 IDE 架构选择 VSIX；未知架构返回 null", () => {
  const info = R.parseRelease({
    tag_name: "v2.6",
    assets: [
      { name: "antigravity-proxy-v2.6-ide-extension-win-x64.vsix", browser_download_url: "https://github.com/a/x64.vsix" },
      { name: "antigravity-proxy-v2.6-ide-extension-win-x86.vsix", browser_download_url: "https://github.com/a/x86.vsix" },
      { name: "antigravity-proxy-v2.6-ide-win-x64.zip", browser_download_url: "https://github.com/a/ide.zip" },
    ],
  });
  assert.equal(R.pickVsixAsset(info.assets, "x64").name, "antigravity-proxy-v2.6-ide-extension-win-x64.vsix");
  assert.equal(R.pickVsixAsset(info.assets, "ia32").name, "antigravity-proxy-v2.6-ide-extension-win-x86.vsix");
  assert.equal(R.pickVsixAsset(info.assets, "arm64"), null);
});

test("镜像拼接：只接受 https，自动补斜杠，顺序保持配置顺序", () => {
  assert.equal(R.joinMirror("https://gh-proxy.com", "https://api.github.com/x"), "https://gh-proxy.com/https://api.github.com/x");
  assert.equal(R.joinMirror("https://gh-proxy.com/", "https://api.github.com/x"), "https://gh-proxy.com/https://api.github.com/x");
  assert.equal(R.joinMirror("http://insecure", "https://api.github.com/x"), "");
  assert.equal(R.joinMirror("", "https://api.github.com/x"), "");

  const list = R.buildMirrorCandidates("https://api.github.com/x", ["https://a.example/", "https://b.example/"]);
  assert.deepEqual(list.map((c) => c.url), [
    "https://a.example/https://api.github.com/x",
    "https://b.example/https://api.github.com/x",
  ]);
  assert.equal(R.mirrorHost("https://gh-proxy.com/"), "gh-proxy.com");
});

test("SHA256SUMS 解析：标准格式与 *文件名", () => {
  const hex = "a".repeat(64);
  const map = R.parseSha256Sums(`${hex}  antigravity-proxy-v2.6-ide-extension-win-x64.vsix\n${hex} *antigravity-proxy-v2.6-ide-win-x64.zip\nnot a line`);
  assert.equal(map.get("antigravity-proxy-v2.6-ide-extension-win-x64.vsix"), hex);
  assert.equal(map.get("antigravity-proxy-v2.6-ide-win-x64.zip"), hex);
  assert.equal(map.size, 2);
});

test("由 SHA256SUMS 生成 Release（API 限流兜底）：解析 tag、拼资产地址，选 VSIX 与取清单流程照常", () => {
  const hex = "b".repeat(64);
  const text = [
    `${hex}  antigravity-proxy-v2.6.21-cli-lite-win-x64.zip`,
    `${hex}  antigravity-proxy-v2.6.21-ide-extension-win-x64.vsix`,
    `${hex} *antigravity-proxy-v2.6.21-ide-extension-win-x86.vsix`,
    `${hex}  unrelated-tool-v9.9.9-win-x64.zip`,
  ].join("\r\n");
  const info = R.releaseFromSha256Sums(text);
  assert.equal(info.tag, "v2.6.21");
  assert.equal(info.version, "2.6.21");
  assert.equal(info.body, "");
  assert.equal(info.htmlUrl, "https://github.com/yuaotian/antigravity-proxy/releases/tag/v2.6.21");
  // 只收本项目同版本资产
  assert.equal(info.assets.length, 3);
  const vsix = R.pickVsixAsset(info.assets, "x64");
  assert.equal(vsix.url, "https://github.com/yuaotian/antigravity-proxy/releases/download/v2.6.21/antigravity-proxy-v2.6.21-ide-extension-win-x64.vsix");
  assert.equal(R.pickVsixAsset(info.assets, "ia32").name, "antigravity-proxy-v2.6.21-ide-extension-win-x86.vsix");
  // updater.fetchChecksums 按资产地址替换文件名取清单：仍指向同一版本的 SHA256SUMS.txt
  const manifest = new URL(vsix.url);
  manifest.pathname = manifest.pathname.replace(/[^/]+$/, "SHA256SUMS.txt");
  assert.equal(manifest.toString(), "https://github.com/yuaotian/antigravity-proxy/releases/download/v2.6.21/SHA256SUMS.txt");
  assert.equal(R.LATEST_SUMS_URL, "https://github.com/yuaotian/antigravity-proxy/releases/latest/download/SHA256SUMS.txt");

  // 两段版本号也可识别；错误页、其它项目资产、只有一段版本号时返回 null
  assert.equal(R.releaseFromSha256Sums(`${hex}  antigravity-proxy-v2.7-ide-win-x64.zip`).tag, "v2.7");
  assert.equal(R.releaseFromSha256Sums("<html>error</html>"), null);
  assert.equal(R.releaseFromSha256Sums(`${hex}  unrelated-tool-v9.9.9-win-x64.zip`), null);
  assert.equal(R.releaseFromSha256Sums(`${hex}  antigravity-proxy-v2-ide-win-x64.zip`), null);
  assert.equal(R.releaseFromSha256Sums(""), null);
});
