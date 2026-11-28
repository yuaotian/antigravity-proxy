// @ts-check
"use strict";

/**
 * 桌面 MCP 插件（antigravity-proxy-monitor）检测与确认式补齐（N-01）。
 *
 * 约定：仅在用户确认后由调用方触发；只补缺、不覆盖用户已有文件；不结束进程、不写 Hook、不改客户端设置。
 * 安装优先走官方命令 `agy plugin validate/install <目录>`；本机找不到 agy 时才回退为直接复制到
 * ~/.gemini/config/plugins/<name>（该回退路径的启用行为未经官方文档确认，仅作备选）。
 * 交给官方命令的源目录放在稳定的 stage 目录，避免指向随版本变化的插件扩展目录。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

function loadCore() {
  try {
    // eslint-disable-next-line global-require
    return require("./shared/client-patch-core.js");
  } catch {
    // eslint-disable-next-line global-require
    return require("../../shared/client-patch-core.js");
  }
}

const core = loadCore();

const PLUGIN_NAME = "antigravity-proxy-monitor";

/** @param {string} [home] */
function pluginsDir(home = os.homedir()) {
  return path.join(home, ".gemini", "config", "plugins");
}

/** @param {string} [home] */
function stageDir(home = os.homedir()) {
  return path.join(home, ".gemini", "antigravity-proxy", "desktop-plugin-src");
}

/**
 * 定位 agy 命令行（桌面插件官方安装入口）。
 * @param {{ env?: NodeJS.ProcessEnv, home?: string }} [opts]
 * @returns {string} 找不到返回空串
 */
function findAgy(opts = {}) {
  const env = opts.env || process.env;
  const home = opts.home || os.homedir();
  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const candidates = [
    path.join(localAppData, "agy", "bin", "agy.exe"),
    path.join(localAppData, "Programs", "Antigravity CLI", "agy.exe"),
  ];
  return candidates.find((p) => core.statOrNull(p)) || "";
}

/**
 * 递归列出目录内的普通文件（相对路径，使用 / 分隔）；符号链接一律跳过，防止经链接逃逸。
 * @param {string} root
 * @returns {string[]}
 */
function listFiles(root) {
  /** @type {string[]} */
  const out = [];
  const walk = (dir, prefix) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(path.join(dir, ent.name), rel);
      else if (ent.isFile()) out.push(rel);
    }
  };
  walk(root, "");
  return out;
}

/**
 * 逐文件复制目录树：默认只补缺、不覆盖；目标越出 dstRoot 的条目一律跳过。
 * @param {string} srcRoot
 * @param {string} dstRoot
 * @param {{ overwrite?: boolean }} [opts]
 * @returns {{ copied: string[], skipped: string[] }}
 */
function copyTree(srcRoot, dstRoot, opts = {}) {
  /** @type {string[]} */
  const copied = [];
  /** @type {string[]} */
  const skipped = [];
  const root = path.resolve(dstRoot);
  for (const rel of listFiles(srcRoot)) {
    const dst = path.resolve(root, rel);
    if (!dst.startsWith(root + path.sep)) {
      skipped.push(rel);
      continue;
    }
    if (!opts.overwrite && core.statOrNull(dst)) {
      skipped.push(rel);
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    core.atomicCopyFile(path.join(srcRoot, rel), dst);
    copied.push(rel);
  }
  return { copied, skipped };
}

/**
 * 运行 agy 子命令（无窗口、带超时，不经 shell）。
 * @param {string} agyPath
 * @param {string[]} args
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
function defaultRunAgy(agyPath, args) {
  return new Promise((resolve) => {
    execFile(agyPath, args, { timeout: 60000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, output: `${stdout || ""}${stderr || ""}` });
    });
  });
}

const tail = (/** @type {string} */ s) => String(s || "").trim().slice(-400);

/**
 * 检测桌面插件是否已安装：先看插件目录，再用 `agy plugin list --json` 兜底（官方命令的安装位置未经核实）。
 * @param {{ home?: string, env?: NodeJS.ProcessEnv, agyPath?: string, runAgy?: typeof defaultRunAgy }} [opts]
 * @returns {Promise<{ installed: boolean, via: "dir" | "agy" | "" }>}
 */
async function detectDesktopPlugin(opts = {}) {
  const home = opts.home || os.homedir();
  if (core.statOrNull(path.join(pluginsDir(home), PLUGIN_NAME, "plugin.json"))) return { installed: true, via: "dir" };
  const agy = opts.agyPath ?? findAgy({ env: opts.env, home });
  if (!agy) return { installed: false, via: "" };
  const r = await (opts.runAgy || defaultRunAgy)(agy, ["plugin", "list", "--json"]);
  return r.ok && r.output.includes(PLUGIN_NAME) ? { installed: true, via: "agy" } : { installed: false, via: "" };
}

/**
 * 安装桌面插件（须在用户确认后调用）。
 * 失败原因 reason：noSource / validateFailed / agyInstallFailed / io。
 * @param {{ srcDir: string, home?: string, env?: NodeJS.ProcessEnv, agyPath?: string, runAgy?: typeof defaultRunAgy }} opts
 * @returns {Promise<{ ok: true, method: "already" | "agy" | "copy", copied: string[] } | { ok: false, reason: string, error?: string }>}
 */
async function installDesktopPlugin(opts) {
  const home = opts.home || os.homedir();
  const srcDir = opts.srcDir;
  if (!srcDir || !core.statOrNull(path.join(srcDir, "plugin.json")) || !core.statOrNull(path.join(srcDir, "server.js"))) {
    return { ok: false, reason: "noSource" };
  }
  try {
    const state = await detectDesktopPlugin({ home, env: opts.env, agyPath: opts.agyPath, runAgy: opts.runAgy });
    if (state.installed) return { ok: true, method: "already", copied: [] };

    const agy = opts.agyPath ?? findAgy({ env: opts.env, home });
    if (agy) {
      const run = opts.runAgy || defaultRunAgy;
      const stage = stageDir(home);
      copyTree(srcDir, stage, { overwrite: true });
      const v = await run(agy, ["plugin", "validate", stage, "--strict"]);
      if (!v.ok) return { ok: false, reason: "validateFailed", error: tail(v.output) };
      const r = await run(agy, ["plugin", "install", stage]);
      if (!r.ok) return { ok: false, reason: "agyInstallFailed", error: tail(r.output) };
      return { ok: true, method: "agy", copied: [] };
    }

    // 本机没有 agy：只补缺地复制到插件目录（不覆盖已有文件）
    const res = copyTree(srcDir, path.join(pluginsDir(home), PLUGIN_NAME));
    return { ok: true, method: "copy", copied: res.copied };
  } catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    return { ok: false, reason: "io", error: `${err.code || "ERROR"}: ${err.message}` };
  }
}

module.exports = {
  PLUGIN_NAME,
  pluginsDir,
  stageDir,
  findAgy,
  listFiles,
  copyTree,
  detectDesktopPlugin,
  installDesktopPlugin,
};
