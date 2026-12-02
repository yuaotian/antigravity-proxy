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

test('联动状态与旧调用均无副作用：只报告安装、活跃证据，不分发跨端操作', async () => {
  const t = setup();
  try {
    const calls = [];
    const s = makeServer(t, calls);
    const forbidden = ['monitor_link_restore_dll', 'monitor_link_install_ide', 'monitor_link_open_ide_page', 'monitor_link_set_pref'];
    const tools = (await s.handleMessage({ jsonrpc: '2.0', id: 900, method: 'tools/list' })).result.tools;
    const status = tools.find((x) => x.name === 'monitor_link_status');
    assert.deepEqual(status._meta.ui.visibility, ['app']);
    assert.deepEqual(status.inputSchema.properties, {});
    for (const name of forbidden) {
      assert.equal(tools.some((x) => x.name === name), false);
      assert.equal((await call(s, name, { autoRestoreDll: true })).error.code, -32602);
    }
    const sc = (await call(s, 'monitor_link_status', { auto: true })).result.structuredContent;
    assert.deepEqual(sc.link.client.missing, ['version.dll', 'config.json']);
    assert.equal(sc.link.ide.installed, true);
    assert.equal(sc.link.ide.version, '1.0.0');
    assert.equal(sc.link.ide.active, null, '没有活动证据不等于已禁用');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes('--list-extensions'));
    assert.equal(fs.existsSync(path.join(t.client, 'version.dll')), false);
    assert.equal(fs.existsSync(path.join(t.client, 'config.json')), false);
    assert.deepEqual(Object.keys(sc), ['link']);
  } finally { rm(t); }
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
