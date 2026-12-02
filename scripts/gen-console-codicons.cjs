// 生成「Agy-Proxy → 代理设置」页的精简图标字体 resources/desktop-plugin/assets/codicon-console.ttf。
//
// 设置页以单文件 HTML 交给客户端，宿主每次打开都会重新取整份 HTML；完整 codicon 字体约 146 KB（base64 后约 195 KB），
// 而设置页只用到其中几十个图标，所以只内联由本脚本裁出的子集。图标清单与组装 HTML 时用的是同一个函数（proxyConsoleIcons）。
//
// 何时运行：设置页（panel.js / panel-bridge.js / config-core.js / panel.css / panel-desktop.css）新增图标后，
// 单元测试会提示精简字体缺少图标，此时运行：
//   node scripts/gen-console-codicons.cjs
// 依赖：Python 与 fontTools（pip install fonttools）。只在开发机上运行，构建与运行时都不需要 Python。
"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const desktopDir = path.join(root, "resources", "desktop-plugin");
const { proxyConsoleIcons, CONSOLE_FONT } = require(path.join(desktopDir, "ui-builder.js"));

const source = path.join(root, "resources", "ide-extension", "media", "codicons", "codicon.ttf");
const output = path.join(desktopDir, CONSOLE_FONT);
const icons = proxyConsoleIcons({ baseDir: desktopDir });
const unicodes = [...new Set(icons.map((g) => g.code))].sort((a, b) => a - b).map((c) => `U+${c.toString(16).toUpperCase()}`);
if (!unicodes.length) throw new Error("没有找到设置页用到的图标，请检查 proxyConsoleIcons");

// 不保留字形提示与 OpenType 布局特性：图标字体只按码位取字形，去掉后体积更小、显示不变
execFileSync("python", ["-m", "fontTools.subset", source, `--unicodes=${unicodes.join(",")}`, `--output-file=${output}`, "--no-hinting", "--layout-features="], { stdio: "inherit" });

console.log(`已生成 ${path.relative(root, output)}：${unicodes.length} 个码位（${icons.length} 个图标名），${fs.statSync(output).size} 字节`);
console.log(icons.map((g) => g.name).join(" "));
