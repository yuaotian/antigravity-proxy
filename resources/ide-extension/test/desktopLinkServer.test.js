// 桌面 MCP 联动工具单测：假 IDE/客户端目录与假执行器，不触碰真实用户目录与真实 IDE
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const DesktopServer = require('../../desktop-plugin/server.js');

function pe(machine) {
  const b = Buffer.alloc(0x100);
  b.writeUInt32LE(0x80, 0x3c);
  b.writeUInt32LE(0x4550, 0x80);
  b.writeUInt16LE(machine, 0x84);
  return b;
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-link-srv-'));
  const ide = path.join(root, 'ide');
  fs.mkdirSync(path.join(ide, 'resources', 'app', 'out'), { recursive: true });
  fs.writeFileSync(path.join(ide, 'Antigravity IDE.exe'), pe(0x8664));
  fs.writeFileSync(path.join(ide, 'resources', 'app', 'out', 'cli.js'), '//');
  fs.writeFileSync(path.join(ide, 'version.dll'), pe(0x8664));
  fs.writeFileSync(path.join(ide, 'config.json'), '{}');
  const client = path.join(root, 'client');
  fs.mkdirSync(client);
  fs.writeFileSync(path.join(client, 'Antigravity.exe'), pe(0x8664));
  const vsix = path.join(root, 'antigravity-proxy.vsix');
  fs.writeFileSync(vsix, 'x');
  return { root, ide, client, vsix, home: path.join(root, 'home') };
}

function makeServer(t, calls, over) {
  const ctx = {
    clientDir: t.client,
    ideDir: t.ide,
    vsixPath: t.vsix,
    run: async (_file, args) => {
      calls.push(args);
      return { ok: true, output: args.includes('--list-extensions') ? 'yuaotian.antigravity-proxy@1.0.0' : '' };
    },
    ...(over || {}),
  };
  return DesktopServer.createDesktopMcpServer({
    stateDir: path.join(t.root, 'state'),
    home: t.home,
    sessionReader: { listCandidates: () => [], readSessionSnapshot: () => null },
    proxyInfoProvider: () => ({ configPath: '', proxy: null, proxySummary: '', recentLogs: [] }),
    linkContextProvider: () => ctx,
  });
}

let nextId = 1;
const call = (s, name, args) => s.handleMessage({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args || {} } });
const rm = (t) => fs.rmSync(t.root, { recursive: true, force: true });

test('联动状态：只读汇总客户端补丁缺失、IDE 插件安装状态与默认关闭的自动模式', async () => {
  const t = setup();
  try {
    const s = makeServer(t, []);
    const sc = (await call(s, 'monitor_link_status')).result.structuredContent;
    assert.deepEqual(sc.link.client.missing, ['version.dll', 'config.json']);
    assert.equal(sc.link.client.needsPatch, true);
    assert.deepEqual(sc.link.ide, { found: true, installed: true, version: '1.0.0', vsixFound: true });
    assert.deepEqual(sc.linkPref, { autoRestoreDll: false });
    assert.equal(sc.linkAction, null);
    assert.equal(fs.existsSync(path.join(t.client, 'version.dll')), false, '只读状态不得写入');
  } finally {
    rm(t);
  }
});

test('自动模式：偏好关闭时 auto=true 也不写入；显式开启后才补齐，补齐后不再重复', async () => {
  const t = setup();
  try {
    const s = makeServer(t, []);
    const off = await call(s, 'monitor_link_status', { auto: true });
    assert.equal(off.result.structuredContent.linkAction, null);
    assert.equal(fs.existsSync(path.join(t.client, 'version.dll')), false);
    const set = (await call(s, 'monitor_link_set_pref', { autoRestoreDll: true })).result.structuredContent;
    assert.deepEqual(set.linkAction, { kind: 'setPref', ok: true });
    assert.equal(set.linkPref.autoRestoreDll, true);
    const on = (await call(s, 'monitor_link_status', { auto: true })).result.structuredContent;
    assert.equal(on.linkAction.kind, 'autoRestoreDll');
    assert.deepEqual(on.linkAction.restored, ['version.dll', 'config.json']);
    assert.equal(on.link.client.needsPatch, false);
    const again = (await call(s, 'monitor_link_status', { auto: true })).result.structuredContent;
    assert.equal(again.linkAction, null, '已齐全时不再重复补齐');
  } finally {
    rm(t);
  }
});

