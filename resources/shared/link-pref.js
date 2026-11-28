// @ts-check
'use strict';

/**
 * 桌面插件「联动」偏好（~/.gemini/antigravity-proxy/link-pref.json）。
 * autoRestoreDll：桌面面板打开时，若客户端缺少 version.dll / config.json 是否自动补齐。
 * 默认关闭，只有用户在桌面面板里显式开启后才会生效；文件缺失或损坏一律按默认值处理。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const KEYS = ['autoRestoreDll'];

/** @param {string} [home] */
function prefPath(home) {
  return path.join(home || os.homedir(), '.gemini', 'antigravity-proxy', 'link-pref.json');
}

/** @param {string} [home] */
function readLinkPref(home) {
  try {
    const j = JSON.parse(fs.readFileSync(prefPath(home), 'utf8'));
    return { autoRestoreDll: Boolean(j) && j.autoRestoreDll === true };
  } catch {
    return { autoRestoreDll: false };
  }
}

/**
 * 合并写入（只接受已知的布尔键）；写入失败返回 ok:false，不抛出。
 * @param {{ autoRestoreDll?: boolean }} patch
 * @param {string} [home]
 */
function writeLinkPref(patch, home) {
  const next = readLinkPref(home);
  for (const k of KEYS) {
    if (patch && typeof patch[k] === 'boolean') next[k] = patch[k];
  }
  try {
    const file = prefPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next), 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, pref: next };
  } catch (e) {
    return { ok: false, pref: next, error: String((e && e.message) || e) };
  }
}

module.exports = { prefPath, readLinkPref, writeLinkPref };
