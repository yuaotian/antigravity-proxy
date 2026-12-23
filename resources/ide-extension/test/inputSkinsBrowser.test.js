"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

function prepare() {
  localStorage.setItem("agp-input-skin-enabled", "0");
  // --virtual-time-budget 推进定时器但不保证绘制帧；只替换帧调度，布局和点击命中由浏览器计算。
  window.requestAnimationFrame = fn => setTimeout(() => fn(performance.now()), 16);
  window.cancelAnimationFrame = clearTimeout;
}

async function smoke() {
  const verdict = document.getElementById("verdict");
  const check = (ok, why) => { if (!ok) throw new Error(why); };
  const settle = () => new Promise(resolve => setTimeout(resolve, 120));
  let card = document.querySelector("[data-testid=agent-input-box]");
  const toggle = () => card.querySelector(":scope > #agp-skin-toggle");
  // 用实际命中元素验证点击目标，直接调用原生按钮的 click() 会漏掉被遮挡的回归。
  function hit(btn) {
    const r = btn.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest("button");
  }
  try {
    await settle();
    const button = toggle();
    check(button, "初次挂载未创建按钮");
    check(hit(button) === button, "初次挂载应可点击动画按钮");
    const normalTop = button.getBoundingClientRect().top;
    const banner = document.createElement("div");
    banner.style.cssText = "display:flex;justify-content:flex-end;height:36px";
    const native = document.createElement("button");
    let clicks = 0;
    native.onclick = () => { clicks++; };
    banner.append(native);
    card.prepend(banner);
    await settle();
    check(hit(native) === native, "动画按钮遮挡原生工作区菜单");
    hit(native).click();
    check(clicks === 1, "原生工作区菜单未收到点击");
    check(hit(button) === button, "横幅出现后动画按钮仍应可点击");
    hit(button).click();
    check(document.querySelector(".agp-skin-menu.open"), "动画菜单未展开");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    banner.style.height = "86px";
    card.style.transform = "scale(.75)";
    window.dispatchEvent(new Event("resize"));
    await settle();
    check(button.getBoundingClientRect().top >= banner.getBoundingClientRect().bottom - 1, "缩放后动画按钮侵入横幅");
    banner.remove();
    card.style.transform = "";
    await settle();
    check(Math.abs(button.getBoundingClientRect().top - normalTop) < 1, "横幅消失后未归位");
    card.prepend(banner);
    card.querySelector("[contenteditable]").remove();
    await settle();
    check(hit(native) === native && hit(button) !== button, "编辑器缺失时应隐藏按钮");
    const hidden = document.createElement("textarea");
    hidden.hidden = true;
    card.append(hidden, document.createElement("textarea"));
    await settle();
    check(toggle() === button && hit(button) === button && hit(native) === native, "补挂时应跳过隐藏的输入框");
    const next = card.cloneNode(false);
    next.append(document.createElement("textarea"));
    card.replaceWith(next);
    card = next;
    await settle();
    check(toggle() === button && hit(button) === button, "替换卡片后应复用同一按钮");
    const again = document.createElement("script");
    again.textContent = document.getElementById("bundle").textContent;
    document.head.append(again);
    await settle();
    check(!button.isConnected && document.querySelectorAll("#agp-skin-toggle").length === 1 && hit(toggle()) === toggle(), "重复注入后应只保留新的可用按钮");
    window.__AGP_INPUT_SKINS__.destroy();
    card.prepend(banner);
    await settle();
    check(!document.querySelector("#agp-skin-toggle,.agp-skin-menu,.agp-skin-layer,#agp-skin-style"), "销毁后出现残留或重新挂载");
    verdict.textContent = "pass";
  } catch (err) { verdict.textContent = err.message; }
}

test("Chromium 离线：跨工作区横幅增删、缩放与换卡时动画按钮不挡原生菜单（#217）", { skip: !process.env.AGP_TEST_CHROMIUM }, () => {
  const root = path.resolve(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "agp-skin-browser-"));
  try {
    const bundle = fs.readFileSync(path.join(__dirname, "../media/input-skins.js"), "utf8");
    const html = '<!doctype html><meta charset="utf-8"><style>section{width:350px;padding:8px 10px;border:2px solid;transform-origin:0 0}button{width:24px;height:24px}textarea,[contenteditable]{min-height:44px}</style>'
      + '<section data-testid="agent-input-box"><div contenteditable="true">消息</div></section><output id="verdict">未执行</output>'
      + '<script>(' + prepare + ')()</script><script id="bundle">' + bundle.replace(/<\/script/gi, "<\\/script") + '</script><script>(' + smoke + ')()</script>';
    const file = path.join(dir, "fixture.html");
    fs.writeFileSync(file, html);
    const out = spawnSync(process.env.AGP_TEST_CHROMIUM, ["--headless", "--disable-background-networking", "--disable-extensions", "--no-first-run",
      "--no-default-browser-check", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND", "--user-data-dir=" + path.join(dir, "profile"),
      "--virtual-time-budget=2000", "--dump-dom", pathToFileURL(file).href], { windowsHide: true, encoding: "utf8", timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
    assert.ifError(out.error);
    assert.equal(out.status, 0, out.stderr.slice(-500));
    assert.equal(out.stdout.match(/<output id="verdict">([^<]*)<\/output>/)?.[1], "pass");
  } finally {
    if (path.dirname(dir) === root && path.basename(dir).startsWith("agp-skin-browser-")) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
