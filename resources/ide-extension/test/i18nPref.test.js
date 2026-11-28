// 界面翻译语言偏好文件单测：全部使用临时 HOME，不触碰真实用户目录
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Pref = require('../../shared/i18n-pref.js');

test('偏好：默认 off；写入后可读；非法语言被拒绝；损坏文件回退 off；语言忽略大小写', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-pref-'));
  try {
    assert.equal(Pref.readPref(home), 'off');
    assert.equal(Pref.writePref('ru', home), true);
    assert.equal(Pref.readPref(home), 'ru');
    assert.equal(Pref.writePref('de', home), false);
    assert.equal(Pref.readPref(home), 'ru', '非法写入不得改动已有偏好');
    fs.writeFileSync(Pref.prefPath(home), '{broken');
    assert.equal(Pref.readPref(home), 'off');
    assert.equal(Pref.writePref('ZH-CN', home), true);
    assert.equal(Pref.readPref(home), 'zh-cn');
    assert.equal(Pref.writePref('off', home), true);
    assert.equal(Pref.readPref(home), 'off');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
