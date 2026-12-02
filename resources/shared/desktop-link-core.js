// @ts-check
'use strict';

/**
 * 桌面插件联动核心（桌面 MCP 插件与 IDE 插件共用，零外部依赖）：
 * - 补齐桌面客户端缺失的 version.dll / config.json（复用 client-patch-core，只补缺不覆盖）；
 * - 检测并安装 IDE 配套插件：以数组参数直接调用 IDE 可执行文件运行 cli.js（等价于 antigravity-ide.cmd，但不经 cmd 与 shell），
 *   安装包只接受本地 VSIX 文件，本模块不联网；IDE 命令行支持 --install-extension 已用 --help 核实。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const Patch = require('./client-patch-core.js');

const IDE_EXE_NAME = 'Antigravity IDE.exe';
const IDE_EXTENSION_ID = 'yuaotian.antigravity-proxy';

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const tail = (r) => String((r && r.output) || '').trim().slice(-400);

/** 定位 IDE 安装目录（含 Antigravity IDE.exe）；找不到返回空串 */
function findIdeDir(opts = {}) {
  const env = opts.env || process.env;
  const localAppData = env.LOCALAPPDATA || path.join(opts.home || os.homedir(), 'AppData', 'Local');
  const candidates = [path.join(localAppData, 'Programs', 'Antigravity IDE'), ...(opts.extraDirs || [])];
  return candidates.find((d) => isFile(path.join(d, IDE_EXE_NAME))) || '';
}

/** 在给定目录中找 antigravity-proxy*.vsix，多个时取修改时间最新的；没有返回空串 */
function findVsix(dirs) {
  let best = { file: '', mtime: -1 };
  for (const dir of dirs || []) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      const l = n.toLowerCase();
      if (!l.startsWith('antigravity-proxy') || !l.endsWith('.vsix')) continue;
      const file = path.join(dir, n);
      try {
        const st = fs.statSync(file);
        if (st.isFile() && st.mtimeMs > best.mtime) best = { file, mtime: st.mtimeMs };
      } catch { /* 忽略不可读文件 */ }
    }
  }
  return best.file;
}

/** 运行 IDE cli.js 的环境：去掉 ELECTRON_* / VSCODE_*，再显式设置 ELECTRON_RUN_AS_NODE=1（与官方 cmd 入口一致） */
function ideEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env || process.env)) {
    if (/^(ELECTRON_|VSCODE_)/i.test(k)) continue;
    out[k] = v;
  }
  out.ELECTRON_RUN_AS_NODE = '1';
  return out;
}

function defaultRun(file, args, env) {
  return new Promise((resolve) => {
    execFile(file, args, { env, timeout: 120000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, output: String(stdout || '') + String(stderr || '') });
    });
  });
}

function ideCli(ideDir) {
  const exe = path.join(ideDir, IDE_EXE_NAME);
  const cli = path.join(ideDir, 'resources', 'app', 'out', 'cli.js');
  return isFile(exe) && isFile(cli) ? { exe, cli } : null;
}

/** 查询 IDE 是否已装配套插件；失败原因 reason：noIde / noCli / listFailed */
async function listIdeExtension(ideDir, run, env) {
  if (!ideDir) return { ok: false, reason: 'noIde' };
  const c = ideCli(ideDir);
  if (!c) return { ok: false, reason: 'noCli' };
  const r = await (run || defaultRun)(c.exe, [c.cli, '--list-extensions', '--show-versions'], ideEnv(env));
  if (!r.ok) return { ok: false, reason: 'listFailed', error: tail(r) };
  for (const raw of r.output.split('\n')) {
    const line = raw.trim();
    const at = line.indexOf('@');
    const id = at < 0 ? line : line.slice(0, at);
    if (id.toLowerCase() === IDE_EXTENSION_ID) return { ok: true, installed: true, version: at < 0 ? '' : line.slice(at + 1) };
  }
  return { ok: true, installed: false, version: '' };
}

/**
 * 安装 IDE 配套插件（须在用户确认后调用）；失败原因 reason：noIde / noCli / noVsix / installFailed。
 * @param {{ ideDir: string, vsixPath: string, run?: Function, env?: NodeJS.ProcessEnv }} opts
 */
