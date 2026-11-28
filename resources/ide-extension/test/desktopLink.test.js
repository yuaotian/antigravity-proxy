// 桌面插件联动核心单测：假 IDE 目录与假执行器，不启动真实 IDE、不触碰真实用户目录
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../../shared/desktop-link-core.js');

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agp-link-core-'));
const rm = (d) => fs.rmSync(d, { recursive: true, force: true });

/** 最小 PE 头：e_lfanew=0x80，Machine 由参数给定 */
function pe(machine) {
  const b = Buffer.alloc(0x100);
  b.writeUInt32LE(0x80, 0x3c);
  b.writeUInt32LE(0x4550, 0x80);
  b.writeUInt16LE(machine, 0x84);
  return b;
}

function makeIde(root) {
  const ide = path.join(root, 'Programs', 'Antigravity IDE');
  fs.mkdirSync(path.join(ide, 'resources', 'app', 'out'), { recursive: true });
  fs.writeFileSync(path.join(ide, 'Antigravity IDE.exe'), pe(0x8664));
  fs.writeFileSync(path.join(ide, 'resources', 'app', 'out', 'cli.js'), '//');
  return ide;
}

function makeClient(root, name, machine) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'Antigravity.exe'), pe(machine));
  return dir;
}

test('findIdeDir：按 LOCALAPPDATA 定位含 IDE 可执行文件的目录，缺失返回空串', () => {
  const root = mk();
  try {
    assert.equal(L.findIdeDir({ env: { LOCALAPPDATA: root } }), '');
    const ide = makeIde(root);
    assert.equal(L.findIdeDir({ env: { LOCALAPPDATA: root } }), ide);
  } finally {
    rm(root);
  }
});

test('findVsix：只认 antigravity-proxy*.vsix，多个时取最新，没有时返回空串', () => {
  const root = mk();
  try {
    assert.equal(L.findVsix([root, path.join(root, 'missing')]), '');
    const a = path.join(root, 'antigravity-proxy-old.vsix');
    const b = path.join(root, 'Antigravity-Proxy.vsix');
    fs.writeFileSync(a, 'x');
    fs.writeFileSync(b, 'x');
    fs.writeFileSync(path.join(root, 'other.vsix'), 'x');
    fs.utimesSync(a, 1000, 1000);
    fs.utimesSync(b, 2000, 2000);
    assert.equal(L.findVsix([root]), b);
  } finally {
    rm(root);
  }
});

test('installIdeExtension：以数组参数调用 cli.js，清理 ELECTRON_*/VSCODE_* 并设置 ELECTRON_RUN_AS_NODE=1', async () => {
  const root = mk();
  try {
    const ide = makeIde(root);
    const vsix = path.join(root, 'antigravity-proxy.vsix');
    fs.writeFileSync(vsix, 'x');
    const calls = [];
    const run = async (file, args, env) => { calls.push({ file, args, env }); return { ok: true, output: '' }; };
    const r = await L.installIdeExtension({ ideDir: ide, vsixPath: vsix, run, env: { ELECTRON_RUN_AS_NODE: 'x', VSCODE_PID: '1', PATH: 'p' } });
    assert.deepEqual(r, { ok: true });
    assert.equal(calls[0].file, path.join(ide, 'Antigravity IDE.exe'));
    assert.deepEqual(calls[0].args, [path.join(ide, 'resources', 'app', 'out', 'cli.js'), '--install-extension', vsix, '--force']);
    assert.deepEqual(calls[0].env, { PATH: 'p', ELECTRON_RUN_AS_NODE: '1' });
    assert.equal((await L.installIdeExtension({ ideDir: ide, vsixPath: path.join(root, 'x.zip'), run })).reason, 'noVsix');
    assert.equal((await L.installIdeExtension({ ideDir: '', vsixPath: vsix, run })).reason, 'noIde');
    assert.equal((await L.installIdeExtension({ ideDir: root, vsixPath: vsix, run })).reason, 'noCli');
    const failed = await L.installIdeExtension({ ideDir: ide, vsixPath: vsix, run: async () => ({ ok: false, output: 'boom' }) });
    assert.equal(failed.reason, 'installFailed');
    assert.match(failed.error, /boom/);
    assert.equal(calls.length, 1, '前置条件不满足时不得调用 IDE');
  } finally {
    rm(root);
  }
});

test('listIdeExtension：解析带版本的列表，未安装为 false，命令失败返回 listFailed', async () => {
  const root = mk();
  try {
    const ide = makeIde(root);
    const yes = await L.listIdeExtension(ide, async () => ({ ok: true, output: 'ms-python.python@1.0.0\nYuaotian.Antigravity-Proxy@2.6.7\n' }));
    assert.deepEqual(yes, { ok: true, installed: true, version: '2.6.7' });
    const no = await L.listIdeExtension(ide, async () => ({ ok: true, output: 'ms-python.python@1.0.0\n' }));
    assert.deepEqual(no, { ok: true, installed: false, version: '' });
    assert.equal((await L.listIdeExtension(ide, async () => ({ ok: false, output: 'x' }))).reason, 'listFailed');
    assert.equal((await L.listIdeExtension('', async () => ({ ok: true, output: '' }))).reason, 'noIde');
  } finally {
    rm(root);
  }
});

test('restoreClientPatch：缺失文件从 IDE 目录补齐且不覆盖已有文件；架构不一致与无来源时拒绝', () => {
  const root = mk();
  try {
    const ide = makeIde(root);
    fs.writeFileSync(path.join(ide, 'version.dll'), pe(0x8664));
    fs.writeFileSync(path.join(ide, 'config.json'), '{}');
    const client = makeClient(root, 'client', 0x8664);
    assert.deepEqual(L.restoreClientPatch({ clientDir: client, ideDir: ide }), { ok: true, restored: ['version.dll', 'config.json'] });
    assert.deepEqual(L.restoreClientPatch({ clientDir: client, ideDir: ide }), { ok: true, restored: [] });
    const other = makeClient(root, 'client2', 0x14c);
    assert.equal(L.restoreClientPatch({ clientDir: other, ideDir: ide }).reason, 'archMismatch');
    assert.equal(L.restoreClientPatch({ clientDir: other, ideDir: '' }).reason, 'noDllSource');
  } finally {
    rm(root);
  }
});

test('linkStatus：汇总补丁缺失与 IDE 插件安装状态；IDE 缺失时安装状态为未知', async () => {
  const root = mk();
  try {
    const ide = makeIde(root);
    const client = makeClient(root, 'client', 0x8664);
    const s = await L.linkStatus({ clientDir: client, ideDir: ide, vsixPath: '', run: async () => ({ ok: true, output: 'yuaotian.antigravity-proxy@1.0.0\n' }) });
    assert.deepEqual(s.client.missing, ['version.dll', 'config.json']);
    assert.equal(s.client.needsPatch, true);
    assert.deepEqual(s.ide, { found: true, installed: true, version: '1.0.0', vsixFound: false });
    const none = await L.linkStatus({ clientDir: '', ideDir: '' });
    assert.deepEqual(none.client, { found: false, missing: [], needsPatch: false });
    assert.deepEqual(none.ide, { found: false, installed: null, version: '', vsixFound: false });
  } finally {
    rm(root);
  }
});
