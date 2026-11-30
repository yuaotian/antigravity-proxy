// DOM 翻译引擎单测：词典匹配、模板、排除区、幂等、还原与采集模式（使用假 DOM，不依赖浏览器）
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../../shared/i18n-engine-core.js');
const Engine = require('../../shared/dom-translator.js');

const DICT = {
  exact: { 'New conversation': '新建对话', Settings: '设置' },
  templates: [['Delete {name}?', '删除 {name}？']],
};

function textNode(value) {
  return { nodeType: 3, nodeValue: value, parentNode: null, isConnected: true };
}

function element(tag, kids = [], attrs = {}, noI18n = false) {
  const n = {
    nodeType: 1,
    tagName: tag,
    childNodes: kids,
    parentNode: null,
    shadowRoot: null,
    isConnected: true,
    attrs: { ...attrs },
    matches() { return noI18n; },
    closest() { return this; },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    setAttribute(k, v) { this.attrs[k] = v; },
  };
  kids.forEach((k) => { k.parentNode = n; });
  return n;
}

function makeEnv(body) {
  class FakeMO { observe() {} disconnect() {} takeRecords() { return []; } }
  const doc = { nodeType: 9, body, documentElement: body, childNodes: [body] };
  return { document: doc, MutationObserver: FakeMO, setTimeout: () => 1, clearTimeout: () => {}, now: () => 0 };
}

test('核心：精确、忽略大小写、保留首尾空白、模板（含占位符子词翻译）与未命中', () => {
  const c = Core.compileDict({
    exact: { ...DICT.exact, 'No Project': '无项目' },
    templates: [...DICT.templates, ['Select project, current: {project}', '选择项目，当前：{project}']],
  });
  assert.equal(Core.translateString('New conversation', c), '新建对话');
  assert.equal(Core.translateString('  settings ', c), '  设置 ');
  assert.equal(Core.translateString('Delete foo.txt?', c), '删除 foo.txt？');
  assert.equal(Core.translateString('Select project, current: No Project', c), '选择项目，当前：无项目');
  assert.equal(Core.translateString('Select project, current: MyRepo', c), '选择项目，当前：MyRepo');
  assert.equal(Core.translateString('Unknown label', c), null);
  assert.equal(Core.translateString('x'.repeat(Core.MAX_TEXT_LEN + 1), c), null);
});

test('核心：词典校验能发现重复键、空译文与占位符不一致', () => {
  assert.deepEqual(Core.validateDict(DICT), []);
  const bad = { exact: { 'A b': 'x', 'A  b': 'y', Empty: '' }, templates: [['Open {a}', '打开 {b}'], ['No placeholder', '无']] };
  const problems = Core.validateDict(bad);
  assert.ok(problems.some((p) => p.includes('重复键')));
  assert.ok(problems.some((p) => p.includes('译文为空')));
  assert.ok(problems.filter((p) => p.includes('templates')).length >= 2);
});

test('引擎：翻译文本与 placeholder，跳过 pre 与排除区，幂等且可还原', () => {
  const btn = element('BUTTON', [textNode('New conversation')]);
  const input = element('INPUT', [], { placeholder: 'Settings' });
  const pre = element('PRE', [textNode('New conversation')]);
  const editor = element('DIV', [textNode('Settings')], {}, true);
  const unknown = element('SPAN', [textNode('Totally unknown')]);
  const body = element('BODY', [btn, input, pre, editor, unknown]);
  const engine = Engine.createEngine(DICT, {}, makeEnv(body));
  engine.begin();
  engine.flush();
  assert.equal(btn.childNodes[0].nodeValue, '新建对话');
  assert.equal(input.attrs.placeholder, '设置');
  assert.equal(pre.childNodes[0].nodeValue, 'New conversation');
  assert.equal(editor.childNodes[0].nodeValue, 'Settings');
  assert.equal(unknown.childNodes[0].nodeValue, 'Totally unknown');
  assert.equal(engine.stats().translated, 2);
  engine.scanNow(body);
  assert.equal(engine.stats().translated, 2, '重复扫描不得重复翻译');
  engine.stop(true);
  assert.equal(btn.childNodes[0].nodeValue, 'New conversation');
  assert.equal(input.attrs.placeholder, 'Settings');
});

test('引擎：采集模式只记录控件上的未命中短文本', () => {
  const btn = element('BUTTON', [textNode('Customizations')]);
  const longBtn = element('BUTTON', [textNode('L'.repeat(80))]);
  const body = element('BODY', [btn, longBtn]);
  const engine = Engine.createEngine(DICT, { collect: true }, makeEnv(body));
  engine.begin();
  engine.flush();
  assert.deepEqual(engine.getMisses(), [['Customizations', 1]]);
});

test('引擎：start 重启先还原再以新词典重译，stopActive 清理全局状态', () => {
  const btn = element('BUTTON', [textNode('Settings')]);
  const body = element('BODY', [btn]);
  Engine.start(DICT, {}, makeEnv(body));
  globalThis.__AGP_I18N_ACTIVE__.flush();
  assert.equal(btn.childNodes[0].nodeValue, '设置');
  Engine.start({ exact: { Settings: 'Настройки' } }, {}, makeEnv(body));
  assert.equal(btn.childNodes[0].nodeValue, 'Settings', '重启先还原为英文原文');
  globalThis.__AGP_I18N_ACTIVE__.flush();
  assert.equal(btn.childNodes[0].nodeValue, 'Настройки');
  assert.equal(Engine.stopActive(true), true);
  assert.equal(Engine.status(), null);
  assert.equal(btn.childNodes[0].nodeValue, 'Settings');
});
