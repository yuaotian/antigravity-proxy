"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// 在离线页面加载真实摘要脚本；只有标题栏，输入区由测试模拟宿主稍后挂载。
function fixture(client) {
  window.errors = [];
  addEventListener("error", (e) => errors.push(e.message));
  addEventListener("unhandledrejection", (e) => errors.push(String(e.reason)));
  window.__AGP_SUMMARY_HOST = { kind: client ? "client" : "ide" };
  window.bridge = { kind: client ? "desktop" : "ide", port: 3332, token: "ab".repeat(16) };
  window.__AGP_SUMMARY_BRIDGES = [bridge];
  window.config = { clientTitlePlacement: "model", clientUsagePlacement: "titlebar" };
  window.fetch = async (url) => ({ ok: true, json: async () => url.endsWith("/v1/config") ? { config } : {} });
}

async function smoke(client) {
  const verdict = document.getElementById("verdict");
  const q = (s) => document.querySelector(s);
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 260));
    check(!errors.length, errors.join("; "));
  };
  const place = (kind, parent) => {
    const slot = q('[data-agp="' + kind + '"]');
    if (!parent) return check(!slot, kind + " 没有容器时不应留在旧位置");
    check(slot && slot.parentElement === parent && !slot.hidden, kind + " 未显示在 " + parent.id);
    check(slot.classList.contains("agp-at-bar") === (client && parent === q("#bar")), kind + " 样式与落点不匹配");
  };
  try {
    const bar = q("#bar"), toolbar = q("#toolbar"), footer = document.createElement("div");
    footer.className = "agy-composer-footer";
    const left = document.createElement("div"), right = document.createElement("div");
    left.id = "left"; right.id = "right";
    if (!client) {
      const title = q("#title");
      title.remove(); footer.append(left, right); q("main").append(footer);
      await settle();
      place("title", null); place("usage", right);
      bar.prepend(title); right.remove();
      await settle();
      place("title", title); place("usage", null);
      footer.append(right);
      await settle();
      place("title", title); place("usage", right);
      verdict.dataset.result = "pass";
      return;
    }
    await settle();
    place("title", null); place("usage", bar);
    footer.append(left); q("main").append(footer);
    await settle();
    place("title", null); place("usage", bar);
    footer.append(right);
    await settle();
    place("title", right); // 模型按钮还未就绪，沿用输入框右组回退。
    const model = document.createElement("button");
    model.dataset.testid = "model-selector-trigger"; model.textContent = "PRIVATE_MODEL";
    left.append(model); toolbar.remove();
    await settle();
    place("title", left); place("usage", null);
    q('.agp-k-title button').click();
    check(q(".agp-pop") && window.__agpSummary.debug().open.kind === "title", "工具栏缺失不应影响概览展开");
    q('.agp-k-title button').click();
    bar.append(toolbar);
    await settle();
    place("usage", bar);
    q('.agp-k-usage button').click();
    check(q(".agp-pop") && window.__agpSummary.debug().open.kind === "usage", "恢复后额度面板应能展开");
    q('.agp-k-usage button').click();

    // 只更新配置，不制造布局变更或等待 1 秒轮询。
    window.config = { clientTitlePlacement: "titlebar", clientUsagePlacement: "composer" };
    window.__agpSummary.setBridges([{ ...bridge, port: 3333 }]);
    await settle();
    place("title", bar); place("usage", right);
    footer.remove();
    await settle();
    place("title", bar); place("usage", null);
    q("main").append(footer);
    await settle();
    place("title", bar); place("usage", right);
    const info = window.__agpSummary.layout();
    check(info.configLoaded && info.panes[0].title === "bar" && info.panes[0].usage === "right", "布局诊断应反映真实位置");
    check(!JSON.stringify(info).includes("PRIVATE_MODEL") && !JSON.stringify(info).includes(bridge.token), "诊断不得含模型名或令牌");
    window.__agpSummary.setBridges([]);
    await settle();
    check(window.__agpSummary.layout().bridgeDown && !window.__agpSummary.layout().configLoaded, "断桥应清空配置状态");
    place("usage", bar);
    window.config = { clientTitleFloat: true, clientUsageFloat: true };
    window.__agpSummary.setBridges([bridge]);
    await settle();
    place("title", bar);
    check(q(".agp-k-usage").hidden && !q(".agp-k-usage button"), "双悬浮应保留一个入口");
    window.__agpSummary.setBridges([bridge, { ...bridge, port: 3334 }]);
    await settle();
    check(window.__agpSummary.layout().bridgeAmbiguous && q(".agp-k-title").hidden, "多桥不应选用不明来源");
    place("usage", bar);
    verdict.dataset.result = "pass";
  } catch (e) { verdict.textContent = String(e.message); }
}

for (const client of [true, false]) test("Chromium 离线：" + (client ? "桌面摘要动态换位、点击、桥隔离与布局诊断" : "IDE 标题和输入区分别缺失、恢复"), { skip: !process.env.AGP_TEST_CHROMIUM }, () => {
  const root = path.resolve(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "agp-summary-browser-"));
  try {
    const script = (s) => '<script nonce="fixture">' + s.replace(/<\/script/gi, "<\\/script") + "</script>";
    const html = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'nonce-fixture\'; style-src \'unsafe-inline\'">'
      + '<style>#bar,.agy-composer-footer{display:flex;width:1100px}#left,#right{width:540px}</style>'
      + '<main><div id="bar" class="@container/titlebar"><div id="title"></div><div id="toolbar" data-testid="pane-titlebar-toolbar"></div></div></main><output id="verdict"></output>'
      + script("(" + fixture + ")(" + client + ")") + ["../../shared/summary-core.js", "../media/summary-page.js"].map((f) => script(fs.readFileSync(path.resolve(__dirname, f), "utf8"))).join("")
      + script("(" + smoke + ")(" + client + ")");
    const file = path.join(dir, "fixture.html");
    fs.writeFileSync(file, html);
    const out = spawnSync(process.env.AGP_TEST_CHROMIUM, ["--headless", "--disable-background-networking", "--disable-extensions", "--no-first-run",
      "--no-default-browser-check", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND", "--user-data-dir=" + path.join(dir, "profile"),
      "--virtual-time-budget=5000", "--dump-dom", pathToFileURL(file).href], { windowsHide: true, encoding: "utf8", timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
    assert.ifError(out.error);
    assert.equal(out.status, 0, (out.stderr || "").slice(-500));
    const result = out.stdout.match(/<output id="verdict"([^>]*)>([^<]*)<\/output>/);
    assert.ok(result && result[1].includes('data-result="pass"'), result?.[2] || "摘要离线验收未完成");
  } finally {
    if (path.dirname(dir) === root && path.basename(dir).startsWith("agp-summary-browser-")) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
