// @ts-check
'use strict';

/**
 * 快捷方式启用与恢复编排（调用方须在用户确认后触发）。
 * - 写入前先落备份清单（~/.gemini/antigravity-proxy/shortcut-backup.json），清单写不进去就不改任何快捷方式，保证可恢复；
 * - 启用：给指向桌面客户端的快捷方式追加调试端口参数；桌面上没有客户端快捷方式时按需生成一个；
 * - 恢复：只移除本插件追加的参数（保留用户后加的其它参数），只删除本插件创建且仍指向客户端的快捷方式。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('./desktopShortcut.js');

const CLIENT_EXE_NAME = 'Antigravity.exe';
const EMPTY = () => ({ patched: [], created: [] });

/** @param {string} [home] */
function manifestPath(home) {
  return path.join(home || os.homedir(), '.gemini', 'antigravity-proxy', 'shortcut-backup.json');
}

/** @param {string} [home] */
function readManifest(home) {
  try {
    const j = JSON.parse(fs.readFileSync(manifestPath(home), 'utf8'));
    return {
      patched: (Array.isArray(j.patched) ? j.patched : []).filter((e) => e && typeof e.path === 'string' && typeof e.original === 'string'),
      created: (Array.isArray(j.created) ? j.created : []).filter((p) => typeof p === 'string'),
    };
  } catch {
    return EMPTY();
  }
}

/** 原子写清单（临时文件 + rename）；失败抛出，由调用方决定是否继续 */
function writeManifest(m, home) {
  const file = manifestPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(m, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function depsOf(opts) {
  return { scan: S.scanShortcuts, setArgs: S.setShortcutArgs, create: S.createDesktopShortcut, ...(opts.deps || {}) };
}

const errOf = (e) => String((e && e.message) || e);

/**
 * 只读预览：列出将被改写的快捷方式与是否需要在桌面生成（供确认弹窗展示清单）。
 * @param {{ clientDir: string, runPs?: Function, deps?: object }} opts
 */
async function previewShortcuts(opts) {
  const sc = await depsOf(opts).scan(path.join(opts.clientDir, CLIENT_EXE_NAME), opts.runPs);
  if (!sc.ok) return { ok: false, reason: sc.reason, error: sc.error };
  const hasDesktop = sc.items.some((i) => i.onDesktop);
  return { ok: true, toPatch: sc.items.filter((i) => !i.hasFlag), flagged: sc.items.filter((i) => i.hasFlag).length, hasDesktop, needCreate: !hasDesktop };
}

/**
 * 启用：失败原因 reason：scanFailed / manifestFailed / writeFailed / createFailed。
 * @param {{ clientDir: string, home?: string, createIfMissing?: boolean, runPs?: Function, deps?: object }} opts
 */
async function enableShortcuts(opts) {
  const p = await previewShortcuts(opts);
  if (!p.ok) return p;
  const d = depsOf(opts);
  const clientExe = path.join(opts.clientDir, CLIENT_EXE_NAME);
  const needCreate = Boolean(opts.createIfMissing) && p.needCreate;
  if (p.toPatch.length === 0 && !needCreate) return { ok: true, patched: [], created: '' };

  const m = readManifest(opts.home);
  for (const i of p.toPatch) {
    // 当前没有调试参数，说明此刻的参数就是真实原值：覆盖旧记录
    m.patched = m.patched.filter((e) => S.norm(e.path) !== S.norm(i.path));
    m.patched.push({ path: i.path, original: i.args });
  }
  try {
    writeManifest(m, opts.home);
  } catch (e) {
    return { ok: false, reason: 'manifestFailed', error: errOf(e) };
  }

  const w = await d.setArgs(p.toPatch.map((i) => ({ path: i.path, args: S.addFlag(i.args) })), clientExe, opts.runPs);
  if (!w.ok) return { ok: false, reason: w.reason, error: w.error };

  let created = '';
  if (needCreate) {
    const c = await d.create(opts.clientDir, clientExe, S.DEBUG_FLAG, opts.runPs);
    if (!c.ok) return { ok: false, reason: c.reason, error: c.error, patched: w.updated };
    created = c.path;
    if (created) {
      m.created.push(created);
      try { writeManifest(m, opts.home); } catch { /* 清单更新失败只影响恢复时删除该快捷方式 */ }
    }
  }
  return { ok: true, patched: w.updated, created };
}

/**
 * 恢复：失败原因 reason：scanFailed / writeFailed；扫描或写入失败时保留清单以便重试。
 * @param {{ clientDir: string, home?: string, runPs?: Function, deps?: object }} opts
 */
async function restoreShortcuts(opts) {
  const m = readManifest(opts.home);
  if (m.patched.length === 0 && m.created.length === 0) return { ok: true, restored: [], removed: [] };
  const d = depsOf(opts);
  const clientExe = path.join(opts.clientDir, CLIENT_EXE_NAME);
  const sc = await d.scan(clientExe, opts.runPs);
  if (!sc.ok) return { ok: false, reason: sc.reason, error: sc.error };
  const cur = new Map(sc.items.map((i) => [S.norm(i.path), i]));

  const changes = [];
  for (const e of m.patched) {
    const i = cur.get(S.norm(e.path));
    if (!i) continue;
    const stripped = S.stripFlag(i.args);
    if (stripped !== String(i.args || '').trim()) changes.push({ path: i.path, args: stripped });
  }
  const w = await d.setArgs(changes, clientExe, opts.runPs);
  if (!w.ok) return { ok: false, reason: w.reason, error: w.error };

  const removed = [];
  for (const p of m.created) {
    if (!cur.has(S.norm(p))) continue;
    try { fs.unlinkSync(p); removed.push(p); } catch { /* 已被用户删除或无权限则忽略 */ }
  }
  try { writeManifest(EMPTY(), opts.home); } catch { /* 忽略 */ }
  return { ok: true, restored: w.updated, removed };
}

module.exports = { manifestPath, readManifest, writeManifest, previewShortcuts, enableShortcuts, restoreShortcuts };
