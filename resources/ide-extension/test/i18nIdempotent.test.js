// 页面内幂等与守护 key 单测：相同语言/词典重复注入不重启引擎（IDE 守护与 Sidecar 双通道同时注入时互不干扰）
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const Engine = require('../../shared/dom-translator.js');
const { I18nWatcher } = require('../../shared/i18n-watcher.js');

const DICT_DIR = path.join(__dirname, '..', '..', 'shared', 'i18n-dict');
const DICT = { exact: { Settings: '设置' }, templates: [] };

function textNode(value) {
  return { nodeType: 3, nodeValue: value, parentNode: null, isConnected: true };
}

function element(tag, kids) {
  const n = {
    nodeType: 1, tagName: tag, childNodes: kids, parentNode: null, shadowRoot: null, isConnected: true,
    matches() { return false; }, closest() { return this; }, getAttribute() { return null; }, setAttribute() {},
  };
  kids.forEach((k) => { k.parentNode = n; });
  return n;
}

function makeEnv(body) {
  class FakeMO { observe() {} disconnect() {} takeRecords() { return []; } }
  const doc = { nodeType: 9, body, documentElement: body, childNodes: [body] };
  return { document: doc, MutationObserver: FakeMO, setTimeout: () => 1, clearTimeout: () => {}, now: () => 0 };
}

test('页面内幂等：相同 key 重复 start 不重启引擎也不先还原，不同 key 才重启', () => {
  const btn = element('BUTTON', [textNode('Settings')]);
  const env = makeEnv(element('BODY', [btn]));
  try {
    Engine.start(DICT, { key: 'zh-cn:n:1:0' }, env);
    const first = globalThis.__AGP_I18N_ACTIVE__;
    first.flush();
    assert.equal(btn.childNodes[0].nodeValue, '设置');
    Engine.start(DICT, { key: 'zh-cn:n:1:0' }, env);
    assert.equal(globalThis.__AGP_I18N_ACTIVE__, first, '相同 key 应复用同一引擎');
    assert.equal(btn.childNodes[0].nodeValue, '设置', '相同 key 不得先还原');
    Engine.start({ exact: { Settings: 'Настройки' } }, { key: 'ru:n:1:0' }, env);
    assert.notEqual(globalThis.__AGP_I18N_ACTIVE__, first);
    assert.equal(btn.childNodes[0].nodeValue, 'Settings', '换 key 先还原再重译');
    globalThis.__AGP_I18N_ACTIVE__.flush();
    assert.equal(btn.childNodes[0].nodeValue, 'Настройки');
  } finally {
    Engine.stopActive(true);
  }
});

test('页面内幂等：未传 key 时每次 start 都重启（向后兼容）', () => {
  const env = makeEnv(element('BODY', [element('BUTTON', [textNode('Settings')])]));
  try {
    Engine.start(DICT, {}, env);
    const a = globalThis.__AGP_I18N_ACTIVE__;
    Engine.start(DICT, {}, env);
    assert.notEqual(globalThis.__AGP_I18N_ACTIVE__, a);
  } finally {
    Engine.stopActive(true);
  }
});

test('守护：注入脚本携带随语言、采集模式与词典变化的幂等 key', () => {
  const w = new I18nWatcher({ userDataDir: 'unused', lang: 'zh-cn', dictDir: DICT_DIR, coreSrc: '', engineSrc: '' });
  assert.ok(w.source().includes('"key":"zh-cn:n:'));
  w.lang = 'ru';
  assert.ok(w.source().includes('"key":"ru:n:'));
  const c = new I18nWatcher({ userDataDir: 'unused', lang: 'ru', dictDir: DICT_DIR, coreSrc: '', engineSrc: '', collect: true });
  assert.ok(c.source().includes('"key":"ru:c:'));
});
