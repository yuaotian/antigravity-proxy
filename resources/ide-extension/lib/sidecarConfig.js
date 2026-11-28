// @ts-check
'use strict';

/**
 * 桌面客户端 Sidecar 启用项管理：只在 ~/.gemini/config/config.json 的 sidecars 下合并或移除本插件的一项。
 * - 修改前备份（同一天只备份一次：config.json.bak-agp-YYYYMMDD）；
 * - 文件存在但无法解析或结构异常时一律不写入，避免破坏用户配置；
 * - 保留其它顶层键与其它 sidecar 项；已有同名项的其它字段（如 projectId）保持不变。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const SIDECAR_ID = 'antigravity-proxy-monitor/i18n-injector';

/** @param {string} [home] */
function configPath(home) {
  return path.join(home || os.homedir(), '.gemini', 'config', 'config.json');
}

function stamp(now) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate());
}

/** 读取并校验：文件不存在视为空配置；无法解析或结构异常返回失败原因 */
function readConfig(home) {
  let raw;
  try {
    raw = fs.readFileSync(configPath(home), 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, exists: false, data: {} };
    return { ok: false, reason: 'io' };
  }
  try {
    const data = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, reason: 'badShape' };
    const sc = data.sidecars;
    if (sc !== undefined && (!sc || typeof sc !== 'object' || Array.isArray(sc))) return { ok: false, reason: 'badShape' };
    return { ok: true, exists: true, data };
  } catch {
    return { ok: false, reason: 'parseFailed' };
  }
}

function backupOnce(file, now) {
  const bak = file + '.bak-agp-' + stamp(now);
  if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

const errOf = (e) => String((e && e.message) || e);
const nowOf = (opts) => (Number.isFinite(opts.now) ? opts.now : Date.now());

/** @param {{ home?: string, id?: string }} [opts] */
function isSidecarEnabled(opts = {}) {
  const r = readConfig(opts.home);
  const entry = r.ok && r.data.sidecars ? r.data.sidecars[opts.id || SIDECAR_ID] : undefined;
  return Boolean(entry && entry.enabled === true);
}

/**
 * 启用：返回 { ok, changed }；失败原因 reason：parseFailed / badShape / io。
 * @param {{ home?: string, id?: string, now?: number }} [opts]
 */
function enableSidecar(opts = {}) {
  const id = opts.id || SIDECAR_ID;
  const r = readConfig(opts.home);
  if (!r.ok) return r;
  const data = r.data;
  const prev = data.sidecars && data.sidecars[id];
  if (prev && prev.enabled === true) return { ok: true, changed: false };
  try {
    const file = configPath(opts.home);
    if (r.exists) backupOnce(file, nowOf(opts));
    data.sidecars = data.sidecars || {};
    data.sidecars[id] = { ...(prev && typeof prev === 'object' ? prev : {}), enabled: true };
    writeAtomic(file, data);
    return { ok: true, changed: true };
  } catch (e) {
    return { ok: false, reason: 'io', error: errOf(e) };
  }
}

/**
 * 移除本插件的启用项（其它项不动）；没有该项或文件不存在时返回 changed:false。
 * @param {{ home?: string, id?: string, now?: number }} [opts]
 */
function disableSidecar(opts = {}) {
  const id = opts.id || SIDECAR_ID;
  const r = readConfig(opts.home);
  if (!r.ok) return r;
  if (!r.exists || !r.data.sidecars || !Object.prototype.hasOwnProperty.call(r.data.sidecars, id)) return { ok: true, changed: false };
  try {
    const file = configPath(opts.home);
    backupOnce(file, nowOf(opts));
    delete r.data.sidecars[id];
    writeAtomic(file, r.data);
    return { ok: true, changed: true };
  } catch (e) {
    return { ok: false, reason: 'io', error: errOf(e) };
  }
}

module.exports = { SIDECAR_ID, configPath, readConfig, isSidecarEnabled, enableSidecar, disableSidecar };
