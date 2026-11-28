// 翻译注入守护与种子词典单测：假 CDP 目标与假连接，不连接真实客户端
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Core = require('../../shared/i18n-engine-core.js');
const { I18nWatcher, STOP_EXPR, BASE_INTERVAL_MS, MAX_INTERVAL_MS } = require('../../shared/i18n-watcher.js');

const DICT_DIR = path.join(__dirname, '..', '..', 'shared', 'i18n-dict');
const MAIN = { id: 'A', type: 'page', url: 'https://127.0.0.1:5173/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/A' };

function makeWatcher(state) {
  const attached = [];
  const clients = [];
  const watcher = new I18nWatcher({
    userDataDir: 'unused',
    lang: 'zh-cn',
    dictDir: DICT_DIR,
    coreSrc: '',
    engineSrc: '',
    readActivePort: () => state.port,
    fetchTargets: async () => state.targets,
    attachTarget: async (t, src) => {
      const c = { calls: [], closed: 0, onClose: null, close() { c.closed += 1; }, async send(m) { c.calls.push(m); return {}; } };
      attached.push([t.id, src]);
      clients.push(c);
      return { ok: true, client: c };
    },
  });
  return { watcher, attached, clients };
}

test('守护：只附加主界面目标，已附加的不重复，目标消失即断开', async () => {
  const state = { port: 9222, targets: [MAIN, { ...MAIN, id: 'X', url: 'https://example.com/' }, { ...MAIN, id: 'W', type: 'webview' }] };
  const { watcher, attached, clients } = makeWatcher(state);
  assert.deepEqual(await watcher.tick(), { port: 9222, attached: 1 });
  await watcher.tick();
  assert.equal(attached.length, 1);
  assert.ok(attached[0][1].includes('Settings'), '注入脚本应携带词典');
  state.targets = [];
  await watcher.tick();
  assert.equal(clients[0].closed, 1);
  assert.equal(watcher.clients.size, 0);
});

test('守护：无调试端口时指数退避且不超过上限，恢复后回到基础间隔', async () => {
  const state = { port: 0, targets: [] };
  const { watcher } = makeWatcher(state);
  const delays = [];
  for (let i = 0; i < 8; i++) {
    await watcher.tick();
    delays.push(watcher.nextDelay());
  }
  assert.ok(delays[1] > delays[0]);
  assert.equal(delays[delays.length - 1], MAX_INTERVAL_MS);
  state.port = 9222;
  state.targets = [MAIN];
  await watcher.tick();
  assert.equal(watcher.nextDelay(), BASE_INTERVAL_MS);
});

test('守护：切换语言断开重连并换词典；off 先下发还原脚本再断开且不再附加', async () => {
  const state = { port: 9222, targets: [MAIN] };
  const { watcher, attached, clients } = makeWatcher(state);
  watcher.running = true;
  await watcher.tick();
  assert.equal(await watcher.setLang('de'), false);
  assert.equal(await watcher.setLang('ru'), true);
  assert.equal(clients[0].closed, 1);
  assert.equal(attached.length, 2);
  assert.ok(attached[1][1].includes('Настройки'));
  assert.equal(await watcher.setLang('off'), true);
  assert.equal(clients[1].closed, 1);
  assert.ok(clients[1].calls.includes('Runtime.evaluate'));
  await watcher.tick();
  assert.equal(attached.length, 2, 'off 之后不再附加');
  watcher.running = false;
});

test('守护：stop 先还原页面再断开全部连接', async () => {
  const { watcher, clients } = makeWatcher({ port: 9222, targets: [MAIN] });
  await watcher.tick();
  await watcher.stop();
  assert.equal(clients[0].closed, 1);
  assert.ok(clients[0].calls.includes('Runtime.evaluate'));
  assert.ok(STOP_EXPR.includes('stopActive'));
});

test('种子词典：中俄词条键集一致，通过校验，且含占位符模板', () => {
  const zh = JSON.parse(fs.readFileSync(path.join(DICT_DIR, 'zh-cn.json'), 'utf8'));
  const ru = JSON.parse(fs.readFileSync(path.join(DICT_DIR, 'ru.json'), 'utf8'));
  assert.deepEqual(Core.validateDict(zh), []);
  assert.deepEqual(Core.validateDict(ru), []);
  assert.deepEqual(Object.keys(zh.exact).sort(), Object.keys(ru.exact).sort());
  assert.ok(Object.keys(zh.exact).length >= 40);
  assert.equal(zh.templates.length, ru.templates.length);
  assert.equal(Core.translateString('Settings', Core.compileDict(ru)), 'Настройки');
});
