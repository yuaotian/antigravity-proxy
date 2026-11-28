// @ts-check
'use strict';

/**
 * 界面翻译语言偏好：IDE 与桌面 Sidecar 共享的单一事实来源（~/.gemini/antigravity-proxy/i18n-pref.json）。
 * IDE 在用户选择语言或停止翻译时写入；Sidecar 每轮读取，缺失或损坏一律视为 off（不注入）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const LANGS = ['zh-cn', 'ru', 'off'];

/** @param {string} [home] */
function prefPath(home) {
  return path.join(home || os.homedir(), '.gemini', 'antigravity-proxy', 'i18n-pref.json');
}

/** @param {string} [home] @returns {string} */
function readPref(home) {
  try {
    const j = JSON.parse(fs.readFileSync(prefPath(home), 'utf8'));
    const lang = String((j && j.lang) || '').toLowerCase();
    return LANGS.includes(lang) ? lang : 'off';
  } catch {
    return 'off';
  }
}

/** 原子写入（临时文件 + rename）；语言非法或写入失败返回 false，不抛出 */
function writePref(lang, home) {
  const l = String(lang || '').toLowerCase();
  if (!LANGS.includes(l)) return false;
  try {
    const file = prefPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ lang: l, updatedAt: Date.now() }), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

module.exports = { LANGS, prefPath, readPref, writePref };
