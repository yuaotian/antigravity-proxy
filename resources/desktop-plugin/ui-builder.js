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

/** 依次尝试打包后路径与仓库开发路径，返回第一个存在的文件路径 */
function findAsset(candidates) {
  const hit = candidates.find((filePath) => fs.existsSync(filePath));
  if (!hit) throw new Error(`Missing desktop MCP App asset: ${candidates.join(" | ")}`);
  return hit;
}

/** 依次尝试打包后路径与仓库开发路径，读出文本 */
function readAsset(candidates) {
  return fs.readFileSync(findAsset(candidates), "utf8");
}

/** 脚本 / 样式里以引号包住的字符串字面量（"x" 'x' `x`），用来推断设置页实际用到的词条键与图标名 */
function quotedTokens(text) {
  return new Set(Array.from(text.matchAll(/["'`]([\w.-]+)["'`]/g), (m) => m[1]));
}

/**
 * 词条瘦身：设置页只用到 i18n.js 里约两成词条（其余是 IDE 宿主、监控页等的文案），整份内联要多传约 150 KB。
 * 保留：在要内联的脚本里以字符串字面量出现过的键，以及模板字符串 / 字符串拼接出来的键前缀（如 `scan.source${…}`）下的全部键。
 * 只替换 i18n.js 里的 const M = {…}，createT 等函数原样保留；i18n.js 结构变了、找不到锚点时退回整份词典（只是体积大，功能不受影响）。
 * @param {string} i18nPath i18n.js 的路径
 * @param {string} code 要一起内联的其余脚本（拼在一起）
 * @returns {string}
 */
function slimI18n(i18nPath, code) {
  const src = fs.readFileSync(i18nPath, "utf8");
  const start = src.indexOf("const M = {");
  // 结尾锚点兼容 CRLF：Windows 上 git 检出（CI 构建发布包）会把 LF 转成 CRLF，只认 "\n  };" 会退回整份词典
  const tail = start < 0 ? null : /\r?\n {2}\};/.exec(src.slice(start));
  if (!tail) return src;
  const end = start + tail.index;
  const all = require(i18nPath).MESSAGES;
  const used = quotedTokens(code);
  const prefixes = Array.from(code.matchAll(/`([a-zA-Z][\w-]*\.[\w.-]*)\$\{|["']([a-zA-Z][\w-]*\.[\w.-]*)["']\s*\+/g), (m) => m[1] || m[2]);
  /** @type {Record<string, string[]>} */
  const keep = {};
  for (const key of Object.keys(all)) {
    if (used.has(key) || prefixes.some((p) => key.startsWith(p))) keep[key] = all[key];
  }
  return `${src.slice(0, start)}const M = ${JSON.stringify(keep)};${src.slice(end + tail[0].length)}`;
}

/** codicon.css 里的单个图标规则行：.codicon-名称:before { content: "\码位" } */
const GLYPH_RULE = /^\.codicon-([a-z0-9-]+):before \{ content: "\\([0-9a-f]+)" \}\r?\n?/gm;

/** 代理设置页的精简图标字体（只含设置页用到的图标），由 scripts/gen-console-codicons.cjs 生成；缺失时退回完整字体 */
const CONSOLE_FONT = path.join("assets", "codicon-console.ttf");

/**
 * 代理设置页要内联的源文件（打包后在插件目录里，开发时在仓库的 ide-extension / shared 里）。
 * @param {string} baseDir
 */
function consoleSources(baseDir) {
  const media = (/** @type {string} */ name) => [path.join(baseDir, "media", name), path.join(baseDir, "..", "ide-extension", "media", name)];
  return {
    codiconCss: readAsset(media(path.join("codicons", "codicon.css"))),
    codiconTtf: findAsset([path.join(baseDir, CONSOLE_FONT), ...media(path.join("codicons", "codicon.ttf"))]),
    panelCss: readAsset(media("panel.css")),
    desktopCss: readAsset([path.join(baseDir, "panel-desktop.css")]),
    i18nPath: findAsset(media("i18n.js")),
    configCoreJs: readAsset([path.join(baseDir, "shared", "config-core.js"), path.join(baseDir, "..", "shared", "config-core.js")]),
    bridgeJs: readAsset([path.join(baseDir, "panel-bridge.js")]),
    panelJs: readAsset(media("panel.js")),
  };
}

/**
 * 代理设置页用到的图标：codicon.css 里有、且在脚本 / 样式里以字符串字面量或 codicon-名称 类名出现过的图标。
 * 多收几个无害；漏收（例如图标名由变量拼出）会显示空框，由单元测试对照精简字体兜住。
 * @param {{ baseDir?: string }} [opts]
 * @returns {{ name: string, code: number }[]}
 */
function proxyConsoleIcons(opts = {}) {
  const s = consoleSources(opts.baseDir || __dirname);
  const code = [s.panelCss, s.desktopCss, s.configCoreJs, s.bridgeJs, s.panelJs].join("\n");
  const used = quotedTokens(code);
  for (const m of code.matchAll(/codicon-([a-z0-9-]+)/g)) used.add(m[1]);
  return Array.from(s.codiconCss.matchAll(GLYPH_RULE), (m) => ({ name: m[1], code: parseInt(m[2], 16) })).filter((g) => used.has(g.name));
}

/** 写进 HTML 属性前转义 */
const escAttr = (/** @type {string} */ s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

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
  const i18nPath = findAsset([
    path.join(baseDir, "media", "i18n.js"),
    path.join(baseDir, "..", "ide-extension", "media", "i18n.js"),
  ]);
  const i18nJs = fs.readFileSync(i18nPath, "utf8");
  // 加载卡占位：与 monitor.js 的 buildBoot 同款，脚本解析执行期间也有加载动画；monitor.js 首次渲染时整体替换
  const bootText = escAttr(require(i18nPath).createT(lang)("mon.loading"));
  const boot = `<div class="g-boot" role="status" aria-busy="true"><div class="g-boot-title"><span class="g-spin" aria-hidden="true"></span><span>${bootText}</span></div><div class="g-boot-stage"></div><div class="g-boot-bar" aria-hidden="true"><i></i></div></div>`;
  const accountCoreJs = readAsset([
    path.join(baseDir, "shared", "account-core.js"),
    path.join(baseDir, "..", "shared", "account-core.js"),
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
  <div id="app" data-host="desktop" data-lang="${lang}" data-version="${version}">${boot}</div>
  <script>
${safeInlineScript(i18nJs)}
  </script>
  <script>
${safeInlineScript(accountCoreJs)}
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

/**
 * 组装「Agy-Proxy」代理设置页（ui://antigravity-proxy-monitor/agy-proxy.html）：
 * 直接复用 IDE 插件的配置面板（panel.css + panel.js，与 IDE「设置」页同一套界面与校验），
 * 由 panel-desktop.css 把 --vscode-* 主题变量映射到客户端配色，由 panel-bridge.js 代替 VS Code Webview 接口。
 * codicon 字体以 data URL 内联（MCP App 隔离 iframe 不能加载外部资源）。
 *
 * 宿主每次打开视图都会重新取整份 HTML，体积直接决定打开速度，因此只内联设置页用到的部分：
 * - 词条：只保留设置页脚本引用到的键（slimI18n）；
 * - 图标：codicon.css 只留用到的图标规则，字体用只含这些图标的精简字体（assets/codicon-console.ttf）；
 * - #app 里预置与面板首帧相同的骨架屏，脚本解析执行期间也有加载占位，面板首次渲染时直接替换。
 * @param {{ baseDir?: string, lang?: string, version?: string }} [opts]
 * @returns {string}
 */
function buildProxyConsoleHtml(opts = {}) {
  const baseDir = opts.baseDir || __dirname;
  const lang = opts.lang || "zh-cn";
  const htmlLang = { "zh-cn": "zh-CN", en: "en", ru: "ru" }[lang] || "en";
  const version = String(opts.version || require("./plugin.json").version);
  const s = consoleSources(baseDir);

  const fontUrl = `data:font/ttf;base64,${fs.readFileSync(s.codiconTtf).toString("base64")}`;
  // 只留用到的图标规则，并把字体地址换成内联字体；其余基础样式（字体声明、旋转动画等）原样保留
  const icons = new Set(proxyConsoleIcons({ baseDir }).map((g) => g.name));
  const codiconCss = s.codiconCss
    .replace(GLYPH_RULE, (line, name) => (icons.has(name) ? line : ""))
    .replace(/url\(["']?\.\/codicon\.ttf[^"')]*["']?\)/, `url("${fontUrl}")`);
  const { panelCss, desktopCss, configCoreJs, bridgeJs, panelJs } = s;
  const i18nJs = slimI18n(s.i18nPath, [configCoreJs, bridgeJs, panelJs].join("\n"));
  // 骨架屏的无障碍标签与面板首帧一致（ui.loading）
  const loading = escAttr(require(s.i18nPath).createT(lang)("ui.loading"));
  const skRow = '<div class="sk-row"><div class="sk short"></div><div class="sk line"></div><div class="sk input"></div></div>';
  // 面板标题图标：插件自带的 logo（SVG 以 data URL 内联）
  const logoPath = path.join(baseDir, "assets", "logo.svg");
  const icon = fs.existsSync(logoPath) ? `data:image/svg+xml;base64,${fs.readFileSync(logoPath).toString("base64")}` : "";

  const html = `<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Agy-Proxy</title>
  <style>
${safeInlineStyle(codiconCss)}
  </style>
  <style>
${safeInlineStyle(panelCss)}
  </style>
  <style>
${safeInlineStyle(desktopCss)}
  </style>
</head>
<body class="host-desktop">
  <div id="app" class="app" data-phase="loading" data-lang="${lang}" data-icon="${icon}" data-version="${version}"><div class="skeleton" aria-busy="true" aria-label="${loading}"><div class="sk title"></div>${skRow.repeat(4)}</div></div>
  <script>
${safeInlineScript(i18nJs)}
  </script>
  <script>
${safeInlineScript(configCoreJs)}
  </script>
  <script>
${safeInlineScript(bridgeJs)}
  </script>
  <script>
${safeInlineScript(panelJs)}
  </script>
</body>
</html>`;

  const size = Buffer.byteLength(html, "utf8");
  if (size === 0 || size > MAX_MCP_APP_HTML_BYTES) {
    throw new Error(`Agy-Proxy console HTML size out of bounds: ${size} bytes`);
  }
  return html;
}

module.exports = {
  buildDesktopAppHtml,
  buildProxyConsoleHtml,
  // 供生成精简图标字体的脚本与单元测试使用：与组装 HTML 时用的是同一份图标清单
  proxyConsoleIcons,
  // 供单元测试覆盖 CRLF 检出等情况
  slimI18n,
  CONSOLE_FONT,
  MAX_MCP_APP_HTML_BYTES,
};
