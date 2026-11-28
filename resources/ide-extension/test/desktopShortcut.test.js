// 桌面快捷方式管理单测：全部使用假 PowerShell 执行器，不读写真实快捷方式
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../lib/desktopShortcut.js');

const EXE = 'C:/Users/u/AppData/Local/Programs/antigravity/Antigravity.exe';
const fakePs = (out, okFlag = true) => async () => ({ ok: okFlag, output: out });

test('参数：addFlag 幂等，stripFlag 只移除本插件追加的 port=0，hasDebugArg 不误判相似参数', () => {
  assert.equal(S.addFlag(''), S.DEBUG_FLAG);
  assert.equal(S.addFlag('--foo'), '--foo --remote-debugging-port=0');
  assert.equal(S.addFlag('--remote-debugging-port=9222'), '--remote-debugging-port=9222');
  assert.equal(S.addFlag(S.addFlag('--foo')), '--foo --remote-debugging-port=0');
  assert.equal(S.stripFlag('--foo --remote-debugging-port=0'), '--foo');
  assert.equal(S.stripFlag('--remote-debugging-port=0 --foo'), '--foo');
  assert.equal(S.stripFlag('--remote-debugging-port=0'), '');
  assert.equal(S.stripFlag('--remote-debugging-port=9222'), '--remote-debugging-port=9222');
  assert.equal(S.hasDebugArg('--a --remote-debugging-port=0'), true);
  assert.equal(S.hasDebugArg('--remote-debugging-portal'), false);
});

test('psq 转义单引号；norm 忽略大小写、斜杠方向与尾部分隔符', () => {
  assert.equal(S.psq(`a'b`), `'a''b'`);
  assert.equal(S.norm('C:/A/B/'), S.norm('c:/a/b'));
  assert.equal(S.norm(''), '');
});

test('扫描：只保留目标精确等于客户端的快捷方式，并标记桌面位置与是否已带调试参数', async () => {
  const payload = {
    desktopDirs: ['C:/Users/u/Desktop'],
    items: [
      { path: 'C:/Users/u/Desktop/Antigravity.lnk', target: EXE.toUpperCase(), args: '' },
      { path: 'C:/Users/u/Start/Antigravity.lnk', target: EXE, args: '--remote-debugging-port=0' },
      { path: 'C:/Users/u/Desktop/IDE.lnk', target: 'C:/Users/u/AppData/Local/Programs/Antigravity IDE/Antigravity IDE.exe', args: '' },
    ],
  };
  const r = await S.scanShortcuts(EXE, fakePs('noise ' + JSON.stringify(payload)));
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 2, 'IDE 的快捷方式不得被选中');
  assert.equal(r.items[0].onDesktop, true);
  assert.equal(r.items[0].hasFlag, false);
  assert.equal(r.items[1].onDesktop, false);
  assert.equal(r.items[1].hasFlag, true);
});

test('扫描：PowerShell 单元素不成数组时仍可解析；失败或非 JSON 输出返回 scanFailed', async () => {
  const single = await S.scanShortcuts(EXE, fakePs(JSON.stringify({ desktopDirs: 'C:/Users/u/Desktop', items: { path: 'C:/Users/u/Desktop/A.lnk', target: EXE, args: null } })));
  assert.equal(single.items.length, 1);
  assert.equal(single.items[0].hasFlag, false);
  assert.equal(single.items[0].args, '');
  const bad = await S.scanShortcuts(EXE, fakePs('boom', false));
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'scanFailed');
  const junk = await S.scanShortcuts(EXE, fakePs('no json here'));
  assert.equal(junk.reason, 'scanFailed');
});

test('写参数：空列表不执行；脚本仅在目标仍等于客户端时写入并正确转义；输出非法返回 writeFailed', async () => {
  let calls = 0;
  const empty = await S.setShortcutArgs([], EXE, async () => { calls += 1; return { ok: true, output: '[]' }; });
  assert.deepEqual(empty, { ok: true, updated: [] });
  assert.equal(calls, 0);
  let script = '';
  const r = await S.setShortcutArgs([{ path: `C:/it's.lnk`, args: '--remote-debugging-port=0' }], EXE, async (s) => {
    script = s;
    return { ok: true, output: JSON.stringify([`C:/it's.lnk`]) };
  });
  assert.deepEqual(r, { ok: true, updated: [`C:/it's.lnk`] });
  assert.ok(script.includes(`it''s.lnk`), '单引号必须按 PowerShell 规则转义');
  assert.ok(script.includes(`'${EXE}'`));
  assert.ok(script.includes('-ieq $exe'), '写入前必须再次核对目标');
  const bad = await S.setShortcutArgs([{ path: 'C:/a.lnk', args: 'x' }], EXE, fakePs('oops'));
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'writeFailed');
});

test('创建：成功返回路径且脚本带目标、图标与参数；同名已存在返回空路径；失败返回 createFailed', async () => {
  let script = '';
  const made = await S.createDesktopShortcut('C:/Users/u/AppData/Local/Programs/antigravity', EXE, S.DEBUG_FLAG, async (s) => {
    script = s;
    return { ok: true, output: JSON.stringify('C:/Users/u/Desktop/Antigravity.lnk') };
  });
  assert.deepEqual(made, { ok: true, path: 'C:/Users/u/Desktop/Antigravity.lnk' });
  assert.ok(script.includes(`'${EXE},0'`));
  assert.ok(script.includes(`'--remote-debugging-port=0'`));
  assert.ok(script.includes('Test-Path -LiteralPath $lnk'), '同名文件存在时不得覆盖');
  const exists = await S.createDesktopShortcut('C:/x', EXE, '', fakePs(JSON.stringify('')));
  assert.deepEqual(exists, { ok: true, path: '' });
  const bad = await S.createDesktopShortcut('C:/x', EXE, '', fakePs('nope'));
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'createFailed');
});
