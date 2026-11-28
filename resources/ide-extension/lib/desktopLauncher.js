// @ts-check
'use strict';

/**
 * 桌面客户端启动器：IDE 侧「以中/俄文界面启动客户端」按钮的宿主实现。
 *
 * 约定：
 * - 不结束任何进程；客户端已在运行时拒绝启动第二个实例（单实例锁会忽略调试端口参数），由调用方提示用户先完全退出；
 * - 启动前清理 ELECTRON_* / VSCODE_* 环境变量：IDE 扩展宿主继承的这些变量会让 Electron 程序误入 Node 模式或读取错误配置；
 * - 以脱离进程方式启动，IDE 关闭不会带走客户端；调试端口使用随机端口（port=0），端口号由客户端写入 userData/DevToolsActivePort。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const CLIENT_EXE_NAME = 'Antigravity.exe';
const DEBUG_FLAG = '--remote-debugging-port=0';

/** 去掉会干扰 Electron 程序启动的环境变量 */
function cleanEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (/^(ELECTRON_|VSCODE_)/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/** 桌面客户端的 userData 目录（DevToolsActivePort 所在位置，依据日志目录推断，未经官方文档确认） */
function userDataDir(env, home) {
  const e = env || process.env;
  const appData = e.APPDATA || path.join(home || os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Antigravity');
}

function defaultListProcesses() {
  return new Promise((resolve, reject) => {
    execFile('tasklist', ['/FI', 'IMAGENAME eq ' + CLIENT_EXE_NAME, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout || ''));
    });
  });
}

/** 客户端是否在运行；无法判断时返回 null */
async function isClientRunning(listProcesses) {
  try {
    const out = await (listProcesses || defaultListProcesses)();
    return String(out).toLowerCase().includes('"' + CLIENT_EXE_NAME.toLowerCase() + '"');
  } catch {
    return null;
  }
}

/**
 * 带调试端口启动桌面客户端。失败原因 reason：noClient / running / spawnFailed。
 * @param {{ clientDir: string, env?: NodeJS.ProcessEnv, spawnFn?: Function, listProcesses?: () => Promise<string> }} opts
 */
async function launchClient(opts) {
  const clientDir = opts && opts.clientDir;
  const exePath = clientDir ? path.join(clientDir, CLIENT_EXE_NAME) : '';
  if (!exePath || !fs.existsSync(exePath)) return { ok: false, reason: 'noClient' };
  if ((await isClientRunning(opts.listProcesses)) === true) return { ok: false, reason: 'running' };
  const run = opts.spawnFn || spawn;
  try {
    const child = run(exePath, [DEBUG_FLAG], {
      detached: true,
      stdio: 'ignore',
      cwd: clientDir,
      env: cleanEnv(opts.env || process.env),
      windowsHide: false,
    });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true, pid: child && child.pid ? child.pid : 0 };
  } catch (e) {
    return { ok: false, reason: 'spawnFailed', error: String((e && e.message) || e) };
  }
}

module.exports = { CLIENT_EXE_NAME, DEBUG_FLAG, cleanEnv, userDataDir, isClientRunning, launchClient };
