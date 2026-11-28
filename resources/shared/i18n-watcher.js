// @ts-check
'use strict';

/**
 * 翻译注入守护：周期性发现调试端口上的主界面页面并保持注入连接。
 * - CDP 会话断开后 Page.addScriptToEvaluateOnNewDocument 的注册即失效，所以必须保持连接并在断线后重连；
 * - 无调试端口或没有主界面目标时指数退避（上限 30 秒），不做重试风暴；
 * - 切换语言：断开重连即可（引擎 start 会先还原旧译文再按新词典重译）；off 则先下发还原脚本再断开；
 * - 语言切换用代数 gen 防止进行中的 tick 把旧语言的连接写回。
 */

const fs = require('fs');
const path = require('path');
const Inj = require('./i18n-injector-core.js');

const BASE_INTERVAL_MS = 3000;
const MAX_INTERVAL_MS = 30000;
const LANGS = ['zh-cn', 'ru'];
const STOP_EXPR = '(function(){try{var e=globalThis.__AGP_I18N_ENGINE__;if(e)e.stopActive(true)}catch(x){}})()';

/** 读取词典；文件缺失或损坏返回空词典（保持英文，不影响客户端使用） */
function loadDict(dictDir, lang) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dictDir, lang + '.json'), 'utf8'));
  } catch {
    return { exact: {}, templates: [] };
  }
}

class I18nWatcher {
  /**
   * @param {{ userDataDir: string, lang: string, dictDir: string, coreSrc: string, engineSrc: string, collect?: boolean,
   *   readActivePort?: Function, fetchTargets?: Function, attachTarget?: Function }} opts
   */
  constructor(opts) {
    this.opts = opts;
    this.lang = opts.lang;
    this.read = opts.readActivePort || Inj.readActivePort;
    this.fetch = opts.fetchTargets || Inj.fetchTargets;
    this.attach = opts.attachTarget || Inj.attachTarget;
    /** @type {Map<string, any>} */
    this.clients = new Map();
    this.failures = 0;
    this.gen = 0;
    this.busy = false;
    this.running = false;
    /** @type {any} */
    this.timer = null;
  }

  /** 拼装当前语言的注入脚本 */
  source() {
    const dict = loadDict(this.opts.dictDir, this.lang);
    const collect = Boolean(this.opts.collect);
    // key 用于页面内幂等：同一语言与词典被多个注入通道（IDE 守护 / Sidecar）重复注入时，后到者不重启引擎
    const key = `${this.lang}:${collect ? 'c' : 'n'}:${Object.keys(dict.exact || {}).length}:${(dict.templates || []).length}`;
    return Inj.buildInjectionSource({
      coreSrc: this.opts.coreSrc,
      engineSrc: this.opts.engineSrc,
      dict,
      opts: { collect, key },
    });
  }

  nextDelay() {
    if (this.failures === 0) return BASE_INTERVAL_MS;
    return Math.min(MAX_INTERVAL_MS, BASE_INTERVAL_MS * Math.pow(2, Math.min(this.failures, 5)));
  }

  /** 断开全部连接；restore=true 时先让页面还原为英文 */
  async closeAll(restore) {
    const list = Array.from(this.clients.values());
    this.clients.clear();
    for (const c of list) {
      c.onClose = null;
      if (restore) {
        try { await c.send('Runtime.evaluate', { expression: STOP_EXPR }, 1500); } catch { /* 页面已关闭则忽略 */ }
      }
      c.close();
    }
  }

  /** 一轮发现与附加：只附加主界面目标，已附加的不重复，目标消失即断开 */
  async tick() {
    if (this.busy || !LANGS.includes(this.lang)) return { port: 0, attached: this.clients.size };
    this.busy = true;
    const gen = this.gen;
    try {
      const port = this.read(this.opts.userDataDir);
      if (!port) {
        this.failures += 1;
        await this.closeAll(false);
        return { port: 0, attached: 0 };
      }
      const targets = (await this.fetch(port)).filter(Inj.isMainTarget);
      const live = new Set(targets.map((t) => t.id));
      for (const [id, c] of Array.from(this.clients)) {
        if (live.has(id)) continue;
        c.onClose = null;
        c.close();
        this.clients.delete(id);
      }
      for (const t of targets) {
        if (this.clients.has(t.id)) continue;
        const r = await this.attach(t, this.source());
        if (!r || !r.ok || !r.client) continue;
        const client = r.client;
        if (this.gen !== gen) { client.close(); break; }
        client.onClose = () => { if (this.clients.get(t.id) === client) this.clients.delete(t.id); };
        this.clients.set(t.id, client);
      }
      this.failures = this.clients.size > 0 ? 0 : this.failures + 1;
      return { port, attached: this.clients.size };
    } finally {
      this.busy = false;
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      try { await this.tick(); } catch { this.failures += 1; }
      if (!this.running) return;
      this.timer = setTimeout(loop, this.nextDelay());
    };
    void loop();
  }

  /** 切换语言：zh-cn / ru 重连换词典，off 还原并断开；非法值返回 false */
  async setLang(lang) {
    const next = String(lang || '').toLowerCase();
    if (next !== 'off' && !LANGS.includes(next)) return false;
    if (next === this.lang) return true;
    this.lang = next;
    this.gen += 1;
    await this.closeAll(next === 'off');
    if (next !== 'off' && this.running) await this.tick();
    return true;
  }

  /** 停止守护：还原页面并断开全部连接 */
  async stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.gen += 1;
    await this.closeAll(true);
  }
}

module.exports = { I18nWatcher, loadDict, LANGS, STOP_EXPR, BASE_INTERVAL_MS, MAX_INTERVAL_MS };
