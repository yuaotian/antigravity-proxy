// @ts-check
'use strict';

/**
 * 桌面界面翻译宿主（IDE 侧）：封装注入守护的创建、语言切换与停止。
 * - 共享模块打包后位于 ./shared，仓库开发与单测位于 ../../shared，按需延迟加载；缺失时返回错误，不让扩展激活失败；
 * - 只负责生命周期，不做网络请求；注入与断线重连由 i18n-watcher 完成。
 */

const fs = require('fs');
const path = require('path');

/** 共享模块目录：打包后在 ./shared，仓库开发与单测在 ../../shared */
function sharedDir() {
  const packaged = path.join(__dirname, 'shared');
  return fs.existsSync(path.join(packaged, 'i18n-watcher.js')) ? packaged : path.join(__dirname, '..', '..', 'shared');
}

/**
 * @param {{ userDataDir: string, sharedDir?: string, collect?: () => boolean, log?: (level: string, text: string) => void, watcherExtra?: object }} opts
 */
function createI18nHost(opts) {
  const log = opts.log || (() => {});
  /** @type {any} */
  let watcher = null;

  async function stop() {
    if (!watcher) return;
    const w = watcher;
    watcher = null;
    try {
      await w.stop();
    } catch (e) {
      log('warn', '停止界面翻译守护失败：' + String((e && e.message) || e));
    }
  }

  /** 把语言偏好写入共享文件（IDE 与桌面 Sidecar 共用）；仅在 persistPref 开启时写入，单测默认不碰真实用户目录 */
  function persist(lang) {
    if (!opts.persistPref) return;
    try {
      const dir = opts.sharedDir || sharedDir();
      require(path.join(dir, 'i18n-pref.js')).writePref(lang, opts.home);
    } catch (e) {
      log('warn', '写入界面翻译语言偏好失败：' + String((e && e.message) || e));
    }
  }

  /** 语言取值 zh-cn / ru / off；返回 { ok, lang } 或 { ok:false, reason } */
  async function setLang(lang) {
    const next = String(lang || '').toLowerCase();
    if (next === 'off') {
      await stop();
      persist('off');
      return { ok: true, lang: 'off' };
    }
    if (watcher) {
      if (!(await watcher.setLang(next))) return { ok: false, reason: 'badLang' };
      persist(next);
      return { ok: true, lang: next };
    }
    try {
      const dir = opts.sharedDir || sharedDir();
      const mod = require(path.join(dir, 'i18n-watcher.js'));
      if (!mod.LANGS.includes(next)) return { ok: false, reason: 'badLang' };
      watcher = new mod.I18nWatcher({
        userDataDir: opts.userDataDir,
        lang: next,
        dictDir: path.join(dir, 'i18n-dict'),
        coreSrc: fs.readFileSync(path.join(dir, 'i18n-engine-core.js'), 'utf8'),
        engineSrc: fs.readFileSync(path.join(dir, 'dom-translator.js'), 'utf8'),
        collect: Boolean(opts.collect && opts.collect()),
        ...(opts.watcherExtra || {}),
      });
    } catch (e) {
      watcher = null;
      const error = String((e && e.message) || e);
      log('warn', '界面翻译守护初始化失败：' + error);
      return { ok: false, reason: 'io', error };
    }
    watcher.start();
    persist(next);
    log('info', '界面翻译守护已启动：' + next);
    return { ok: true, lang: next };
  }

  /** 调试端口文件是否存在（客户端已带调试端口运行时为 true；只判断端口号，不读取其中的密钥路径） */
  function hasDebugPort() {
    try {
      const dir = opts.sharedDir || sharedDir();
      return require(path.join(dir, 'i18n-injector-core.js')).readActivePort(opts.userDataDir) > 0;
    } catch {
      return false;
    }
  }

  function status() {
    return {
      running: Boolean(watcher),
      lang: watcher ? watcher.lang : 'off',
      attached: watcher ? watcher.clients.size : 0,
    };
  }

  return { setLang, stop, status, hasDebugPort };
}

module.exports = { createI18nHost, sharedDir };
