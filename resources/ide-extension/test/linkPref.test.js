// 联动偏好文件单测：全部使用临时 HOME，不触碰真实用户目录
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Pref = require('../../shared/link-pref.js');

test('联动偏好：默认关闭；显式开启后可读；忽略未知键与非布尔值；损坏文件回退默认', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-link-'));
  try {
    assert.deepEqual(Pref.readLinkPref(home), { autoRestoreDll: false });
    assert.equal(Pref.writeLinkPref({ autoRestoreDll: 'yes', other: true }, home).pref.autoRestoreDll, false);
    const on = Pref.writeLinkPref({ autoRestoreDll: true }, home);
    assert.equal(on.ok, true);
    assert.deepEqual(Pref.readLinkPref(home), { autoRestoreDll: true });
    assert.equal(Pref.writeLinkPref({}, home).pref.autoRestoreDll, true, '空补丁不得改动已有值');
    fs.writeFileSync(Pref.prefPath(home), '{broken');
    assert.deepEqual(Pref.readLinkPref(home), { autoRestoreDll: false });
    assert.equal(Pref.writeLinkPref({ autoRestoreDll: false }, home).ok, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('联动偏好：目录不可写时返回 ok:false 而不是抛出', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-link-ro-'));
  try {
    fs.writeFileSync(path.join(home, '.gemini'), 'x');
    const r = Pref.writeLinkPref({ autoRestoreDll: true }, home);
    assert.equal(r.ok, false);
    assert.equal(Pref.readLinkPref(home).autoRestoreDll, false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