async function installIdeExtension(opts) {
  if (!opts.ideDir) return { ok: false, reason: 'noIde' };
  const c = ideCli(opts.ideDir);
  if (!c) return { ok: false, reason: 'noCli' };
  const vsix = opts.vsixPath;
  if (!vsix || !vsix.toLowerCase().endsWith('.vsix') || !isFile(vsix)) return { ok: false, reason: 'noVsix' };
  const r = await (opts.run || defaultRun)(c.exe, [c.cli, '--install-extension', vsix, '--force'], ideEnv(opts.env));
  return r.ok ? { ok: true } : { ok: false, reason: 'installFailed', error: tail(r) };
}

/**
 * 补齐桌面客户端缺失的 version.dll / config.json：默认以 IDE 目录里已验证可用的那份为来源（沿用用户端口与规则），
 * 可用 opts.sources 覆盖；已存在的文件不覆盖，架构不一致时拒绝。
 * @param {{ clientDir: string, ideDir?: string, sources?: { dll: string[], config: string[] } }} opts
 */
function restoreClientPatch(opts) {
  const ide = opts.ideDir || '';
  const sources = opts.sources || {
    dll: ide ? [path.join(ide, 'version.dll')] : [],
    config: ide ? [path.join(ide, 'config.json')] : [],
  };
  return Patch.deployClientPatch(opts.clientDir, sources);
}

/** 联动状态汇总（只读）：客户端补丁缺失、IDE 是否安装配套插件（未知为 null）、是否找到本地 VSIX */
async function linkStatus(opts) {
  const patch = opts.clientDir ? Patch.checkClientPatch(opts.clientDir) : null;
  const ideDir = opts.ideDir || '';
  const ext = ideDir ? await listIdeExtension(ideDir, opts.run, opts.env) : { ok: false };
  return {
    client: patch
      ? { found: true, dir: patch.dir, missing: patch.missing, needsPatch: patch.needsPatch }
      : { found: false, missing: [], needsPatch: false },
    ide: {
      found: Boolean(ideDir),
      installed: ext.ok ? ext.installed : null,
      version: ext.ok ? ext.version : '',
      vsixFound: Boolean(opts.vsixPath),
    },
  };
}

/** IDE 注册的 URL 协议打开配套插件详情页的固定地址（常量，没有用户输入）；该协议只打开详情页，不会自动安装，仍需用户点「安装」 */
const IDE_EXTENSION_URL = `antigravity-ide:extension/${IDE_EXTENSION_ID}`;

/** 默认打开方式：explorer.exe 交给系统协议处理器。explorer 成功时也常返回退出码 1，所以进程确实跑起来（退出码为数字）就算成功，启动失败（ENOENT 等字符串错误码）才算失败 */
function defaultOpen(file, args, env) {
  return new Promise((resolve) => {
    execFile(file, args, { env, timeout: 15000, windowsHide: true }, (err, stdout, stderr) => {
      const launched = !err || typeof err.code === 'number';
      resolve({ ok: launched, output: String(stdout || '') + String(stderr || '') });
    });
  });
}

/**
 * 经系统 URL 协议处理器在 IDE 里打开配套插件详情页（须在用户点击后调用；不安装、不联网、不结束任何进程）。
 * 本地没有 VSIX 时作为兜底；失败原因 reason：noIde / openFailed。
 * @param {{ ideDir: string, run?: Function, env?: NodeJS.ProcessEnv }} opts
 */
async function openIdeExtensionPage(opts) {
  if (!opts.ideDir) return { ok: false, reason: 'noIde' };
  // 这里不是跑 cli.js，不设置 ELECTRON_RUN_AS_NODE，避免把 Node 模式带给协议处理器启动的 IDE
  const env = ideEnv(opts.env);
  delete env.ELECTRON_RUN_AS_NODE;
  const r = await (opts.run || defaultOpen)('explorer.exe', [IDE_EXTENSION_URL], env);
  return r.ok ? { ok: true } : { ok: false, reason: 'openFailed', error: tail(r) };
}

module.exports = {
  IDE_EXE_NAME,
  IDE_EXTENSION_ID,
  IDE_EXTENSION_URL,
  findIdeDir,
  findVsix,
  ideEnv,
  listIdeExtension,
  installIdeExtension,
  openIdeExtensionPage,
  restoreClientPatch,
  linkStatus,
};
