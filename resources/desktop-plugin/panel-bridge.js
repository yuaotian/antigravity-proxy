// @ts-check
/**
 * 「Agy-Proxy」代理设置页（桌面 MCP App iframe）的宿主适配层：让 IDE 插件的配置面板 media/panel.js 不改一行即可在客户端里运行。
 *
 * - 提供 acquireVsCodeApi() 替身：panel.js 的 postMessage 在这里分流——
 *   import / copy / restart 确认在页面内完成；其余消息经 app-only 工具 agy_proxy_call 交给插件服务端（proxy-console.js），
 *   服务端回发的消息再以 window message 事件派发给 panel.js（与 VS Code Webview 的收发方式一致）；
 * - 完成 MCP Apps（io.modelcontextprotocol/ui）握手：ui/initialize → ui/notifications/initialized，同步宿主主题（浅色 / 深色）与样式变量；
 * - 握手完成前 panel.js 发出的消息（首个 ready）先排队，握手后按序补发。
 * 约束：不使用 localStorage / IndexedDB，不直连外网；面板状态（抽屉开合）只存内存。
 */
(function () {
  "use strict";

  const PROTOCOL_VERSION = "2026-01-26";
  const TOOL = "agy_proxy_call";
  let nextId = 1;
  /** @type {Map<number, { resolve: (v: any) => void, reject: (e: any) => void }>} */
  const pending = new Map();
  let connected = false;
  /** @type {any[]} 握手完成前排队的面板消息 */
  const queue = [];
  let state = {};
  /** 当前界面语言（取自服务端 init / lang 消息），用于本层自己的提示文案 */
  let lang = "zh-cn";
  const I18n = /** @type {any} */ (window).AGPI18n;
  const T = (/** @type {string} */ key, /** @type {any} */ params) => (I18n ? I18n.createT(lang)(key, params) : key);

  function send(payload) {
    if (window.parent && window.parent !== window) window.parent.postMessage(payload, "*");
  }

  function rpc(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ jsonrpc: "2.0", id, method, params: params || {} });
      setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error("RPC timeout: " + method));
      }, 30000);
    });
  }

  /** 把宿主消息交给 panel.js（它监听 window 的 message 事件，读取 e.data） */
  function emit(msg) {
    if (msg && (msg.type === "init" || msg.type === "lang") && typeof msg.lang === "string") lang = msg.lang;
    window.dispatchEvent(new MessageEvent("message", { data: msg }));
  }

  /** 宿主主题与样式变量：data-theme 驱动 panel-desktop.css 的浅色 / 深色映射 */
  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== "object") return;
    if (ctx.theme === "dark" || ctx.theme === "light") document.documentElement.dataset.theme = ctx.theme;
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === "object") {
      for (const [k, v] of Object.entries(vars)) {
        if (typeof k === "string" && k.startsWith("--") && typeof v === "string") document.documentElement.style.setProperty(k, v);
      }
    }
  }

  async function forward(msg) {
    try {
      const res = await rpc("tools/call", { name: TOOL, arguments: { msg } });
      const sc = res && res.structuredContent;
      const list = sc && Array.isArray(sc.messages) ? sc.messages : [];
      for (const m of list) emit(m);
      if (msg.type === "save" && !list.length) emit({ type: "saved", ok: false, error: "RPC: empty response" });
    } catch (e) {
      // 保存失败必须回报 saved，面板才会退出「保存中」状态
      if (msg.type === "save") emit({ type: "saved", ok: false, error: String(e && /** @type {Error} */ (e).message || e) });
      else emit({ type: "toast", kind: "error", text: String(e && /** @type {Error} */ (e).message || e) });
    }
  }

  /** 页面内导入：沙箱里没有宿主文件对话框，用文件选择框读取本地 config.json（JSONC 容错由共享配置核心处理） */
  function importFile() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,.jsonc,application/json";
    input.style.display = "none";
    input.addEventListener("change", () => {
      const f = input.files && input.files[0];
      input.remove();
      if (!f) return;
      f.text().then((text) => {
        const Core = /** @type {any} */ (window).AGPConfigCore;
        emit({ type: "imported", raw: Core.parseJsonc(text) });
      }).catch((e) => emit({ type: "toast", kind: "error", text: T("agp.importFailed", { error: String(e && e.message || e) }) }));
    });
    document.body.appendChild(input);
    input.click();
  }

  /** 页面内复制：优先 Clipboard API，沙箱禁用时退回 execCommand */
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      emit({ type: "toast", kind: "info", text: T("host.copied") });
      return;
    } catch { /* 退回旧接口 */ }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;left:-9999px;top:0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    ta.remove();
    emit({ type: "toast", kind: ok ? "info" : "error", text: T(ok ? "host.copied" : "agp.copyFailed") });
  }

  /** 重启前的页面内确认（沙箱 iframe 里 confirm() 通常被禁用）；复用面板自己的按钮样式 */
  function confirmRestart() {
    return new Promise((resolve) => {
      const prev = document.activeElement;
      const wrap = document.createElement("div");
      wrap.className = "agp-confirm";
      wrap.setAttribute("role", "dialog");
      wrap.setAttribute("aria-modal", "true");
      const box = document.createElement("div");
      box.className = "agp-confirm-box";
      const title = document.createElement("h2");
      title.id = "agp-confirm-title";
      title.textContent = T("agp.restartConfirmTitle");
      wrap.setAttribute("aria-labelledby", title.id);
      const body = document.createElement("p");
      body.textContent = T("agp.restartConfirmBody");
      const row = document.createElement("div");
      row.className = "agp-confirm-actions";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "btn secondary";
      cancel.textContent = T("agp.cancel");
      const ok = document.createElement("button");
      ok.type = "button";
      ok.className = "btn primary";
      ok.textContent = T("agp.restartConfirmOk");
      row.append(cancel, ok);
      box.append(title, body, row);
      wrap.append(box);
      const done = (/** @type {boolean} */ v) => {
        wrap.remove();
        document.removeEventListener("keydown", onKey, true);
        if (prev && typeof (/** @type {any} */ (prev).focus) === "function") /** @type {any} */ (prev).focus();
        resolve(v);
      };
      const onKey = (/** @type {KeyboardEvent} */ e) => { if (e.key === "Escape") { e.preventDefault(); done(false); } };
      cancel.addEventListener("click", () => done(false));
      ok.addEventListener("click", () => done(true));
      wrap.addEventListener("click", (e) => { if (e.target === wrap) done(false); });
      document.addEventListener("keydown", onKey, true);
      document.body.appendChild(wrap);
      cancel.focus();
    });
  }

  function dispatch(msg) {
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "import": importFile(); return;
      case "copy": void copyText(String(msg.text ?? "")); return;
      case "restart":
        void confirmRestart().then((yes) => { if (yes) void forward(msg); });
        return;
      default:
        if (!connected) { queue.push(msg); return; }
        void forward(msg);
    }
  }

  /** panel.js 启动时调用的 VS Code 接口替身 */
  /** @type {any} */ (window).acquireVsCodeApi = () => ({
    postMessage: (/** @type {any} */ msg) => dispatch(msg),
    getState: () => state,
    setState: (/** @type {any} */ s) => { state = s && typeof s === "object" ? s : {}; },
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    // 只处理来自宿主（父窗口）的 JSON-RPC；本层派发给 panel.js 的事件没有 source，不会进入这里
    if (event.source !== window.parent || !msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
    if (msg.id !== undefined && pending.has(msg.id)) {
      const w = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) w.reject(new Error(msg.error.message || "RPC error"));
      else w.resolve(msg.result);
      return;
    }
    if (msg.method === "ui/notifications/host-context-changed") applyHostContext(msg.params);
    else if (msg.method === "ping" && msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
  });

  async function connect() {
    try {
      const res = await rpc("ui/initialize", {
        protocolVersion: PROTOCOL_VERSION,
        appInfo: { name: "antigravity-proxy-console", version: document.getElementById("app")?.dataset?.version || "unknown" },
        appCapabilities: {},
      });
      if (res && res.hostContext) applyHostContext(res.hostContext);
      send({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
    } catch {
      // 独立预览（浏览器直接打开）或宿主未响应：仍尝试直接调用，失败时面板显示加载失败
    }
    connected = true;
    for (const m of queue.splice(0)) void forward(m);
  }

  document.body.classList.add("host-desktop");
  void connect();
})();
