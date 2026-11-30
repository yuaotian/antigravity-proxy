/*
 * Antigravity-Proxy 输入框内嵌遥测状态栏与悬停不消失详情卡（零依赖、Shadow DOM 隔离）
 *
 * 交互设计要点：
 * - 挂载于原生 `.agy-composer-footer > div:first-child` 紧邻模型选择器右侧，带 `data-agp-no-i18n` 不受翻译引擎干扰；
 * - 悬停胶囊即展示详情卡；胶囊与卡片间有无缝 hover 桥接区 + 320ms 缓冲定时器，鼠标移入并停留在详情卡任意区域（查看、滚轮滚动、框选复制、切标签）绝不自动消失；
 * - 点击胶囊或卡片内图钉按钮可「固定（Pin）」常驻显示，再次点击 / Esc / 点外部收起；
 * - 增量更新不销毁 DOM，不丢失滚轮位置与当前标签。
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === "object") {
    root.__AGP_TELEMETRY_BAR__ = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const HOST_ID = "agp-telemetry-pill-host";
  const PORTAL_ID = "agp-telemetry-popover-host";
  const CLOSE_DELAY_MS = 320;

  function detectDarkTheme() {
    try {
      const cs = getComputedStyle(document.documentElement);
      if (cs.colorScheme && cs.colorScheme.includes("light") && !cs.colorScheme.includes("dark")) return false;
      const bg = getComputedStyle(document.body).backgroundColor || "";
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
        return lum < 0.5;
      }
    } catch {}
    return true;
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function contextColor(pct) {
    if (pct === null || pct === undefined) return "#5fa8d3";
    if (pct >= 85) return "#ef6461";
    if (pct >= 65) return "#f4a261";
    return "#52b788";
  }

  function buildStyles(isDark) {
    const bg = isDark ? "rgba(22, 26, 31, 0.96)" : "rgba(255, 255, 255, 0.97)";
    const bgSoft = isDark ? "rgba(255, 255, 255, 0.045)" : "rgba(15, 23, 42, 0.04)";
    const bgHover = isDark ? "rgba(255, 255, 255, 0.085)" : "rgba(15, 23, 42, 0.075)";
    const border = isDark ? "rgba(255, 255, 255, 0.12)" : "rgba(15, 23, 42, 0.12)";
    const text = isDark ? "#e6edf3" : "#111827";
    const muted = isDark ? "#8b98a5" : "#5b6472";
    const accent = isDark ? "#66b2ff" : "#2563eb";
    const shadow = isDark ? "0 14px 36px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255,255,255,0.06)" : "0 14px 36px rgba(15, 23, 42, 0.16), 0 0 0 1px rgba(15,23,42,0.06)";
    return `
      :host { all: initial; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
      * { box-sizing: border-box; }
      .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-variant-numeric: tabular-nums; }
      .pill {
        display: inline-flex; align-items: center; gap: 6px;
        height: 24px; padding: 0 8px; margin-left: 6px;
        border-radius: 999px; border: 1px solid ${border};
        background: ${bgSoft}; color: ${text};
        font-size: 11.5px; line-height: 1; cursor: pointer;
        user-select: none; white-space: nowrap;
        transition: background 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
      }
      .pill:hover, .pill.open { background: ${bgHover}; border-color: ${accent}; }
      .pill.pinned { border-color: ${accent}; box-shadow: 0 0 0 1px ${accent}55; }
      .pill-sep { opacity: 0.35; }
      .pill-muted { color: ${muted}; }
      .pill-cache {
        padding: 1px 5px; border-radius: 999px;
        background: rgba(82, 183, 136, 0.16); color: ${isDark ? "#74d6a8" : "#15803d"};
        font-size: 10.5px; font-weight: 600;
      }
      .ring-wrap { position: relative; width: 14px; height: 14px; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
      .ring-wrap svg { transform: rotate(-90deg); }
      .pulse-dot {
        width: 5px; height: 5px; border-radius: 50%; background: #52b788;
        animation: agpPulse 1.4s ease-in-out infinite;
      }
      @keyframes agpPulse { 0%,100% { opacity: 0.4; transform: scale(0.85); } 50% { opacity: 1; transform: scale(1.15); } }

      .portal-wrap {
        position: fixed; z-index: 2147483000;
        display: none; pointer-events: auto;
        /* 下方透明桥接层，避免鼠标从胶囊向上移入卡片时穿过缝隙触发关闭 */
        padding-bottom: 14px;
      }
      .portal-wrap.visible { display: block; }
      .card {
        width: 444px; max-width: calc(100vw - 24px);
        background: ${bg}; color: ${text};
        border: 1px solid ${border}; border-radius: 12px;
        box-shadow: ${shadow};
        backdrop-filter: blur(14px);
        overflow: hidden;
        font-size: 12px; line-height: 1.45;
      }
      .hdr {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 9px 12px; border-bottom: 1px solid ${border};
        background: ${bgSoft};
      }
      .hdr-left { display: flex; align-items: center; gap: 7px; min-width: 0; }
      .status-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; background: ${muted}; }
      .status-dot.active { background: #52b788; box-shadow: 0 0 8px #52b788aa; }
      .model-tag {
        font-weight: 600; font-size: 12px; color: ${text};
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 145px;
      }
      .tabs { display: inline-flex; gap: 2px; background: ${bgSoft}; padding: 2px; border-radius: 7px; border: 1px solid ${border}; }
      .tab-btn {
        border: none; background: transparent; color: ${muted};
        font-size: 11px; padding: 2px 8px; border-radius: 5px; cursor: pointer;
        transition: all 0.12s ease;
      }
      .tab-btn.active { background: ${accent}; color: #fff; font-weight: 600; }
      .hdr-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
      .icon-btn {
        border: 1px solid transparent; background: transparent; color: ${muted};
        height: 22px; min-width: 22px; padding: 0 5px; border-radius: 6px;
        cursor: pointer; font-size: 11px; display: inline-flex; align-items: center; justify-content: center;
      }
      .icon-btn:hover { background: ${bgHover}; color: ${text}; }
      .icon-btn.active { background: ${accent}25; color: ${accent}; border-color: ${accent}66; }

      .body {
        padding: 9px 12px;
        height: 320px;
        overflow: hidden;
      }
      .sec-hdr {
        display: flex; align-items: center; justify-content: space-between;
        margin-bottom: 4px; font-size: 11px; font-weight: 600; color: ${muted};
      }
      .sec-hdr strong { color: ${text}; font-weight: 600; }
      .kv { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 2px 0; }
      .kv-label { color: ${muted}; font-size: 11.5px; flex-shrink: 0; }
      .kv-val { display: flex; align-items: center; gap: 6px; font-size: 11.5px; flex-wrap: wrap; justify-content: flex-end; }
      .badge {
        display: inline-flex; align-items: center; gap: 3px;
        padding: 1px 6px; border-radius: 6px; font-size: 10.5px; font-weight: 600;
        background: ${bgSoft}; border: 1px solid ${border};
      }
      .badge.good { background: rgba(82, 183, 136, 0.15); border-color: rgba(82, 183, 136, 0.35); color: ${isDark ? "#74d6a8" : "#15803d"}; }
      .badge.warn { background: rgba(244, 162, 97, 0.16); border-color: rgba(244, 162, 97, 0.4); color: ${isDark ? "#f6b881" : "#b45309"}; }
      .badge.err { background: rgba(239, 100, 97, 0.18); border-color: rgba(239, 100, 97, 0.45); color: ${isDark ? "#f88d8b" : "#b91c1c"}; }

      .bar-track {
        width: 100%; height: 6px; border-radius: 999px; overflow: hidden;
        background: ${bgSoft}; display: flex; margin: 4px 0 6px;
      }
      .bar-ttft { background: #f4a261; height: 100%; transition: width 0.25s ease; }
      .bar-decode { background: #4ea8de; height: 100%; transition: width 0.25s ease; }
      .bar-proxy { background: #52b788; height: 100%; transition: width 0.25s ease; }
      .bar-direct { background: #4ea8de; height: 100%; transition: width 0.25s ease; }
      .bar-ctx { height: 100%; border-radius: 999px; transition: width 0.25s ease; }
      .note-box {
        margin-top: 8px; padding: 6px 8px; border-radius: 8px;
        background: ${bgSoft}; border: 1px dashed ${border};
        font-size: 10.5px; color: ${muted}; line-height: 1.4;
      }
      .host-list { display: flex; flex-wrap: nowrap; overflow: hidden; gap: 4px; margin-top: 5px; }
      .host-chip {
        display: inline-flex; align-items: center; gap: 4px; min-width: 0;
        padding: 2px 6px; border-radius: 6px; font-size: 10.5px;
        background: ${bgSoft}; border: 1px solid ${border}; color: ${text};
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .host-dot { width: 5px; height: 5px; border-radius: 50%; }
      .host-dot.proxy { background: #52b788; }
      .host-dot.direct { background: #4ea8de; }
      .host-dot.block { background: #ef6461; }
      .mini-btn {
        border: 1px solid ${border}; background: ${bgSoft}; color: ${text};
        font-size: 10.5px; padding: 1px 7px; border-radius: 6px; cursor: pointer;
      }
      .mini-btn:hover { background: ${bgHover}; border-color: ${accent}; }

      .divider { height: 1px; background: ${border}; margin: 6px 0; }

      .grid4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin: 5px 0 6px; }
      .stat-box {
        padding: 5px 7px; border-radius: 8px; background: ${bgSoft}; border: 1px solid ${border};
        display: flex; flex-direction: column; gap: 1px;
      }
      .stat-k { font-size: 10px; color: ${muted}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .stat-v { font-size: 12px; font-weight: 700; color: ${text}; }

      .spark-wrap {
        display: flex; align-items: flex-end; gap: 4px; height: 42px;
        padding: 6px 8px; border-radius: 8px; background: ${bgSoft}; border: 1px solid ${border};
        margin-bottom: 8px;
      }
      .spark-bar {
        flex: 1; min-height: 4px; border-radius: 3px 3px 0 0;
        background: linear-gradient(180deg, #4ea8de, #2b6cb0);
        position: relative; transition: height 0.2s ease, opacity 0.15s;
      }
      .spark-bar.err { background: #ef6461; }
      .spark-bar:hover { opacity: 0.85; }

      .tbl-scroll {
        max-height: 214px; overflow-y: auto; border: 1px solid ${border}; border-radius: 8px;
        overscroll-behavior: contain; scrollbar-width: thin;
        scrollbar-color: ${isDark ? "rgba(255,255,255,0.22)" : "rgba(15,23,42,0.22)"} transparent;
      }
      .tbl-scroll::-webkit-scrollbar { width: 5px; height: 5px; }
      .tbl-scroll::-webkit-scrollbar-track { background: transparent; }
      .tbl-scroll::-webkit-scrollbar-thumb {
        background: ${isDark ? "rgba(255,255,255,0.22)" : "rgba(15,23,42,0.22)"};
        border-radius: 999px;
      }
      .tbl-scroll::-webkit-scrollbar-thumb:hover {
        background: ${isDark ? "rgba(255,255,255,0.36)" : "rgba(15,23,42,0.36)"};
      }
      table { width: 100%; border-collapse: collapse; font-size: 11px; }
      th {
        position: sticky; top: 0; background: ${isDark ? "#1a1f26" : "#f1f5f9"};
        color: ${muted}; font-weight: 600; text-align: right; padding: 5px 6px;
        border-bottom: 1px solid ${border};
      }
      th:first-child, td:first-child { text-align: left; }
      td { padding: 4px 6px; text-align: right; border-bottom: 1px solid ${border}; color: ${text}; }
      tr:last-child td { border-bottom: none; }
      tr:hover td { background: ${bgSoft}; }

      .empty { padding: 20px 12px; text-align: center; color: ${muted}; }
    `;
  }

  function createTelemetryBar() {
    let pillHost = null;
    let pillShadow = null;
    let portalHost = null;
    let portalShadow = null;
    let mo = null;

    let lastVm = null;
    let isDark = detectDarkTheme();
    let activeTab = "overview";
    let visible = false;
    let hoverPill = false;
    let hoverCard = false;
    let closeTimer = null;
    let copyTimer = null;
    let copiedState = false;

    function clearCloseTimer() {
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
    }

    function scheduleClose() {
      clearCloseTimer();
      closeTimer = setTimeout(() => {
        if (!hoverPill && !hoverCard) {
          setVisible(false);
        }
      }, CLOSE_DELAY_MS);
    }

    function positionPortal() {
      if (!pillHost || !portalShadow) return;
      const wrap = portalShadow.querySelector(".portal-wrap");
      if (!wrap) return;
      const r = pillHost.getBoundingClientRect();
      if (!r || (r.width === 0 && r.height === 0)) return;
      const cardW = Math.min(444, window.innerWidth - 24);
      let left = r.left + r.width / 2 - cardW / 2;
      left = Math.max(12, Math.min(left, window.innerWidth - cardW - 12));
      const bottom = Math.max(12, window.innerHeight - r.top);
      wrap.style.left = `${Math.round(left)}px`;
      wrap.style.bottom = `${Math.round(bottom)}px`;
      wrap.style.top = "auto";
    }

    function setVisible(next) {
      visible = Boolean(next);
      if (portalShadow) {
        const wrap = portalShadow.querySelector(".portal-wrap");
        if (wrap) {
          wrap.classList.toggle("visible", visible);
          if (visible) positionPortal();
        }
      }
      if (pillShadow) {
        const btn = pillShadow.querySelector(".pill");
        if (btn) btn.classList.toggle("open", visible);
      }
    }

    function ensurePortal() {
      if (portalHost && portalHost.isConnected) return;
      const existing = document.getElementById(PORTAL_ID);
      if (existing) existing.remove();
      portalHost = document.createElement("div");
      portalHost.id = PORTAL_ID;
      portalHost.setAttribute("data-agp-no-i18n", "1");
      portalShadow = portalHost.attachShadow({ mode: "open" });
      portalShadow.innerHTML = `<style>${buildStyles(isDark)}</style><div class="portal-wrap"><div class="card"></div></div>`;
      const wrap = portalShadow.querySelector(".portal-wrap");
      wrap.addEventListener("pointerenter", () => {
        hoverCard = true;
        clearCloseTimer();
      });
      wrap.addEventListener("pointerleave", () => {
        hoverCard = false;
        scheduleClose();
      });
      wrap.addEventListener("click", (ev) => {
        const btn = ev.target && ev.target.closest ? ev.target.closest("[data-act]") : null;
        if (!btn) return;
        const act = btn.getAttribute("data-act");
        if (act === "tab-overview" || act === "tab-calls" || act === "tab-network") {
          clearCloseTimer();
          hoverCard = true;
          activeTab = act.slice(4);
          renderCard();
        } else if (act === "reset-net") { clearCloseTimer(); globalThis.__AGP_TELEMETRY_RESET_NET__ = Date.now(); }
        else if (act === "close") { hoverCard = false; hoverPill = false; clearCloseTimer(); setVisible(false); renderPill(); }
        else if (act === "copy" && lastVm && lastVm.summaryMarkdown) {
          clearCloseTimer();
          try { navigator.clipboard.writeText(lastVm.summaryMarkdown); } catch {}
          copiedState = true;
          renderCard();
          clearTimeout(copyTimer);
          copyTimer = setTimeout(() => { copiedState = false; renderCard(); }, 1500);
        }
      });
      document.body.appendChild(portalHost);
    }

    function findMountTarget() {
      const footer = document.querySelector(".agy-composer-footer");
      if (footer && footer.firstElementChild) return footer.firstElementChild;
      const box = document.getElementById("antigravity.agentSidePanelInputBox");
      if (box) {
        const f = box.querySelector("[class*='input-footer']");
        if (f && f.firstElementChild) return f.firstElementChild;
      }
      return null;
    }

    function ensurePill() {
      const target = findMountTarget();
      if (!target) return false;
      if (pillHost && pillHost.isConnected && pillHost.parentElement === target) return true;
      const existing = document.getElementById(HOST_ID);
      if (existing) existing.remove();
      pillHost = document.createElement("span");
      pillHost.id = HOST_ID;
      pillHost.setAttribute("data-agp-no-i18n", "1");
      pillHost.style.display = "inline-flex";
      pillHost.style.alignItems = "center";
      pillHost.style.flexShrink = "0";
      pillShadow = pillHost.attachShadow({ mode: "open" });
      pillShadow.innerHTML = `<style>${buildStyles(isDark)}</style><button type="button" class="pill mono" aria-label="Antigravity Proxy Telemetry"></button>`;
      const btn = pillShadow.querySelector(".pill");
      btn.addEventListener("pointerenter", () => {
        hoverPill = true;
        clearCloseTimer();
        ensurePortal();
        renderCard();
        setVisible(true);
      });
      btn.addEventListener("pointerleave", () => {
        hoverPill = false;
        scheduleClose();
      });
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        ensurePortal();
        if (visible) {
          hoverCard = false;
          clearCloseTimer();
          setVisible(false);
        } else {
          renderCard();
          setVisible(true);
        }
      });
      target.appendChild(pillHost);
      return true;
    }

    function renderPill() {
      if (!ensurePill() || !pillShadow) return;
      const btn = pillShadow.querySelector(".pill");
      if (!btn) return;
      const core = globalThis.__AGP_TELEMETRY_CORE__;
      if (!lastVm || !lastVm.hasData || !core) {
        btn.innerHTML = `<span class="ring-wrap"><span class="pulse-dot"></span></span><span class="pill-muted">AGP · —</span>`;
        return;
      }
      const p = lastVm.pill;
      const tr = lastVm.traffic;
      const t = core.resolveStrings(lastVm.lang || "zh-cn");
      const pct = p && p.contextPct !== null ? p.contextPct : 18;
      const r = 5.2;
      const c = 2 * Math.PI * r;
      const dash = (c * Math.max(4, Math.min(100, pct))) / 100;
      const ringColor = contextColor(p ? p.contextPct : null);
      const ctxPctTxt = p && p.contextPct !== null ? `${t.pillCtxUsed} ${Math.round(p.contextPct)}%` : "";
      const tpsTxt = p && p.streamTps !== null ? `${p.streamTps >= 100 ? Math.round(p.streamTps) : p.streamTps.toFixed(1)} tok/s` : "— tok/s";
      const ttftTxt = p && p.ttftMs !== null ? `TTFT ${core.formatDuration(p.ttftMs)}` : "TTFT —";
      let netTxt = "";
      if (tr && tr.available) {
        if (tr.hasByteStats && tr.total) {
          const ratePart = tr.rates && tr.rates.totalBps > 0 ? ` (${core.formatBytesRate(tr.rates.totalBps)})` : "";
          netTxt = `${t.pillTraffic} ${core.formatBytes(tr.total.grandTotal)}${ratePart}`;
        } else {
          const renBytes = (tr.renderer?.total?.externalBytes || 0) + (tr.renderer?.total?.localBytes || 0);
          netTxt = renBytes > 0
            ? `${t.pillTraffic} ${core.formatBytes(renBytes)}`
            : `${t.pillTraffic} —`;
        }
      }
      btn.classList.toggle("open", visible);
      btn.innerHTML = `
        <span class="ring-wrap">
          <svg width="14" height="14" viewBox="0 0 14 14">
            <circle cx="7" cy="7" r="${r}" fill="none" stroke="rgba(148,163,184,0.28)" stroke-width="2"></circle>
            <circle cx="7" cy="7" r="${r}" fill="none" stroke="${ringColor}" stroke-width="2" stroke-linecap="round" stroke-dasharray="${dash.toFixed(1)} ${c.toFixed(1)}"></circle>
          </svg>
        </span>
        ${ctxPctTxt ? `<span style="color:${ringColor};font-weight:600">${escapeHtml(ctxPctTxt)}</span><span class="pill-sep">·</span>` : ""}
        <span>${escapeHtml(tpsTxt)}</span>
        <span class="pill-sep">·</span>
        <span class="pill-muted">${escapeHtml(ttftTxt)}</span>
        ${netTxt ? `<span class="pill-sep">·</span><span style="color:#4ea8de;font-weight:600">${escapeHtml(netTxt)}</span>` : ""}
      `;
    }

    function renderCard() {
      if (!portalShadow) return;
      const card = portalShadow.querySelector(".card");
      if (!card) return;
      const core = globalThis.__AGP_TELEMETRY_CORE__;
      if (!core) return;
      const vm = lastVm;
      const t = core.resolveStrings(vm ? vm.lang : "zh-cn");

      if (!vm || !vm.hasData) {
        card.innerHTML = `<div class="empty">${escapeHtml(t.noData)}</div>`;
        return;
      }

      // Preserve table scroll position on live refresh
      const prevScroll = card.querySelector(".tbl-scroll")?.scrollTop || 0;

      const lt = vm.latest;
      const ss = vm.session;
      const srcLabel = vm.dataSource === "sqlite-gen-metadata" ? t.srcSqlite : t.srcJsonl;

      let bodyHtml = "";
      if (activeTab === "overview" && ss) {
        const ttftShare = lt && lt.ttftMs !== null && lt.latencyMs > 0
          ? Math.min(100, Math.round((lt.ttftMs / lt.latencyMs) * 100))
          : 50;
        const decShare = 100 - ttftShare;
        const cacheCls = lt && lt.cacheHitRate !== null ? (lt.cacheHitRate >= 70 ? "good" : lt.cacheHitRate >= 40 ? "warn" : "") : "";
        const ctxColor = contextColor(ss.contextPct);
        const ctxW = ss.contextPct !== null ? Math.max(2, Math.min(100, ss.contextPct)) : 0;

        bodyHtml = `
          <div class="sec-hdr">
            <span><strong>${escapeHtml(t.latestTitle)}</strong> · <span class="mono">${escapeHtml(lt ? lt.id : "—")}</span></span>
            <span class="mono">${escapeHtml(lt ? core.formatDuration(lt.latencyMs) : "—")}</span>
          </div>
          <div class="kv">
            <span class="kv-label">${escapeHtml(t.speed)}</span>
            <span class="kv-val mono">
              <span>${escapeHtml(t.stream)} <strong>${escapeHtml(core.formatTps(lt?.streamTps))}</strong></span>
              <span class="pill-sep">|</span>
              <span class="pill-muted">${escapeHtml(t.e2e)} ${escapeHtml(core.formatTps(lt?.e2eTps))}</span>
            </span>
          </div>
          <div class="kv">
            <span class="kv-label">${escapeHtml(t.latency)}</span>
            <span class="kv-val mono">
              <span>${escapeHtml(t.ttft)} <strong>${escapeHtml(core.formatDuration(lt?.ttftMs))}</strong></span>
              <span class="pill-sep">|</span>
              <span>${escapeHtml(t.decode)} ${escapeHtml(core.formatDuration(lt?.decodeMs))}</span>
            </span>
          </div>
          <div class="bar-track" title="TTFT ${ttftShare}% / Decode ${decShare}%">
            <div class="bar-ttft" style="width:${ttftShare}%"></div>
            <div class="bar-decode" style="width:${decShare}%"></div>
          </div>
          <div class="kv">
            <span class="kv-label">${escapeHtml(t.tokens)}</span>
            <span class="kv-val mono">
              <span>${escapeHtml(t.inTok)} ${escapeHtml(core.formatCompact(lt?.inputTokens))}</span>
              <span class="pill-sep">·</span>
              <span>${escapeHtml(t.cacheRead)} ${escapeHtml(core.formatCompact(lt?.cacheReadTokens))}</span>
              ${lt?.cacheWriteTokens ? `<span class="pill-sep">·</span><span>${escapeHtml(t.cacheWrite)} ${escapeHtml(core.formatCompact(lt.cacheWriteTokens))}</span>` : ""}
              <span class="pill-sep">·</span>
              <span>${escapeHtml(t.outTok)} <strong>${escapeHtml(core.formatCompact(lt?.outputTokens))}</strong></span>
            </span>
          </div>
          <div class="kv">
            <span class="kv-label">${escapeHtml(t.ctxDelta)}</span>
            <span class="kv-val mono">
              <span>${escapeHtml(core.formatSignedCompact(lt?.contextDelta ?? null))}</span>
              <span class="badge ${cacheCls}">${escapeHtml(t.cacheRate)} ${escapeHtml(core.formatPct(lt?.cacheHitRate))}</span>
            </span>
          </div>

          <div class="divider"></div>

          <div class="sec-hdr">
            <span><strong>${escapeHtml(t.sessionTitle)}</strong></span>
            <span class="mono">
              ${escapeHtml(String(ss.requestCount ?? 0))} ${escapeHtml(t.calls)}
              ${ss.errorCount > 0 ? `<span class="badge err" style="margin-left:4px">${ss.errorCount} ${escapeHtml(t.errors)}</span>` : ""}
            </span>
          </div>
          <div class="grid4 mono">
            <div class="stat-box"><span class="stat-k">${escapeHtml(t.totalIn)}</span><span class="stat-v">${escapeHtml(core.formatCompact(ss.inputTokens))}</span></div>
            <div class="stat-box"><span class="stat-k">${escapeHtml(t.totalCache)}</span><span class="stat-v">${escapeHtml(core.formatCompact(ss.cacheReadTokens))}</span></div>
            <div class="stat-box"><span class="stat-k">${escapeHtml(t.totalOut)}</span><span class="stat-v">${escapeHtml(core.formatCompact(ss.outputTokens))}</span></div>
            <div class="stat-box"><span class="stat-k">${escapeHtml(t.avgCache)}</span><span class="stat-v" style="color:${isDark ? "#74d6a8" : "#15803d"}">${escapeHtml(core.formatPct(ss.avgCacheHitRate))}</span></div>
          </div>
          <div class="kv">
            <span class="kv-label">${escapeHtml(t.avgTtft)}</span>
            <span class="kv-val mono">${escapeHtml(core.formatDuration(ss.avgTtftMs))} / ${escapeHtml(core.formatDuration(ss.p50TtftMs))}</span>
          </div>
          <div class="kv">
            <span class="kv-label">${escapeHtml(t.avgPeakSpeed)}</span>
            <span class="kv-val mono">${escapeHtml(core.formatTps(ss.avgStreamTps))} / ${escapeHtml(core.formatTps(ss.peakStreamTps))}</span>
          </div>
          <div class="kv" style="margin-top:4px">
            <span class="kv-label">${escapeHtml(t.contextBar)}</span>
            <span class="kv-val mono">
              <strong style="color:${ctxColor}">${escapeHtml(core.formatCompact(ss.contextTokens))}</strong>
              ${ss.contextLimit ? `<span class="pill-muted">/ ${escapeHtml(core.formatCompact(ss.contextLimit))} (${escapeHtml(core.formatPct(ss.contextPct))})</span>` : ""}
            </span>
          </div>
          ${ss.contextLimit ? `<div class="bar-track" style="margin-bottom:2px"><div class="bar-ctx" style="width:${ctxW}%;background:${ctxColor}"></div></div>` : ""}
        `;
      } else if (activeTab === "calls") {
        const recent = vm.recent || [];
        const sparkItems = recent.slice(0, 12).reverse();
        const maxTps = Math.max(1, ...sparkItems.map((r) => r.streamTps || 0));
        const sparkHtml = sparkItems.map((r) => {
          const h = r.streamTps ? Math.max(12, Math.round((r.streamTps / maxTps) * 100)) : 8;
          const title = `${r.id}: ${core.formatTps(r.streamTps)} | TTFT ${core.formatDuration(r.ttftMs)}`;
          return `<div class="spark-bar ${r.status === "error" ? "err" : ""}" style="height:${h}%" title="${escapeHtml(title)}"></div>`;
        }).join("");

        const rowsHtml = recent.map((r) => `
          <tr>
            <td class="mono">${escapeHtml(r.id.replace(/^gen_/, "#"))}</td>
            <td class="mono">${escapeHtml(core.formatDuration(r.ttftMs))}</td>
            <td class="mono">${escapeHtml(core.formatDuration(r.decodeMs))}</td>
            <td class="mono"><strong>${r.streamTps !== null ? escapeHtml(r.streamTps.toFixed(0)) : "—"}</strong></td>
            <td class="mono">${escapeHtml(core.formatCompact(r.contextTokens))}</td>
            <td class="mono">${escapeHtml(core.formatCompact(r.outputTokens))}</td>
            <td class="mono">${r.cacheHitRate !== null ? escapeHtml(r.cacheHitRate.toFixed(0) + "%") : "—"}</td>
          </tr>
        `).join("");

        bodyHtml = `
          <div class="sec-hdr">
            <span>${escapeHtml(t.sparkTitle)}</span>
            <span class="mono">${escapeHtml(core.formatTps(ss?.peakStreamTps))} max</span>
          </div>
          <div class="spark-wrap">${sparkHtml}</div>
          <div class="tbl-scroll">
            <table>
              <thead><tr>
                <th>${escapeHtml(t.colIdx)}</th>
                <th>${escapeHtml(t.colTtft)}</th>
                <th>${escapeHtml(t.colDecode)}</th>
                <th>${escapeHtml(t.colSpeed)}</th>
                <th>${escapeHtml(t.colCtx)}</th>
                <th>${escapeHtml(t.colOut)}</th>
                <th>${escapeHtml(t.colCache)}</th>
              </tr></thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        `;
      }

      if (activeTab === "network") {
        const tr = vm.traffic;
        if (!tr || !tr.available) {
          bodyHtml = `<div class="empty">${escapeHtml(t.noData)}</div>`;
        } else {
          const tot = tr.total;
          const ses = tr.session;
          const rates = tr.rates;
          const pPct = tot && tot.proxiedPct !== null ? tot.proxiedPct : null;
          const dPct = pPct !== null ? Math.max(0, Math.round((100 - pPct) * 10) / 10) : null;
          const hostsHtml = (tr.topHosts || []).slice(0, 2).map((h) => `
            <span class="host-chip mono"><span class="host-dot ${escapeHtml(h.route)}"></span>${escapeHtml(h.host)} <span class="pill-muted">×${h.count}</span></span>
          `).join("");
          bodyHtml = `
            <div class="sec-hdr">
              <span><strong>${escapeHtml(t.netTotalTitle)}</strong>${tr.proxyEndpoint ? ` · <span class="mono">${escapeHtml(tr.proxyEndpoint)}</span>` : ""}</span>
              <button type="button" class="mini-btn" data-act="reset-net">${escapeHtml(t.netResetSession)}</button>
            </div>
            <div class="grid4 mono">
              <div class="stat-box"><span class="stat-k">${escapeHtml(t.netProxied)}</span><span class="stat-v" style="color:#52b788">${escapeHtml(core.formatBytes(tot?.proxiedTotal ?? null))}</span></div>
              <div class="stat-box"><span class="stat-k">${escapeHtml(t.netDirect)}</span><span class="stat-v" style="color:#4ea8de">${escapeHtml(core.formatBytes(tot?.directTotal ?? null))}</span></div>
              <div class="stat-box"><span class="stat-k">${escapeHtml(t.netGrandTotal)}</span><span class="stat-v">${escapeHtml(core.formatBytes(tot?.grandTotal ?? null))}</span></div>
              <div class="stat-box"><span class="stat-k">${escapeHtml(t.netRate)}</span><span class="stat-v">${escapeHtml(core.formatBytesRate(rates?.totalBps ?? null))}</span></div>
            </div>
            ${pPct !== null ? `
              <div class="bar-track" title="${escapeHtml(t.netProxied)} ${pPct}% / ${escapeHtml(t.netDirect)} ${dPct}%">
                <div class="bar-proxy" style="width:${pPct}%"></div>
                <div class="bar-direct" style="width:${dPct}%"></div>
              </div>
            ` : ""}
            ${tot ? `
              <div class="kv"><span class="kv-label">${escapeHtml(t.netProxied)} ↑ / ↓</span><span class="kv-val mono">↑ ${escapeHtml(core.formatBytes(tot.proxiedTx))} · ↓ ${escapeHtml(core.formatBytes(tot.proxiedRx))}</span></div>
              <div class="kv"><span class="kv-label">${escapeHtml(t.netDirect)} ↑ / ↓</span><span class="kv-val mono">↑ ${escapeHtml(core.formatBytes(tot.directTx))} · ↓ ${escapeHtml(core.formatBytes(tot.directRx))}</span></div>
              <div class="kv"><span class="kv-label">${escapeHtml(t.netLocal)}</span><span class="kv-val mono">${escapeHtml(core.formatBytes(tot.localTotal))}</span></div>
            ` : ""}

            <div class="divider"></div>

            <div class="sec-hdr">
              <span><strong>${escapeHtml(t.netSessionTitle)}</strong></span>
              <span class="mono">${ses ? escapeHtml(core.formatBytes(ses.grandTotal)) : "—"}</span>
            </div>
            <div class="kv">
              <span class="kv-label">${escapeHtml(t.netProxied)} / ${escapeHtml(t.netDirect)}</span>
              <span class="kv-val mono">
                <span style="color:#52b788">${escapeHtml(core.formatBytes(ses?.proxiedTotal ?? null))}</span>
                <span class="pill-sep">/</span>
                <span style="color:#4ea8de">${escapeHtml(core.formatBytes(ses?.directTotal ?? null))}</span>
              </span>
            </div>
            <div class="kv">
              <span class="kv-label">${escapeHtml(t.netConns)}</span>
              <span class="kv-val mono">
                <span class="badge good">${escapeHtml(t.netConnProxy)} ${tr.conns?.proxied ?? 0}</span>
                <span class="badge">${escapeHtml(t.netConnDirect)} ${tr.conns?.direct ?? 0}</span>
                ${(tr.conns?.blocked ?? 0) > 0 ? `<span class="badge warn">${escapeHtml(t.netConnBlock)} ${tr.conns.blocked}</span>` : ""}
              </span>
            </div>
            ${tr.exitIp ? `<div class="kv"><span class="kv-label">${escapeHtml(t.netExitIp)}</span><span class="kv-val mono">${escapeHtml(tr.exitIp)}</span></div>` : ""}
            ${!tr.hasByteStats && tr.renderer ? `
              <div class="kv">
                <span class="kv-label">${escapeHtml(t.netRenderer)}</span>
                <span class="kv-val mono">${escapeHtml(t.netRendererExt)} ${escapeHtml(core.formatBytes(tr.renderer.session?.externalBytes ?? 0))} · ${escapeHtml(t.netRendererLoc)} ${escapeHtml(core.formatBytes(tr.renderer.session?.localBytes ?? 0))}</span>
              </div>
            ` : ""}
            ${hostsHtml ? `<div class="sec-hdr" style="margin-top:6px;margin-bottom:2px"><span>${escapeHtml(t.netTopHosts)}</span></div><div class="host-list">${hostsHtml}</div>` : ""}
          `;
        }
      }

      card.innerHTML = `
        <div class="hdr">
          <div class="hdr-left">
            <span class="status-dot ${vm.status === "active" ? "active" : ""}"></span>
            <span class="model-tag mono" title="${escapeHtml(vm.model)}">${escapeHtml(vm.model)}</span>
          </div>
          <div class="tabs">
            <button type="button" class="tab-btn ${activeTab === "overview" ? "active" : ""}" data-act="tab-overview">${escapeHtml(t.tabOverview)}</button>
            <button type="button" class="tab-btn ${activeTab === "calls" ? "active" : ""}" data-act="tab-calls">${escapeHtml(t.tabCalls)}</button>
            <button type="button" class="tab-btn ${activeTab === "network" ? "active" : ""}" data-act="tab-network">${escapeHtml(t.tabNetwork)}</button>
          </div>
          <div class="hdr-actions">
            <button type="button" class="icon-btn" data-act="copy" title="${escapeHtml(t.copyTip)}">${copiedState ? "✓" : "⧉"}</button>
            <button type="button" class="icon-btn" data-act="close" title="${escapeHtml(t.closeTip)}">✕</button>
          </div>
        </div>
        <div class="body">${bodyHtml}</div>
      `;

      const nextScroll = card.querySelector(".tbl-scroll");
      if (nextScroll && prevScroll > 0) nextScroll.scrollTop = prevScroll;
      if (visible) positionPortal();
    }

    function onGlobalKeyDown(ev) {
      if (ev.key === "Escape" && visible) {
        hoverCard = false;
        hoverPill = false;
        clearCloseTimer();
        setVisible(false);
        renderPill();
      }
    }

    function onGlobalPointerDown(ev) {
      if (!visible) return;
      const path = typeof ev.composedPath === "function" ? ev.composedPath() : [];
      if (path.includes(pillHost) || path.includes(portalHost)) return;
      hoverCard = false;
      hoverPill = false;
      clearCloseTimer();
      setVisible(false);
      renderPill();
    }

    function onWindowResize() {
      if (visible) positionPortal();
    }

    function start() {
      isDark = detectDarkTheme();
      ensurePortal();
      ensurePill();
      document.addEventListener("keydown", onGlobalKeyDown, true);
      document.addEventListener("pointerdown", onGlobalPointerDown, true);
      window.addEventListener("resize", onWindowResize);
      mo = new MutationObserver(() => {
        if (!pillHost || !pillHost.isConnected) {
          if (ensurePill()) renderPill();
        }
      });
      if (document.body) mo.observe(document.body, { childList: true, subtree: true });
    }

    function update(vm) {
      const nextDark = detectDarkTheme();
      if (nextDark !== isDark) {
        isDark = nextDark;
        if (pillShadow) {
          const st = pillShadow.querySelector("style");
          if (st) st.textContent = buildStyles(isDark);
        }
        if (portalShadow) {
          const st = portalShadow.querySelector("style");
          if (st) st.textContent = buildStyles(isDark);
        }
      }
      lastVm = vm;
      renderPill();
      if (visible) renderCard();
    }

    function stop() {
      clearCloseTimer();
      clearTimeout(copyTimer);
      if (mo) { try { mo.disconnect(); } catch {} mo = null; }
      document.removeEventListener("keydown", onGlobalKeyDown, true);
      document.removeEventListener("pointerdown", onGlobalPointerDown, true);
      window.removeEventListener("resize", onWindowResize);
      if (pillHost) { try { pillHost.remove(); } catch {} pillHost = null; }
      if (portalHost) { try { portalHost.remove(); } catch {} portalHost = null; }
      pillShadow = null;
      portalShadow = null;
      visible = false;
    }

    return { start, update, stop, status: () => ({ mounted: Boolean(pillHost && pillHost.isConnected), visible }) };
  }

  function start(vm) {
    if (!globalThis.__AGP_TELEMETRY_INSTANCE__) {
      const inst = createTelemetryBar();
      globalThis.__AGP_TELEMETRY_INSTANCE__ = inst;
      inst.start();
    }
    if (vm) globalThis.__AGP_TELEMETRY_INSTANCE__.update(vm);
    return globalThis.__AGP_TELEMETRY_INSTANCE__.status();
  }

  function update(vm) {
    if (!globalThis.__AGP_TELEMETRY_INSTANCE__) return start(vm);
    globalThis.__AGP_TELEMETRY_INSTANCE__.update(vm);
    return globalThis.__AGP_TELEMETRY_INSTANCE__.status();
  }

  function stop() {
    const inst = globalThis.__AGP_TELEMETRY_INSTANCE__;
    if (!inst) return false;
    try { inst.stop(); } catch {}
    globalThis.__AGP_TELEMETRY_INSTANCE__ = null;
    return true;
  }

  return { createTelemetryBar, start, update, stop };
});
