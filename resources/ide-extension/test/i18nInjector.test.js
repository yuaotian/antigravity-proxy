// CDP 注入核心单测：端口解析、目标筛选、注入脚本拼装、附加流程（假 WebSocket，不连接真实客户端）
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const Inj = require('../../shared/i18n-injector-core.js');

const MAIN = { id: 'A', type: 'page', url: 'https://127.0.0.1:5173/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/A' };

function makeFakeWS(log, failOpen) {
  return class FakeWS {
    constructor(url) {
      this.listeners = {};
      log.push('new ' + url);
      setImmediate(() => this.emit(failOpen ? 'error' : 'open', {}));
    }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    emit(type, ev) { (this.listeners[type] || []).forEach((fn) => fn(ev)); }
    send(raw) {
      const m = JSON.parse(raw);
      log.push(m.method);
      setImmediate(() => this.emit('message', { data: JSON.stringify({ id: m.id, result: {} }) }));
    }
    close() { log.push('close'); }
  };
}

test('端口解析：只取首行端口号，非法值返回 0', () => {
  assert.equal(Inj.parseActivePort('9222\n/devtools/browser/secret'), 9222);
  assert.equal(Inj.parseActivePort(''), 0);
  assert.equal(Inj.parseActivePort('abc'), 0);
  assert.equal(Inj.parseActivePort('70000'), 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-i18n-'));
  try {
    assert.equal(Inj.readActivePort(dir), 0);
    fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), '40123\n/devtools/browser/x');
    assert.equal(Inj.readActivePort(dir), 40123);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('目标筛选：只放行回环 HTTP(S) 主界面的 page 目标', () => {
  assert.equal(Inj.isMainTarget(MAIN), true);
  // 客户端 2.40 起主界面改为 http（#221）
  assert.equal(Inj.isMainTarget({ ...MAIN, url: 'http://127.0.0.1:17653/' }), true);
  assert.equal(Inj.isMainTarget({ ...MAIN, url: 'https://example.com/' }), false);
  assert.equal(Inj.isMainTarget({ ...MAIN, url: 'https://127.0.0.1.evil.com/' }), false);
  assert.equal(Inj.isMainTarget({ ...MAIN, url: 'http://localhost:17653/' }), false);
  assert.equal(Inj.isMainTarget({ ...MAIN, url: 'ws://127.0.0.1:17653/' }), false);
  assert.equal(Inj.isMainTarget({ ...MAIN, type: 'webview' }), false);
  assert.equal(Inj.isMainTarget({ ...MAIN, webSocketDebuggerUrl: 'ws://10.0.0.5:9222/x' }), false);
  assert.equal(Inj.isMainTarget(null), false);
});

test('注入脚本：先载入核心与引擎，再以词典与选项启动', () => {
  const src = Inj.buildInjectionSource({
    coreSrc: 'globalThis.__calls = [];',
    engineSrc: 'globalThis.__AGP_I18N_ENGINE__ = { start: function (d, o) { globalThis.__calls.push([d, o]); } };',
    dict: { exact: { A: 'B' } },
    opts: { collect: true },
  });
  const ctx = vm.createContext({});
  vm.runInContext(src, ctx);
  assert.equal(JSON.stringify(ctx.__calls), JSON.stringify([[{ exact: { A: 'B' } }, { collect: true }]]));
});

test('附加目标：先注册新文档脚本再立即执行，并保持连接', async () => {
  const log = [];
  const r = await Inj.attachTarget(MAIN, 'SRC', { WebSocket: makeFakeWS(log, false) });
  assert.equal(r.ok, true);
  assert.deepEqual(log, ['new ' + MAIN.webSocketDebuggerUrl, 'Page.addScriptToEvaluateOnNewDocument', 'Runtime.evaluate']);
  r.client.close();
});

test('附加目标：非主界面目标不建立连接；连接失败返回错误', async () => {
  const log = [];
  const rejected = await Inj.attachTarget({ ...MAIN, url: 'https://example.com/' }, 'SRC', { WebSocket: makeFakeWS(log, false) });
  assert.deepEqual(rejected, { ok: false, reason: 'target_rejected' });
  assert.deepEqual(log, []);
  const failed = await Inj.attachTarget(MAIN, 'SRC', { WebSocket: makeFakeWS(log, true) });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'cdp_error');
});
