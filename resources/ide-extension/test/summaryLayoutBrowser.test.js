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

// 左下角原生设置比两个无关入口更靠上，防止“按位置取最后一个含设置的按钮”误通过。
const sidebar = '<aside style="position:fixed;left:0;bottom:8px;width:180px">'
  + '<button id="native" style="display:flex">设置</button><button id="proxy">代理设置</button>'
  + '<div role="dialog"><button id="other">Settings</button></div></aside>';

async function accountSmoke(client) {
  const verdict = document.getElementById("verdict");
  const q = (s) => document.querySelector(s);
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const visible = (el) => el && el.getClientRects().length > 0;
  const wait = async () => {
    await new Promise((resolve) => setTimeout(resolve, 750));
    check(!errors.length, errors.join("; "));
    check(visible(q("#proxy")) && visible(q("#other")), "误隐藏代理设置或对话框按钮");
  };
  try {
    let native = q("#native");
    if (!client) {
      await wait();
      check(visible(native) && !q(".agp-acc-host") && !q(".agp-acc"), "IDE 不应接管设置");
    } else {
      const clicks = [];
      for (const label of ["设置", "Settings", "Настройки"]) {
        if (label !== "设置") {
          const next = document.createElement("button");
          next.style.display = "flex";
          if (label === "Settings") next.setAttribute("aria-label", label);
          else next.textContent = label;
          native.replaceWith(next);
          native = next;
        }
        native.addEventListener("click", () => clicks.push(label));
        await wait();
        const row = q(".agp-acc-host"), chip = q("button.agp-acc"), gear = q("button.agp-acc-settings");
        check(row && document.querySelectorAll(".agp-acc-host").length === 1 && chip?.parentElement === row && gear?.parentElement === row, "账号和设置应是同一行的独立按钮：" + label);
        check(!visible(native) && visible(chip) && visible(gear) && gear.getAttribute("aria-label"), "仅在新入口就绪后隐藏原设置：" + label);
        const c = chip.getBoundingClientRect(), g = gear.getBoundingClientRect();
        check(c.right <= g.left && g.right <= q("aside").getBoundingClientRect().right + 1 && g.top < c.bottom && c.top < g.bottom, "窄侧栏中图标应在右侧且不重叠");
        check(!visible(q(".agp-acc-bar")) && visible(q(".agp-acc-pct")), "窄侧栏保留百分比，折叠进度条");
        q("aside").style.width = "215px";
        const wide = gear.getBoundingClientRect();
        check(visible(q(".agp-acc-bar")) && document.elementFromPoint(wide.left + wide.width / 2, wide.top + wide.height / 2)?.closest("button") === gear, "标准侧栏显示进度条，齿轮可独立点击");
        q("aside").style.width = "180px";
        const svg = gear.querySelector("svg");
        check(visible(svg) && svg.getBoundingClientRect().width > 0 && svg.querySelector("path")?.getTotalLength() > 0, "设置齿轮应可见且有图形");
        const count = clicks.length;
        chip.click();
        check(visible(q(".agp-acc-pop")) && clicks.length === count, "点击账号只打开浮层");
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        check(!q(".agp-acc-pop") && document.activeElement === chip, "Esc 应关闭并归还账号按钮焦点");
        chip.click(); gear.click();
        check(!q(".agp-acc-pop") && clicks.length === count + 1 && clicks[count] === label, "齿轮仅触发当前原生设置一次：" + label);
      }
      // 即便宿主在两次扫描之间删掉了替代入口，原按钮也必须立即可用。
      for (const selector of [".agp-acc-settings", ".agp-acc-host"]) {
        q(selector).remove();
        check(visible(native), "原生设置没有立即恢复：" + selector);
        await wait();
        check(!visible(native) && visible(q(".agp-acc-host > button.agp-acc-settings svg")), "齿轮未自动回挂：" + selector);
      }
      window.__agpSummary.destroy();
      check(visible(native) && native.style.display === "flex" && !q(".agp-acc-host"), "销毁后恢复原设置及原样式");
      native.click();
      check(clicks.length === 4, "原生监听器应仍可使用");
    }
    verdict.dataset.result = "pass";
  } catch (e) { verdict.textContent = String(e.message); }
}

for (const [name, client, scenario, content] of [
  ["桌面摘要动态换位、点击、桥隔离与布局诊断", true, smoke],
  ["IDE 标题和输入区分别缺失、恢复", false, smoke],
  ["桌面账号和原生设置同排、三语换绑、焦点与卸载恢复", true, accountSmoke, sidebar],
  ["IDE 不接管原生设置", false, accountSmoke, sidebar],
]) test("Chromium 离线：" + name, { skip: !process.env.AGP_TEST_CHROMIUM }, () => {
  const root = path.resolve(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "agp-summary-browser-"));
  try {
    const script = (s) => '<script nonce="fixture">' + s.replace(/<\/script/gi, "<\\/script") + "</script>";
    const html = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'nonce-fixture\'; style-src \'unsafe-inline\'">'
      + '<style>#bar,.agy-composer-footer{display:flex;width:1100px}#left,#right{width:540px}</style>'
      + (content || '<main><div id="bar" class="@container/titlebar"><div id="title"></div><div id="toolbar" data-testid="pane-titlebar-toolbar"></div></div></main>')
      + '<output id="verdict"></output>'
      + script("(" + fixture + ")(" + client + ")") + ["../../shared/summary-core.js", "../media/summary-page.js"].map((f) => script(fs.readFileSync(path.resolve(__dirname, f), "utf8"))).join("")
      + script("(" + scenario + ")(" + client + ")");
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
