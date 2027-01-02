// @ts-check
/* global acquireVsCodeApi */
/**
 * 左侧活动栏 Webview 前端：状态卡片 + 出口 IP + Gemini + 实时日志 + 快捷操作。
 *
 * 设计约束：
 * - CSP 禁用内联脚本/样式，所有交互用 addEventListener + postMessage；
 * - 只使用 --vscode-* 主题变量与 codicons，保证深色/浅色/高对比度主题一致；
 * - 状态更新不整页重绘（保留搜索框焦点与滚动位置），只有语言切换才重建骨架；
 * - 日志只保留最近 1500 行（宿主另有 3000 行环形缓冲），渲染上限 400 行，避免侧栏卡顿。
 */
(function () {
  "use strict";

  const vscode = acquireVsCodeApi();
  /** @type {any} */
  const I18n = /** @type {any} */ (window).AGPI18n;
  const app = /** @type {HTMLElement} */ (document.getElementById("app"));
  const ICON = app.dataset.icon || "";
  const VERSION = app.dataset.version || "";

  let LANG = app.dataset.lang || "zh-cn";
  /** @type {(key: string, params?: Record<string, any>) => string} */
  let T = I18n ? I18n.createT(LANG) : (k) => k;
  /** 头部语言按钮显示当前语言缩写；点击后由宿主弹出四选一 QuickPick */
  const LANG_CODE = { "zh-cn": "中", en: "EN", ru: "RU" };
  const langCode = () => LANG_CODE[LANG] || "EN";

  /** @typedef {{id:number, ts:string, level:string, text:string, source:string}} SidebarLogLine */
  /** 本地状态（宿主模型 + 日志缓冲 + 过滤条件） */
  const state = {
    /** @type {any} */
    model: null,
    /** @type {SidebarLogLine[]} */
    logs: [],
    /** 暂停时冻结可查看的快照，收起期间继续接收的行仅进入实时缓冲。 @type {SidebarLogLine[]|null} */
    pausedLogs: null,
    filter: { level: "all", query: "" },
    paused: false,
    logsCollapsed: true,
    autoScroll: true,
    /** 当前日志文件（语言切换重建骨架后要恢复页脚） */
    logFile: "",
    /** @type {Record<string, any>} */
    settings: {},
    /** @type {{ candidateCount: number, activeCount: number, activeSessions?: {hostSource:string,sessionId:string,shortId:string}[] } | null} */
    monitorSummary: null,
  };

  // 恢复上次的过滤/暂停状态（视图隐藏后重新打开仍保持）
  try {
    const saved = vscode.getState();
    if (saved) {
      if (saved.filter) state.filter = { level: saved.filter.level || "all", query: saved.filter.query || "" };
      state.paused = !!saved.paused;
    }
  } catch { /* 忽略损坏状态 */ }

  const saveState = () => {
    try {
      vscode.setState({ filter: state.filter, paused: state.paused });
    } catch { /* 忽略 */ }
  };

  const post = (/** @type {any} */ msg) => vscode.postMessage(msg);
  /** @param {string} id */
  const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

  /**
   * 轻量元素构造（与配置面板同一套约定，避免引入框架）。
   * @param {string} tag @param {Record<string, any>} [props] @param {...any} children
   * @returns {HTMLElement}
   */
  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k === "html") el.innerHTML = v;
      else if (k === "on") for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, /** @type {any} */ (fn));
      else if (k === "dataset") Object.assign(el.dataset, v);
      else if (k === "value") /** @type {any} */ (el).value = v;
      else if (k === "checked") /** @type {any} */ (el).checked = v;
      else if (k === "hidden") /** @type {any} */ (el).hidden = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  /** @param {string} name */
  const icon = (name) => h("i", { class: `codicon codicon-${name}`, "aria-hidden": "true" });

  /**
   * 状态点 + 行：左标签、右值、可选详情（tooltip）。
   * @param {string} label
   * @returns {{ root: HTMLElement, dot: HTMLElement, value: HTMLElement }}
   */
  function kvRow(label) {
    const dot = h("span", { class: "dot idle" });
    const value = h("span", { class: "kv-value" });
    const root = h("div", { class: "kv" }, dot, h("span", { class: "kv-key", text: label }), value);
    return { root, dot, value };
  }

  /** @param {HTMLElement} dot @param {"ok" | "warn" | "err" | "idle" | "spin"} kind */
  function setDot(dot, kind) {
    dot.className = `dot ${kind}`;
  }

  // ============================================================
  // 骨架
  // ============================================================
  /** @type {Record<string, HTMLElement>} */
  const refs = {};

  // ============================================================
  // 账号卡（个人信息 + 切换 + 浏览器添加账号）：数据来自宿主账号服务，不含任何令牌；头像只用 data: 图片
  // ============================================================
  const AVATAR_RE = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;
  /** view：宿主视图 { me, vault }；open：是否展开其他账号；confirmId：确认中的目标；pending：等回执的动作；result：最近一次操作回执 */
  const acc = { /** @type {any} */ view: undefined, open: false, confirmId: "", pending: "", /** @type {any} */ result: null, poll: 0 };

  /** 头像：图片或首字；Pro 蓝环 / Ultra 金环 + 右上角角标（与客户端账号条同一视觉） @param {string} src @param {string} initial @param {string} tier @param {string} [size] */
  function accAvatar(src, initial, tier, size) {
    const fallback = () => h("span", { class: "sb-acc-face", text: initial || "?" });
    const face = typeof src === "string" && AVATAR_RE.test(src)
      ? h("img", { class: "sb-acc-face", src, alt: "", draggable: "false", on: { error: (e) => /** @type {any} */ (e.currentTarget).replaceWith(fallback()) } })
      : fallback();
    return h("span", { class: "sb-acc-ava", "data-tier": tier, "data-size": size || null, "aria-hidden": "true" }, face,
      size !== "sm" && (tier === "pro" || tier === "ultra") ? h("span", { class: "sb-acc-badge", text: tier === "ultra" ? "ULTRA" : "PRO" }) : null);
  }

  /** 失败原因：复用监控页词条，没有对应词条时显示原因码 @param {string} r */
  function accReason(r) {
    const key = "mon.g.acVaultR_" + String(r || "").replace(/^saveCurrent:/, "");
    const s = T(key);
    return s === key ? String(r || "—") : s;
  }

  /** 进行中（切换、添加账号、后台补头像 / 查额度）每 3 秒取一次，平时 60 秒；侧栏隐藏时宿主不回推也无妨 */
  function accSchedule() {
    clearTimeout(acc.poll);
    const v = acc.view?.vault;
    // refresh.running：当前账号头像由后台查询补下载，刷完这次再取一次状态就能换掉首字母
    const fast = Boolean(v?.busy) || Boolean(v?.refresh?.running) || ["waiting", "exchanging"].includes(v?.login?.phase || "");
    acc.poll = setTimeout(() => post({ type: "getAccount" }), fast ? 3000 : 60000);
  }

  /** @param {string} action @param {string} [id] */
  function accAct(action, id = "") {
    acc.pending = action; acc.result = null;
    post({ type: "accountAction", action, id });
    renderAccount();
  }

  /** 状态行：添加账号进度、切换中、操作失败原因（复用监控页词条） */
  function accBanner(v) {
    const line = (tone, text, extra) => h("div", { class: "sb-acc-banner", role: "status", "data-tone": tone }, h("span", { text }), extra || null);
    const r = acc.result;
    if (r && r.ok === false) return line("err", T("mon.g.acVaultError", { reason: accReason(r.reason) }));
    if (r && r.ok && r.reload) return line("run", T("mon.g.acVaultReload"));
    const lg = v?.login;
    if (lg?.phase === "waiting") {
      return line("run", T("mon.g.acLoginWaiting"), h("button", { class: "mini sb-acc-x", title: T("mon.g.acCancel"), "aria-label": T("mon.g.acCancel"),
        on: { click: () => accAct("loginCancel") } }, icon("close")));
    }
    if (lg?.phase === "exchanging" || acc.pending === "login") return line("run", T("mon.g.acLoginSaving"));
    const fresh = lg && Date.now() - Number(lg.at || 0) < 120000;
    if (fresh && lg.phase === "done") return line("ok", T("mon.g.acLoginDone", { email: lg.email || "—" }));
    if (fresh && lg.phase === "failed") return line("err", T("mon.g.acLoginFailed", { reason: accReason("login_" + (lg.reason || "")) }));
    if (acc.pending === "switch" || v?.busy) return line("run", T("mon.g.acVaultBusy"));
    return null;
  }

  /** 重建账号卡内容（卡片很小，整块重建；按 data-f 还原焦点） */
  function renderAccount() {
    const card = refs["sb-acc-card"];
    if (!card) return;
    const focused = card.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.f || "" : "";
    card.textContent = "";
    const view = acc.view;
    const me = view?.me || null;
    const v = view?.vault || null;
    card.append(h("div", { class: "card-head" }, h("span", { text: T("side2.accountTitle") }),
      h("button", { class: "mini", title: T("mon.refresh"), "aria-label": T("mon.refresh"), dataset: { f: "acc-refresh" }, on: { click: () => post({ type: "getAccount" }) } }, icon("refresh"))));
    if (!me) {
      const verified = v?.currentId && v?.accounts?.find((a) => a.id === v.currentId);
      card.append(h("div", { class: "meta", text: view === undefined ? T("mon.loading") : v?.identityState === "signedOut" ? T("mon.g.acVaultR_signedOut") : verified?.name || verified?.email || T("side2.accountNoSample") }));
    } else {
      card.append(h("div", { class: "sb-acc-me" }, accAvatar(me.avatar, me.initial, me.tier, "lg"),
        h("div", { class: "sb-acc-id" }, h("b", { class: "sb-acc-name", text: me.name || me.email || "—", title: me.name || "" }),
          h("span", { class: "sb-acc-mail", text: me.email || "", title: me.email || "" }))));
      // 两项周限：剩余百分比 + 细进度条。宽度写在 SVG 的 width 属性里（CSP 约束：不写任何 style），圆角由 CSS 的 rx 控制
      const svg = (/** @type {string} */ tag, /** @type {Record<string, string>} */ attrs) => {
        const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
        for (const [k, val] of Object.entries(attrs)) el.setAttribute(k, val);
        return el;
      };
      for (const w of me.weeks || []) {
        const p = Number.isFinite(w.p) ? Math.max(0, Math.min(100, w.p)) : null;
        const track = svg("svg", { class: "sb-acc-track", "aria-hidden": "true" });
        track.append(svg("rect", { class: "trk", width: "100%", height: "100%" }), svg("rect", { class: "fill", width: (p === null ? 0 : p) + "%", height: "100%" }));
        card.append(h("div", { class: "sb-acc-week", dataset: { family: w.id, tone: p === null ? "" : p < 20 ? "crit" : p < 50 ? "low" : "ok" } },
          h("span", { class: "sb-acc-wl", text: T(w.id === "claude" ? "mon.g.acClaudeWeek" : "mon.g.acGeminiWeek") }),
          h("span", { class: "sb-acc-wp", text: p === null ? "—" : p + "%" }), track));
      }
    }
    if (v && v.supported) {
      const busy = Boolean(v.busy || acc.pending);
      const logging = ["waiting", "exchanging"].includes(v.login?.phase || "");
      // #210：采样为空时只允许主动核验，不能把当前账号列为其他账号。
      const unknown = v.identityState === "unknown" || (!v.currentId && v.identityState !== "signedOut");
      const others = unknown ? [] : (v.accounts || []).filter((a) => a.id !== v.currentId);
      if (!others.some((a) => a.id === acc.confirmId)) acc.confirmId = "";
      const currentSaved = Boolean(v.currentId && (v.saved || []).some((s) => s.id === v.currentId));
      card.append(h("div", { class: "sb-acc-acts" },
        h("button", { class: "act", dataset: { f: "acc-open" }, "aria-expanded": String(acc.open), on: { click: () => { acc.open = !acc.open; acc.confirmId = ""; renderAccount(); } } },
          icon("arrow-swap"), h("span", { text: T("side2.accountOthers") }), h("i", { class: `codicon codicon-chevron-${acc.open ? "up" : "down"}`, "aria-hidden": "true" })),
        v.login ? h("button", { class: "act", dataset: { f: "acc-login" }, disabled: busy || logging, title: T("mon.g.acAddTip"), on: { click: () => accAct("login") } },
          icon("add"), h("span", { text: T("mon.g.acAdd") })) : null));
      if (acc.open) {
        const list = h("div", { class: "sb-acc-list", role: "group", "aria-label": T("side2.accountOthers") });
        // 当前登录尚未保存时先给「保存当前登录」，保证切走以后还能切回来
        if (unknown) list.append(h("div", { class: "meta", text: T("mon.g.acIdentityUnknown") }));
        if (unknown ? v.canVerify === true : v.currentId && !currentSaved) {
          list.append(h("button", { class: "act sb-acc-save", dataset: { f: "acc-save" }, disabled: busy, on: { click: () => accAct("save") } }, icon("save"), h("span", { text: T(unknown ? "mon.g.acVerifySave" : "side2.accountSaveCurrent") })));
        }
        if (!unknown && !others.length) list.append(h("div", { class: "meta", text: T("side2.accountNoOthers") }));
        for (const a of others) {
          const label = a.name || a.email || a.id;
          const tier = /ultra/i.test(String(a.plan?.id || a.plan?.tier || "")) ? "ultra" : /pro/i.test(String(a.plan?.id || a.plan?.tier || "")) ? "pro" : "unknown";
          if (acc.confirmId === a.id) {
            list.append(h("div", { class: "sb-acc-confirm", role: "group", "aria-label": T("mon.g.acSwitch") },
              h("b", { text: T("side2.accountSwitchTo", { name: label }) }),
              h("div", { class: "meta", text: T("mon.g.acSwitchHintIde") }),
              h("div", { class: "sb-acc-confirm-row" },
                h("button", { class: "act", dataset: { f: "acc-cancel" }, on: { click: () => { acc.confirmId = ""; renderAccount(); } } }, h("span", { text: T("mon.g.acCancel") })),
                h("button", { class: "act sb-acc-go", dataset: { f: "acc-go" }, disabled: busy, on: { click: () => accAct("switch", a.id) } }, icon("arrow-swap"), h("span", { text: T("mon.g.acSwitch") })))));
            continue;
          }
          list.append(h("button", { class: "sb-acc-choice", dataset: { f: "acc-to-" + a.id }, disabled: busy, title: T("side2.accountSwitchTo", { name: label }),
            on: { click: () => { acc.confirmId = a.id; renderAccount(); /** @type {HTMLElement|null} */ (card.querySelector('[data-f="acc-go"]'))?.focus(); } } },
            accAvatar(a.avatar, (Array.from(label)[0] || "?").toUpperCase(), tier, "sm"),
            h("span", { class: "sb-acc-id" }, h("span", { class: "sb-acc-name", text: label }), a.email && a.name ? h("span", { class: "sb-acc-mail", text: a.email }) : null),
            tier !== "unknown" ? h("span", { class: "sb-acc-plan", dataset: { tier }, text: tier === "ultra" ? "Ultra" : "Pro" }) : null));
        }
        card.append(list);
      }
      card.append(accBanner(v) || "");
    } else if (v && v.reason) {
      card.append(h("div", { class: "meta", text: v.reason === "noAgy" || v.reason === "ideHost" ? T("mon.g.acVaultIde") : T("mon.g.acVaultOff", { reason: v.reason }) }));
    }
    const again = focused ? /** @type {HTMLElement|null} */ (card.querySelector(`[data-f="${focused}"]`)) : null;
    if (again) again.focus();
  }

  /** 同步可见性、箭头和读屏状态；键盘和鼠标使用同一个开关，不移动焦点。
   * @param {HTMLElement} button @param {HTMLElement} body @param {boolean} collapsed @param {string} title */
  function setDisclosure(button, body, collapsed, title) {
    body.hidden = collapsed;
    button.title = title + " · " + T(collapsed ? "ui.expand" : "ui.collapse");
    button.setAttribute("aria-label", button.title);
    button.setAttribute("aria-expanded", String(!collapsed));
    const arrow = button.querySelector(".codicon");
    if (arrow) arrow.className = collapsed ? "codicon codicon-chevron-right" : "codicon codicon-chevron-down";
  }

  /** 只报告对方状态，不从 IDE 侧栏安装、修复或打开桌面插件。 @type {Record<string, string>} */
  const DESKTOP_CONTROLS = {
    noClient: "client.hubNoClient", checking: "client.hubChecking", missing: "client.hubMissing", incomplete: "client.hubIncomplete",
    missingUnverified: "client.hubListUnavailable", partialUnverified: "client.hubPartialUnverified", disabled: "client.hubDisabled",
    ready: "client.hubReady", copied: "client.hubCopied", conflict: "client.hubConflict", noSource: "client.hubNoSource", unknown: "client.hubUnknown",
  };

  /** 状态变化只更新本卡，不重建侧栏或打断搜索输入。 */
  function applyDesktopSettings() {
    const primary = /** @type {HTMLButtonElement} */ (refs["desktop-monitor-btn"]);
    if (!primary) return;
    const status = state.settings.desktopMonitorState || (state.settings.desktopClientInstalled ? "unknown" : "noClient");
    const hintKey = Object.hasOwn(DESKTOP_CONTROLS, status) ? DESKTOP_CONTROLS[status] : DESKTOP_CONTROLS.unknown;
    const labelKey = "client.hubDetect";
    const facts = state.settings.desktopPluginFacts;
    refs["desktop-monitor-hint"].textContent = [T(hintKey), facts?.version ? "v" + facts.version : "", facts ? T(facts.enabled === true ? "peer.on" : facts.enabled === false ? "peer.off" : "peer.unknown") : ""].filter(Boolean).join(" · ");
    refs["desktop-monitor-label"].textContent = T(labelKey);
    primary.title = T(labelKey);
    primary.disabled = status === "checking";
    // PowerShell 7：宿主探测到已安装时显示「✅已安装」并禁用安装动作；探测结果随设置推送，语言切换重建骨架后也会重新应用
    const pwshBtn = /** @type {HTMLButtonElement} */ (refs["pwsh-install-btn"]);
    if (pwshBtn && refs["pwsh-label"]) {
      const done = Boolean(state.settings.pwshInstalled);
      refs["pwsh-label"].textContent = T(done ? "pwsh.installedBtn" : "pwsh.install");
      pwshBtn.disabled = done;
      pwshBtn.title = done ? T("pwsh.present", { path: state.settings.pwshPath || "" }) : T("pwsh.install");
    }
  }

  function buildSkeleton() {
    document.documentElement.lang = (I18n && I18n.HTML_LANG[LANG]) || "en";
    app.textContent = "";

    const languageBtn = h("button", {
      class: "mini sb-lang", id: "lang-btn", title: T("side2.languageTitle"), "aria-label": T("side2.languageTitle"),
      on: { click: () => post({ type: "action", action: "pickLanguage" }) },
    }, icon("globe"), h("span", { class: "lang-code", id: "lang-code", text: langCode() }));
    const updateBtn = h("button", {
      class: "mini sb-upd", id: "upd-btn", title: T("side2.updateIdle"), "aria-label": T("side2.updateTitle"),
      on: { click: () => post({ type: "action", action: "updateClick" }) },
    }, icon("cloud-download"), h("span", { class: "upd-dot", id: "upd-dot", hidden: true }));
    const head = h("header", { class: "sb-head" },
      ICON ? h("img", { class: "sb-logo", src: ICON, alt: "" }) : icon("shield"),
      h("div", { class: "sb-name" },
        h("span", { class: "sb-title", text: "Antigravity Proxy" }),
        h("span", { class: "sb-ver", text: VERSION ? `v${VERSION}` : "" }),
      ),
      h("span", { class: "chip idle", id: "chip-patch", text: "—" }),
      languageBtn,
      updateBtn,
    );

    // 桌面监控为主操作；下方为带临时代理的 agy 终端入口，不参与插件安装。
    const hubTitle = h("div", { class: "card-head" }, h("span", { text: T("client.desktopHubTitle") }));
    const hubHint = h("div", { id: "desktop-monitor-hint", class: "meta", role: "status" });
    const hubLabel = h("span");
    const hubBtn = h("button", { class: "act desktop-monitor-btn", id: "desktop-monitor-btn",
      on: { click: () => post({ type: "action", action: "refreshDesktopMonitor" }) },
    }, icon("pulse"), hubLabel);
    // 原「翻译界面启动桌面客户端」已并入默认行为（客户端打开即按界面语言自动翻译），此处入口改为带临时代理的 agy 终端
    // agy 终端入口：主按钮 + 右侧下拉（插件内终端 / 外部终端）。下拉选择只记在本页状态里，点击时随动作回传，宿主按白名单取值
    const agyMode = () => (state.settings.agyTerminalMode === "external" ? "external" : "internal");
    const agyTermBtn = h("button", {
      class: "act desktop-translation-btn", id: "agy-term-btn", title: T("agy.openTemp"),
      on: { click: () => post({ type: "action", action: "openAgyTerminal", mode: agyMode() }) },
    }, icon("terminal"), h("span", { text: T("agy.openTemp") }));
    const agyModeSel = /** @type {HTMLSelectElement} */ (h("select", {
      class: "agy-mode-sel", id: "agy-mode-sel", title: T("agy.modeTitle"), "aria-label": T("agy.modeTitle"),
      on: { change: (e) => { state.settings.agyTerminalMode = e.target.value === "external" ? "external" : "internal"; } },
    }, ...["internal", "external"].map((m) => h("option", { value: m, text: T(m === "external" ? "agy.modeExternal" : "agy.modeInternal") }))));
    agyModeSel.value = agyMode();
    // PowerShell 7 安装入口：agy 终端优先使用 pwsh，缺失时可在此主动安装；点击只回传动作名，下载与提权都在宿主侧执行。
    // 已安装时的「✅已安装」状态由 applyDesktopSettings 按宿主推送的 pwshInstalled 刷新
    const pwshLabel = h("span", { text: T("pwsh.install") });
    const pwshBtn = h("button", {
      class: "act desktop-translation-btn", id: "pwsh-install-btn", title: T("pwsh.install"),
      on: { click: () => { if (!state.settings.pwshInstalled) post({ type: "action", action: "installPwsh" }); } },
    }, icon("cloud-download"), pwshLabel);
    const i18nCard = h("section", { class: "card i18n-sb-card" }, hubTitle, hubHint, hubBtn,
      h("div", { class: "agy-term-row" }, agyTermBtn, agyModeSel), pwshBtn);
    refs["desktop-monitor-hint"] = hubHint;
    refs["desktop-monitor-label"] = hubLabel;
    refs["desktop-monitor-btn"] = hubBtn;
    refs["pwsh-label"] = pwshLabel;
    refs["pwsh-install-btn"] = pwshBtn;
    applyDesktopSettings();

    // ---- 账号卡（置顶）：内容由 renderAccount 按宿主视图填充 ----
    const accountCard = h("section", { class: "card sb-acc-card", id: "sb-acc-card", "aria-label": T("side2.accountTitle") });
    refs["sb-acc-card"] = accountCard;

    // ---- 会话监控摘要卡（方案 E：窄侧栏提供摘要 + 一键进入完整监控标签页） ----
    const monitorSummaryText = h("div", { class: "mon-sb-summary", id: "mon-sb-summary", text: T("side2.monitorEmpty") });
    const monitorHint = h("div", { class: "meta", id: "mon-sb-hint", text: T("side2.monitorHint") });
    const monitorOpenBtn = h("button", {
      class: "act mon-open-btn", id: "mon-open-btn", title: T("side.openMonitor"),
      on: { click: () => post({ type: "action", action: "openMonitor" }) },
    }, icon("pulse"), h("span", { text: T("side2.monitorOpen") }));
    const monitorCard = h("section", { class: "card mon-sb-card" },
      h("div", { class: "card-head" },
        h("span", { text: T("side2.monitorTitle") }),
        h("button", { class: "mini", title: T("side.openMonitor"), on: { click: () => post({ type: "action", action: "openMonitor" }) } }, icon("link-external")),
      ),
      monitorSummaryText,
      h("div", { id: "mon-sb-active", class: "mon-sb-active" }),
      monitorHint,
      monitorOpenBtn,
    );

    // ---- 状态卡片 ----
    const statusCard = h("section", { class: "card" },
      h("div", { class: "card-head" }, h("span", { text: T("side2.statusTitle") })),
    );
    for (const [key, labelKey] of [
      ["patch", "sb.rowPatch"],
      ["config", "sb.rowConfig"],
      ["proxy", "sb.rowProxy"],
      ["reach", "sb.rowReach"],
    ]) {
      const row = kvRow(T(labelKey));
      tagRow(key, row);
      refs[`row-${key}`] = row.root;
      refs[`dot-${key}`] = row.dot;
      refs[`val-${key}`] = row.value;
      statusCard.append(row.root);
    }
    const missing = h("div", { class: "hint warn", id: "row-missing", hidden: true });
    statusCard.append(missing);
    refs["row-missing"] = missing;

    // ---- 出口 IP 卡片 ----
    const ipCard = h("section", { class: "card" },
      h("div", { class: "card-head" },
        h("span", { text: T("side2.ipTitle") }),
        h("button", { class: "mini", title: T("side2.ipRefresh"), on: { click: () => post({ type: "action", action: "refreshIp" }) } }, icon("refresh")),
      ),
    );
    const ipMain = h("div", { class: "ip-main" },
      h("span", { class: "ip-addr", id: "ip-addr", text: "—" }),
      h("span", { class: "badge", id: "ip-badge", hidden: true }),
    );
    const ipOrg = h("div", { class: "ip-org", id: "ip-org", text: T("side2.ipUnknown") });
    const ipLoc = h("div", { class: "ip-loc", id: "ip-loc", text: "" });
    const ipMeta = h("div", { class: "meta", id: "ip-meta", text: "" });
    refs["ip-addr"] = /** @type {any} */ (ipMain.firstElementChild);
    refs["ip-org"] = ipOrg;
    refs["ip-loc"] = ipLoc;
    refs["ip-meta"] = ipMeta;
    refs["ip-badge"] = /** @type {any} */ (ipMain.lastElementChild);
    ipCard.append(ipMain, ipOrg, ipLoc, ipMeta);

    // ---- Gemini 卡片 ----
    const gemCard = h("section", { class: "card" },
      h("div", { class: "card-head" },
        h("span", { text: T("side2.geminiTitle") }),
        h("span", { class: "badge idle", id: "gem-badge", text: T("side2.geminiIdle") }),
        h("button", { class: "mini", title: T("side2.geminiCheck"), on: { click: () => post({ type: "action", action: "checkGemini" }) } }, icon("beaker")),
      ),
    );
    const gemRows = [
      ["network", "side2.geminiNetwork"],
      ["api", "side2.geminiApi"],
      ["anti", "side2.geminiAntigravity"],
    ];
    for (const [key, labelKey] of gemRows) {
      const row = kvRow(T(labelKey));
      tagRow(`gem-${key}`, row);
      refs[`gem-${key}`] = row.root;
      refs[`gemdot-${key}`] = row.dot;
      refs[`gemval-${key}`] = row.value;
      gemCard.append(row.root);
    }
    const gemMeta = h("div", { class: "meta", id: "gem-meta", text: "" });
    const gemLog = h("div", { class: "hint", id: "gem-log", hidden: true });
    // 账号关联地区入口：只在"疑似账号原因"时显示。
    // 只绑 on.click、不加 data-action：避免与底部的事件委托重复发送 action
    const gemFix = h("button", {
      class: "act gem-fix", id: "gem-fix", hidden: true, title: T("side2.geminiFixAccountTip"),
      on: { click: () => post({ type: "action", action: "openCountryAssociation" }) },
    }, icon("link-external"), h("span", { text: T("side2.geminiFixAccount") }));
    refs["gem-meta"] = gemMeta;
    refs["gem-log"] = gemLog;
    refs["gem-fix"] = gemFix;
    gemCard.append(gemMeta, gemLog, gemFix);

    // ---- 日志 ----
    const levelSelect = /** @type {HTMLSelectElement} */ (h("select", { class: "log-level", id: "log-level", title: T("side2.logLevel") },
      h("option", { value: "all", text: T("logs.levelAll") }),
      h("option", { value: "debug", text: T("logs.levelDebug") }),
      h("option", { value: "info", text: T("logs.levelInfo") }),
      h("option", { value: "warn", text: T("logs.levelWarn") }),
      h("option", { value: "error", text: T("logs.levelError") }),
    ));
    levelSelect.value = state.filter.level;
    levelSelect.addEventListener("change", () => {
      state.filter.level = levelSelect.value;
      saveState();
      renderLogs(true);
    });

    const search = /** @type {HTMLInputElement} */ (h("input", { class: "log-search", id: "log-search", type: "search", placeholder: T("logs.searchPh"), value: state.filter.query }));
    let searchTimer;
    search.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.filter.query = search.value.trim();
        saveState();
        renderLogs(true);
      }, 160);
    });

    const pauseBtn = h("button", { class: "mini", id: "log-pause", title: state.paused ? T("logs.resume") : T("logs.pause"), on: {
      click: () => {
        state.paused = !state.paused;
        state.pausedLogs = state.paused ? state.logs.slice() : null;
        saveState();
        pauseBtn.title = state.paused ? T("logs.resume") : T("logs.pause");
        pauseBtn.classList.toggle("active", state.paused);
        post({ type: "action", action: "refreshLogs" });
        if (!state.paused) renderLogs(true);
      },
    } }, icon(state.paused ? "debug-pause" : "debug-continue"));

    const logsList = h("div", { class: "logs-list", id: "logs-list", role: "log" });
    logsList.addEventListener("scroll", () => {
      state.autoScroll = logsList.scrollTop + logsList.clientHeight >= logsList.scrollHeight - 12;
    });

    // 收起时只保留有界内存缓冲，展开再一次性按当前筛选补画日志。
    const logsBody = h("div", { id: "logs-body" },
      h("div", { class: "logs-tools" }, levelSelect, search, pauseBtn), logsList,
      h("div", { class: "logs-foot" },
        h("span", { class: "log-file", id: "log-file", text: T("logs.noFile") }),
        h("span", { class: "log-count", id: "log-count", text: "" }),
      ),
    );
    const logsToggle = h("button", { class: "log-toggle", id: "log-toggle", "aria-controls": "logs-body",
      on: { click: () => {
        state.logsCollapsed = !state.logsCollapsed;
        setDisclosure(logsToggle, logsBody, state.logsCollapsed, T("side2.logsTitle"));
        if (!state.logsCollapsed) renderLogs(true);
      } },
    }, icon("chevron-right"), h("span", { text: T("side2.logsTitle") }));
    setDisclosure(logsToggle, logsBody, state.logsCollapsed, T("side2.logsTitle"));
    const logsCard = h("section", { class: "card logs-card" },
      h("div", { class: "card-head" },
        logsToggle,
        h("button", { class: "mini", title: T("logs.openPanel"), on: { click: () => post({ type: "action", action: "openLogWindow" }) } }, icon("window")),
      ),
      logsBody,
    );
    refs["logs-list"] = logsList;
    refs["log-file"] = /** @type {any} */ (logsCard.querySelector("#log-file"));
    refs["log-count"] = /** @type {any} */ (logsCard.querySelector("#log-count"));

    // ---- 快捷操作 ----
    const actions = [
      ["openMonitor", "pulse", "side.openMonitor"],
      ["openSettings", "settings-gear", "side.openSettings"],
      ["scanProxy", "search", "side.scanProxy"],
      ["testProxy", "plug", "side.testProxy"],
      ["repairPatch", "shield", "side.repairPatch"],
      ["restartIde", "debug-restart", "side.restartIde"],
      ["openLogs", "folder-opened", "side.openLogs"],
      // Issue #164：让 JetBrains / Zed / VS Code 经 ACP 启动的 Antigravity Agent 也走代理
      ["setupAcp", "multiple-windows", "side.setupAcp"],
    ];
    const actionGrid = h("section", { class: "actions" },
      actions.map(([action, ic, labelKey]) =>
        h("button", { class: "act", "data-action": action, title: T(labelKey) },
          icon(ic), h("span", { text: T(labelKey) }),
        )),
    );

    app.append(h("div", { class: "sb" },
      head,
      // 账号卡置顶（个人信息 + 切换），其后是会话监控摘要卡（原置顶的公开公告卡已移除）
      h("div", { class: "sb-scroll" }, accountCard, monitorCard, i18nCard, statusCard, ipCard, gemCard, actionGrid, logsCard),
      h("div", { class: "toast", id: "toast", hidden: true }),
    ));
    renderAccount();

    // 重新缓存节点引用（骨架重建后旧引用失效）
    refs["mon-sb-summary"] = /** @type {any} */ (app.querySelector("#mon-sb-summary"));
    refs["mon-sb-hint"] = /** @type {any} */ (app.querySelector("#mon-sb-hint"));
    refs["mon-sb-active"] = app.querySelector("#mon-sb-active");
    refs["chip-patch"] = /** @type {any} */ (app.querySelector("#chip-patch"));
    refs["row-missing"] = /** @type {any} */ (app.querySelector("#row-missing"));
    refs["ip-addr"] = /** @type {any} */ (app.querySelector("#ip-addr"));
    refs["ip-org"] = /** @type {any} */ (app.querySelector("#ip-org"));
    refs["ip-loc"] = /** @type {any} */ (app.querySelector("#ip-loc"));
    refs["ip-meta"] = /** @type {any} */ (app.querySelector("#ip-meta"));
    refs["ip-badge"] = /** @type {any} */ (app.querySelector("#ip-badge"));
    refs["gem-badge"] = /** @type {any} */ (app.querySelector("#gem-badge"));
    refs["gem-meta"] = /** @type {any} */ (app.querySelector("#gem-meta"));
    refs["gem-log"] = /** @type {any} */ (app.querySelector("#gem-log"));
    refs["gem-fix"] = /** @type {any} */ (app.querySelector("#gem-fix"));
    refs["upd-btn"] = /** @type {any} */ (app.querySelector("#upd-btn"));
    refs["upd-dot"] = /** @type {any} */ (app.querySelector("#upd-dot"));
    refs["lang-btn"] = /** @type {any} */ (app.querySelector("#lang-btn"));
    refs["logs-list"] = /** @type {any} */ (app.querySelector("#logs-list"));
    refs["log-file"] = /** @type {any} */ (app.querySelector("#log-file"));
    refs["log-count"] = /** @type {any} */ (app.querySelector("#log-count"));

    // 状态行引用也要重建
    for (const key of ["patch", "config", "proxy", "reach"]) {
      refs[`row-${key}`] = /** @type {any} */ (app.querySelector(`#row-${key}`));
      refs[`dot-${key}`] = /** @type {any} */ (app.querySelector(`#dot-${key}`));
      refs[`val-${key}`] = /** @type {any} */ (app.querySelector(`#val-${key}`));
    }
    for (const key of ["network", "api", "anti"]) {
      // 注意：tagRow 生成的是 row-/dot-/val- 前缀（与状态行一致），这里必须用同一套 id
      refs[`gem-${key}`] = /** @type {any} */ (app.querySelector(`#row-gem-${key}`));
      refs[`gemdot-${key}`] = /** @type {any} */ (app.querySelector(`#dot-gem-${key}`));
      refs[`gemval-${key}`] = /** @type {any} */ (app.querySelector(`#val-gem-${key}`));
    }
    // 语言切换会重建骨架；日志文件名保存在 state 里，重建后立即恢复，避免退回“暂无日志文件”
    setLogFile(state.logFile);
  }

  /**
   * 给 kv 行绑定唯一 id（骨架里按 key 生成，方便语言切换后重新查找）。
   * 说明：kvRow 内部没有 id，这里在 append 前统一补齐。
   * @param {string} key @param {{ root: HTMLElement, dot: HTMLElement, value: HTMLElement }} row
   */
  function tagRow(key, row) {
    row.root.id = `row-${key}`;
    row.dot.id = `dot-${key}`;
    row.value.id = `val-${key}`;
  }

  // ============================================================
  // 模型渲染
  // ============================================================
  /** @param {any} model */
  function applyModel(model) {
    state.model = model;
    if (!model) return;

    // 补丁
    const patch = model.patch || {};
    /** @type {"ok" | "warn" | "err" | "idle"} */
    let patchKind = "idle";
    let patchText = T("sb.patchStateReady");
    if (!patch.dllExists) {
      patchKind = "err";
      patchText = T("sb.patchStateMissing");
    } else if (patch.dllLoaded === true && !model.pendingRestart) {
      patchKind = "ok";
      patchText = T("sb.patchStateActive");
    } else if (model.pendingRestart || patch.needsRestart || patch.dllLoaded === false) {
      patchKind = "warn";
      patchText = T("sb.patchStatePending");
    }
    setText(refs["val-patch"], patchText);
    setDot(refs["dot-patch"], patchKind);
    const chip = refs["chip-patch"];
    if (chip) {
      chip.className = `chip ${patchKind}`;
      chip.textContent = patchText;
      chip.title = patchKind === "err" ? T("sb.patchMissingSummary") : "";
    }

    // 配置
    const cfg = model.configStatus || "error";
    /** @type {Record<string, { kind: "ok" | "warn" | "err", key: string }>} */
    const cfgMap = {
      ok: { kind: "ok", key: "sb.configStateOk" },
      missing: { kind: "warn", key: "sb.configStateMissing" },
      invalid: { kind: "warn", key: "sb.configStateInvalid" },
      error: { kind: "err", key: "sb.configStateError" },
    };
    const cfgView = cfgMap[cfg] || cfgMap.error;
    setText(refs["val-config"], T(cfgView.key));
    setDot(refs["dot-config"], cfgView.kind);

    // 代理
    const proxy = model.proxy;
    if (!proxy || proxy.port === 0) {
      setText(refs["val-proxy"], T("sb.disabled"));
      setDot(refs["dot-proxy"], "idle");
    } else {
      setText(refs["val-proxy"], `${proxy.type}://${proxy.host}:${proxy.port}`);
      setDot(refs["dot-proxy"], "ok");
    }

    // 连通
    if (model.probing) {
      setText(refs["val-reach"], T("sb.probing", { port: proxy ? proxy.port : "" }));
      setDot(refs["dot-reach"], "spin");
    } else if (model.reach) {
      const ok = !!model.reach.ok;
      const ms = Number(model.reach.latencyMs) > 0 ? T("sb.reachOkLatency", { ms: model.reach.latencyMs }) : T("sb.reachOk");
      setText(refs["val-reach"], ok ? ms : model.reach.message);
      refs["val-reach"].title = model.reach.message || "";
      setDot(refs["dot-reach"], ok ? "ok" : "warn");
    } else {
      setText(refs["val-reach"], "—");
      setDot(refs["dot-reach"], "idle");
    }

    // 缺少目标进程
    const missing = model.missingTargets || [];
    const missEl = refs["row-missing"];
    if (missEl) {
      if (missing.length > 0) {
        missEl.hidden = false;
        missEl.textContent = T("sb.targetsMissingSummary", { names: missing.join(", ") });
      } else {
        missEl.hidden = true;
        missEl.textContent = "";
      }
    }

    // 出口 IP
    applyEgress(model.egress);
    // Gemini
    applyGemini(model.gemini);
    // 更新
    applyUpdate(model.update, model.version);
  }

  /** @param {HTMLElement | null} el @param {string} text */
  function setText(el, text) {
    if (el) el.textContent = text ?? "";
  }

  /** @param {any} egress */
  function applyEgress(egress) {
    const addr = refs["ip-addr"];
    const org = refs["ip-org"];
    const loc = refs["ip-loc"];
    const meta = refs["ip-meta"];
    const badge = refs["ip-badge"];
    if (!egress) {
      setText(addr, "—");
      setText(org, T("side2.ipUnknown"));
      setText(loc, "");
      setText(meta, "");
      if (badge) badge.hidden = true;
      return;
    }
    if (egress.status === "idle") {
      setText(addr, "—");
      setText(org, T("side2.ipUnknown"));
      setText(loc, "");
      setText(meta, "");
      if (badge) badge.hidden = true;
      return;
    }
    if (egress.status === "loading") {
      setText(addr, T("side2.ipLoading"));
      setText(org, T("side2.ipLoading"));
      setText(loc, "");
      setText(meta, "");
      return;
    }
    if (egress.status === "error") {
      setText(addr, "—");
      setText(org, egress.error || T("side2.ipError"));
      setText(loc, "");
      setText(meta, egress.proxyError || "");
      if (badge) badge.hidden = true;
      return;
    }
    const data = egress.data || {};
    setText(addr, data.ip || "—");
    setText(org, [data.asn, data.orgName].filter(Boolean).join(" ") || T("side2.ipUnknown"));
    setText(loc, [data.city, data.region, data.country].filter(Boolean).join(" · "));
    const via = egress.via === "proxy" ? T("side2.ipViaProxy") : T("side2.ipViaDirect");
    setText(meta, `${via} · ${formatTime(egress.checkedAt)}${egress.proxyError ? ` · ${T("side2.ipProxyFallback")}` : ""}`);
    if (badge) {
      if (data.datacenter) {
        badge.hidden = false;
        badge.className = "badge warn";
        badge.textContent = T("side2.ipDatacenter");
        badge.title = T("side2.ipDatacenterHint");
      } else {
        badge.hidden = true;
      }
    }
  }

  /** @param {any} gem */
  function applyGemini(gem) {
    const badge = refs["gem-badge"];
    const meta = refs["gem-meta"];
    const logEl = refs["gem-log"];
    if (!gem || (!gem.result && !gem.checking)) {
      if (badge) {
        badge.className = "badge idle";
        badge.textContent = T("side2.geminiIdle");
      }
      setText(meta, T("side2.geminiNever"));
      if (logEl) logEl.hidden = true;
      if (refs["gem-fix"]) refs["gem-fix"].hidden = true;
      for (const key of ["network", "api", "anti"]) {
        setDot(refs[`gemdot-${key}`], "idle");
        setText(refs[`gemval-${key}`], "—");
      }
      return;
    }
    if (gem.checking) {
      if (badge) {
        badge.className = "badge spin";
        badge.textContent = T("side2.geminiChecking");
      }
    }
    const result = gem.result;
    if (!result) return;

    const stateMap = {
      ok: { kind: "ok", text: T("side2.geminiOk") },
      blocked: { kind: "err", text: T("side2.geminiBlocked") },
      inconclusive: { kind: "warn", text: T("side2.geminiInconclusive") },
      error: { kind: "err", text: T("side2.geminiError") },
      "proxy-error": { kind: "warn", text: T("side2.geminiProxyError") },
    };
    const view = stateMap[result.state] || stateMap.inconclusive;
    if (badge && !gem.checking) {
      badge.className = `badge ${view.kind}`;
      badge.textContent = view.text;
    }

    // 网络
    const net = result.network || {};
    const netOk = !!net.ok;
    setDot(refs["gemdot-network"], netOk ? "ok" : "err");
    setText(refs["gemval-network"], netOk
      ? `${net.status} · ${net.via === "proxy" ? T("side2.ipViaProxy") : T("side2.ipViaDirect")} · ${net.latencyMs}ms`
      : (net.error || T("side2.geminiError")));

    // Gemini API
    const api = result.geminiApi || {};
    const apiKind = api.state === "ok" ? "ok" : api.state === "blocked" ? "err" : "warn";
    setDot(refs["gemdot-api"], apiKind);
    setText(refs["gemval-api"], api.state === "ok" ? T("side2.geminiApiOk")
      : api.state === "blocked" ? T("side2.geminiApiBlocked")
      : api.state === "error" ? (api.error || T("side2.geminiError"))
      : T("side2.geminiApiUnknown"));

    // Antigravity 真实链路
    const anti = result.antigravity || {};
    const loc = anti.detectedLocation || "";
    // 已登录但近期仍检测到受限出口地区：降为警告色（提前提醒，不影响"已登录"结论）
    const antiKind = anti.state === "blocked" ? "err" : anti.state === "ok" ? (loc ? "warn" : "ok") : "warn";
    setDot(refs["gemdot-anti"], antiKind);
    // 被拒时按排除法诊断的原因展示（ip / account / unknown），旧版 IDE 日志来源沿用 403/1008 文案
    setText(refs["gemval-anti"], anti.state === "blocked"
        ? (anti.cause === "ip" ? (loc ? T("side2.geminiAntiIneligibleLoc", { loc }) : T("side2.geminiAntiCauseIp"))
          : anti.cause === "account" ? T("side2.geminiAntiCauseAccount")
          : anti.source === "agy" ? T("side2.geminiAntiIneligible")
          : T("side2.geminiAntiBlocked"))
      : anti.state === "ok" ? (loc ? T("side2.geminiAntiOkLocWarn", { loc })
          : anti.loggedIn ? T("side2.geminiAntiLoggedIn") : T("side2.geminiAntiOk"))
      : anti.state === "signed-out" ? T("side2.geminiAntiSignedOut")
      : anti.state === "unknown" ? T("side2.geminiAntiNoLog")
      : T("side2.geminiAntiUnknown"));

    const interval = Number(state.settings.geminiIntervalSeconds) || 0;
    setText(meta, `${T("side2.geminiLastChecked", { time: formatTime(result.checkedAt) })}${interval > 0 ? ` · ${T("side2.geminiInterval", { seconds: interval })}` : ""}`);

    if (logEl) {
      const evidence = result.logEvidence || {};
      const agy = result.agyEvidence || {};
      if (anti.source === "agy") {
        // agy 登录日志是权威来源：展示它的最后一个认证事件（悬浮可看文件与原始行）
        logEl.hidden = false;
        const time = formatEventTime(agy.at);
        if (agy.state === "blocked") {
          // 提示行直接给出下一步：IP 原因先修代理分流；账号原因去核对关联地区
          logEl.className = "hint err";
          logEl.textContent = anti.cause === "ip"
            ? (loc ? T("side2.geminiAgyCauseIp", { time, loc }) : T("side2.geminiAgyCauseIpApi", { time }))
            : anti.cause === "account" ? T("side2.geminiAgyCauseAccount", { time })
            : T("side2.geminiAgyBlocked", { time });
        } else if (agy.state === "signed-in" && loc) {
          logEl.className = "hint warn";
          logEl.textContent = T("side2.geminiAgyLocWarn", { time, loc });
        } else if (agy.state === "signed-in") {
          logEl.className = "hint ok";
          logEl.textContent = T("side2.geminiAgySignedIn", { time });
        } else {
          logEl.className = "hint warn";
          logEl.textContent = T("side2.geminiAgySignedOut", { time });
        }
        logEl.title = `${agy.path}\n${agy.line}`;
      } else if (evidence.matched) {
        logEl.hidden = false;
        logEl.className = "hint err";
        logEl.textContent = T("side2.geminiLogMatched", { time: formatTime(evidence.mtimeMs) });
        logEl.title = `${evidence.path}\n${evidence.line}`;
      } else if (evidence.loggedIn) {
        logEl.hidden = false;
        logEl.className = "hint ok";
        logEl.textContent = T("side2.geminiLogLoggedIn");
        logEl.title = `${evidence.loginPath || evidence.path}\n${evidence.loginLine || evidence.line}`;
      } else {
        logEl.hidden = true;
        logEl.textContent = "";
      }
    }

    // 只在"疑似账号原因 / 无法排除"时给出关联地区入口；
    // IP 原因应先修代理，修好后若仍被拒，下一次检测会自动转为 account 并显示该入口
    const fix = refs["gem-fix"];
    if (fix) fix.hidden = !(anti.state === "blocked" && (anti.cause === "account" || anti.cause === "unknown"));
  }

  /** 更新入口收敛到头部一个小图标：hover 看状态，点击按状态检查/下载安装/重载。 */
  /** @param {any} upd @param {string} version */
  function applyUpdate(upd, version) {
    const btn = refs["upd-btn"];
    if (!btn) return;
    if (!upd) {
      btn.title = `${T("side2.updateTitle")}: ${T("side2.updateIdle")}`;
      return;
    }
    const tag = upd.latestTag || "";
    /** @type {Record<string, { icon: string, dot: string, text: string }>} */
    const map = {
      disabled: { icon: "cloud-download", dot: "", text: T("side2.updateDisabled") },
      idle: { icon: "cloud-download", dot: "", text: T("side2.updateIdle") },
      checking: { icon: "sync~spin", dot: "", text: T("side2.updateChecking") },
      uptodate: { icon: "check", dot: "", text: T("side2.updateUptodate", { version: upd.currentVersion || version }) },
      available: { icon: "cloud-download", dot: "warn", text: T("side2.updateAvailable", { current: upd.currentVersion || version, latest: tag }) },
      downloading: { icon: "sync~spin", dot: "warn", text: T("side2.updateDownloading", { latest: tag }) },
      installing: { icon: "sync~spin", dot: "warn", text: T("side2.updateInstalling") },
      installed: { icon: "debug-restart", dot: "ok", text: T("side2.updateInstalled", { latest: tag }) },
      error: { icon: "warning", dot: "err", text: upd.error || T("side2.updateError") },
    };
    const view = map[upd.status] || map.idle;
    const iconEl = btn.querySelector(".codicon");
    if (iconEl) {
      const [name, mod] = view.icon.split("~");
      iconEl.className = `codicon codicon-${name}${mod ? ` codicon-modifier-${mod}` : ""}`;
    }
    const dot = refs["upd-dot"];
    if (dot) {
      dot.hidden = !view.dot;
      dot.className = `upd-dot ${view.dot}`;
    }
    btn.title = `${T("side2.updateTitle")}: ${view.text}`;
    btn.disabled = upd.status === "checking" || upd.status === "downloading" || upd.status === "installing";
  }

  // ============================================================
  // 日志渲染
  // ============================================================
  const LEVEL_CLASS = { debug: "lv-debug", info: "lv-info", warn: "lv-warn", error: "lv-error" };
  /** 侧栏窄，用三字母缩写代替直接截断（DEBU/ERRO 可读性差） */
  const LEVEL_SHORT = { debug: "DBG", info: "INF", warn: "WRN", error: "ERR" };
  const MAX_WEBVIEW_LINES = 1500;
  const MAX_RENDERED = 400;

  /** @param {any} line */
  function matchesFilter(line) {
    if (state.filter.level !== "all" && line.level !== state.filter.level) return false;
    const query = state.filter.query.toLowerCase();
    if (query && !`${line.ts} ${line.text}`.toLowerCase().includes(query)) return false;
    return true;
  }

  /** @param {HTMLElement} parent @param {string} text @param {string} query */
  function appendHighlighted(parent, text, query) {
    if (!query) {
      parent.append(document.createTextNode(text));
      return;
    }
    const lower = text.toLowerCase();
    const q = query.toLowerCase();
    let from = 0;
    for (;;) {
      const idx = lower.indexOf(q, from);
      if (idx < 0) break;
      if (idx > from) parent.append(document.createTextNode(text.slice(from, idx)));
      parent.append(h("mark", { text: text.slice(idx, idx + q.length) }));
      from = idx + q.length;
    }
    if (from < text.length) parent.append(document.createTextNode(text.slice(from)));
  }

  /** @param {any} line @param {string} query */
  function renderLine(line, query) {
    const time = (line.ts || "").split(" ")[1] || "";
    const row = h("div", { class: `log-row ${LEVEL_CLASS[line.level] || ""}` },
      h("span", { class: "log-time", text: time }),
      h("span", { class: "log-lv", text: LEVEL_SHORT[line.level] || line.level.toUpperCase().slice(0, 3) }),
      h("span", { class: "log-text" }),
    );
    const textEl = /** @type {any} */ (row.lastElementChild);
    if (line.source === "plugin") textEl.append(h("span", { class: "log-src", text: T("logs.sourcePlugin") }));
    appendHighlighted(textEl, line.text, query);
    return row;
  }

  /** @param {boolean} [force] 强制整表重建（过滤条件变化时） */
  function renderLogs(force = false) {
    const list = refs["logs-list"];
    if (!list || state.logsCollapsed) return;
    const source = state.pausedLogs || state.logs;
    const filtered = source.filter(matchesFilter).slice(-MAX_RENDERED);
    list.textContent = "";
    const frag = document.createDocumentFragment();
    for (const line of filtered) frag.append(renderLine(line, state.filter.query));
    list.append(frag);
    const count = refs["log-count"];
    if (count) {
      count.textContent = T("logs.count", { shown: filtered.length, total: source.length });
    }
    if (!state.paused && state.autoScroll) list.scrollTop = list.scrollHeight;
    if (force) state.autoScroll = true;
  }

  /** @param {any[]} lines */
  function appendLogs(lines) {
    if (!Array.isArray(lines) || lines.length === 0) return;
    state.logs.push(...lines);
    if (state.logs.length > MAX_WEBVIEW_LINES) state.logs.splice(0, state.logs.length - MAX_WEBVIEW_LINES);
    if (state.paused || state.logsCollapsed) return;
    const list = refs["logs-list"];
    if (!list) return;
    const added = lines.filter(matchesFilter);
    if (added.length === 0) return;
    const frag = document.createDocumentFragment();
    for (const line of added) frag.append(renderLine(line, state.filter.query));
    list.append(frag);
    while (list.childElementCount > MAX_RENDERED) list.firstElementChild?.remove();
    const count = refs["log-count"];
    if (count) count.textContent = T("logs.count", { shown: list.childElementCount, total: state.logs.length });
    if (state.autoScroll) list.scrollTop = list.scrollHeight;
  }

  /** 更新页脚日志文件名（首次启动时文件可能尚未出现，需要后续 events 补齐） */
  function setLogFile(pathText) {
    const text = String(pathText || "");
    state.logFile = text;
    const file = refs["log-file"];
    if (!file) return;
    file.textContent = text ? text.split(/[\\/]/).pop() : T("logs.noFile");
    file.title = text;
  }

  /** @param {any} snapshot */
  function resetLogs(snapshot) {
    state.logs = Array.isArray(snapshot?.lines) ? snapshot.lines.slice(-MAX_WEBVIEW_LINES) : [];
    // 文件切换或截断时以新快照为准，暂停也不展示上一文件的旧行。
    state.pausedLogs = state.paused ? state.logs.slice() : null;
    setLogFile(snapshot?.file);
    state.autoScroll = true;
    renderLogs(true);
  }

  /** @param {number} ms */
  function formatTime(ms) {
    if (!ms) return "—";
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  /** 日志证据时间：当天只显示时分秒，跨天补上"月-日"，避免把几天前的旧事件看成刚刚发生 */
  function formatEventTime(ms) {
    if (!ms) return "—";
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, "0");
    const sameDay = d.toDateString() === new Date().toDateString();
    return `${sameDay ? "" : `${p(d.getMonth() + 1)}-${p(d.getDate())} `}${formatTime(ms)}`;
  }

  /** 渲染窄侧栏的会话监控摘要（仅展示发现数量与提示，不自动绑定/猜测当前会话） */
  function applyMonitorSummary(summary) {
    state.monitorSummary = summary || null;
    const sumEl = refs["mon-sb-summary"];
    const hintEl = refs["mon-sb-hint"];
    if (!sumEl) return;
    // 真实会话列表按身份和顺序变化才替换，后台轮询不会打断键盘焦点。
    const sessionBox = refs["mon-sb-active"];
    if (sessionBox) {
      const active = summary?.activeSessions || [];
      const signature = JSON.stringify([document.documentElement.lang, active]);
      if (sessionBox.dataset.signature !== signature) {
        sessionBox.dataset.signature = signature;
        sessionBox.replaceChildren(...active.map((c) => h("button", { class: "act", type: "button", title: T("mon.g.sdOpenRequests"),
          on: { click: () => post({ type: "openActiveSession", hostSource: c.hostSource, sessionId: c.sessionId }) } }, icon("pulse"), c.hostSource + " · #" + c.shortId)));
      }
    }
    if (!summary || !summary.candidateCount) {
      sumEl.textContent = T("side2.monitorEmpty");
      if (hintEl) hintEl.textContent = T("side2.monitorHint");
      return;
    }
    sumEl.textContent = T("side2.monitorCandidates", { count: summary.candidateCount, active: summary.activeCount || 0 });
    if (hintEl) hintEl.textContent = T("mon.g.sdCoverage");
  }

  // ============================================================
  // 消息
  // ============================================================
  window.addEventListener("message", (event) => {
    const msg = event.data || {};
    switch (msg.type) {
      case "init": {
        if (msg.lang && msg.lang !== LANG) LANG = msg.lang;
        T = I18n ? I18n.createT(LANG) : T;
        state.settings = msg.settings || {};
        state.model = msg.model || null;
        state.monitorSummary = msg.monitorSummary || null;
        buildSkeleton();
        applyModel(state.model);
        applyMonitorSummary(state.monitorSummary);
        resetLogs(msg.logs || null);
        // 账号卡：首帧后向宿主取当前账号与保险库状态
        post({ type: "getAccount" });
        break;
      }
      case "account": {
        if (acc.view?.vault?.currentId !== msg.view?.vault?.currentId) acc.confirmId = "";
        acc.view = msg.view === undefined ? null : msg.view;
        acc.pending = "";
        acc.result = msg.view?.result || msg.result || null;
        if (acc.result?.ok) acc.confirmId = "";
        renderAccount();
        accSchedule();
        break;
      }
      case "lang": {
        if (!msg.lang) break;
        LANG = msg.lang;
        if (msg.languagePref) state.settings.languagePref = msg.languagePref;
        T = I18n ? I18n.createT(LANG) : T;
        buildSkeleton();
        applyModel(state.model);
        applyMonitorSummary(state.monitorSummary);
        renderLogs(true);
        break;
      }
      case "model":
        applyModel(msg.model);
        break;
      case "settings":
        Object.assign(state.settings, msg.settings || {});
        applyDesktopSettings();
        break;
      case "monitorSummary":
        applyMonitorSummary(msg.summary);
        break;
      case "logsAppend":
        appendLogs(msg.lines);
        break;
      case "logsReset":
        resetLogs(msg.snapshot);
        break;
      case "logsFile":
        setLogFile(msg.file);
        break;
      case "toast":
        showToast(msg.kind, msg.text);
        break;
      default:
        break;
    }
  });

  /** @type {NodeJS.Timeout | undefined} */
  let toastTimer;
  /** @param {string} kind @param {string} text */
  function showToast(kind, text) {
    const toast = /** @type {any} */ (app.querySelector("#toast"));
    if (!toast) return;
    toast.hidden = false;
    toast.className = `toast ${kind || "info"}`;
    toast.textContent = text || "";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 3000);
  }

  // 事件委托只注册一次：骨架重建不会重复绑定（否则会重复 postMessage）
  app.addEventListener("click", (/** @type {any} */ ev) => {
    const target = ev.target instanceof Element ? ev.target.closest("[data-action]") : null;
    if (!target) return;
    const action = target.getAttribute("data-action");
    if (action) post({ type: "action", action });
  });

  post({ type: "ready" });
})();
