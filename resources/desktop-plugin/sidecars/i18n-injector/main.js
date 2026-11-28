// @ts-check
'use strict';

/**
 * 桌面界面翻译 Sidecar（由客户端托管生命周期；仅在客户端带调试端口运行时才有事可做）。
 * - 每 5 秒读取共享语言偏好文件（IDE 插件写入）：zh-cn / ru 时保持注入守护，off 时还原并待机；
 * - 找不到调试端口时由 i18n-watcher 指数退避（上限 30 秒），不做重试风暴；
 * - 页面内有 key 幂等：与 IDE 侧守护同时注入同一语言时互不重启；
 * - 共享模块打包后位于 ../../shared，仓库开发时位于 ../../../shared。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const POLL_MS = 5000;

/** @param {string} [base] */
function resolveSharedDir(base) {
  const b = base || __dirname;
  const packaged = path.join(b, '..', '..', 'shared');
  return fs.existsSync(path.join(packaged, 'i18n-watcher.js')) ? packaged : path.join(b, '..', '..', '..', 'shared');
}

/** 桌面客户端 userData 目录（DevToolsActivePort 所在位置，依据日志目录推断，未经官方文档确认） */
function userDataDir(env) {
  const e = env || process.env;
  return path.join(e.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Antigravity');
}

const msgOf = (e) => String((e && e.message) || e);

/**
 * 偏好驱动的守护运行器：偏好变化时创建、换语言或停止守护；创建失败保持原状，下一轮重试。
 * @param {{ readPref: () => string, createWatcher: (lang: string) => any, log?: (text: string) => void }} deps
 */
function createRunner(deps) {
  const log = deps.log || (() => {});
  let watcher = null;
  let current = 'off';

  async function sync() {
    const want = deps.readPref();
    if (want === current) return current;
    if (want === 'off') {
      const w = watcher;
      watcher = null;
      current = 'off';
      if (w) {
        try { await w.stop(); } catch (e) { log('stop failed: ' + msgOf(e)); }
      }
      log('translation off');
      return current;
    }
    try {
      if (!watcher) {
        watcher = deps.createWatcher(want);
        watcher.start();
      } else {
        await watcher.setLang(want);
      }
      current = want;
      log('translation ' + want);
    } catch (e) {
      log('start failed: ' + msgOf(e));
    }
    return current;
  }

  async function stop() {
    const w = watcher;
    watcher = null;
    current = 'off';
    if (w) await w.stop();
  }

  return { sync, stop, status: () => ({ running: Boolean(watcher), lang: current }) };
}

function start() {
  const dir = resolveSharedDir();
  const Pref = require(path.join(dir, 'i18n-pref.js'));
  const { I18nWatcher } = require(path.join(dir, 'i18n-watcher.js'));
  const coreSrc = fs.readFileSync(path.join(dir, 'i18n-engine-core.js'), 'utf8');
  const engineSrc = fs.readFileSync(path.join(dir, 'dom-translator.js'), 'utf8');
  const log = (text) => process.stdout.write(new Date().toISOString() + ' ' + text + '\n');
  const runner = createRunner({
    readPref: () => Pref.readPref(),
    createWatcher: (lang) => new I18nWatcher({ userDataDir: userDataDir(), lang, dictDir: path.join(dir, 'i18n-dict'), coreSrc, engineSrc, collect: false }),
    log,
  });
  const tick = () => { runner.sync().catch((e) => log('sync failed: ' + msgOf(e))); };
  tick();
  const timer = setInterval(tick, POLL_MS);
  const shutdown = async () => {
    clearInterval(timer);
    try { await runner.stop(); } catch { /* 忽略 */ }
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) start();

module.exports = { POLL_MS, resolveSharedDir, userDataDir, createRunner, start };
