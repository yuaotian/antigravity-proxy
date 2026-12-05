// 设置页更新卡：版本、进度、release 说明与操作按钮（桌面端）
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const Core = require("../../shared/monitor-core.js");
const { createT } = require("../media/i18n");

function render(state, host = "desktop") {
  const win = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../media/monitor-pages.js"), "utf8"), {
    window: win,
    document: { documentElement: { lang: "zh-cn" } },
  });
  const h = (tag, props, ...kids) => ({ tag, props, kids });
  const page = win.AGPMonitorPages.create({ h, svgEl: h, state, Core, t: createT("zh-cn"), host });
  return JSON.stringify(page.builders.st());
}

test("设置页更新卡：显示当前版本、下载进度、release 说明、检查/重启与自动重启开关", () => {
  const state = {
    usage: { config: { enabled: true, style: "a", unit: "cn", clientUiLang: "zh", autoRestart: false, defaults: { title: [], usage: [] } } },
    updateStatus: {
      current: "2.6.20",
      state: { phase: "downloading", percent: 42, from: "2.6.20", to: "2.6.21", release: { name: "v2.6.21", body: "- 新增更新面板\n- 修复进度" } },
    },
  };
  const out = render(state);
  assert.match(out, /插件更新/);
  assert.match(out, /2\.6\.20/);
  assert.match(out, /42/);
  assert.match(out, /新增更新面板/);
  assert.match(out, /检查更新/);
  assert.match(out, /自动重启/);
  // IDE 不显示客户端插件更新卡
  assert.doesNotMatch(render(state, "ide"), /插件更新/);
});

test("设置页更新卡：就绪时可重启，失败时显示错误码", () => {
  const base = { usage: { config: { enabled: true, style: "a", unit: "cn", clientUiLang: "zh", defaults: { title: [], usage: [] } } } };
  const ready = render({ ...base, updateStatus: { current: "2.6.20", state: { phase: "ready-to-restart", from: "2.6.20", to: "2.6.21" } } });
  assert.match(ready, /重启客户端/);
  const failed = render({ ...base, updateStatus: { current: "2.6.20", state: { phase: "failed", error: "checksumMissing" } } });
  assert.match(failed, /checksumMissing/);
});
