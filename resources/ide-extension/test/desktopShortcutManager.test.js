// 快捷方式启用与恢复编排单测：假扫描/写入/创建依赖 + 临时目录，不读写真实快捷方式
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../lib/desktopShortcut.js');
const M = require('../lib/desktopShortcutManager.js');

const FLAG = S.DEBUG_FLAG;

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-sc-'));
  const clientDir = path.join(root, 'client');
  fs.mkdirSync(clientDir);
  return { root, home: path.join(root, 'home'), clientDir, lnk: (n) => path.join(root, n) };
}

/** 内存中的假快捷方式库：scan / setArgs / create 互相联动 */
function makeFake(items, createPath) {
  const state = { items: items.map((i) => ({ ...i })), setCalls: [], createCalls: 0 };
  const deps = {
    scan: async () => ({ ok: true, desktopDirs: [], items: state.items.map((i) => ({ ...i, hasFlag: S.hasDebugArg(i.args) })) }),
    setArgs: async (changes) => {
      state.setCalls.push(changes);
      for (const c of changes) {
        const it = state.items.find((i) => i.path === c.path);
        if (it) it.args = c.args;
      }
      return { ok: true, updated: changes.map((c) => c.path) };
    },
    create: async () => {
      state.createCalls += 1;
      fs.writeFileSync(createPath, 'lnk');
      state.items.push({ path: createPath, args: FLAG, onDesktop: true });
      return { ok: true, path: createPath };
    },
  };
  return { state, deps };
}

test('预览：列出未带调试参数的快捷方式，桌面缺失时标记需要生成', async () => {
  const t = setup();
  try {
    const fake = makeFake([
      { path: t.lnk('A.lnk'), args: '', onDesktop: false },
      { path: t.lnk('C.lnk'), args: FLAG, onDesktop: false },
    ], t.lnk('Desktop.lnk'));
    const p = await M.previewShortcuts({ clientDir: t.clientDir, deps: fake.deps });
    assert.equal(p.ok, true);
    assert.deepEqual(p.toPatch.map((i) => i.path), [t.lnk('A.lnk')]);
    assert.equal(p.flagged, 1);
    assert.equal(p.needCreate, true);
    assert.equal(fake.state.setCalls.length, 0, '预览不得写入');
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test('启用：只补丁未带参数的快捷方式并记录原参数；桌面缺失时生成并登记', async () => {
  const t = setup();
  try {
    const a = t.lnk('A.lnk');
    const b = t.lnk('B.lnk');
    const c = t.lnk('C.lnk');
    const created = t.lnk('Desktop.lnk');
    const fake = makeFake([
      { path: a, args: '', onDesktop: false },
      { path: b, args: '--foo', onDesktop: false },
      { path: c, args: FLAG, onDesktop: false },
    ], created);
    const r = await M.enableShortcuts({ clientDir: t.clientDir, home: t.home, createIfMissing: true, deps: fake.deps });
    assert.equal(r.ok, true);
    assert.deepEqual([...r.patched].sort(), [a, b].sort());
    assert.equal(r.created, created);
    assert.equal(fake.state.setCalls.length, 1);
    assert.deepEqual(fake.state.setCalls[0].map((x) => x.path).sort(), [a, b].sort(), '已带参数的快捷方式不得被改写');
    assert.equal(fake.state.items.find((i) => i.path === a).args, FLAG);
    assert.equal(fake.state.items.find((i) => i.path === b).args, '--foo ' + FLAG);
    const m = M.readManifest(t.home);
    assert.deepEqual(m.patched.map((e) => [e.path, e.original]).sort(), [[a, ''], [b, '--foo']].sort());
    assert.deepEqual(m.created, [created]);
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test('启用：全部已带参数且桌面已有快捷方式时不写入也不落清单', async () => {
  const t = setup();
  try {
    const fake = makeFake([{ path: t.lnk('A.lnk'), args: FLAG, onDesktop: true }], t.lnk('Desktop.lnk'));
    const r = await M.enableShortcuts({ clientDir: t.clientDir, home: t.home, createIfMissing: true, deps: fake.deps });
    assert.deepEqual(r, { ok: true, patched: [], created: '' });
    assert.equal(fake.state.setCalls.length, 0);
    assert.equal(fake.state.createCalls, 0);
    assert.equal(fs.existsSync(M.manifestPath(t.home)), false);
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test('启用：备份清单写不进去时不改任何快捷方式', async () => {
  const t = setup();
  try {
    fs.mkdirSync(t.home);
    fs.writeFileSync(path.join(t.home, '.gemini'), 'x');
    const fake = makeFake([{ path: t.lnk('A.lnk'), args: '', onDesktop: true }], t.lnk('Desktop.lnk'));
    const r = await M.enableShortcuts({ clientDir: t.clientDir, home: t.home, createIfMissing: true, deps: fake.deps });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'manifestFailed');
    assert.equal(fake.state.setCalls.length, 0);
    assert.equal(fake.state.createCalls, 0);
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test('恢复：只移除本插件追加的参数、保留用户后加参数，删除创建的快捷方式，不动用户自带参数，清空清单', async () => {
  const t = setup();
  try {
    const a = t.lnk('A.lnk');
    const b = t.lnk('B.lnk');
    const c = t.lnk('C.lnk');
    const created = t.lnk('Desktop.lnk');
    const fake = makeFake([
      { path: a, args: '', onDesktop: false },
      { path: b, args: '--foo', onDesktop: false },
      { path: c, args: FLAG, onDesktop: false },
    ], created);
    await M.enableShortcuts({ clientDir: t.clientDir, home: t.home, createIfMissing: true, deps: fake.deps });
    fake.state.items.find((i) => i.path === b).args = '--foo ' + FLAG + ' --bar';
    const r = await M.restoreShortcuts({ clientDir: t.clientDir, home: t.home, deps: fake.deps });
    assert.equal(r.ok, true);
    assert.equal(fake.state.items.find((i) => i.path === a).args, '');
    assert.equal(fake.state.items.find((i) => i.path === b).args, '--foo --bar');
    assert.equal(fake.state.items.find((i) => i.path === c).args, FLAG, '用户自带的调试参数不得被移除');
    assert.deepEqual(r.removed, [created]);
    assert.equal(fs.existsSync(created), false);
    assert.deepEqual(M.readManifest(t.home), { patched: [], created: [] });
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test('恢复：扫描失败时保留清单以便重试；没有清单时直接成功', async () => {
  const t = setup();
  try {
    const fake = makeFake([{ path: t.lnk('A.lnk'), args: '', onDesktop: true }], t.lnk('Desktop.lnk'));
    assert.deepEqual(await M.restoreShortcuts({ clientDir: t.clientDir, home: t.home, deps: fake.deps }), { ok: true, restored: [], removed: [] });
    await M.enableShortcuts({ clientDir: t.clientDir, home: t.home, deps: fake.deps });
    const bad = await M.restoreShortcuts({ clientDir: t.clientDir, home: t.home, deps: { ...fake.deps, scan: async () => ({ ok: false, reason: 'scanFailed' }) } });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'scanFailed');
    assert.equal(M.readManifest(t.home).patched.length, 1, '失败时必须保留清单');
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});
