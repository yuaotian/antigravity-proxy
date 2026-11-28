// 桌面客户端启动器单测：假 spawn 与假进程列表，不启动真实客户端
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../lib/desktopLauncher.js');

function makeClientDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-launch-'));
  fs.writeFileSync(path.join(dir, 'Antigravity.exe'), 'MZ');
  return dir;
}

const NOT_RUNNING = async () => 'INFO: No tasks are running which match the specified criteria.';
const RUNNING = async () => '"Antigravity.exe","1234","Console","1","100,000 K"';

test('cleanEnv：去掉 ELECTRON_* 与 VSCODE_*（忽略大小写），保留其余变量', () => {
  const env = L.cleanEnv({ ELECTRON_RUN_AS_NODE: '1', VSCODE_PID: '9', electron_no_attach_console: '1', PATH: 'x', HTTP_PROXY: 'p' });
  assert.deepEqual(env, { PATH: 'x', HTTP_PROXY: 'p' });
});

test('userDataDir：位于 APPDATA/Antigravity', () => {
  const appData = path.join(os.tmpdir(), 'ad');
  assert.equal(L.userDataDir({ APPDATA: appData }), path.join(appData, 'Antigravity'));
});

test('isClientRunning：命中为 true，无进程为 false，tasklist 失败为 null', async () => {
  assert.equal(await L.isClientRunning(RUNNING), true);
  assert.equal(await L.isClientRunning(NOT_RUNNING), false);
  assert.equal(await L.isClientRunning(async () => { throw new Error('boom'); }), null);
});

test('launchClient：客户端不存在返回 noClient 且不启动', async () => {
  let spawned = 0;
  const r = await L.launchClient({ clientDir: path.join(os.tmpdir(), 'agp-no-such-dir'), spawnFn: () => { spawned += 1; }, listProcesses: NOT_RUNNING });
  assert.deepEqual(r, { ok: false, reason: 'noClient' });
  assert.equal(spawned, 0);
});

test('launchClient：客户端已在运行时不启动第二个实例', async () => {
  const dir = makeClientDir();
  try {
    let spawned = 0;
    const r = await L.launchClient({ clientDir: dir, spawnFn: () => { spawned += 1; }, listProcesses: RUNNING });
    assert.deepEqual(r, { ok: false, reason: 'running' });
    assert.equal(spawned, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('launchClient：未运行时带调试端口参数、清理环境并以脱离进程方式启动', async () => {
  const dir = makeClientDir();
  try {
    const calls = [];
    const spawnFn = (exe, args, o) => {
      calls.push({ exe, args, o });
      return { pid: 321, on() {}, unref() { calls.push('unref'); } };
    };
    const r = await L.launchClient({ clientDir: dir, env: { ELECTRON_RUN_AS_NODE: '1', PATH: 'x' }, spawnFn, listProcesses: NOT_RUNNING });
    assert.deepEqual(r, { ok: true, pid: 321 });
    assert.equal(calls[0].exe, path.join(dir, 'Antigravity.exe'));
    assert.deepEqual(calls[0].args, [L.DEBUG_FLAG]);
    assert.equal(calls[0].o.detached, true);
    assert.equal(calls[0].o.stdio, 'ignore');
    assert.equal(calls[0].o.cwd, dir);
    assert.deepEqual(calls[0].o.env, { PATH: 'x' });
    assert.equal(calls[1], 'unref');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('launchClient：进程列表无法判断时仍尝试启动；spawn 抛错返回 spawnFailed', async () => {
  const dir = makeClientDir();
  try {
    const ok = await L.launchClient({ clientDir: dir, spawnFn: () => ({ pid: 5, on() {}, unref() {} }), listProcesses: async () => { throw new Error('no tasklist'); } });
    assert.deepEqual(ok, { ok: true, pid: 5 });
    const bad = await L.launchClient({ clientDir: dir, spawnFn: () => { throw new Error('EACCES'); }, listProcesses: NOT_RUNNING });
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'spawnFailed');
    assert.match(String(bad.error), /EACCES/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