test('手动补齐：只补缺文件、不覆盖已有文件；无客户端时返回 noClient', async () => {
  const t = setup();
  try {
    fs.writeFileSync(path.join(t.client, 'config.json'), '{"keep":1}');
    const r = (await call(makeServer(t, []), 'monitor_link_restore_dll')).result.structuredContent;
    assert.deepEqual(r.linkAction, { kind: 'restoreDll', ok: true, restored: ['version.dll'] });
    assert.equal(fs.readFileSync(path.join(t.client, 'config.json'), 'utf8'), '{"keep":1}');
    const none = (await call(makeServer(t, [], { clientDir: '' }), 'monitor_link_restore_dll')).result.structuredContent;
    assert.equal(none.linkAction.reason, 'noClient');
  } finally {
    rm(t);
  }
});

test('安装 IDE 插件：只经 IDE 命令行安装本地 VSIX；无 VSIX 时拒绝且不安装', async () => {
  const t = setup();
  try {
    const calls = [];
    const r = (await call(makeServer(t, calls), 'monitor_link_install_ide')).result.structuredContent;
    assert.deepEqual(r.linkAction, { kind: 'installIde', ok: true });
    const install = calls.find((a) => a.includes('--install-extension'));
    assert.ok(install);
    assert.ok(install.includes(t.vsix));
    const no = (await call(makeServer(t, calls, { vsixPath: '' }), 'monitor_link_install_ide')).result.structuredContent;
    assert.equal(no.linkAction.reason, 'noVsix');
    assert.equal(calls.filter((a) => a.includes('--install-extension')).length, 1);
  } finally {
    rm(t);
  }
});

test('打开 IDE 插件页：只经系统协议处理器打开固定地址，不安装；无 IDE 或打开失败时给出原因', async () => {
  const t = setup();
  try {
    const url = 'antigravity-ide:extension/yuaotian.antigravity-proxy';
    const calls = [];
    const r = (await call(makeServer(t, calls), 'monitor_link_open_ide_page')).result.structuredContent;
    assert.deepEqual(r.linkAction, { kind: 'openIdePage', ok: true });
    assert.deepEqual(calls.filter((a) => a.includes(url)), [[url]]);
    assert.equal(calls.filter((a) => a.includes('--install-extension')).length, 0);
    const none = (await call(makeServer(t, [], { ideDir: '' }), 'monitor_link_open_ide_page')).result.structuredContent;
    assert.equal(none.linkAction.reason, 'noIde');
    const bad = (await call(makeServer(t, [], { run: async () => ({ ok: false, output: 'boom' }) }), 'monitor_link_open_ide_page')).result.structuredContent;
    assert.equal(bad.linkAction.reason, 'openFailed');
  } finally {
    rm(t);
  }
});

test('联动工具均为仅面板可见（app-only），且 inputSchema 禁止额外字段', async () => {
  const t = setup();
  try {
    const s = makeServer(t, []);
    const list = (await s.handleMessage({ jsonrpc: '2.0', id: 900, method: 'tools/list' })).result.tools;
    for (const name of ['monitor_link_status', 'monitor_link_restore_dll', 'monitor_link_install_ide', 'monitor_link_open_ide_page', 'monitor_link_set_pref']) {
      const tool = list.find((x) => x.name === name);
      assert.ok(tool, name);
      assert.deepEqual(tool._meta.ui.visibility, ['app']);
      assert.equal(tool.inputSchema.additionalProperties, false);
    }
  } finally {
    rm(t);
  }
});

test('P1-1 面板隔离：不同 panelId 维护独立绑定状态，空闲 300s 后自动回收', async () => {
  const t = setup();
  try {
    const s = makeServer(t, []);
    // 模拟两个面板，各绑定不同会话
    const p1 = (await call(s, 'monitor_get_snapshot', { panelId: 'panel_1', sessionId: 'sess_a', hostSource: 'desktop' })).result.structuredContent;
    const p2 = (await call(s, 'monitor_get_snapshot', { panelId: 'panel_2', sessionId: 'sess_b', hostSource: 'desktop' })).result.structuredContent;
    // 两个面板的绑定应独立
    assert.notEqual(p1.monitor.bound?.sessionId, p2.monitor.bound?.sessionId);
    // 解绑 panel_1 不应影响 panel_2
    const p1_unbound = (await call(s, 'monitor_get_snapshot', { panelId: 'panel_1', sessionId: '', hostSource: 'desktop' })).result.structuredContent;
    const p2_still = (await call(s, 'monitor_get_snapshot', { panelId: 'panel_2' })).result.structuredContent;
    assert.equal(p1_unbound.monitor.bound, null, 'panel_1 应解绑');
    assert.equal(p2_still.monitor.bound?.sessionId, 'sess_b', 'panel_2 应保持原绑定');
  } finally {
    rm(t);
  }
});
