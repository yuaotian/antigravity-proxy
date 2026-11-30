// @ts-check
"use strict";

/**
 * 桌面 MCP App 单文件 HTML 资源组装器（ui://antigravity-proxy-monitor/app.html）。
 *
 * 边界约束：
 * - Antigravity 桌面端 MCP App 运行在独立隔离 iframe 中（默认阻止外部脚本/样式/fetch），
 *   必须交付自包含的单文件 HTML（上限 10 MiB，本产物约 ~50 KB）；
 * - 所有资源严格来自正式源码（media/ 与 shared/），绝不引用 .tmp/ 或远程字体/CDN；
 * - 零 style="" 内联属性，复用与 IDE 一致的方案 E 样式、三语字典、监控核心与 6 款 Canvas 动效。
 */

const fs = require("fs");
const path = require("path");

const MAX_MCP_APP_HTML_BYTES = 10 * 1024 * 1024;

/** 依次尝试打包后路径与仓库开发路径 */
function readAsset(candidates) {
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, "utf8");
    }
  }
  throw new Error(`Missing desktop MCP App asset: ${candidates.join(" | ")}`);
}

/** 防止脚本/样式内容意外闭合外层标签 */
function safeInlineScript(code) {
  return String(code || "").replace(/<\/script>/gi, "<\\/script>");
}

function safeInlineStyle(css) {
  return String(css || "").replace(/<\/style>/gi, "<\\/style>");
}

/**
 * 组装自包含的单文件 MCP App HTML 文档。
 * @param {{ baseDir?: string, lang?: string, version?: string }} [opts]
 * @returns {string}
 */
function buildDesktopAppHtml(opts = {}) {
  const baseDir = opts.baseDir || __dirname;
  const lang = opts.lang || "zh-cn";
  const htmlLang = { "zh-cn": "zh-CN", en: "en", ru: "ru" }[lang] || "en";
  const version = String(opts.version || require("./plugin.json").version);

  const monitorCss = readAsset([
    path.join(baseDir, "media", "monitor.css"),
    path.join(baseDir, "..", "ide-extension", "media", "monitor.css"),
  ]);
  const i18nJs = readAsset([
    path.join(baseDir, "media", "i18n.js"),
    path.join(baseDir, "..", "ide-extension", "media", "i18n.js"),
  ]);
  const monitorCoreJs = readAsset([
    path.join(baseDir, "shared", "monitor-core.js"),
    path.join(baseDir, "..", "shared", "monitor-core.js"),
  ]);
  const celebrationJs = readAsset([
    path.join(baseDir, "media", "celebration.js"),
    path.join(baseDir, "..", "ide-extension", "media", "celebration.js"),
  ]);
  // G 方案监控页的各页面渲染：与 monitor.js 同源共用，须在 monitor.js 之前加载
  const monitorPagesJs = readAsset([
    path.join(baseDir, "media", "monitor-pages.js"),
    path.join(baseDir, "..", "ide-extension", "media", "monitor-pages.js"),
  ]);
  const desktopBridgeJs = readAsset([
    path.join(baseDir, "desktop-bridge.js"),
  ]);
  const monitorJs = readAsset([
    path.join(baseDir, "media", "monitor.js"),
    path.join(baseDir, "..", "ide-extension", "media", "monitor.js"),
  ]);

  const html = `<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Antigravity Proxy Monitor</title>
  <style>
${safeInlineStyle(monitorCss)}
  </style>
</head>
<body class="monitor-body host-desktop">
  <div id="app" data-host="desktop" data-lang="${lang}" data-version="${version}"></div>
  <script>
${safeInlineScript(i18nJs)}
  </script>
  <script>
${safeInlineScript(monitorCoreJs)}
  </script>
  <script>
${safeInlineScript(celebrationJs)}
  </script>
  <script>
${safeInlineScript(desktopBridgeJs)}
  </script>
  <script>
${safeInlineScript(monitorPagesJs)}
  </script>
  <script>
${safeInlineScript(monitorJs)}
  </script>
</body>
</html>`;

  const size = Buffer.byteLength(html, "utf8");
  if (size === 0 || size > MAX_MCP_APP_HTML_BYTES) {
    throw new Error(`Desktop MCP App HTML size out of bounds: ${size} bytes`);
  }
  return html;
}

module.exports = {
  buildDesktopAppHtml,
  MAX_MCP_APP_HTML_BYTES,
};
