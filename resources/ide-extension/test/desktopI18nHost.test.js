// 桌面界面翻译宿主单测：假端口与假 CDP 连接，不连接真实客户端
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createI18nHost } = require('../lib/desktopI18nHost.js');
const Pref = require('../../shared/i18n-pref.js');

const MAIN = { id: 'A', type: 'page', url: 'https://127.0.0.1:5173/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/A' };

test('宿主：hasDebugPort 仅在 userData 下存在有效端口文件时为 true', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-i18n-host-'));
  try {
    const host = createI18nHost({ userDataDir: dir });
    assert.equal(host.hasDebugPort(), false);
    fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), '40123\n/devtools/browser/x');
    assert.equal(host.hasDebugPort(), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('宿主：非法语言被拒绝，未启动时状态为 off', async () => {
  const host = createI18nHost({ userDataDir: 'unused' });
  assert.deepEqual(await host.setLang('de'), { ok: false, reason: 'badLang' });
  assert.deepEqual(host.status(), { running: false, lang: 'off', attached: 0 });
  assert.deepEqual(await host.setLang('off'), { ok: true, lang: 'off' });
});

test('宿主：persistPref 开启时把语言偏好写入共享文件，默认不写', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-host-pref-'));
  const quietHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-host-quiet-'));
  const watcherExtra = { readActivePort: () => 0, fetchTargets: async () => [], attachTarget: async () => ({ ok: false }) };
  const host = createI18nHost({ userDataDir: 'unused', persistPref: true, home, watcherExtra });
  const quiet = createI18nHost({ userDataDir: 'unused', home: quietHome, watcherExtra });
  try {
    await host.setLang('ru');
    assert.equal(Pref.readPref(home), 'ru');
    await host.setLang('zh-cn');
    assert.equal(Pref.readPref(home), 'zh-cn');
    await host.setLang('off');
    assert.equal(Pref.readPref(home), 'off');
    await quiet.setLang('ru');
    assert.equal(Pref.readPref(quietHome), 'off', '默认不写偏好文件');
  } finally {
    await host.stop();
    await quiet.stop();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(quietHome, { recursive: true, force: true });
  }
});

test('宿主：共享模块缺失时返回 io 错误而不是抛出', async () => {
  const logs = [];
  const host = createI18nHost({ userDataDir: 'unused', sharedDir: path.join(os.tmpdir(), 'agp-no-shared-dir'), log: (l, t) => logs.push(l + ':' + t) });
  const r = await host.setLang('zh-cn');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'io');
  assert.equal(host.status().running, false);
  assert.ok(logs.some((l) => l.startsWith('warn:')));
});

test('宿主：启动后附加主界面，切换语言复用同一守护并换词典，off 还原并停止', async () => {
  const attached = [];
  const clients = [];
  const watcherExtra = {
    readActivePort: () => 9222,
    fetchTargets: async () => [MAIN],
    attachTarget: async (t, src) => {
      const c = { closed: 0, onClose: null, close() { c.closed += 1; }, async send() { return {}; } };
      attached.push(src);
      clients.push(c);
      return { ok: true, client: c };
    },
  };
  const host = createI18nHost({ userDataDir: 'unused', watcherExtra });
  try {
    assert.deepEqual(await host.setLang('zh-cn'), { ok: true, lang: 'zh-cn' });
    for (let i = 0; i < 50 && host.status().attached < 1; i++) await new Promise((r) => setImmediate(r));
    assert.equal(host.status().attached, 1);
    assert.ok(attached[0].includes('Settings'), '注入脚本应携带词典');
    assert.deepEqual(await host.setLang('ru'), { ok: true, lang: 'ru' });
    assert.equal(attached.length, 2);
    assert.ok(attached[1].includes('Настройки'));
    assert.equal(host.status().lang, 'ru');
    assert.deepEqual(await host.setLang('off'), { ok: true, lang: 'off' });
    assert.equal(host.status().running, false);
    assert.equal(clients[1].closed, 1);
  } finally {
    await host.stop();
  }
});
