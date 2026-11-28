// Sidecar 启用项管理与 Sidecar 运行器单测：全部使用临时 HOME 与假守护，不触碰真实用户目录
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SC = require('../lib/sidecarConfig.js');
const Main = require('../../desktop-plugin/sidecars/i18n-injector/main.js');

const ID = SC.SIDECAR_ID;

function makeHome(content) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-sidecar-'));
  if (content !== undefined) {
    fs.mkdirSync(path.dirname(SC.configPath(home)), { recursive: true });
    fs.writeFileSync(SC.configPath(home), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return home;
}

const read = (home) => JSON.parse(fs.readFileSync(SC.configPath(home), 'utf8'));
const backups = (home) => (fs.existsSync(path.dirname(SC.configPath(home))) ? fs.readdirSync(path.dirname(SC.configPath(home))).filter((f) => f.startsWith('config.json.bak-agp-')) : []);
const rm = (home) => fs.rmSync(home, { recursive: true, force: true });

test('启用：只合并本插件一项，保留其它顶层键与其它 sidecar，修改前备份原文，重复启用无改动', () => {
  const original = { sidecars: { 'swarm/swarm_board': { enabled: true } }, userSettings: { a: 1 } };
  const home = makeHome(original);
  try {
    assert.equal(SC.isSidecarEnabled({ home }), false);
    assert.deepEqual(SC.enableSidecar({ home }), { ok: true, changed: true });
    const cfg = read(home);
    assert.deepEqual(cfg.userSettings, { a: 1 });
    assert.deepEqual(cfg.sidecars['swarm/swarm_board'], { enabled: true });
    assert.deepEqual(cfg.sidecars[ID], { enabled: true });
    assert.equal(SC.isSidecarEnabled({ home }), true);
    const baks = backups(home);
    assert.equal(baks.length, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(path.dirname(SC.configPath(home)), baks[0]), 'utf8')), original);
    assert.deepEqual(SC.enableSidecar({ home }), { ok: true, changed: false });
  } finally {
    rm(home);
  }
});

test('启用：已有同名项时保留其它字段（如 projectId）', () => {
  const home = makeHome({ sidecars: { [ID]: { enabled: false, projectId: 'p1' } } });
  try {
    assert.deepEqual(SC.enableSidecar({ home }), { ok: true, changed: true });
    assert.deepEqual(read(home).sidecars[ID], { enabled: true, projectId: 'p1' });
  } finally {
    rm(home);
  }
});

test('启用：配置文件不存在时新建且无需备份', () => {
  const home = makeHome();
  try {
    assert.deepEqual(SC.enableSidecar({ home }), { ok: true, changed: true });
    assert.deepEqual(read(home), { sidecars: { [ID]: { enabled: true } } });
    assert.equal(backups(home).length, 0);
  } finally {
    rm(home);
  }
});

test('启用：无法解析或结构异常时不写入、不备份、原文不变', () => {
  const broken = makeHome('{broken');
  const odd = makeHome({ sidecars: [1] });
  try {
    const r = SC.enableSidecar({ home: broken });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'parseFailed');
    assert.equal(fs.readFileSync(SC.configPath(broken), 'utf8'), '{broken');
    assert.equal(backups(broken).length, 0);
    assert.equal(SC.enableSidecar({ home: odd }).reason, 'badShape');
    assert.deepEqual(read(odd), { sidecars: [1] });
  } finally {
    rm(broken);
    rm(odd);
  }
});

test('停用：只移除本插件一项，其它项与顶层键不动；没有该项或文件缺失时无改动', () => {
  const home = makeHome({ sidecars: { 'swarm/swarm_board': { enabled: true }, [ID]: { enabled: true } }, userSettings: {} });
  const empty = makeHome();
  try {
    assert.deepEqual(SC.disableSidecar({ home }), { ok: true, changed: true });
    const cfg = read(home);
    assert.deepEqual(Object.keys(cfg.sidecars), ['swarm/swarm_board']);
    assert.ok(cfg.userSettings);
    assert.deepEqual(SC.disableSidecar({ home }), { ok: true, changed: false });
    assert.equal(SC.isSidecarEnabled({ home }), false);
    assert.deepEqual(SC.disableSidecar({ home: empty }), { ok: true, changed: false });
  } finally {
    rm(home);
    rm(empty);
  }
});

test('Sidecar 运行器：偏好变化驱动守护的创建、换语言与停止，未变化时不重复操作', async () => {
  let pref = 'off';
  const events = [];
  const mk = (lang) => ({
    start() { events.push('start:' + lang); },
    async setLang(l) { events.push('set:' + l); },
    async stop() { events.push('stop'); },
  });
  const runner = Main.createRunner({ readPref: () => pref, createWatcher: mk, log: () => {} });
  assert.equal(await runner.sync(), 'off');
  assert.deepEqual(events, []);
  pref = 'zh-cn';
  await runner.sync();
  await runner.sync();
  assert.deepEqual(events, ['start:zh-cn']);
  pref = 'ru';
  await runner.sync();
  assert.deepEqual(events.slice(1), ['set:ru']);
  assert.deepEqual(runner.status(), { running: true, lang: 'ru' });
  pref = 'off';
  await runner.sync();
  assert.equal(events.at(-1), 'stop');
  assert.equal(runner.status().running, false);
  pref = 'ru';
  await runner.sync();
  assert.equal(events.at(-1), 'start:ru');
  await runner.stop();
  assert.equal(events.at(-1), 'stop');
});

test('Sidecar 运行器：创建守护失败时保持 off 且不抛出，下一轮可重试', async () => {
  let fail = true;
  const logs = [];
  const runner = Main.createRunner({
    readPref: () => 'zh-cn',
    createWatcher: () => {
      if (fail) throw new Error('boom');
      return { start() {}, async setLang() {}, async stop() {} };
    },
    log: (t) => logs.push(t),
  });
  assert.equal(await runner.sync(), 'off');
  assert.ok(logs.some((l) => l.includes('boom')));
  fail = false;
  assert.equal(await runner.sync(), 'zh-cn');
});

test('Sidecar 清单与共享目录解析：开发时指向 resources/shared，清单为 node main.js', () => {
  const dir = Main.resolveSharedDir();
  assert.ok(fs.existsSync(path.join(dir, 'i18n-watcher.js')));
  assert.ok(fs.existsSync(path.join(dir, 'i18n-pref.js')));
  assert.ok(fs.existsSync(path.join(dir, 'i18n-dict', 'zh-cn.json')));
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'desktop-plugin', 'sidecars', 'i18n-injector', 'sidecar.json'), 'utf8'));
  assert.equal(manifest.command, 'node');
  assert.deepEqual(manifest.args, ['main.js']);
  assert.equal(Main.userDataDir({ APPDATA: 'X' }), path.join('X', 'Antigravity'));
});

test('打包闭合：build.ps1 把翻译模块、偏好模块、词典与 sidecars 装入桌面插件和 VSIX，并断言载荷含 sidecar 清单', () => {
  const build = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'build.ps1'), 'utf8');
  assert.ok(build.split('i18n-watcher.js').length - 1 >= 2, 'i18n-watcher.js 应同时出现在 VSIX 与桌面插件的共享清单');
  assert.ok(build.split('i18n-pref.js').length - 1 >= 2, 'i18n-pref.js 应同时出现在 VSIX 与桌面插件的共享清单');
  assert.ok(build.includes('"sidecars"'), '应复制 sidecars 目录');
  assert.ok(build.includes('sidecars/i18n-injector/sidecar.json'), 'VSIX 载荷应断言 sidecar 清单存在');
});
