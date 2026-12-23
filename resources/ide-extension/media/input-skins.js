/**
 * 输入框动画皮肤（客户端 / IDE 共用）
 * 由预览工程打包生成，不要手改本文件；改皮肤请改 E:/tmp/agp-input-skins 后重新生成。
 * 挂载点：[data-testid="agent-input-box"]，单画布 + 单 rAF，可关闭、可随时切换。
 */
(function () {
  "use strict";
  if (window.__AGP_INPUT_SKINS__) {
    try { if (window.__AGP_INPUT_SKINS__.destroy) window.__AGP_INPUT_SKINS__.destroy(); } catch (e) { /* 旧实例清理失败不影响新建 */ }
  }

/**
 * 输入框动画皮肤 · 宿主
 *
 * 职责（与真实注入版保持同一套骨架）：
 *   1. 锚定输入卡片，插入一层 pointer-events:none 的覆盖层；
 *   2. 维护唯一一个 canvas，尺寸 = 卡片尺寸 + 四周留白（动画可溢出卡片）；
 *   3. 全局单 rAF 调度：离屏 / 后台暂停，减少动效时只画一帧；
 *   4. 皮肤切换 = 先实例 destroy 再重建，任何时候可关可切；
 *   5. 把输入长度变化、指针位置转发给当前皮肤，皮肤自己决定怎么响应。
 *
 * 皮肤接口（注册时提供）：
 *   { id, name, hint, swatch, palettes: { light, dark }, init(api) -> instance }
 * 实例接口（全部可选）：
 *   { resize(size), tick(dt, time), onInput(length, delta), onCaret(x, y),
 *     onFocus(), onBlur(), onSubmit(), onHover(x, y), onLeave(), destroy(), count() }
 *   onCaret 给出画布坐标里「正在输入的位置」（文本行底部）；onSubmit 在回车或点发送按钮时触发。
 *
 * api 里给皮肤的东西：
 *   { g, size, palette, theme, intensity }
 *   size = { w, h, dpr, cardW, cardH, ox, oy, baseY }
 *     w/h      canvas 逻辑尺寸
 *     ox/oy    卡片左上角在 canvas 中的坐标（留白宽度 / 高度）
 *     baseY    卡片上沿的 y（= oy），雪脊、花瓣落点都以它为准
 */
(function () {
  "use strict";

  var PAD_X = 32;      // 左右留白
  var PAD_TOP = 110;   // 上方留白：雪花从卡片上方飘下来
  var PAD_BOTTOM = 70;  // 下方留白：给「暖炉」这类从底部升起的皮肤用

  var registry = [];
  var state = {
    enabled: true,
    skinId: "",
    intensity: 0.7,
    theme: "light",
    reduceMotion: false
  };

  var card = null;
  var input = null;
  var layer = null;
  var canvas = null;
  var g = null;
  var size = null;
  var def = null;
  var instance = null;

  var rafId = 0;
  var lastTime = 0;
  var onScreen = true;
  var resizeObs = null;
  var intersectObs = null;
  var frameCost = 0;
  var frameDirty = true;
  var typingTimer = 0;

  // ---- 光标锚点 / 焦点 / 发送：让皮肤能贴着「正在输入的位置」做反馈 ----
  var caretPos = { x: 0, y: 0 };   // 画布坐标里的光标位置（文本行底部）
  var caretOn = false;             // 是否测得有效光标
  var caretRaf = 0;
  var caretAt = 0;
  var lastLen = 0;
  var lastSubmitAt = 0;
  var mirror = null;               // textarea 光标测量用的镜像节点（离屏、不可见）

  // ---------------- 注册 ----------------

  function register(d) {
    if (!d || !d.id || typeof d.init !== "function") return;
    if (registry.some(function (x) { return x.id === d.id; })) return;
    registry.push(d);
  }

  function list() {
    return registry.map(function (d) {
      return {
        id: d.id,
        name: d.name,
        hint: d.hint,
        swatch: d.swatch,
        group: d.group || "",
        // 皮肤声明自己更适合的主题（如万圣夜语、矩阵代码雨），面板据此给一次性提示
        prefer: d.prefer || ""
      };
    });
  }

  // 同步只读状态属性到输入卡片，供 CSS 做克制的皮肤色温呼应（不改变既有对外 API）
  function syncCardAttrs() {
    if (!card) return;
    if (state.skinId) card.setAttribute("data-skin", state.skinId);
    else card.removeAttribute("data-skin");
    card.setAttribute("data-skin-enabled", state.enabled ? "true" : "false");
    card.setAttribute("data-reduce-motion", state.reduceMotion ? "true" : "false");
  }

  function markTyping() {
    if (!card) return;
    card.setAttribute("data-typing", "true");
    if (typingTimer) window.clearTimeout(typingTimer);
    typingTimer = window.setTimeout(function () {
      typingTimer = 0;
      if (card) card.removeAttribute("data-typing");
    }, 680);
  }

  // ---------------- 几何 ----------------

  function measure() {
    if (!card || !canvas || !g) return;
    var cw = card.offsetWidth;
    var ch = card.offsetHeight;
    var w = cw + PAD_X * 2;
    var h = ch + PAD_TOP + PAD_BOTTOM;
    var dpr = Math.min(2, window.devicePixelRatio || 1);

    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(h * dpr));
    canvas.style.width = w + "px";
    canvas.style.height = h + "px";
    canvas.style.left = -PAD_X + "px";
    canvas.style.top = -PAD_TOP + "px";

    g.setTransform(dpr, 0, 0, dpr, 0, 0);

    size = {
      w: w,
      h: h,
      dpr: dpr,
      cardW: cw,
      cardH: ch,
      ox: PAD_X,
      oy: PAD_TOP,
      baseY: PAD_TOP
    };

    if (instance && typeof instance.resize === "function") instance.resize(size);
    scheduleCaret();
    requestDraw();
  }

  // ---------------- 调度 ----------------

  function canRun() {
    return state.enabled && !!instance && onScreen && !document.hidden;
  }

  function requestDraw() {
    frameDirty = true;
    if (rafId) return;
    if (!canRun()) return;
    if (state.reduceMotion) {
      // 减少动效：只画一帧静态画面，不进入循环
      rafId = window.requestAnimationFrame(function () {
        rafId = 0;
        render(0, performance.now() / 1000);
      });
      return;
    }
    rafId = window.requestAnimationFrame(loop);
  }

  function loop(t) {
    rafId = 0;
    if (!canRun()) return;
    var dt = lastTime ? Math.min(0.05, (t - lastTime) / 1000) : 0.016;
    lastTime = t;
    render(dt, t / 1000);
    rafId = window.requestAnimationFrame(loop);
  }

  function render(dt, time) {
    if (!g || !size || !instance) return;
    var t0 = performance.now();
    g.clearRect(0, 0, size.w, size.h);
    try {
      instance.tick(dt, time);
    } catch (err) {
      // 单个皮肤异常不能拖垮整页
      console.warn("[agp-skills] 皮肤绘制异常：", err);
    }
    frameCost = performance.now() - t0;
    frameDirty = false;
    if (typeof instance.count === "function") {
      setStat("count", String(instance.count()));
    }
    setStat("cost", frameCost.toFixed(2) + " ms");
  }

  function stopLoop() {
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastTime = 0;
  }

  // ---------------- 皮肤生命周期 ----------------

  function paletteOf(d) {
    var p = d.palettes || {};
    return p[state.theme] || p.light || {};
  }

  function createInstance(d) {
    var api = {
      g: g,
      size: size,
      palette: paletteOf(d),
      theme: state.theme,
      intensity: state.intensity
    };
    var inst = d.init(api) || {};
    // 统一兜底，皮肤只实现自己关心的钩子
    ["resize", "tick", "onInput", "onCaret", "onFocus", "onBlur", "onSubmit", "onHover", "onLeave", "onTheme", "onIntensity", "destroy", "count"].forEach(function (k) {
      if (typeof inst[k] !== "function") inst[k] = function () {};
    });
    return inst;
  }

  function applySkin(id) {
    var next = registry.filter(function (d) { return d.id === id; })[0] || registry[0];
    if (!next) return;

    if (instance && typeof instance.destroy === "function") {
      try { instance.destroy(); } catch (e) { /* 旧实例清理失败不影响切换 */ }
    }
    instance = null;
    def = next;
    state.skinId = next.id;

    if (g && size) {
      g.clearRect(0, 0, size.w, size.h);
      instance = createInstance(next);
      if (typeof instance.resize === "function") instance.resize(size);
    }

    stopLoop();
    lastTime = 0;
    syncCardAttrs();
    requestDraw();
    syncPanel();
  }

  // ---------------- 光标测量 ----------------
  // 皮肤要在「正在输入的字」旁边做反馈，就需要知道光标在画布里的位置。
  // textarea 用离屏镜像测量（复制字体/内边距），contenteditable 直接读 Selection 的矩形。

  function isTextarea(el) {
    return !!el && String(el.tagName || "").toLowerCase() === "textarea";
  }

  /** 视口坐标：textarea 光标位置（基于镜像节点，适合折行输入） */
  function caretRectFromTextarea() {
    if (!input) return null;
    var cs = window.getComputedStyle(input);
    if (!mirror) {
      mirror = document.createElement("div");
      mirror.setAttribute("aria-hidden", "true");
      document.body.appendChild(mirror);
    }
    mirror.style.position = "absolute";
    mirror.style.top = "0";
    mirror.style.left = "-9999px";
    mirror.style.visibility = "hidden";
    mirror.style.pointerEvents = "none";
    mirror.style.height = "auto";
    mirror.style.boxSizing = cs.boxSizing;
    mirror.style.width = input.clientWidth + "px";
    mirror.style.paddingTop = cs.paddingTop;
    mirror.style.paddingRight = cs.paddingRight;
    mirror.style.paddingBottom = cs.paddingBottom;
    mirror.style.paddingLeft = cs.paddingLeft;
    mirror.style.borderStyle = "solid";
    mirror.style.borderColor = "transparent";
    mirror.style.borderTopWidth = cs.borderTopWidth;
    mirror.style.borderRightWidth = cs.borderRightWidth;
    mirror.style.borderBottomWidth = cs.borderBottomWidth;
    mirror.style.borderLeftWidth = cs.borderLeftWidth;
    mirror.style.fontFamily = cs.fontFamily;
    mirror.style.fontSize = cs.fontSize;
    mirror.style.fontStyle = cs.fontStyle;
    mirror.style.fontWeight = cs.fontWeight;
    mirror.style.lineHeight = cs.lineHeight;
    mirror.style.letterSpacing = cs.letterSpacing;
    mirror.style.textAlign = cs.textAlign;
    mirror.style.textIndent = cs.textIndent;
    mirror.style.whiteSpace = "pre-wrap";
    mirror.style.overflowWrap = cs.overflowWrap || "break-word";
    mirror.style.wordBreak = cs.wordBreak;
    mirror.textContent = "";

    var start = typeof input.selectionStart === "number" ? input.selectionStart : input.value.length;
    mirror.textContent = input.value.slice(0, start);
    var marker = document.createElement("span");
    // 空行/末尾也要有个可测量的占位字符
    marker.textContent = input.value.slice(start, start + 1) || "​";
    mirror.appendChild(marker);

    var mr = mirror.getBoundingClientRect();
    var sr = marker.getBoundingClientRect();
    var ir = input.getBoundingClientRect();
    var h = sr.height || parseFloat(cs.lineHeight) || 18;
    return {
      left: ir.left + (sr.left - mr.left),
      top: ir.top + (sr.top - mr.top),
      bottom: ir.top + (sr.top - mr.top) + h,
      height: h
    };
  }

  /** 视口坐标：contenteditable 选区末端位置 */
  function caretRectFromSelection() {
    var sel = window.getSelection && window.getSelection();
    if (!sel || !sel.rangeCount || !input) return null;
    var range = sel.getRangeAt(0);
    if (!input.contains(range.startContainer) && !input.contains(range.endContainer)) return null;
    var rects = range.getClientRects();
    var r = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
    if (!r || (!r.width && !r.height)) {
      // 空内容时选区矩形为 0：退回输入框左上角，皮肤据此贴着文字起点动
      var ir0 = input.getBoundingClientRect();
      return { left: ir0.left + 12, top: ir0.top + 4, bottom: ir0.top + 24, height: 20 };
    }
    return { left: r.left, top: r.top, bottom: r.bottom, height: r.height || r.bottom - r.top };
  }

  function toCanvasPoint(r) {
    if (!r || !canvas || !size) return null;
    var cr = canvas.getBoundingClientRect();
    var x = r.left - cr.left + 1;
    var y = r.bottom - cr.top;
    // 夹在卡片范围内：皮肤即使拿到异常坐标也不会画到画布外
    x = Math.max(size.ox + 2, Math.min(size.ox + size.cardW - 2, x));
    y = Math.max(size.oy + 2, Math.min(size.oy + size.cardH - 2, y));
    return { x: x, y: y };
  }

  /** 测一次并把结果交给皮肤（只有真实位移才回调，避免 selectionchange 高频刷屏） */
  function pushCaret() {
    if (!instance || !input || typeof instance.onCaret !== "function") return;
    var r = isTextarea(input) ? caretRectFromTextarea() : caretRectFromSelection();
    var p = toCanvasPoint(r);
    if (!p) return;
    var moved = !caretOn || Math.abs(p.x - caretPos.x) > 1.5 || Math.abs(p.y - caretPos.y) > 1.5;
    var now = performance.now();
    if (!moved && now - caretAt < 120) return;
    caretAt = now;
    caretOn = true;
    caretPos = p;
    try { instance.onCaret(p.x, p.y); } catch (e) { /* 单个皮肤的光标反馈异常不影响输入 */ }
    if (state.reduceMotion) requestDraw();
  }

  /** 光标测量合到下一帧：输入/点击/选区变化都走这里 */
  function scheduleCaret() {
    if (caretRaf) return;
    caretRaf = window.requestAnimationFrame(function () {
      caretRaf = 0;
      try { pushCaret(); } catch (e) { /* 忽略 */ }
    });
  }

  function resetCaret() {
    caretOn = false;
    if (caretRaf) { window.cancelAnimationFrame(caretRaf); caretRaf = 0; }
  }

  // ---------------- 事件 ----------------
  // 监听函数统一提成具名引用：换卡片（attach）时要能从旧输入框解绑，
  // 重复注入前的 teardown 也要能整体解绑，避免监听成倍累积。

  function onVisibility() {
    if (document.hidden) stopLoop();
    else { lastTime = 0; requestDraw(); }
  }

  /** 当前输入长度：textarea 读 value；contenteditable（宿主真实输入框）没有 value，读文本内容 */
  function inputLength() {
    if (!input) return 0;
    if (typeof input.value === "string") return input.value.length;
    return (input.textContent || "").length;
  }

  // 输入反馈：把当前文本长度与本次增量交给皮肤（负值 = 删除，皮肤可做回卷/四散）
  function onInputEvent() {
    markTyping();
    if (!instance) return;
    var len = inputLength();
    var delta = len - lastLen;
    lastLen = len;
    try { instance.onInput(len, delta); } catch (e) { console.warn("[agp-skills] 输入反馈异常：", e); }
    scheduleCaret();
    if (state.reduceMotion) requestDraw();
  }

  /** 发送：回车（不含 Shift / 输入法组字）或点到发送按钮时，给皮肤一次收束动作的机会 */
  function notifySubmit() {
    if (!instance) return;
    var now = performance.now();
    if (now - lastSubmitAt < 350) return;   // 回车与按钮双触发时只算一次
    lastSubmitAt = now;
    try { instance.onSubmit(); } catch (e) { console.warn("[agp-skills] 发送反馈异常：", e); }
    if (state.reduceMotion) requestDraw();
  }

  function onKeyDown(e) {
    if (!e || e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) notifySubmit();
    // 方向键 / Home / End 之后光标会移动，下一帧补测
    scheduleCaret();
  }

  /** 发送按钮识别：优先 data-agp-send，其次 aria-label/title 里的 send / 发送 / submit */
  function isSendControl(el) {
    for (var n = el; n && n !== card; n = n.parentNode) {
      if (!n || n.nodeType !== 1) continue;
      if (n.hasAttribute && n.hasAttribute("data-agp-send")) return true;
      var label = (n.getAttribute && (n.getAttribute("aria-label") || n.getAttribute("title"))) || "";
      if (/send|submit|发送/i.test(label)) return true;
    }
    return false;
  }

  function onCardPointerDown(e) {
    if (isSendControl(e.target)) notifySubmit();
  }

  function onFocus() {
    scheduleCaret();
    if (instance) { try { instance.onFocus(); } catch (e) { /* 忽略 */ } }
    if (state.reduceMotion) requestDraw();
  }

  function onBlurInput() {
    resetCaret();
    if (instance) { try { instance.onBlur(); } catch (e) { /* 忽略 */ } }
    if (state.reduceMotion) requestDraw();
  }

  // 指针位置：相对 canvas 的坐标，供「萤火躲开 / 雪面被划过」这类交互使用
  function onPointerMove(e) {
    if (!instance || !size || !canvas) return;
    var r = canvas.getBoundingClientRect();
    var x = e.clientX - r.left;
    var y = e.clientY - r.top;
    if (x < 0 || y < 0 || x > size.w || y > size.h) instance.onLeave();
    else instance.onHover(x, y);
  }

  function onBlur() {
    if (instance) instance.onLeave();
  }

  // 输入框上的监听：输入内容、光标、焦点、回车发送
  function bindInput(el) {
    if (!el) return;
    el.addEventListener("input", onInputEvent);
    el.addEventListener("keydown", onKeyDown);
    el.addEventListener("keyup", scheduleCaret);
    el.addEventListener("click", scheduleCaret);
    el.addEventListener("select", scheduleCaret);
    el.addEventListener("focus", onFocus);
    el.addEventListener("blur", onBlurInput);
  }

  function unbindInput(el) {
    if (!el) return;
    el.removeEventListener("input", onInputEvent);
    el.removeEventListener("keydown", onKeyDown);
    el.removeEventListener("keyup", scheduleCaret);
    el.removeEventListener("click", scheduleCaret);
    el.removeEventListener("select", scheduleCaret);
    el.removeEventListener("focus", onFocus);
    el.removeEventListener("blur", onBlurInput);
  }

  function onSelectionChange() {
    // 只关心输入框内的选区，页面别处选中文字不动画
    scheduleCaret();
  }

  function bind() {
    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("selectionchange", onSelectionChange);

    // 卡片尺寸变化（展开/收起、换行）时重算画布
    if (window.ResizeObserver) {
      resizeObs = new ResizeObserver(function () { measure(); });
      resizeObs.observe(card);
    } else {
      window.addEventListener("resize", measure);
    }

    // 离屏暂停
    if (window.IntersectionObserver) {
      intersectObs = new IntersectionObserver(function (entries) {
        // 换卡片后旧卡片可能还会补发一条「离屏」通知，只认当前卡片的最新一条
        var e = null;
        for (var i = entries.length - 1; i >= 0; i--) {
          if (entries[i].target === card) { e = entries[i]; break; }
        }
        if (!e) return;
        onScreen = e.isIntersecting;
        if (onScreen) { lastTime = 0; requestDraw(); }
        else stopLoop();
      }, { rootMargin: "120px" });
      intersectObs.observe(card);
    }

    bindInput(input);
    if (card) card.addEventListener("pointerdown", onCardPointerDown);

    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("blur", onBlur);
  }

  /** bind 的逆操作：断开观察器、移除全部监听（重复注入前清理用） */
  function unbind() {
    document.removeEventListener("visibilitychange", onVisibility);
    document.removeEventListener("selectionchange", onSelectionChange);
    window.removeEventListener("resize", measure);
    window.removeEventListener("pointermove", onPointerMove, { passive: true });
    window.removeEventListener("blur", onBlur);
    if (card) card.removeEventListener("pointerdown", onCardPointerDown);
    unbindInput(input);
    if (resizeObs) { resizeObs.disconnect(); resizeObs = null; }
    if (intersectObs) { intersectObs.disconnect(); intersectObs = null; }
    resetCaret();
  }

  /** 去掉写在卡片上的状态属性，卡片换掉或整体卸载时调用 */
  function clearCardAttrs(el) {
    if (!el) return;
    ["data-skin", "data-skin-enabled", "data-reduce-motion", "data-typing"].forEach(function (k) {
      el.removeAttribute(k);
    });
  }

  /**
   * 换卡片：宿主（React）开始对话 / 切换会话时会整块替换输入卡片节点，旧节点连同画布层一起被移除。
   * 这里把同一个画布层搬到新卡片，观察器与输入监听跟着换目标；
   * 皮肤实例与 rAF 循环保持不变，不新建，也不会重复 bind。
   */
  function attach(nextCard, nextInput) {
    if (!layer || !nextCard) return false;
    nextInput = nextInput || null;
    // 只有卡片或画布层真的换了位置才重算尺寸；仅输入框被重绘时不打扰皮肤状态（如积雪）
    var moved = nextCard !== card || layer.parentNode !== nextCard;

    if (nextCard !== card) {
      if (resizeObs) {
        if (card) resizeObs.unobserve(card);
        resizeObs.observe(nextCard);
      }
      if (intersectObs) {
        if (card) intersectObs.unobserve(card);
        intersectObs.observe(nextCard);
      }
      clearCardAttrs(card);
      if (typingTimer) { window.clearTimeout(typingTimer); typingTimer = 0; }
      card = nextCard;
      // 旧卡片移除时可能已被判为离屏而停了循环：新卡片先按在屏处理，IntersectionObserver 首次回调会再校正
      onScreen = true;
      lastTime = 0;
    }

    // appendChild 会自动把画布层从旧父节点移走；已在新卡片里就不动，避免无谓的 DOM 变动
    if (layer.parentNode !== nextCard) nextCard.appendChild(layer);

    if (nextInput !== input) {
      unbindInput(input);
      input = nextInput;
      lastLen = inputLength();
      bindInput(input);
    }

    syncCardAttrs();
    if (moved) measure();
    scheduleCaret();
    return true;
  }

  /** 画布层、输入框是否已经挂在指定卡片上（自愈检查用，纯读取不改 DOM） */
  function isAttachedTo(c, inp) {
    return !!layer && card === c && layer.parentNode === c && input === (inp || null);
  }

  /** 整体卸载：停循环、销毁实例、解绑监听、移除画布层（重复注入前由外层 destroy 调用） */
  function teardown() {
    stopLoop();
    if (instance) {
      try { instance.destroy(); } catch (e) { /* 旧实例清理失败不影响卸载 */ }
    }
    instance = null;
    unbind();
    if (typingTimer) { window.clearTimeout(typingTimer); typingTimer = 0; }
    if (mirror && mirror.parentNode) mirror.parentNode.removeChild(mirror);
    mirror = null;
    if (layer && layer.parentNode) layer.parentNode.removeChild(layer);
    clearCardAttrs(card);
    card = input = layer = canvas = g = size = null;
    lastLen = 0;
    resetCaret();
  }

  // ---------------- 对外控制 ----------------

  function setEnabled(on) {
    state.enabled = !!on;
    if (!state.enabled) {
      stopLoop();
      if (g && size) g.clearRect(0, 0, size.w, size.h);
      if (card) card.removeAttribute("data-typing");
    } else {
      lastTime = 0;
      requestDraw();
    }
    syncCardAttrs();
    syncPanel();
  }

  function setIntensity(v) {
    state.intensity = Math.max(0.25, Math.min(1, Number(v) || 0.7));
    // 强度只影响后续生成与透明度，不需要重建实例
    if (instance && instance.onIntensity) instance.onIntensity(state.intensity);
    requestDraw();
    syncPanel();
  }

  function setTheme(theme) {
    state.theme = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", state.theme);
    if (instance && instance.onTheme) instance.onTheme(paletteOf(def), state.theme);
    else if (def && g && size) {
      // 皮肤没实现动态换色：重建一次最省事
      var keep = state.skinId;
      state.skinId = "";
      applySkin(keep);
    }
    syncCardAttrs();
    requestDraw();
    syncPanel();
  }

  function setReduceMotion(on) {
    state.reduceMotion = !!on;
    stopLoop();
    lastTime = 0;
    syncCardAttrs();
    requestDraw();
    syncPanel();
  }

  function setStat(key, text) {
    var el = document.getElementById("stat-" + key);
    if (el) el.textContent = text;
  }

  // ---------------- 面板联动（仅预览页） ----------------

  var panelHooks = null;

  function syncPanel() {
    if (panelHooks) panelHooks();
  }

  function onPanelSync(fn) {
    panelHooks = fn;
    fn();
  }

  // ---------------- 启动 ----------------

  function boot(opts) {
    opts = opts || {};
    // 支持直接传元素（生产挂载用，避免页面里有同 id 节点时取错），否则按 id 查找（预览页用）
    var c = opts.card || document.getElementById(opts.cardId || "composer-card");
    var inp = opts.input || (opts.card ? null : document.getElementById(opts.inputId || "composer-input"));
    if (!c) {
      console.warn("[agp-skills] 未找到输入卡片，动画不启动");
      return;
    }
    // 已启动过：只换卡片，不再新建画布层、不重复 bind（否则监听与观察器会泄漏）
    if (layer) { attach(c, inp); return; }
    card = c;
    input = inp;
    lastLen = inputLength();

    layer = document.createElement("div");
    layer.className = "agp-skin-layer";
    layer.setAttribute("aria-hidden", "true");
    layer.style.cssText = [
      "position:absolute",
      "inset:0",
      "pointer-events:none",
      "contain:layout",
      "z-index:2",
      "overflow:visible"
    ].join(";");

    canvas = document.createElement("canvas");
    canvas.style.cssText = "position:absolute;display:block;pointer-events:none;";
    layer.appendChild(canvas);
    card.appendChild(layer);

    g = canvas.getContext("2d");
    if (!g) return;

    measure();
    bind();
    applySkin(state.skinId || (registry[0] && registry[0].id));
  }

  window.AgpSkins = {
    register: register,
    list: list,
    boot: boot,
    // 换卡片 / 挂载检查 / 整体卸载：供生产挂载层做自愈与重复注入清理
    attach: attach,
    isAttachedTo: isAttachedTo,
    teardown: teardown,
    setEnabled: setEnabled,
    setSkin: applySkin,
    setIntensity: setIntensity,
    setTheme: setTheme,
    setReduceMotion: setReduceMotion,
    onPanelSync: onPanelSync,
    getState: function () { return Object.assign({}, state); },
    // 预览/测试用：读取最近一次测得的画布内光标位置
    getCaret: function () { return { on: caretOn, x: caretPos.x, y: caretPos.y }; },
    // 给皮肤的刷新用：尺寸变化或外部状态变化后强制重绘
    invalidate: requestDraw
  };
})();

/**
 * 皮肤一 · 初雪（精修版）
 *
 * 形态：沿输入卡片 26px 圆角顶沿自然贴合堆起柔和雪脊，三层景深雪花与微晶缓落堆积。
 * 交互：首字输入/连续打字/清空呈现差异化吹雪粉反馈；指针轻拂雪脊可划出雪凹并扬起细雪粉。
 */
(function () {
  "use strict";

  var MAX_FLAKES = 46;
  var MAX_RIDGE = 10.5;
  var CARD_RADIUS = 26;
  var SIDE_INSET = 11;

  function makeRandom(seed) {
    var s = seed | 0;
    return function () {
      s = (s + 0x6D2B79F5) | 0;
      var t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

  /** 计算卡片上沿某横向偏移处的圆角下垂量，让雪脊紧贴 26px 圆角肩部而非悬空 */
  function cornerDrop(xLocal, cardW) {
    var r = CARD_RADIUS;
    if (xLocal < r) {
      var dx = r - xLocal;
      return r - Math.sqrt(Math.max(0, r * r - dx * dx));
    }
    if (xLocal > cardW - r) {
      var dx2 = xLocal - (cardW - r);
      return r - Math.sqrt(Math.max(0, r * r - dx2 * dx2));
    }
    return 0;
  }

  AgpSkins.register({
    id: "first-snow",
    name: "初雪",
    group: "经典自然",
    hint: "圆角贴合雪脊 · 三层景深落雪 · 打字吹散",
    swatch: "linear-gradient(150deg,#f5faff,#99c5f0)",

    palettes: {
      light: {
        flake: "102,158,218",
        flakeCore: "255,255,255",
        crystal: "128,178,232",
        flakeAlpha: 0.90,
        puff: "144,186,230",
        driftTop: "rgba(255,255,255,1)",
        driftMid: "rgba(241,248,255,0.98)",
        driftBottom: "rgba(202,224,248,0.96)",
        rim: "rgba(255,255,255,0.95)",
        stroke: "rgba(115,168,224,0.28)",
        shadow: "rgba(98,142,196,0.16)"
      },
      dark: {
        flake: "226,240,255",
        flakeCore: "255,255,255",
        crystal: "212,235,255",
        flakeAlpha: 0.96,
        puff: "216,236,255",
        driftTop: "rgba(255,255,255,0.96)",
        driftMid: "rgba(226,240,255,0.93)",
        driftBottom: "rgba(168,198,232,0.88)",
        rim: "rgba(255,255,255,0.88)",
        stroke: "rgba(220,238,255,0.22)",
        shadow: "rgba(110,160,225,0.22)"
      }
    },

    init: function (api) {
      var g = api.g;
      var size = api.size;
      var palette = api.palette;
      var intensity = api.intensity;

      var rnd = makeRandom(20261204);
      var heights = new Float32Array(0);
      var base = new Float32Array(0);
      var drops = new Float32Array(0);
      var flakes = [];
      var puffs = [];

      var ridgePath = null;
      var crestPath = null;
      var ridgeDirty = true;

      var gradient = null;
      var gradientKey = "";
      var gradientY = -1;

      var sprite = null;
      var spriteKey = "";

      // —— 光标交互：输入时在正在写的字上方落雪晶；回车发送时一阵风把雪脊吹散 ——
      var MAX_CARET_FLAKES = 16;
      var caret = { on: false, x: 0, y: 0 };
      var caretFlakes = [];
      var gust = 0;
      var lastCaretEmitAt = 0;

      function spawnCaretFlake() {
        if (caretFlakes.length >= MAX_CARET_FLAKES) caretFlakes.shift();
        caretFlakes.push({
          x: caret.x + (rnd() - 0.5) * 14,
          y: caret.y - 20 - rnd() * 10,
          vx: (rnd() - 0.5) * 8,
          vy: 14 + rnd() * 10,
          sway: 0.6 + rnd() * 1.2,
          ph: rnd() * 6.283,
          r: 1.4 + rnd() * 1.3,
          rot: rnd() * 3.14,
          spin: (rnd() - 0.5) * 1.4,
          life: 0,
          max: 1.05 + rnd() * 0.5
        });
      }

      var lastLength = 0;
      var lastPuffAt = 0;
      var lastHoverPuffAt = 0;
      var hover = null;
      var windBoost = 0;
      // 扫雪交互：指针横向速度决定挖雪力度；离开后 refill 从 1 衰减，雪面回填
      var hoverSpeed = 0;
      var hoverDir = 1;
      var refill = 0;

            /** 柔光雪花离屏精灵：带微亮核心与柔和羽化边 */
      function buildSprite() {
        var key = palette.flake + "|" + palette.flakeCore;
        if (sprite && spriteKey === key) return sprite;
        var c = document.createElement("canvas");
        var s = 24;
        c.width = s;
        c.height = s;
        var cx = c.getContext("2d");
        var grad = cx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
        grad.addColorStop(0, "rgba(" + palette.flakeCore + ",1)");
        grad.addColorStop(0.32, "rgba(" + palette.flake + ",0.88)");
        grad.addColorStop(0.7, "rgba(" + palette.flake + ",0.28)");
        grad.addColorStop(1, "rgba(" + palette.flake + ",0)");
        cx.fillStyle = grad;
        cx.fillRect(0, 0, s, s);
        sprite = c;
        spriteKey = key;
        return sprite;
      }

      /** 自然起伏雪脊剖面，两端随圆角肩部平滑收薄 */
      function profile(i, n) {
        var v = 4.8
          + 2.3 * Math.sin(i * 0.038 + 0.9)
          + 1.35 * Math.sin(i * 0.115 + 3.8)
          + 0.6 * Math.sin(i * 0.27);
        var edge = Math.min(1, Math.min(i, n - 1 - i) / 30);
        edge = edge * edge * (3 - 2 * edge); // smoothstep 收边更自然
        return Math.max(0.4, v) * edge;
      }

      function spawnFlake(f, fromTop) {
        var span = Math.max(1, size.cardW - 4);
        // 三层景深：0 远景轻尘 / 1 中景柔雪 / 2 近景蓬松雪花与六角晶
        var roll = rnd();
        var depth = roll < 0.38 ? 0 : (roll < 0.76 ? 1 : 2);
        f.depth = depth;
        f.crystal = depth === 2 && rnd() < 0.62;
        f.x = size.ox + 2 + rnd() * span;
        f.y = fromTop ? -8 - rnd() * 34 : 6 + rnd() * Math.max(10, size.baseY - 12);
        f.py = f.y;
        // 越近的越慢：大雪花阻力大、飘得更从容，远景轻尘反而略快
        f.vy = (depth === 0 ? 12 : depth === 1 ? 16 : 18) + rnd() * (depth === 0 ? 8 : 9);
        f.r = depth === 0 ? (0.8 + rnd() * 0.5) : depth === 1 ? (1.15 + rnd() * 0.75) : (1.9 + rnd() * 1.2);
        f.a = (depth === 0 ? 0.28 : depth === 1 ? 0.52 : 0.7) + rnd() * 0.22;
        f.sw = 0.4 + rnd() * 0.9;
        f.ph = rnd() * Math.PI * 2;
        f.rot = rnd() * Math.PI;
        f.spin = (rnd() - 0.5) * 0.75;
        return f;
      }

      function rebuild() {
        var n = Math.max(16, Math.round(size.cardW - SIDE_INSET * 2));
        heights = new Float32Array(n);
        base = new Float32Array(n);
        drops = new Float32Array(n);
        for (var i = 0; i < n; i++) {
          var xLocal = SIDE_INSET + i;
          drops[i] = cornerDrop(xLocal, size.cardW);
          base[i] = profile(i, n);
          heights[i] = base[i];
        }
        heights[0] = 0;
        heights[n - 1] = 0;

        if (flakes.length === 0) {
          for (var k = 0; k < MAX_FLAKES; k++) {
            flakes.push(spawnFlake({}, false));
          }
        }
        ridgeDirty = true;
      }

      /** 雪粉粒子入列：统一字段，供 tick 里的物理推进与绘制使用 */
      function emitPuff(x, y, vx, vy, max) {
        puffs.push({
          x: x,
          y: y,
          vx: vx,
          vy: vy,
          life: 0,
          max: max,
          r: 0.7 + rnd() * 0.9
        });
      }

      /**
       * 吹雪：沿雪脊随机位置压出雪痕，并扬起一簇雪粉
       * @param count  触发次数（次数越多吹得越散）
       * @param decay  雪面压低比例（越小压得越深）
       * @param speed  雪粉初始上抛速度基准
       */
      function puff(count, decay, speed) {
        var n = heights.length;
        if (n < 26) return;
        var iScale = 0.62 + 0.52 * intensity;
        for (var c = 0; c < count; c++) {
          var idx = 12 + Math.floor(rnd() * (n - 24));
          for (var d = -6; d <= 6; d++) {
            var ii = idx + d;
            if (ii < 1 || ii >= n - 1) continue;
            heights[ii] -= heights[ii] * decay * Math.exp(-(d * d) / 20);
          }
          if (rnd() < 0.62) {
            emitPuff(
              size.ox + SIDE_INSET + idx,
              size.baseY + 0.8 + drops[idx] - heights[idx] * iScale - 1.5,
              (rnd() - 0.5) * 46,
              -(speed * 0.35 + rnd() * speed * 0.65),
              0.7 + rnd() * 0.7
            );
          }
        }
        ridgeDirty = true;
      }

      /** 六角雪晶：六条主臂 + 每臂两对短叉 + 中心亮点，接近真实雪花的骨架 */
      function drawCrystal(x, y, r, rot, alpha) {
        var a0 = clamp01(alpha);
        g.save();
        g.translate(x, y);
        g.rotate(rot);

        // 柔和光晕：让雪花在浅色底上也有「亮着」的感觉
        var halo = g.createRadialGradient(0, 0, 0, 0, 0, r * 1.25);
        halo.addColorStop(0, "rgba(" + palette.flakeCore + "," + (a0 * 0.55).toFixed(3) + ")");
        halo.addColorStop(0.55, "rgba(" + palette.crystal + "," + (a0 * 0.16).toFixed(3) + ")");
        halo.addColorStop(1, "rgba(" + palette.crystal + ",0)");
        g.fillStyle = halo;
        g.beginPath();
        g.arc(0, 0, r * 1.25, 0, Math.PI * 2);
        g.fill();

        g.strokeStyle = "rgba(" + palette.crystal + "," + a0.toFixed(3) + ")";
        g.lineWidth = Math.max(0.45, r * 0.11);
        g.lineCap = "round";
        for (var i = 0; i < 6; i++) {
          var a = i * Math.PI / 3;
          var cs = Math.cos(a);
          var sn = Math.sin(a);
          g.beginPath();
          g.moveTo(0, 0);
          g.lineTo(cs * r, sn * r);
          // 两对短叉：0.45r 与 0.68r 处，越靠外越短
          for (var b = 0; b < 2; b++) {
            var at = 0.42 + b * 0.24;
            var bl = (1 - at) * 0.62 * r + 0.15 * r;
            var bx = cs * r * at;
            var by = sn * r * at;
            g.moveTo(bx, by);
            g.lineTo(bx + Math.cos(a - 0.62) * bl, by + Math.sin(a - 0.62) * bl);
            g.moveTo(bx, by);
            g.lineTo(bx + Math.cos(a + 0.62) * bl, by + Math.sin(a + 0.62) * bl);
          }
          g.stroke();
        }

        // 中心一点实心亮核
        g.fillStyle = "rgba(" + palette.flakeCore + "," + (a0 * 0.9).toFixed(3) + ")";
        g.beginPath();
        g.arc(0, 0, Math.max(0.6, r * 0.14), 0, Math.PI * 2);
        g.fill();

        g.restore();
      }

      /** 雪脊：沿卡片圆角顶沿堆起的柔和积雪，含顶部高光与底沿接触阴影 */
      function drawRidge() {
        var n = heights.length;
        if (n < 16) return;
        var x0 = size.ox + SIDE_INSET;
        var y0 = size.baseY + 0.8;
        var iScale = 0.62 + 0.52 * intensity;

        if (ridgeDirty || !ridgePath) {
          var p = new Path2D();
          var c = new Path2D();
          var py0 = y0 + drops[0] - heights[0] * iScale;
          p.moveTo(x0, py0);
          c.moveTo(x0, py0);
          for (var i = 0; i < n; i++) {
            var px = x0 + i;
            var py = y0 + drops[i] - heights[i] * iScale;
            p.lineTo(px, py);
            c.lineTo(px, py);
          }
          // 底沿沿卡片顶沿收口，让积雪显出「堆在卡片上」的厚度
          for (var j = n - 1; j >= 0; j -= 3) {
            p.lineTo(x0 + j, y0 + drops[j] + 1.2);
          }
          p.lineTo(x0, y0 + drops[0] + 1.2);
          p.closePath();
          ridgePath = p;
          crestPath = c;
          ridgeDirty = false;
        }

        // 渐变按主题与几何缓存，避免每帧重建
        var key = palette.driftTop + "|" + palette.driftMid + "|" + palette.driftBottom + "|" + Math.round(y0) + "|" + iScale.toFixed(2);
        if (!gradient || gradientKey !== key || gradientY !== y0) {
          var grad = g.createLinearGradient(0, y0 - MAX_RIDGE * iScale, 0, y0 + 22);
          grad.addColorStop(0, palette.driftTop);
          grad.addColorStop(0.55, palette.driftMid);
          grad.addColorStop(1, palette.driftBottom);
          gradient = grad;
          gradientKey = key;
          gradientY = y0;
        }

        g.fillStyle = gradient;
        g.fill(ridgePath);

        // 顶部高光：沿雪面走一条极细亮线，让积雪有柔光的厚度感
        if (palette.rim && crestPath) {
          g.strokeStyle = palette.rim;
          g.lineWidth = 1.1;
          g.stroke(crestPath);
        }

        // 接触阴影：雪脊与卡片之间压一条极淡冷色
        if (palette.shadow) {
          g.strokeStyle = palette.shadow;
          g.lineWidth = 1;
          g.beginPath();
          g.moveTo(x0 + 2, y0 + 1.2);
          g.lineTo(x0 + n - 2, y0 + 1.2);
          g.stroke();
        }

        if (palette.stroke) {
          g.strokeStyle = palette.stroke;
          g.lineWidth = 0.75;
          g.stroke(ridgePath);
        }
      }

      var inst = {
        resize: function (s) {
          size = s;
          rebuild();
        },

        onTheme: function (p) {
          palette = p;
          gradient = null;
          sprite = null;
          spriteKey = "";
          ridgeDirty = true;
        },

        onIntensity: function (v) {
          intensity = v;
          ridgeDirty = true;
        },

        onInput: function (len, delta) {
          var now = performance.now();
          windBoost = Math.min(1, windBoost + 0.45);
          if (len === 0 && lastLength >= 2) {
            puff(22, 0.08, 76);          // 一次性清空：整段吹开
            lastPuffAt = now;
          } else if (lastLength === 0 && len > 0) {
            puff(10, 0.48, 60);          // 首字落笔：初阵轻拂
            lastPuffAt = now;
          } else if (len > 0 && now - lastPuffAt > 85) {
            puff(4, 0.76, 46);           // 连续输入：细腻雪粉节流
            lastPuffAt = now;
          }
          // 光标旁：新增的字上方飘下一小片雪晶；删除时扬起雪末
          if (caret.on && typeof delta === "number") {
            if (delta > 0 && now - lastCaretEmitAt > 70) {
              lastCaretEmitAt = now;
              spawnCaretFlake();
              if (rnd() < 0.4) spawnCaretFlake();
            } else if (delta < 0) {
              for (var c = 0; c < 3; c++) {
                emitPuff(
                  caret.x + (rnd() - 0.5) * 10,
                  caret.y - 8 - rnd() * 6,
                  (rnd() - 0.5) * 30,
                  -(20 + rnd() * 28),
                  0.5 + rnd() * 0.4
                );
              }
            }
          }
          lastLength = len;
        },

        onCaret: function (x, y) {
          caret.on = true;
          caret.x = x;
          caret.y = y;
        },

        onFocus: function () {
          // 聚焦时雪面轻轻一颤，像被呼出的热气扫过
          windBoost = Math.min(1, windBoost + 0.25);
        },

        onBlur: function () {
          caret.on = false;
        },

        /** 回车发送：一整条雪脊被风卷散，随后缓慢回填 */
        onSubmit: function () {
          puff(30, 0.06, 96);
          windBoost = 1.2;
          gust = 1;
          for (var i = 0; i < caretFlakes.length; i++) caretFlakes[i].vx = 70 + rnd() * 90;
        },

        onHover: function (x, y) {
          var inside = y > size.baseY - 30 && y < size.baseY + 30;
          if (inside) {
            var dx = hover ? x - hover.x : 0;
            // 速度做平滑，避免合成事件与高频采样造成尖峰
            hoverSpeed = hoverSpeed * 0.45 + Math.min(1400, Math.abs(dx) * 60) * 0.55;
            if (Math.abs(dx) > 0.6) hoverDir = dx > 0 ? 1 : -1;
            hover = { x: x, y: y };
            refill = 0;
          } else {
            if (hover) refill = 1;   // 离开雪脊区域即开始回填
            hover = null;
          }
        },

        onLeave: function () {
          if (hover) refill = 1;
          hover = null;
        },

        tick: function (dt, time) {
          var n = heights.length;
          if (n < 16) return;

          var x0 = size.ox + SIDE_INSET;
          var y0 = size.baseY + 0.8;
          var iScale = 0.62 + 0.52 * intensity;
          var speed = 0.6 + 0.65 * intensity;
          var activeCount = Math.max(12, Math.round(MAX_FLAKES * (0.36 + 0.64 * intensity)));

          windBoost = Math.max(0, windBoost - dt * 1.1);
          var breeze = Math.sin(time * 0.42) * 5.5 + windBoost * 16;

          // 1) 雪面自然回弹（仅在动态帧推进，减少动效保持静止构图）
          if (dt > 0) {
            refill = Math.max(0, refill - dt / 2.6);          // 约 2.6 秒回填到满，能看清积雪长回来
            hoverSpeed = Math.max(0, hoverSpeed - dt * 900);   // 指针停下后扫雪力度归零
            for (var i = 1; i < n - 1; i++) {
              // 回填时目标略微冒高，像新落的一层雪，再自然回落
              var target = base[i] * (1 + 0.16 * refill);
              var prev = heights[i];
              var rate = refill > 0 ? 0.55 : 0.34;
              if (prev < target) heights[i] += (target - prev) * rate * dt;
              else heights[i] -= (prev - target) * 0.025 * dt;
              if (heights[i] > MAX_RIDGE) heights[i] = MAX_RIDGE;
              if (heights[i] < 0) heights[i] = 0;
              if (Math.abs(heights[i] - prev) > 0.008) ridgeDirty = true;
            }
          }


          // 3) 指针划过雪脊：按横向速度扫开积雪，并顺着方向扬起雪粉
          if (hover !== null && dt > 0) {
            var hi = Math.round(hover.x - x0);
            var sigma = 15 + Math.min(12, hoverSpeed * 0.018);
            var reach = Math.ceil(sigma * 1.9);
            if (hi > 6 && hi < n - 6) {
              var strength = (0.55 + Math.min(2.8, hoverSpeed / 240)) * dt;
              for (var d = -reach; d <= reach; d++) {
                var id = hi + d;
                if (id < 1 || id >= n - 1) continue;
                var k = Math.exp(-(d * d) / (2 * sigma * sigma)) * strength;
                heights[id] -= heights[id] * k;
              }
              ridgeDirty = true;
              var now = performance.now();
              if (heights[hi] > 0.9 && now - lastHoverPuffAt > 55) {
                lastHoverPuffAt = now;
                var gust = Math.min(90, hoverSpeed * 0.12);
                emitPuff(
                  hover.x + (rnd() - 0.5) * 12,
                  y0 + drops[hi] - heights[hi] * iScale - 1,
                  hoverDir * gust * (0.4 + rnd()) + (rnd() - 0.5) * 24,
                  -(12 + rnd() * 26),
                  0.8 + rnd() * 0.9
                );
              }
            }
          }

          // 3) 三层景深雪花
          var img = buildSprite();
          for (var fi = 0; fi < activeCount; fi++) {
            var f = flakes[fi];
            if (dt > 0) {
              f.py = f.y;
              f.y += f.vy * dt * speed;
              f.x += (Math.sin(time * f.sw + f.ph) * (6 + f.depth * 2.5) + breeze * (0.4 + f.depth * 0.3)) * dt;
              f.rot += f.spin * dt;

              var idx = Math.round(f.x - x0);
              if (idx > 4 && idx < n - 4) {
                var surface = y0 + drops[idx] - heights[idx] * iScale;
                if (f.py < surface && f.y >= surface) {
                  var amount = 0.24 * (0.7 + f.depth * 0.45);
                  for (var dd = -5; dd <= 5; dd++) {
                    var ii = idx + dd;
                    if (ii < 1 || ii >= n - 1) continue;
                    heights[ii] = Math.min(MAX_RIDGE, heights[ii] + amount * Math.exp(-(dd * dd) / 9));
                  }
                  ridgeDirty = true;
                  spawnFlake(f, true);
                  continue;
                }
              }

              if (f.y > size.baseY + 86 || f.x < size.ox - 28 || f.x > size.ox + size.cardW + 28) {
                spawnFlake(f, true);
                continue;
              }
            }

            var topFade = clamp01(f.y / 24);
            var sideFade = 1;
            if (f.x < 14) sideFade = clamp01(f.x / 14);
            else if (f.x > size.w - 14) sideFade = clamp01((size.w - f.x) / 14);
            var alpha = f.a * (palette.flakeAlpha || 1) * topFade * sideFade * (0.65 + 0.35 * intensity);
            if (f.y > size.baseY + 6) alpha *= clamp01(1 - (f.y - size.baseY - 6) / 22);
            if (alpha <= 0.01) continue;

            if (f.crystal) {
              drawCrystal(f.x, f.y, f.r * 1.25, f.rot, alpha * 0.88);
            } else {
              var drawR = f.r * (f.depth === 2 ? 2.4 : 2.1);
              g.globalAlpha = clamp01(alpha);
              g.drawImage(img, f.x - drawR, f.y - drawR, drawR * 2, drawR * 2);
            }
          }

          // 4) 吹起的细雪粉
          if (puffs.length) {
            for (var pi = puffs.length - 1; pi >= 0; pi--) {
              var pf = puffs[pi];
              if (dt > 0) {
                pf.life += dt;
                if (pf.life > pf.max) { puffs.splice(pi, 1); continue; }
                pf.vy += 68 * dt;
                pf.vx *= 0.985;
                pf.x += pf.vx * dt;
                pf.y += pf.vy * dt;
              }
              var pa = clamp01(1 - pf.life / pf.max) * 0.72;
              var pr = pf.r * 2.1;
              g.globalAlpha = pa;
              g.drawImage(img, pf.x - pr, pf.y - pr, pr * 2, pr * 2);
            }
          }

          // 4.5) 光标旁落下的雪晶：贴着正在输入的文字，低透明度、落到行底即淡出
          for (var ci = caretFlakes.length - 1; ci >= 0; ci--) {
            var cf = caretFlakes[ci];
            if (dt > 0) {
              cf.life += dt;
              if (cf.life > cf.max) { caretFlakes.splice(ci, 1); continue; }
              cf.y += cf.vy * dt;
              cf.x += (Math.sin(time * cf.sway + cf.ph) * 4 + cf.vx * 0.6) * dt;
              cf.rot += cf.spin * dt;
            }
            drawCrystal(cf.x, cf.y, cf.r, cf.rot, clamp01(1 - cf.life / cf.max) * 0.34);
          }

          g.globalAlpha = 1;
          drawRidge();

          // 4.6) 发送后的阵风：雪脊上方掠过几道极淡的风线
          if (dt > 0) gust = Math.max(0, gust - dt * 1.8);
          if (gust > 0.01 && size.cardW > 40) {
            g.save();
            g.strokeStyle = "rgba(" + palette.puff + "," + (0.30 * gust).toFixed(3) + ")";
            g.lineWidth = 1;
            g.lineCap = "round";
            var spanW = Math.max(60, size.cardW - 90);
            for (var gi = 0; gi < 5; gi++) {
              var gy = y0 - 4 - gi * 2.6 - Math.sin(time * 6 + gi) * 2;
              var gxx = x0 + 30 + gi * 47 + ((time * (160 + gi * 20)) % spanW);
              var gw = 26 + gust * 18;
              g.beginPath();
              g.moveTo(gxx, gy);
              g.quadraticCurveTo(gxx + gw / 2, gy - 3.5 * gust, gxx + gw, gy - 1);
              g.stroke();
            }
            g.restore();
          }
        },

        count: function () {
          return Math.max(12, Math.round(MAX_FLAKES * (0.36 + 0.64 * intensity))) + puffs.length + caretFlakes.length;
        },

        destroy: function () {
          flakes = [];
          puffs = [];
          caretFlakes = [];
          heights = new Float32Array(0);
          drops = new Float32Array(0);
          ridgePath = null;
          crestPath = null;
          gradient = null;
          sprite = null;
        }
      };

      rebuild();
      return inst;
    }
  });
})();

/**
 * 皮肤三 · 萤火（精修版）
 *
 * 形态：卡片四周浮游的夏夜萤火虫，针尖高亮生物芯 + 柔光外晕 + 极淡游走残影，彻底避免画布边裁切。
 * 交互：指针靠近时轻盈惊避并短暂闪亮；打字时向卡片外缘微聚并泛起同步呼吸微光。
 */
(function () {
  "use strict";

  var MAX_COUNT = 13;
  var RING_MIN = 3;

  function makeRandom(seed) {
    var s = seed | 0;
    return function () {
      s = (s + 0x6D2B79F5) | 0;
      var t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

  AgpSkins.register({
    id: "firefly",
    name: "萤火",
    group: "经典自然",
    hint: "四周流萤尾迹 · 有机明灭 · 指针轻避",
    swatch: "linear-gradient(150deg,#e7fab8,#52c49b)",

    palettes: {
      // 浅色采用清透翡翠绿晕 + 暖青金亮芯，在浅底上精致清晰不发灰
      light: {
        core: "242,250,180",
        mid: "62,174,132",
        halo: "78,188,148",
        warmCore: "255,244,196",
        warmHalo: "212,174,76",
        trail: "72,176,138",
        alpha: 0.88
      },
      // 深色呈现夏夜生物荧光：青金亮点 + 翡翠微雾
      dark: {
        core: "246,255,204",
        mid: "136,242,192",
        halo: "82,208,162",
        warmCore: "255,246,204",
        warmHalo: "242,202,110",
        trail: "126,232,186",
        alpha: 1
      }
    },

    init: function (api) {
      var g = api.g;
      var size = api.size;
      var palette = api.palette;
      var intensity = api.intensity;

      var rnd = makeRandom(11272026);
      var flies = [];
      var hover = null;
      var gather = 0;
      // —— 光标交互：输入时流萤向正在写的字聚拢，并在字旁亮起新的光点；发送时全体上扬 ——
      var caret = { on: false, x: 0, y: 0 };
      var sparks = [];
      var pull = 0;
      var submitBurst = 0;

      var sprites = null;
      var spriteKey = "";

      function makeSprite(core, mid, halo) {
        var c = document.createElement("canvas");
        var s = 80;
        c.width = s;
        c.height = s;
        var dc = c.getContext("2d");
        var grad = dc.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
        grad.addColorStop(0, "rgba(" + core + ",1)");
        grad.addColorStop(0.11, "rgba(" + core + ",0.94)");
        grad.addColorStop(0.24, "rgba(" + mid + ",0.58)");
        grad.addColorStop(0.56, "rgba(" + halo + ",0.16)");
        grad.addColorStop(1, "rgba(" + halo + ",0)");
        dc.fillStyle = grad;
        dc.fillRect(0, 0, s, s);
        return c;
      }

      function buildSprites() {
        var key = palette.core + "|" + palette.mid + "|" + palette.warmHalo;
        if (sprites && spriteKey === key) return sprites;
        sprites = [
          makeSprite(palette.core, palette.mid, palette.halo),
          makeSprite(palette.warmCore, palette.warmHalo, palette.halo)
        ];
        spriteKey = key;
        return sprites;
      }

      /** 到卡片矩形的有符号距离：内部为负，外部为正 */
      function edgeDistance(x, y) {
        var l = size.ox, t = size.baseY;
        var r = l + size.cardW, b = t + size.cardH;
        var dx = Math.max(l - x, 0, x - r);
        var dy = Math.max(t - y, 0, y - b);
        if (dx === 0 && dy === 0) {
          return -Math.min(x - l, r - x, y - t, b - y);
        }
        return Math.sqrt(dx * dx + dy * dy);
      }

      function clampToCanvas(f) {
        var margin = Math.min(20, Math.max(12, f.r + 3));
        if (f.x < margin) { f.x = margin; f.vx = Math.abs(f.vx) * 0.6; }
        else if (f.x > size.w - margin) { f.x = size.w - margin; f.vx = -Math.abs(f.vx) * 0.6; }
        if (f.y < margin) { f.y = margin; f.vy = Math.abs(f.vy) * 0.6; }
        else if (f.y > size.h - margin) { f.y = size.h - margin; f.vy = -Math.abs(f.vy) * 0.6; }
      }

      function spawn(f, idx) {
        // 偏向留白充裕的上下边，左右侧严格落在 PAD_X 安全带内，彻底消除边缘裁切
        var roll = rnd();
        var l = size.ox, t = size.baseY, r = l + size.cardW, b = t + size.cardH;
        if (roll < 0.42) {
          f.x = l + 16 + rnd() * Math.max(10, size.cardW - 32);
          f.y = t - (14 + rnd() * 52);
        } else if (roll < 0.72) {
          f.x = l + 16 + rnd() * Math.max(10, size.cardW - 32);
          f.y = b + (12 + rnd() * 32);
        } else if (roll < 0.86) {
          f.x = l - (10 + rnd() * 8);
          f.y = t + 8 + rnd() * Math.max(10, size.cardH - 16);
        } else {
          f.x = r + (10 + rnd() * 8);
          f.y = t + 8 + rnd() * Math.max(10, size.cardH - 16);
        }

        f.vx = (rnd() - 0.5) * 10;
        f.vy = (rnd() - 0.5) * 8;
        f.r = 9 + rnd() * 7;
        f.ph = rnd() * Math.PI * 2;
        f.period = 3.2 + rnd() * 3.8;
        f.kind = (idx % 4 === 0) ? 1 : 0; // 点缀少量暖金流萤增加层次
        f.startle = 0;
        f.alpha = 0.7;
        f.trail = [];
        clampToCanvas(f);
        return f;
      }

      function seed() {
        flies = [];
        for (var i = 0; i < MAX_COUNT; i++) {
          flies.push(spawn({}, i));
        }
      }

      var inst = {
        resize: function (s) {
          var changed = !size || s.cardW !== size.cardW || s.cardH !== size.cardH;
          size = s;
          if (changed) seed();
        },

        onTheme: function (p) {
          palette = p;
          sprites = null;
          spriteKey = "";
        },

        onIntensity: function (v) { intensity = v; },

        onInput: function (len, delta) {
          if (len > 0) gather = Math.min(1, gather + 0.48);
          // 光标旁：每敲一个字亮起 1~2 点新萤光，同时让周围流萤向字聚拢片刻
          if (caret.on && typeof delta === "number" && delta > 0) {
            var n = 1 + (rnd() < 0.35 ? 1 : 0);
            for (var i = 0; i < n; i++) {
              sparks.push({
                x: caret.x + (rnd() - 0.5) * 18,
                y: caret.y - 4 - rnd() * 14,
                vx: (rnd() - 0.5) * 22,
                vy: -8 - rnd() * 16,
                r: 2.2 + rnd() * 2.4,
                life: 0,
                max: 0.9 + rnd() * 0.7,
                ph: rnd() * 6.283
              });
            }
            if (sparks.length > 40) sparks.splice(0, sparks.length - 40);
            pull = Math.min(1, pull + 0.35);
          }
        },

        onCaret: function (x, y) {
          caret.on = true;
          caret.x = x;
          caret.y = y;
        },

        onBlur: function () {
          caret.on = false;
        },

        /** 回车发送：流萤像被一并放飞，成片上扬 */
        onSubmit: function () {
          submitBurst = 1;
          pull = 0;
          for (var i = 0; i < flies.length; i++) {
            flies[i].vy = -(30 + rnd() * 45);
            flies[i].startle = 1;
          }
        },

        onHover: function (x, y) { hover = { x: x, y: y }; },
        onLeave: function () { hover = null; },

        tick: function (dt, time) {
          if (!size.cardW) return;
          if (dt > 0) {
            gather = Math.max(0, gather - dt * 0.85);
            pull = Math.max(0, pull - dt * 2.2);
            submitBurst = Math.max(0, submitBurst - dt * 0.9);
          }

          var imgs = buildSprites();
          var cx = size.ox + size.cardW / 2;
          var cy = size.baseY + size.cardH / 2;
          var activeCount = Math.max(6, Math.round(MAX_COUNT * (0.45 + 0.55 * intensity)));

          for (var i = 0; i < activeCount; i++) {
            var f = flies[i];

            if (dt > 0) {
              f.startle = Math.max(0, f.startle - dt * 1.4);

              // 双频有机蜿蜒游走
              f.vx += (Math.sin(time * 0.43 + f.ph) * 5.2 + Math.cos(time * 0.91 + f.ph * 2.1) * 2.2) * dt;
              f.vy += (Math.cos(time * 0.35 + f.ph * 1.6) * 4.8 + Math.sin(time * 0.77 + f.ph) * 2.0) * dt;

              // 指针靠近：轻避并短暂提亮
              if (hover) {
                var dx = f.x - hover.x;
                var dy = f.y - hover.y;
                var dist2 = dx * dx + dy * dy;
                if (dist2 < 74 * 74 && dist2 > 1) {
                  var dist = Math.sqrt(dist2);
                  var ratio = 1 - dist / 74;
                  var push = ratio * 66 * dt;
                  f.vx += (dx / dist) * push;
                  f.vy += (dy / dist) * push;
                  f.startle = Math.min(1, f.startle + ratio * 2.6 * dt);
                }
              }

              // 打字时温柔向卡片外沿聚拢（保持在卡片边缘外侧）
              if (gather > 0.01) {
                var dNow = edgeDistance(f.x, f.y);
                if (dNow > 16) {
                  f.vx += (cx - f.x) * 0.032 * gather * dt;
                  f.vy += (cy - f.y) * 0.032 * gather * dt;
                }
              }

              // 光标聚拢：最近写的字像一小团光，把附近的流萤轻轻吸过来
              if (pull > 0.01 && caret.on) {
                var cdx = caret.x - f.x;
                var cdy = caret.y - 26 - f.y;
                var cd2 = cdx * cdx + cdy * cdy;
                if (cd2 < 190 * 190) {
                  var cd = Math.sqrt(cd2) || 1;
                  f.vx += (cdx / cd) * 11 * pull * dt;
                  f.vy += (cdy / cd) * 11 * pull * dt;
                }
              }

              f.vx *= 0.982;
              f.vy *= 0.982;
              var sp = Math.sqrt(f.vx * f.vx + f.vy * f.vy);
              var maxSp = 17 + 12 * intensity + f.startle * 18;
              if (sp > maxSp) { f.vx = (f.vx / sp) * maxSp; f.vy = (f.vy / sp) * maxSp; }

              f.x += f.vx * dt;
              f.y += f.vy * dt;

              // 环带软约束 + 画布边界绝对防裁切
              var d = edgeDistance(f.x, f.y);
              var ringMax = (f.y < size.baseY) ? 74 : (f.y > size.baseY + size.cardH ? 42 : 18);
              if (d > ringMax) {
                var pull = (d - ringMax) * 1.1 * dt;
                f.x += (cx - f.x) * pull * 0.025;
                f.y += (cy - f.y) * pull * 0.025;
                f.vx *= 0.96;
                f.vy *= 0.96;
              } else if (d < -RING_MIN) {
                var pushOut = (-RING_MIN - d) * 2.8 * dt;
                var ox = f.x - cx;
                var oy = f.y - cy;
                var olen = Math.sqrt(ox * ox + oy * oy) || 1;
                f.x += (ox / olen) * pushOut;
                f.y += (oy / olen) * pushOut;
              }
              clampToCanvas(f);

              // 记录极轻游走拖尾
              f.trail.push({ x: f.x, y: f.y });
              if (f.trail.length > 7) f.trail.shift();
            }

            // 有机非对称生物闪光节律：柔和闪烁 + 静谧微亮
            var wave = 0.5 + 0.5 * Math.sin((time / f.period) * Math.PI * 2 + f.ph);
            var pulse = Math.pow(wave, 2.2);
            var boostGlow = Math.min(1, pulse + gather * 0.35 + f.startle * 0.55);
            var targetAlpha = (0.28 + 0.72 * boostGlow) * palette.alpha * (0.55 + 0.45 * intensity);
            f.alpha = dt > 0 ? (f.alpha + (targetAlpha - f.alpha) * Math.min(1, dt * 3.4)) : targetAlpha;

            if (f.alpha <= 0.015) continue;

            // 绘制纤细流萤尾迹
            if (f.trail.length >= 2) {
              g.save();
              g.lineCap = "round";
              for (var ti = 1; ti < f.trail.length; ti++) {
                var frac = ti / f.trail.length;
                g.strokeStyle = "rgba(" + palette.trail + "," + (f.alpha * frac * 0.24).toFixed(3) + ")";
                g.lineWidth = 0.8 + frac * 1.4;
                g.beginPath();
                g.moveTo(f.trail[ti - 1].x, f.trail[ti - 1].y);
                g.lineTo(f.trail[ti].x, f.trail[ti].y);
                g.stroke();
              }
              g.restore();
            }

            var px = f.r * (0.82 + 0.38 * boostGlow);
            g.globalAlpha = clamp01(f.alpha);
            g.drawImage(imgs[f.kind], f.x - px, f.y - px, px * 2, px * 2);
          }

          // 光标旁新亮起的萤光：小而轻，贴着文字附近上浮
          for (var si = sparks.length - 1; si >= 0; si--) {
            var sp = sparks[si];
            if (dt > 0) {
              sp.life += dt;
              if (sp.life > sp.max) { sparks.splice(si, 1); continue; }
              sp.x += sp.vx * dt;
              sp.y += sp.vy * dt;
              sp.vx *= 0.97;
              sp.vy -= 6 * dt;
            }
            var sa = clamp01(1 - sp.life / sp.max) * 0.55 * (0.6 + 0.4 * intensity);
            var sr = sp.r * (1 + 0.3 * Math.sin(time * 5 + sp.ph));
            g.globalAlpha = sa;
            g.drawImage(imgs[0], sp.x - sr * 2.4, sp.y - sr * 2.4, sr * 4.8, sr * 4.8);
          }

          g.globalAlpha = 1;
        },

        count: function () {
          return Math.max(6, Math.round(MAX_COUNT * (0.45 + 0.55 * intensity))) + sparks.length;
        },

        destroy: function () {
          flies = [];
          sparks = [];
          sprites = null;
        }
      };

      seed();
      return inst;
    }
  });
})();

/**
 * 皮肤五 · 极光呼吸（精修版）
 *
 * 形态：零粒子双层反向缓移北欧极光光幕，带非均匀明暗节点营造流动丝带感，告别普通彩虹边框。
 * 交互：指针靠近卡片边沿时柔光斑顺沿磁吸跟随；打字触发温润流光脉冲与轻度加速。
 */
(function () {
  "use strict";

  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

  AgpSkins.register({
    id: "aurora",
    name: "极光呼吸",
    group: "经典自然",
    hint: "双层北欧光幕 · 零粒子 · 指针顺沿追光",
    swatch: "conic-gradient(from 195deg,#38d9c0,#5e9bff,#a78bfa,#38d9c0)",

    palettes: {
      // 北欧冰青 / 极光翠 / 冰川蓝 / 暮紫，在浅色白卡外缘清透有层次
      light: {
        curtainA: ["32,196,174", "74,148,242", "156,126,238", "68,208,194"],
        curtainB: ["112,232,216", "146,164,252", "218,154,234"],
        spot: "92,218,206",
        alpha: 0.88
      },
      // 深色夜空极光：高通透翡翠青与暮紫星幕
      dark: {
        curtainA: ["64,236,198", "92,168,255", "182,132,255", "56,214,220"],
        curtainB: ["142,252,226", "134,186,255", "226,156,255"],
        spot: "152,252,232",
        alpha: 0.86
      }
    },

    init: function (api) {
      var g = api.g;
      var size = api.size;
      var palette = api.palette;
      var intensity = api.intensity;

      var lit = 0;
      var lastLen = 0;
      var phase = 0;
      var hover = null;
      var spot = { x: 0, y: 0, alpha: 0 };
      // —— 光标交互：输入时在正在写的字上方升起一道短极光；发送时整道极光沉入卡片 ——
      var caret = { on: false, x: 0, y: 0 };
      var caretPulse = 0;
      var drop = 0;

      function roundRectPath(x, y, w, h, r) {
        var p = new Path2D();
        if (typeof p.roundRect === "function") {
          p.roundRect(x, y, w, h, r);
          return p;
        }
        var rr = Math.min(r, w / 2, h / 2);
        p.moveTo(x + rr, y);
        p.lineTo(x + w - rr, y);
        p.quadraticCurveTo(x + w, y, x + w, y + rr);
        p.lineTo(x + w, y + h - rr);
        p.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
        p.lineTo(x + rr, y + h);
        p.quadraticCurveTo(x, y + h, x, y + h - rr);
        p.lineTo(x, y + rr);
        p.quadraticCurveTo(x, y, x + rr, y);
        p.closePath();
        return p;
      }

      var ringPath = null;
      var outerPath = null;
      var ringKey = "";

      function ensurePaths() {
        var key = size.ox + ":" + size.baseY + ":" + size.cardW + ":" + size.cardH;
        if (!ringPath || ringKey !== key) {
          ringPath = roundRectPath(size.ox - 0.8, size.baseY - 0.8, size.cardW + 1.6, size.cardH + 1.6, 26.8);
          outerPath = roundRectPath(size.ox - 3.2, size.baseY - 3.2, size.cardW + 6.4, size.cardH + 6.4, 29.2);
          ringKey = key;
        }
      }

      /** 把指针位置投影到卡片边沿附近，驱动柔和顺沿高光 */
      function nearestEdgePoint(x, y) {
        var l = size.ox, t = size.baseY;
        var r = l + size.cardW, b = t + size.cardH;
        var cx = Math.max(l, Math.min(r, x));
        var cy = Math.max(t, Math.min(b, y));
        if (x > l && x < r && y > t && y < b) {
          var dl = x - l, dr = r - x, dt2 = y - t, db = b - y;
          var m = Math.min(dl, dr, dt2, db);
          if (m === dt2) cy = t;
          else if (m === db) cy = b;
          else if (m === dl) cx = l;
          else cx = r;
        }
        return { x: cx, y: cy };
      }

      var inst = {
        resize: function (s) {
          size = s;
          ringPath = null;
          outerPath = null;
        },

        onTheme: function (p) { palette = p; },
        onIntensity: function (v) { intensity = v; },

        onInput: function (len, delta) {
          if (len > lastLen) lit = Math.min(1, lit + 0.42);
          else if (len === 0 && lastLen > 0) lit = Math.min(1, lit + 0.3);
          // 新增字符：光标上方升起一道随输入起伏的短极光
          if (caret.on && typeof delta === "number" && delta > 0) {
            caretPulse = Math.min(1, caretPulse + 0.5);
          }
          lastLen = len;
        },

        onCaret: function (x, y) {
          caret.on = true;
          caret.x = x;
          caret.y = y;
        },

        onBlur: function () {
          caret.on = false;
        },

        /** 回车发送：一道极光光帘自上而下沉入卡片，随后淡出 */
        onSubmit: function () {
          lit = 1;
          drop = 1;
          caretPulse = 1;
        },

        onHover: function (x, y) { hover = { x: x, y: y }; },
        onLeave: function () { hover = null; },

        tick: function (dt, time) {
          if (!size.cardW) return;
          ensurePaths();

          if (dt > 0) {
            lit = Math.max(0, lit - dt * 1.05);
            caretPulse = Math.max(0, caretPulse - dt * 1.6);
            drop = Math.max(0, drop - dt * 1.1);
            phase += dt * (0.24 + lit * 0.55);
          }

          var cx = size.ox + size.cardW / 2;
          var cy = size.baseY + size.cardH / 2;
          var angleA = (dt > 0 ? phase : time * 0.24) + 0.6;
          var angleB = -(dt > 0 ? phase * 0.62 : time * 0.15) + 2.4;

          var breath = 0.5 + 0.5 * Math.sin(time * 0.52);
          var base = palette.alpha * (0.58 + 0.26 * breath) * (0.55 + 0.45 * intensity) * (1 + 0.52 * lit);

          // 第一层主光幕：带明暗透空节点，形成飘逸的极光丝带
          var a = palette.curtainA;
          var conicA = g.createConicGradient(angleA, cx, cy);
          conicA.addColorStop(0.00, "rgba(" + a[0] + ",0.95)");
          conicA.addColorStop(0.18, "rgba(" + a[1] + ",0.78)");
          conicA.addColorStop(0.36, "rgba(" + a[2] + ",0.18)");
          conicA.addColorStop(0.54, "rgba(" + a[3] + ",0.92)");
          conicA.addColorStop(0.74, "rgba(" + a[2] + ",0.72)");
          conicA.addColorStop(0.88, "rgba(" + a[1] + ",0.20)");
          conicA.addColorStop(1.00, "rgba(" + a[0] + ",0.95)");

          g.lineJoin = "round";
          g.strokeStyle = conicA;
          // 外层极柔光晕
          g.globalAlpha = clamp01(base * 0.17);
          g.lineWidth = 9.5;
          g.stroke(outerPath);
          // 中层流光带
          g.globalAlpha = clamp01(base * 0.42);
          g.lineWidth = 3.2;
          g.stroke(ringPath);
          // 内核锐利流光线
          g.globalAlpha = clamp01(base * 0.96);
          g.lineWidth = 1.35;
          g.stroke(ringPath);

          // 第二层反向漂移谐波丝带：叠出极光深浅交错的呼吸感
          var b = palette.curtainB;
          var conicB = g.createConicGradient(angleB, cx, cy);
          conicB.addColorStop(0.00, "rgba(" + b[0] + ",0.85)");
          conicB.addColorStop(0.22, "rgba(" + b[1] + ",0)");
          conicB.addColorStop(0.48, "rgba(" + b[2] + ",0.78)");
          conicB.addColorStop(0.72, "rgba(" + b[0] + ",0)");
          conicB.addColorStop(1.00, "rgba(" + b[0] + ",0.85)");

          g.strokeStyle = conicB;
          g.globalAlpha = clamp01(base * (0.34 + 0.25 * lit));
          g.lineWidth = 4.8;
          g.stroke(ringPath);

          // 指针磁吸顺沿追光：仅作用于边框上，绝不侵占卡片内部正文
          if (hover) {
            var ep = nearestEdgePoint(hover.x, hover.y);
            if (spot.alpha < 0.02) { spot.x = ep.x; spot.y = ep.y; }
            else if (dt > 0) {
              var lerp = Math.min(1, dt * 10);
              spot.x += (ep.x - spot.x) * lerp;
              spot.y += (ep.y - spot.y) * lerp;
            }
            if (dt > 0) spot.alpha = Math.min(1, spot.alpha + dt * 4.5);
          } else if (dt > 0) {
            spot.alpha = Math.max(0, spot.alpha - dt * 3.0);
          }

          if (spot.alpha > 0.02) {
            var spotR = 115;
            var sGrad = g.createRadialGradient(spot.x, spot.y, 0, spot.x, spot.y, spotR);
            sGrad.addColorStop(0, "rgba(" + palette.spot + ",0.95)");
            sGrad.addColorStop(0.45, "rgba(" + palette.spot + ",0.35)");
            sGrad.addColorStop(1, "rgba(" + palette.spot + ",0)");
            g.strokeStyle = sGrad;
            g.globalAlpha = clamp01(spot.alpha * (0.55 + 0.35 * intensity));
            g.lineWidth = 2.6;
            g.stroke(ringPath);
          }

          // 光标上方的一小段极光：随输入节律起伏，紧贴文字但不遮字
          if (caret.on && caretPulse > 0.02) {
            var amp = 3.5 + caretPulse * 5.5;
            var len = 44 + caretPulse * 72;
            var yBase = caret.y - 20;
            var sx0 = caret.x - len / 2;
            var cg = g.createLinearGradient(sx0, yBase, sx0 + len, yBase);
            cg.addColorStop(0, "rgba(" + palette.curtainA[0] + ",0)");
            cg.addColorStop(0.5, "rgba(" + palette.curtainB[1] + "," + (0.40 * caretPulse).toFixed(3) + ")");
            cg.addColorStop(1, "rgba(" + palette.curtainA[3] + ",0)");
            g.save();
            g.strokeStyle = cg;
            g.lineWidth = 1.6;
            g.lineCap = "round";
            g.beginPath();
            for (var sx = 0; sx <= len; sx += 2) {
              var yy = yBase - Math.sin(sx * 0.11 - time * 3.2) * amp * (0.5 + 0.5 * Math.sin(sx * 0.05 + time));
              if (sx === 0) g.moveTo(sx0 + sx, yy);
              else g.lineTo(sx0 + sx, yy);
            }
            g.stroke();
            g.restore();
          }

          // 发送下沉光帘：一道极淡的极光辉光从上往下扫过输入框
          if (drop > 0.01) {
            var dy = size.baseY + size.cardH * (1 - drop);
            var dg = g.createLinearGradient(0, dy - 26, 0, dy + 26);
            dg.addColorStop(0, "rgba(" + palette.curtainA[0] + ",0)");
            dg.addColorStop(0.5, "rgba(" + palette.curtainB[0] + "," + (0.14 * drop).toFixed(3) + ")");
            dg.addColorStop(1, "rgba(" + palette.curtainA[0] + ",0)");
            g.fillStyle = dg;
            g.fillRect(size.ox + 10, dy - 26, Math.max(1, size.cardW - 20), 52);
          }

          g.globalAlpha = 1;
        },

        count: function () { return caretPulse > 0.05 || drop > 0.05 ? 1 : 0; },

        destroy: function () {
          ringPath = null;
          outerPath = null;
        }
      };

      return inst;
    }
  });
})();

/**
 * 新增皮肤 · 微雨涟漪（烟雨江南 + 真实雨落散落飞溅）
 *
 * 形态：卡片上方铺展两层极淡青黛远山剪影、微隐江南飞檐、轻摇细柔垂柳丝与流动白雾烟岚；
 *       双层斜雨落至卡片微润顶沿时炸开微型水花皇冠、向两侧抛射二次微弹的散落水珠、瞬散微雾与同心水波。
 * 交互：打字触发「骤雨打檐」连续飞溅并拂动柳丝；指针如隐形油纸伞局部挡雨滚落水珠并轻拨柳叶。
 */
(function () {
  "use strict";

  var MAX_DROPS = 52;
  var MAX_RIPPLES = 28;
  var MAX_SPLASHES = 72;
  var MAX_PUFFS = 24;
  var CARD_RADIUS = 26;

  function makeRandom(seed) {
    var s = seed | 0;
    return function () {
      s = (s + 0x6D2B79F5) | 0;
      var t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

  function cornerDrop(xLocal, cardW) {
    var r = CARD_RADIUS;
    if (xLocal < r) {
      var dx = r - xLocal;
      return r - Math.sqrt(Math.max(0, r * r - dx * dx));
    }
    if (xLocal > cardW - r) {
      var dx2 = xLocal - (cardW - r);
      return r - Math.sqrt(Math.max(0, r * r - dx2 * dx2));
    }
    return 0;
  }

  AgpSkins.register({
    id: "rain-ripple",
    name: "微雨涟漪",
    group: "中式意境",
    hint: "烟雨江南远山柳丝 · 雨落飞溅散落 · 听雨写字",
    swatch: "linear-gradient(150deg,#dcebe8 0%,#6f9ab0 55%,#4f796e 100%)",

    palettes: {
      // 浅色：宣纸烟雨江南（青黛远山 + 墨绿垂柳 + 银青细雨 + 清透水花）
      light: {
        hillFar: "118,146,162",
        hillNear: "82,114,132",
        eave: "72,98,116",
        mist: "238,244,246",
        mistTint: "162,188,200",
        willowStem: "74,116,96",
        willowLeaf: "84,134,108",
        drop: "74,122,154",
        dropTip: "48,96,132",
        ripple: "76,128,162",
        splash: "66,120,158",
        spray: "136,176,200",
        sheen: "96,148,184",
        alpha: 0.90
      },
      // 深色：江南雨夜微光（黛蓝远山 + 夜青柳丝 + 月银雨丝 + 亮青水花）
      dark: {
        hillFar: "76,108,136",
        hillNear: "54,84,112",
        eave: "94,132,162",
        mist: "152,188,214",
        mistTint: "118,158,188",
        willowStem: "96,158,136",
        willowLeaf: "112,182,156",
        drop: "154,204,234",
        dropTip: "224,246,255",
        ripple: "164,218,248",
        splash: "212,240,255",
        spray: "162,212,242",
        sheen: "146,204,238",
        alpha: 0.94
      }
    },

    init: function (api) {
      var g = api.g;
      var size = api.size;
      var palette = api.palette;
      var intensity = api.intensity;

      var rnd = makeRandom(8092026);
      var drops = [];
      var ripples = [];
      var splashes = [];
      var puffs = [];
      var mists = [];
      var hover = null;
      var windBoost = 0;
      var lastHoverRipple = 0;
      // —— 光标交互：字旁落雨、触行成涟漪；发送时在输入框底沿激起积水波纹 ——
      var caret = { on: false, x: 0, y: 0 };
      var caretDrops = [];
      var lastCaretDropAt = 0;

      var mistSprite = null;
      var mistKey = "";

      function buildMistSprite() {
        var key = palette.mist + "|" + palette.mistTint;
        if (mistSprite && mistKey === key) return mistSprite;
        var c = document.createElement("canvas");
        var cw = 128, ch = 48;
        c.width = cw;
        c.height = ch;
        var dc = c.getContext("2d");
        var grad = dc.createRadialGradient(cw / 2, ch / 2, 4, cw / 2, ch / 2, cw / 2);
        grad.addColorStop(0, "rgba(" + palette.mistTint + ",0.22)");
        grad.addColorStop(0.5, "rgba(" + palette.mist + ",0.12)");
        grad.addColorStop(1, "rgba(" + palette.mist + ",0)");
        dc.fillStyle = grad;
        dc.fillRect(0, 0, cw, ch);
        mistSprite = c;
        mistKey = key;
        return mistSprite;
      }

      function spawnDrop(d, initial) {
        var span = Math.max(20, size.cardW + 64);
        var far = rnd() < 0.44;
        d.far = far;
        d.x = size.ox - 10 + rnd() * span;
        d.y = initial ? (4 + rnd() * Math.max(16, size.baseY - 4)) : (-16 - rnd() * 64);
        d.len = far ? (7 + rnd() * 7) : (12 + rnd() * 14);
        d.vy = far ? (115 + rnd() * 65) : (190 + rnd() * 115);
        d.w = far ? (0.55 + rnd() * 0.3) : (0.85 + rnd() * 0.55);
        d.a = far ? (0.20 + rnd() * 0.24) : (0.42 + rnd() * 0.44);
        return d;
      }

      /** 雨滴落地炸开：水花皇冠 + 向两侧抛射并二次弹跳的散落水珠 + 瞬散微雾 + 双圈涟漪 */
      function impact(x, y, strong, initial) {
        if (ripples.length >= MAX_RIPPLES) ripples.shift();
        ripples.push({
          x: x,
          y: y,
          maxR: strong ? (19 + rnd() * 10) : (12 + rnd() * 10),
          life: initial ? (0.18 + rnd() * 0.35) : 0,
          max: strong ? 0.88 : (0.62 + rnd() * 0.30),
          strong: !!strong
        });

        // 瞬散水雾（落地碎裂成微雾的湿润感）
        if (puffs.length < MAX_PUFFS) {
          puffs.push({
            x: x,
            y: y - 1,
            r: strong ? 13 : (7 + rnd() * 5),
            life: initial ? 0.08 : 0,
            max: strong ? 0.34 : 0.26
          });
        }

        // 向两侧散落飞溅的小水珠（支持触地二次微弹）
        var beadCount = strong ? 5 : (2 + Math.floor(rnd() * 3));
        for (var k = 0; k < beadCount; k++) {
          if (splashes.length >= MAX_SPLASHES) splashes.shift();
          var dir = (k % 2 === 0 ? 1 : -1) * (0.45 + rnd() * 0.85);
          var speedX = dir * (strong ? 44 : 28);
          var speedY = -(strong ? (34 + rnd() * 32) : (18 + rnd() * 28));
          var beadLife = initial ? (0.06 + rnd() * 0.14) : 0;
          splashes.push({
            x: x + (initial ? speedX * beadLife : (rnd() - 0.5) * 3),
            y: y - 1 + (initial ? (speedY * beadLife + 0.5 * 210 * beadLife * beadLife) : 0),
            vx: speedX,
            vy: speedY + (initial ? 210 * beadLife : 0),
            groundY: y,
            bounces: 0,
            life: beadLife,
            max: 0.48 + rnd() * 0.28,
            r: (strong ? 1.05 : 0.78) + rnd() * 0.72
          });
        }
      }

      function seed() {
        drops = [];
        ripples = [];
        splashes = [];
        puffs = [];
        mists = [];
        for (var i = 0; i < MAX_DROPS; i++) drops.push(spawnDrop({}, true));
        for (var m = 0; m < 6; m++) {
          mists.push({
            x: size.ox + (size.cardW / 5) * m + (rnd() - 0.5) * 40,
            y: size.baseY - 10 - rnd() * 34,
            vx: 4 + rnd() * 6,
            w: 110 + rnd() * 90,
            h: 26 + rnd() * 18,
            ph: rnd() * Math.PI * 2
          });
        }
        // 预置 5 处错落水花与涟漪，保证减少动效静止帧也能呈现烟雨散落感
        for (var j = 0; j < 5; j++) {
          var xl = 42 + ((size.cardW - 84) / 4) * j + (rnd() - 0.5) * 24;
          xl = Math.max(24, Math.min(size.cardW - 24, xl));
          impact(size.ox + xl, size.baseY + cornerDrop(xl, size.cardW), j % 2 === 1, true);
        }
      }

      /** 绘制江南青黛远山与微隐黛瓦飞檐剪影 */
      function drawJiangnanHills(baseVis) {
        var l = size.ox + 16;
        var w = Math.max(80, size.cardW - 32);
        var by = size.baseY;

        g.save();
        // 远山层（柔和起伏，底部融入烟雾）
        var farGrad = g.createLinearGradient(0, by - 58, 0, by);
        farGrad.addColorStop(0, "rgba(" + palette.hillFar + "," + (0.14 * baseVis).toFixed(3) + ")");
        farGrad.addColorStop(0.75, "rgba(" + palette.hillFar + "," + (0.06 * baseVis).toFixed(3) + ")");
        farGrad.addColorStop(1, "rgba(" + palette.hillFar + ",0)");
        g.fillStyle = farGrad;
        g.beginPath();
        g.moveTo(l, by);
        g.bezierCurveTo(l + w * 0.14, by - 46, l + w * 0.28, by - 54, l + w * 0.44, by - 26);
        g.bezierCurveTo(l + w * 0.62, by - 58, l + w * 0.80, by - 48, l + w, by - 10);
        g.lineTo(l + w, by);
        g.closePath();
        g.fill();

        // 近山层（偏右舒缓山脊）
        var nearGrad = g.createLinearGradient(0, by - 36, 0, by);
        nearGrad.addColorStop(0, "rgba(" + palette.hillNear + "," + (0.16 * baseVis).toFixed(3) + ")");
        nearGrad.addColorStop(0.8, "rgba(" + palette.hillNear + "," + (0.05 * baseVis).toFixed(3) + ")");
        nearGrad.addColorStop(1, "rgba(" + palette.hillNear + ",0)");
        g.fillStyle = nearGrad;
        g.beginPath();
        g.moveTo(l + w * 0.18, by);
        g.bezierCurveTo(l + w * 0.36, by - 24, l + w * 0.54, by - 34, l + w * 0.72, by - 18);
        g.bezierCurveTo(l + w * 0.84, by - 28, l + w * 0.94, by - 18, l + w, by);
        g.closePath();
        g.fill();

        // 远景右侧极淡江南飞檐剪影（克制如画意，一眼定调江南）
        var ex = l + w * 0.78;
        var ey = by - 12;
        g.fillStyle = "rgba(" + palette.eave + "," + (0.20 * baseVis).toFixed(3) + ")";
        g.beginPath();
        g.moveTo(ex - 16, ey);
        g.quadraticCurveTo(ex - 6, ey - 3, ex, ey - 9);
        g.quadraticCurveTo(ex + 6, ey - 3, ex + 16, ey);
        g.quadraticCurveTo(ex + 10, ey + 1.2, ex + 8, ey + 1.2);
        g.lineTo(ex + 8, ey + 7);
        g.lineTo(ex - 8, ey + 7);
        g.lineTo(ex - 8, ey + 1.2);
        g.quadraticCurveTo(ex - 10, ey + 1.2, ex - 16, ey);
        g.closePath();
        g.fill();
        g.restore();
      }

      /** 绘制左上轻摇细柔垂柳丝（江南烟雨灵魂） */
      function drawWillow(time, baseVis) {
        var branches = [
          { x0: size.ox + 26, len: 74, drift: 10, ph: 0.2, leaves: 6 },
          { x0: size.ox + 52, len: 62, drift: 14, ph: 1.3, leaves: 5 },
          { x0: size.ox + 84, len: 48, drift: 12, ph: 2.5, leaves: 4 }
        ];
        var wind = Math.sin(time * 1.05) * 6 + windBoost * 16;

        g.save();
        for (var i = 0; i < branches.length; i++) {
          var b = branches[i];
          var sway = wind + Math.sin(time * 1.5 + b.ph) * 4.5;
          if (hover && Math.abs(hover.x - b.x0) < 64 && hover.y < size.baseY) {
            sway += (b.x0 >= hover.x ? 1 : -1) * 10;
          }
          var y0 = 2;
          var x1 = b.x0 + b.drift * 0.45 + sway * 0.45;
          var y1 = y0 + b.len * 0.52;
          var x2 = b.x0 + b.drift + sway;
          var y2 = y0 + b.len;

          // 柔韧细柳枝
          var stGrad = g.createLinearGradient(b.x0, y0, x2, y2);
          stGrad.addColorStop(0, "rgba(" + palette.willowStem + ",0)");
          stGrad.addColorStop(0.25, "rgba(" + palette.willowStem + "," + (0.34 * baseVis).toFixed(3) + ")");
          stGrad.addColorStop(1, "rgba(" + palette.willowStem + "," + (0.14 * baseVis).toFixed(3) + ")");
          g.strokeStyle = stGrad;
          g.lineWidth = 0.85;
          g.beginPath();
          g.moveTo(b.x0, y0);
          g.quadraticCurveTo(x1, y1, x2, y2);
          g.stroke();

          // 极细纤长小柳叶
          for (var k = 1; k <= b.leaves; k++) {
            var t = k / (b.leaves + 0.6);
            var u = 1 - t;
            var lx = u * u * b.x0 + 2 * u * t * x1 + t * t * x2;
            var ly = u * u * y0 + 2 * u * t * y1 + t * t * y2;
            var side = (k % 2 === 0) ? 1 : -1;
            var ang = side * (0.48 + 0.15 * Math.sin(time * 2 + k)) + sway * 0.015;
            g.save();
            g.translate(lx, ly);
            g.rotate(ang);
            g.fillStyle = "rgba(" + palette.willowLeaf + "," + ((0.36 - t * 0.14) * baseVis).toFixed(3) + ")";
            g.beginPath();
            g.ellipse(side * 3.5, 2.2, 4.4, 1.15, side * 0.45, 0, Math.PI * 2);
            g.fill();
            g.restore();
          }
        }
        g.restore();
      }

      var inst = {
        resize: function (s) {
          var changed = !size || s.cardW !== size.cardW;
          size = s;
          if (changed) seed();
        },

        onTheme: function (p) {
          palette = p;
          mistSprite = null;
          mistKey = "";
        },

        onIntensity: function (v) { intensity = v; },

        onInput: function (len, delta) {
          if (len <= 0) return;
          windBoost = Math.min(1, windBoost + 0.46);
          // 骤雨打檐：瞬间在卡片顶沿激起 2 处真实飞溅水花与涟漪
          for (var c = 0; c < 2; c++) {
            var xl = 28 + rnd() * Math.max(10, size.cardW - 56);
            impact(size.ox + xl, size.baseY + cornerDrop(xl, size.cardW), true, false);
          }
          // 光标落雨：字旁落下一滴，落到文字行即激起一圈小涟漪
          if (caret.on && typeof delta === "number" && delta > 0) {
            var now = performance.now();
            if (now - lastCaretDropAt > 55) {
              lastCaretDropAt = now;
              caretDrops.push({
                x: caret.x + (rnd() - 0.5) * 20,
                y: caret.y - 34 - rnd() * 10,
                vy: 150 + rnd() * 60,
                target: caret.y,
                len: 8 + rnd() * 6,
                life: 0
              });
              if (caretDrops.length > 24) caretDrops.shift();
            }
          }
        },

        onCaret: function (x, y) {
          caret.on = true;
          caret.x = x;
          caret.y = y;
        },

        onBlur: function () {
          caret.on = false;
        },

        /** 回车发送：输入框底沿的「积水」被踩出一圈大涟漪 */
        onSubmit: function () {
          windBoost = 1;
          var by = size.baseY + size.cardH - 4;
          impact(size.ox + size.cardW * 0.5, by, true, false);
          impact(size.ox + size.cardW * 0.5 + (rnd() - 0.5) * 70, by, false, false);
        },

        onHover: function (x, y) {
          hover = { x: x, y: y };
          var now = performance.now();
          var xl = x - size.ox;
          if (xl > 18 && xl < size.cardW - 18 && Math.abs(y - size.baseY) < 20 && now - lastHoverRipple > 150) {
            lastHoverRipple = now;
            impact(x, size.baseY + cornerDrop(xl, size.cardW), false, false);
          }
        },

        onLeave: function () { hover = null; },

        tick: function (dt, time) {
          if (!size.cardW) return;
          if (dt > 0) windBoost = Math.max(0, windBoost - dt * 1.1);

          var baseVis = (0.58 + 0.42 * intensity) * palette.alpha;
          var slant = -0.22 - windBoost * 0.15 - Math.sin(time * 0.4) * 0.04;
          var speed = 0.68 + 0.56 * intensity;

          // 1) 烟雨江南背景：远山青黛 + 飞檐 + 轻摇垂柳
          drawJiangnanHills(baseVis);
          drawWillow(time, baseVis);

          // 2) 流动烟雨雾岚
          var mImg = buildMistSprite();
          for (var mi = 0; mi < mists.length; mi++) {
            var ms = mists[mi];
            if (dt > 0) {
              ms.x += (ms.vx + windBoost * 10) * dt;
              if (ms.x - ms.w / 2 > size.ox + size.cardW + 24) {
                ms.x = size.ox - ms.w / 2 - 12;
              }
            }
            var ma = (0.55 + 0.25 * Math.sin(time * 0.6 + ms.ph)) * baseVis;
            g.globalAlpha = clamp01(ma);
            g.drawImage(mImg, ms.x - ms.w / 2, ms.y - ms.h / 2, ms.w, ms.h);
          }
          g.globalAlpha = 1;

          // 3) 卡片顶沿青石微积水反光带
          var sheenGrad = g.createLinearGradient(size.ox + 22, size.baseY, size.ox + size.cardW - 22, size.baseY);
          sheenGrad.addColorStop(0, "rgba(" + palette.sheen + ",0)");
          sheenGrad.addColorStop(0.5, "rgba(" + palette.sheen + "," + (0.28 * baseVis).toFixed(3) + ")");
          sheenGrad.addColorStop(1, "rgba(" + palette.sheen + ",0)");
          g.strokeStyle = sheenGrad;
          g.lineWidth = 1.6;
          g.beginPath();
          g.moveTo(size.ox + 26, size.baseY + 0.2);
          g.lineTo(size.ox + size.cardW - 26, size.baseY + 0.2);
          g.stroke();

          // 4) 双层斜落雨帘
          var activeDrops = Math.max(18, Math.round(MAX_DROPS * (0.38 + 0.62 * intensity)));
          g.lineCap = "round";
          for (var i = 0; i < activeDrops; i++) {
            var d = drops[i];
            var vx = d.vy * slant;
            if (dt > 0) {
              d.x += vx * dt * speed;
              d.y += d.vy * dt * speed;

              // 隐形油纸伞悬停：雨滴落到伞弧上炸开细珠
              if (hover && hover.y < size.baseY - 12) {
                var hdx = d.x - hover.x;
                var hdy = d.y - (hover.y + 8);
                var rad = Math.sqrt(hdx * hdx + hdy * hdy);
                if (rad < 32 && d.y < hover.y + 8) {
                  impact(d.x, d.y, false, false);
                  spawnDrop(d, false);
                  continue;
                }
              }

              var xl = d.x - size.ox;
              if (xl >= 14 && xl <= size.cardW - 14) {
                var surface = size.baseY + cornerDrop(xl, size.cardW);
                if (d.y >= surface) {
                  impact(d.x, surface, !d.far && rnd() < 0.32, false);
                  spawnDrop(d, false);
                  continue;
                }
              }

              if (d.y > size.baseY + 62 || d.x < -14 || d.x > size.w + 14) {
                spawnDrop(d, false);
                continue;
              }
            }

            var topFade = clamp01(d.y / 22);
            var sideFade = clamp01(Math.min(d.x - 4, size.w - 4 - d.x) / 14);
            var lowFade = d.y > size.baseY + 8 ? clamp01(1 - (d.y - size.baseY - 8) / 38) : 1;
            var alpha = d.a * topFade * sideFade * lowFade * baseVis;
            if (alpha <= 0.015) continue;

            var tailX = d.x - slant * d.len;
            var tailY = d.y - d.len;
            var grad = g.createLinearGradient(tailX, tailY, d.x, d.y);
            grad.addColorStop(0, "rgba(" + palette.drop + ",0)");
            grad.addColorStop(0.72, "rgba(" + palette.drop + "," + (alpha * 0.72).toFixed(3) + ")");
            grad.addColorStop(1, "rgba(" + palette.dropTip + "," + alpha.toFixed(3) + ")");
            g.strokeStyle = grad;
            g.lineWidth = d.w;
            g.beginPath();
            g.moveTo(tailX, tailY);
            g.lineTo(d.x, d.y);
            g.stroke();
          }

          // 5) 落地瞬散微水雾
          for (var pi = puffs.length - 1; pi >= 0; pi--) {            var pf = puffs[pi];
            if (dt > 0) {
              pf.life += dt;
              if (pf.life >= pf.max) { puffs.splice(pi, 1); continue; }
            }
            var pt = clamp01(pf.life / pf.max);
            var pr = 3 + pf.r * Math.pow(pt, 0.65);
            var pa = (1 - pt) * 0.24 * baseVis;
            var pg = g.createRadialGradient(pf.x, pf.y - pt * 4, 0, pf.x, pf.y - pt * 4, pr);
            pg.addColorStop(0, "rgba(" + palette.spray + "," + pa.toFixed(3) + ")");
            pg.addColorStop(1, "rgba(" + palette.spray + ",0)");
            g.fillStyle = pg;
            g.beginPath();
            g.ellipse(pf.x, pf.y - pt * 4, pr, pr * 0.55, 0, 0, Math.PI * 2);
            g.fill();
          }

          // 6) 椭圆双圈同心水波涟漪
          for (var ri = ripples.length - 1; ri >= 0; ri--) {
            var rp = ripples[ri];
            if (dt > 0) {
              rp.life += dt;
              if (rp.life >= rp.max) { ripples.splice(ri, 1); continue; }
            }
            var t = clamp01(rp.life / rp.max);
            var ease = 1 - Math.pow(1 - t, 2.2);
            var rx = 2.5 + ease * rp.maxR;
            var ry = rx * 0.24;
            var ra = (1 - t) * (rp.strong ? 0.78 : 0.52) * baseVis;

            g.strokeStyle = "rgba(" + palette.ripple + "," + ra.toFixed(3) + ")";
            g.lineWidth = rp.strong ? 1.2 : 0.9;
            g.beginPath();
            g.ellipse(rp.x, rp.y, rx, ry, 0, 0, Math.PI * 2);
            g.stroke();

            if (t > 0.16) {
              var t2 = clamp01((t - 0.16) / 0.84);
              var rx2 = 1.6 + (1 - Math.pow(1 - t2, 2)) * (rp.maxR * 0.62);
              var ra2 = (1 - t2) * (rp.strong ? 0.48 : 0.30) * baseVis;
              g.strokeStyle = "rgba(" + palette.ripple + "," + ra2.toFixed(3) + ")";
              g.lineWidth = 0.75;
              g.beginPath();
              g.ellipse(rp.x, rp.y, rx2, rx2 * 0.24, 0, 0, Math.PI * 2);
              g.stroke();
            }
          }

          // 6.5) 光标旁落下的雨丝：落到正在写的那一行，激起一圈小涟漪
          for (var cdi = caretDrops.length - 1; cdi >= 0; cdi--) {
            var cd = caretDrops[cdi];
            if (dt > 0) {
              cd.life += dt;
              cd.y += cd.vy * dt;
              if (cd.y >= cd.target) {
                impact(cd.x, cd.target, false, false);
                caretDrops.splice(cdi, 1);
                continue;
              }
              if (cd.life > 0.9) { caretDrops.splice(cdi, 1); continue; }
            }
            g.strokeStyle = "rgba(" + palette.drop + "," + (0.42 * baseVis).toFixed(3) + ")";
            g.lineWidth = 1;
            g.beginPath();
            g.moveTo(cd.x + 1.6, cd.y - cd.len);
            g.lineTo(cd.x, cd.y);
            g.stroke();
          }

          // 7) 真实散落飞溅水珠（带重力抛物线与落地二次微弹！）
          for (var si = splashes.length - 1; si >= 0; si--) {
            var sp = splashes[si];
            if (dt > 0) {
              sp.life += dt;
              if (sp.life >= sp.max) { splashes.splice(si, 1); continue; }
              sp.vy += 210 * dt;
              sp.x += sp.vx * dt;
              sp.y += sp.vy * dt;
              // 首次回落到卡片顶沿时二次微弹，呈现逼真的“砸地散落感”
              if (sp.y >= sp.groundY && sp.vy > 0 && sp.bounces === 0) {
                sp.y = sp.groundY;
                sp.vy = -sp.vy * 0.36;
                sp.vx *= 0.72;
                sp.bounces = 1;
              }
            }
            var sa = (1 - clamp01(sp.life / sp.max)) * 0.84 * baseVis;
            if (sa <= 0.02) continue;

            // 高速飞溅时绘出极短水丝拉伸感
            g.strokeStyle = "rgba(" + palette.splash + "," + (sa * 0.55).toFixed(3) + ")";
            g.lineWidth = sp.r * 0.9;
            g.beginPath();
            g.moveTo(sp.x, sp.y);
            g.lineTo(sp.x - sp.vx * 0.022, sp.y - sp.vy * 0.022);
            g.stroke();

            g.fillStyle = "rgba(" + palette.splash + "," + sa.toFixed(3) + ")";
            g.beginPath();
            g.arc(sp.x, sp.y, sp.r, 0, Math.PI * 2);
            g.fill();
          }
        },

        count: function () {
          return Math.max(18, Math.round(MAX_DROPS * (0.38 + 0.62 * intensity))) + ripples.length + splashes.length + caretDrops.length;
        },

        destroy: function () {
          drops = [];
          ripples = [];
          splashes = [];
          puffs = [];
          mists = [];
          caretDrops = [];
          mistSprite = null;
        }
      };

      seed();
      return inst;
    }
  });
})();

/**
 * 新增皮肤 · 万圣夜语（西式节日意境）
 *
 * 形态：卡片上方掠过振翅小蝙蝠剪影，四周漂浮南瓜暖橘与幽紫磷火，左上隐现细蛛丝，
 *       右上肩部浮着一只害羞的半透明迷你小幽灵，精致俏皮而不杂乱。
 * 交互：打字惊飞新蝙蝠并点燃磷火微光；指针靠近时小幽灵害羞躲闪、磷火随之轻旋。
 */
(function () {
  "use strict";

  var MAX_WISPS = 12;
  var MAX_BATS = 6;

  function makeRandom(seed) {
    var s = seed | 0;
    return function () {
      s = (s + 0x6D2B79F5) | 0;
      var t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

  AgpSkins.register({
    id: "halloween",
    name: "万圣夜语",
    group: "西式与科幻",
    hint: "振翅蝙蝠 · 南瓜幽火 · 迷你害羞小幽灵",
    swatch: "linear-gradient(150deg,#f59e3d 0%,#8b5cf6 100%)",
    // 暖橘与幽紫的对比要靠暗底托，浅色下会显得脏
    prefer: "dark",

    palettes: {
      light: {
        bat: "58,44,82",
        web: "118,104,142",
        pumpkinCore: "255,220,148",
        pumpkinHalo: "226,112,32",
        pumpkinBody: "232,128,44",
        pumpkinRib: "176,82,20",
        pumpkinFace: "58,26,8",
        bone: "242,236,220",
        boneShade: "158,148,130",
        zombieSkin: "132,176,104",
        zombieDark: "84,122,66",
        spiderBody: "52,40,66",
        violetCore: "238,224,255",
        violetHalo: "136,88,214",
        ghostFill: "255,252,255",
        ghostStroke: "136,108,182",
        ghostEye: "68,48,96",
        alpha: 0.90
      },
      dark: {
        bat: "194,166,242",
        web: "152,132,196",
        pumpkinCore: "255,232,168",
        pumpkinHalo: "255,134,42",
        pumpkinBody: "255,146,58",
        pumpkinRib: "198,94,22",
        pumpkinFace: "26,10,2",
        bone: "236,228,210",
        boneShade: "146,136,120",
        zombieSkin: "150,196,118",
        zombieDark: "94,138,72",
        spiderBody: "170,152,198",
        violetCore: "238,214,255",
        violetHalo: "178,108,255",
        ghostFill: "242,238,255",
        ghostStroke: "196,170,248",
        ghostEye: "36,24,58",
        alpha: 0.95
      }
    },

    init: function (api) {
      var g = api.g;
      var size = api.size;
      var palette = api.palette;
      var intensity = api.intensity;

      var rnd = makeRandom(10312026);
      var wisps = [];
      var bats = [];
      var ghost = { x: 0, y: 0, homeX: 0, homeY: 0, vx: 0, vy: 0, shy: 0 };
      var hover = null;
      var excite = 0;

      // 节日主角：南瓜灯 / 漂浮骷髅 / 探头丧尸 / 底边蜘蛛
      var pumpkins = [];
      var skulls = [];
      var zombie = { x: 0, y: 0, phase: 0 };
      var spiders = [];

      // —— 光标交互：小骷髅从正在写的字旁升起；每写 4 个字点亮一只南瓜灯；发送时蝙蝠群扑出 ——
      var caret = { on: false, x: 0, y: 0 };
      var caretSkulls = [];
      var lights = 0;
      var charCount = 0;
      var batBurst = 0;

      var sprites = null;
      var spriteKey = "";

      function makeSprite(core, halo) {
        var c = document.createElement("canvas");
        var s = 56;
        c.width = s;
        c.height = s;
        var dc = c.getContext("2d");
        var grad = dc.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
        grad.addColorStop(0, "rgba(" + core + ",1)");
        grad.addColorStop(0.24, "rgba(" + halo + ",0.78)");
        grad.addColorStop(0.6, "rgba(" + halo + ",0.18)");
        grad.addColorStop(1, "rgba(" + halo + ",0)");
        dc.fillStyle = grad;
        dc.fillRect(0, 0, s, s);
        return c;
      }

      function buildSprites() {
        var key = palette.pumpkinHalo + "|" + palette.violetHalo;
        if (sprites && spriteKey === key) return sprites;
        sprites = [
          makeSprite(palette.pumpkinCore, palette.pumpkinHalo),
          makeSprite(palette.violetCore, palette.violetHalo)
        ];
        spriteKey = key;
        return sprites;
      }

      function spawnBat(b, initial) {
        var dir = rnd() < 0.5 ? 1 : -1;
        b.dir = dir;
        b.x = initial
          ? (size.ox + 28 + rnd() * Math.max(20, size.cardW - 56))
          : (dir > 0 ? size.ox - 18 : size.ox + size.cardW + 18);
        b.y = size.baseY - (22 + rnd() * 62);
        b.vx = dir * (28 + rnd() * 28);
        b.scale = 0.65 + rnd() * 0.45;
        b.flap = 7.5 + rnd() * 4.5;
        b.ph = rnd() * Math.PI * 2;
        return b;
      }

      function spawnWisp(w, idx) {
        var top = rnd() < 0.65;
        w.x = size.ox + 18 + rnd() * Math.max(20, size.cardW - 36);
        w.y = top ? (size.baseY - 12 - rnd() * 64) : (size.baseY + size.cardH + 10 + rnd() * 34);
        w.vx = (rnd() - 0.5) * 10;
        w.vy = (rnd() - 0.5) * 8;
        w.r = 9 + rnd() * 6.5;
        w.ph = rnd() * Math.PI * 2;
        w.kind = idx % 2; // 南瓜橘与幽兰紫交替
        return w;
      }

      function seed() {
        wisps = [];
        bats = [];
        for (var i = 0; i < MAX_WISPS; i++) wisps.push(spawnWisp({}, i));
        for (var j = 0; j < MAX_BATS; j++) bats.push(spawnBat({}, true));
        ghost.homeX = size.ox + size.cardW - 44;
        ghost.homeY = size.baseY - 26;
        ghost.x = ghost.homeX;
        ghost.y = ghost.homeY;
        ghost.vx = 0;
        ghost.vy = 0;
        ghost.shy = 0;
        seedCreepy();
      }

      /** 南瓜灯、骷髅、丧尸、蜘蛛的初始布局：全部避开正文区域 */
      function seedCreepy() {
        var W = size.cardW;

        pumpkins = [
          { x: size.ox + 17, y: size.baseY - 16, s: 1.55, ph: rnd() * 6.28 },
          { x: size.ox + W - 17, y: size.baseY - 16, s: 1.3, ph: rnd() * 6.28 }
        ];

        skulls = [];
        for (var i = 0; i < 2; i++) {
          skulls.push({
            x: size.ox + W * (0.26 + i * 0.46),
            y: size.baseY - 46 - rnd() * 26,
            s: 1.9 + rnd() * 0.5,
            ph: rnd() * 6.28,
            rot: (rnd() - 0.5) * 0.5
          });
        }

        zombie.x = size.ox + W * 0.63;
        zombie.y = size.baseY + size.cardH;
        zombie.phase = rnd() * 6.28;

        spiders = [];
        for (var j = 0; j < 4; j++) {
          spiders.push({
            hanging: j >= 2,
            x: size.ox + 44 + rnd() * Math.max(40, W - 88),
            dir: rnd() < 0.5 ? 1 : -1,
            speed: 8 + rnd() * 11,
            phase: rnd() * 6.28,
            thread: 18 + rnd() * 22,
            threadPhase: rnd() * 6.28,
            s: 1.75 + rnd() * 0.6
          });
        }
      }

      /** 绘制极细左上角微蛛丝装饰 */
      function drawCornerWeb(alpha) {
        var cx = size.ox + 4;
        var cy = size.baseY + 4;
        g.save();
        g.strokeStyle = "rgba(" + palette.web + "," + alpha.toFixed(3) + ")";
        g.lineWidth = 0.7;
        var rays = [-Math.PI * 0.92, -Math.PI * 0.74, -Math.PI * 0.56, -Math.PI * 0.38];
        var maxR = 26;
        for (var i = 0; i < rays.length; i++) {
          g.beginPath();
          g.moveTo(cx, cy);
          g.lineTo(cx + Math.cos(rays[i]) * maxR, cy + Math.sin(rays[i]) * maxR);
          g.stroke();
        }
        var rings = [10, 17, 24];
        for (var r = 0; r < rings.length; r++) {
          g.beginPath();
          for (var j = 0; j < rays.length - 1; j++) {
            var a1 = rays[j], a2 = rays[j + 1];
            var x1 = cx + Math.cos(a1) * rings[r], y1 = cy + Math.sin(a1) * rings[r];
            var x2 = cx + Math.cos(a2) * rings[r], y2 = cy + Math.sin(a2) * rings[r];
            var am = (a1 + a2) * 0.5;
            var xm = cx + Math.cos(am) * rings[r] * 0.86;
            var ym = cy + Math.sin(am) * rings[r] * 0.86;
            if (j === 0) g.moveTo(x1, y1);
            g.quadraticCurveTo(xm, ym, x2, y2);
          }
          g.stroke();
        }
        g.restore();
      }

      /** 绘制振翅小蝙蝠剪影 */
      function drawBat(b, time, alpha) {
        var wing = Math.sin(time * b.flap + b.ph);
        var tipY = -5 * wing;
        g.save();
        g.translate(b.x, b.y);
        g.scale(b.scale * b.dir, b.scale);
        g.fillStyle = "rgba(" + palette.bat + "," + alpha.toFixed(3) + ")";
        g.beginPath();
        g.moveTo(0, -1.6);
        g.quadraticCurveTo(4, -5 + tipY * 0.7, 10, tipY);
        g.quadraticCurveTo(6.5, 2.5 + tipY * 0.25, 4.5, 1.4);
        g.quadraticCurveTo(2.4, 3.2, 0, 1.8);
        g.quadraticCurveTo(-2.4, 3.2, -4.5, 1.4);
        g.quadraticCurveTo(-6.5, 2.5 + tipY * 0.25, -10, tipY);
        g.quadraticCurveTo(-4, -5 + tipY * 0.7, 0, -1.6);
        g.closePath();
        g.fill();
        g.restore();
      }

      /** 绘制迷你半透明害羞小幽灵 */
      function drawGhost(time, alpha) {
        var bob = Math.sin(time * 2.1) * 3.2;
        var tilt = Math.sin(time * 1.3) * 0.08 + ghost.vx * 0.004;
        var gx = ghost.x;
        var gy = ghost.y + bob;

        g.save();
        g.translate(gx, gy);
        g.rotate(tilt);

        // 柔和幽光背晕
        var aura = g.createRadialGradient(0, 0, 2, 0, 0, 22);
        aura.addColorStop(0, "rgba(" + palette.violetHalo + "," + (alpha * 0.26).toFixed(3) + ")");
        aura.addColorStop(1, "rgba(" + palette.violetHalo + ",0)");
        g.fillStyle = aura;
        g.beginPath();
        g.arc(0, 0, 22, 0, Math.PI * 2);
        g.fill();

        // 幽灵身形（圆顶 + 三瓣柔波下摆）
        g.fillStyle = "rgba(" + palette.ghostFill + "," + (alpha * 0.76).toFixed(3) + ")";
        g.strokeStyle = "rgba(" + palette.ghostStroke + "," + (alpha * 0.48).toFixed(3) + ")";
        g.lineWidth = 0.9;
        g.beginPath();
        g.arc(0, -3, 8.2, Math.PI, 0, false);
        g.lineTo(8.2, 7.5);
        g.quadraticCurveTo(5.4, 4.8, 2.8, 7.6);
        g.quadraticCurveTo(0, 4.8, -2.8, 7.6);
        g.quadraticCurveTo(-5.4, 4.8, -8.2, 7.5);
        g.closePath();
        g.fill();
        g.stroke();

        // 眨眼小豆眼
        var blink = (Math.sin(time * 0.9) > 0.96) ? 0.25 : 1;
        g.fillStyle = "rgba(" + palette.ghostEye + "," + (alpha * 0.85).toFixed(3) + ")";
        g.beginPath();
        g.ellipse(-2.6, -2.6, 1.15, 1.5 * blink, 0, 0, Math.PI * 2);
        g.ellipse(2.6, -2.6, 1.15, 1.5 * blink, 0, 0, Math.PI * 2);
        g.fill();

        // 害羞时的微粉橘小腮红
        if (ghost.shy > 0.08) {
          g.fillStyle = "rgba(" + palette.pumpkinHalo + "," + (ghost.shy * 0.45 * alpha).toFixed(3) + ")";
          g.beginPath();
          g.arc(-4.8, -0.5, 1.6, 0, Math.PI * 2);
          g.arc(4.8, -0.5, 1.6, 0, Math.PI * 2);
          g.fill();
        }
        g.restore();
      }

      /** 南瓜灯：暖光呼吸，三角眼 + 锯齿嘴 */
      function drawPumpkin(p, time, alpha) {
        var a = clamp01(alpha);
        var pulse = 0.7 + 0.3 * Math.sin(time * 1.1 + p.ph);

        g.save();
        g.translate(p.x, p.y + Math.sin(time * 0.8 + p.ph) * 1.2);
        g.scale(p.s, p.s);

        // 暖光晕
        var glow = g.createRadialGradient(0, 0, 1, 0, 0, 16);
        glow.addColorStop(0, "rgba(" + palette.pumpkinHalo + "," + (0.30 * pulse * a).toFixed(3) + ")");
        glow.addColorStop(1, "rgba(" + palette.pumpkinHalo + ",0)");
        g.fillStyle = glow;
        g.beginPath();
        g.arc(0, 0, 16, 0, Math.PI * 2);
        g.fill();

        // 瓜身
        var body = g.createLinearGradient(0, -5.6, 0, 5.6);
        body.addColorStop(0, "rgba(" + palette.pumpkinHalo + "," + a.toFixed(3) + ")");
        body.addColorStop(0.55, "rgba(" + palette.pumpkinBody + "," + a.toFixed(3) + ")");
        body.addColorStop(1, "rgba(" + palette.pumpkinRib + "," + a.toFixed(3) + ")");
        g.fillStyle = body;
        g.beginPath();
        g.ellipse(0, 0, 6.2, 5.0, 0, 0, Math.PI * 2);
        g.fill();

        // 竖棱
        g.strokeStyle = "rgba(" + palette.pumpkinRib + ",0.55)";
        g.lineWidth = 0.55;
        var ribs = [-3.2, 0, 3.2];
        for (var ri = 0; ri < ribs.length; ri++) {
          var dx = ribs[ri];
          g.beginPath();
          g.moveTo(dx, -4.4 + Math.abs(dx) * 0.35);
          g.quadraticCurveTo(dx * 1.25, 0, dx, 4.4 - Math.abs(dx) * 0.35);
          g.stroke();
        }

        // 蒂
        g.fillStyle = "rgba(96,124,64," + a.toFixed(3) + ")";
        g.fillRect(-0.75, -6.7, 1.5, 2.1);

        // 三角眼
        g.fillStyle = "rgba(" + palette.pumpkinFace + "," + (0.9 * a).toFixed(3) + ")";
        g.beginPath();
        g.moveTo(-3.6, -1.7); g.lineTo(-1.3, -1.7); g.lineTo(-2.4, 0.4); g.closePath();
        g.moveTo(3.6, -1.7); g.lineTo(1.3, -1.7); g.lineTo(2.4, 0.4); g.closePath();
        g.fill();

        // 锯齿嘴
        g.beginPath();
        g.moveTo(-3.0, 2.0);
        g.lineTo(-2.0, 3.1); g.lineTo(-1.1, 2.0); g.lineTo(0, 3.1);
        g.lineTo(1.1, 2.0); g.lineTo(2.0, 3.1); g.lineTo(3.0, 2.0);
        g.closePath();
        g.fill();

        g.restore();
      }

      /** 漂浮骷髅：缓慢起伏 + 轻微转头，半透明不抢戏 */
      function drawSkull(sk, time, alpha) {
        var a = clamp01(alpha * (0.45 + 0.55 * (0.5 + 0.5 * Math.sin(time * 0.9 + sk.ph * 1.7))));
        var bob = Math.sin(time * 0.7 + sk.ph) * 4.5;

        g.save();
        g.translate(sk.x, sk.y + bob);
        g.rotate(sk.rot + Math.sin(time * 0.45 + sk.ph) * 0.12);
        g.scale(sk.s, sk.s);

        // 颅骨
        g.fillStyle = "rgba(" + palette.bone + "," + (a * 0.82).toFixed(3) + ")";
        g.beginPath();
        g.arc(0, -0.8, 4.6, Math.PI * 0.98, Math.PI * 2.02);
        g.lineTo(4.6, 1.6);
        g.quadraticCurveTo(2.6, 3.2, 0, 3.2);
        g.quadraticCurveTo(-2.6, 3.2, -4.6, 1.6);
        g.closePath();
        g.fill();

        // 下颌
        g.beginPath();
        g.moveTo(-2.9, 2.4);
        g.lineTo(2.9, 2.4);
        g.lineTo(2.1, 4.4);
        g.lineTo(-2.1, 4.4);
        g.closePath();
        g.fill();

        // 眼窝
        g.fillStyle = "rgba(28,22,20," + (0.86 * a).toFixed(3) + ")";
        g.beginPath();
        g.ellipse(-1.7, -0.4, 1.35, 1.5, 0.1, 0, Math.PI * 2);
        g.ellipse(1.7, -0.4, 1.35, 1.5, -0.1, 0, Math.PI * 2);
        g.fill();

        // 鼻洞
        g.beginPath();
        g.moveTo(0, 1.0); g.lineTo(0.75, 2.1); g.lineTo(-0.75, 2.1);
        g.closePath();
        g.fill();

        // 牙缝
        g.strokeStyle = "rgba(" + palette.boneShade + "," + (0.6 * a).toFixed(3) + ")";
        g.lineWidth = 0.5;
        for (var i = -1; i <= 1; i++) {
          g.beginPath();
          g.moveTo(i * 1.1, 2.7);
          g.lineTo(i * 1.1, 4.0);
          g.stroke();
        }

        g.restore();
      }

      /** 丧尸：从卡片底边一探一探地冒头 */
      function drawZombie(z, time, alpha) {
        var peek = 0.55 + 0.45 * Math.sin(time * 0.55 + z.phase);
        var rise = 22 + peek * 20;
        var a = clamp01(alpha * (0.3 + 0.55 * peek));

        g.save();
        g.translate(z.x, z.y - rise);
        g.scale(2.0, 2.0);

        // 乱发
        g.fillStyle = "rgba(" + palette.zombieDark + "," + (a * 0.9).toFixed(3) + ")";
        g.beginPath();
        g.arc(0, -1.0, 5.5, Math.PI * 1.02, Math.PI * 1.98);
        g.fill();

        // 头
        g.fillStyle = "rgba(" + palette.zombieSkin + "," + (a * 0.95).toFixed(3) + ")";
        g.beginPath();
        g.ellipse(0, 0.5, 4.6, 5.0, 0, 0, Math.PI * 2);
        g.fill();

        // 一只圆睁的眼 + 一只眯起的眼
        g.fillStyle = "rgba(28,24,18," + (0.86 * a).toFixed(3) + ")";
        g.beginPath();
        g.arc(-1.5, -0.5, 1.2, 0, Math.PI * 2);
        g.fill();
        g.strokeStyle = "rgba(28,24,18," + (0.86 * a).toFixed(3) + ")";
        g.lineWidth = 0.6;
        g.beginPath();
        g.moveTo(0.9, -0.4);
        g.lineTo(2.2, -0.1);
        g.stroke();

        // 缝合嘴
        g.beginPath();
        g.moveTo(-2.0, 2.3);
        g.lineTo(2.0, 2.0);
        g.stroke();
        for (var i = -1; i <= 1; i++) {
          g.beginPath();
          g.moveTo(i * 1.3, 1.75);
          g.lineTo(i * 1.3, 2.55);
          g.stroke();
        }

        g.restore();
      }

      /** 蜘蛛：两只沿底边爬，两只吊丝晃 */
      function drawSpider(sp, time, alpha) {
        var a = clamp01(alpha);
        var x = sp.x;
        var y = size.baseY + size.cardH + 6 + Math.sin(time * 2.1 + sp.phase) * 1.8;

        if (sp.hanging) {
          // 丝从卡片下沿垂下来，长度缓慢伸缩，末端左右摆
          var len = sp.thread * (0.7 + 0.3 * Math.sin(time * 0.9 + sp.threadPhase));
          var drop = 8 + len;
          var sway = Math.sin(time * 1.4 + sp.phase) * 3.6;
          var topY = size.baseY + size.cardH - 2;

          g.save();
          g.strokeStyle = "rgba(" + palette.web + "," + (0.34 * a).toFixed(3) + ")";
          g.lineWidth = 0.55;
          g.beginPath();
          g.moveTo(x, topY);
          g.quadraticCurveTo(x + sway * 0.35, topY + drop * 0.55, x + sway, topY + drop);
          g.stroke();
          g.restore();

          x += sway;
          y = topY + drop;
        }

        g.save();
        g.translate(x, y);
        g.scale(sp.s, sp.s);

        // 八条腿：两段折线，带相位摆动
        g.strokeStyle = "rgba(" + palette.spiderBody + "," + (0.85 * a).toFixed(3) + ")";
        g.lineWidth = 0.6;
        g.lineCap = "round";
        for (var i = 0; i < 4; i++) {
          var lift = Math.sin(time * 6 + sp.phase + i * 1.3) * 0.85;
          var mid = 2.2 + i * 0.75;
          var end = mid + 2.1;
          var baseY2 = (i - 1.5) * 1.15;

          g.beginPath();
          g.moveTo(-1.0, baseY2 * 0.7);
          g.lineTo(-mid, baseY2 - 0.7 + lift);
          g.lineTo(-end, baseY2 + 1.3 + lift);
          g.stroke();

          g.beginPath();
          g.moveTo(1.0, baseY2 * 0.7);
          g.lineTo(mid, baseY2 - 0.7 - lift);
          g.lineTo(end, baseY2 + 1.3 - lift);
          g.stroke();
        }

        // 腹部 + 头胸部
        g.fillStyle = "rgba(" + palette.spiderBody + "," + a.toFixed(3) + ")";
        g.beginPath();
        g.ellipse(0, 0.9, 2.4, 2.8, 0, 0, Math.PI * 2);
        g.fill();
        g.beginPath();
        g.ellipse(0, -1.9, 1.5, 1.4, 0, 0, Math.PI * 2);
        g.fill();

        g.restore();
      }

      /** 爬行蜘蛛只更新横向位置，吊丝的长度在绘制时按时间算 */
      function updateSpiders(dt) {
        if (!(dt > 0)) return;
        var left = size.ox + 26;
        var right = size.ox + size.cardW - 26;
        for (var i = 0; i < spiders.length; i++) {
          var sp = spiders[i];
          if (sp.hanging) continue;
          sp.x += sp.dir * sp.speed * dt * (0.7 + 0.5 * intensity);
          if (sp.x < left) { sp.x = left; sp.dir = 1; }
          else if (sp.x > right) { sp.x = right; sp.dir = -1; }
        }
      }

      var inst = {
        resize: function (s) {
          var changed = !size || s.cardW !== size.cardW;
          size = s;
          if (changed) seed();
        },

        onTheme: function (p) {
          palette = p;
          sprites = null;
          spriteKey = "";
        },

        onIntensity: function (v) { intensity = v; },

        onInput: function (len, delta) {
          if (len <= 0) return;
          excite = Math.min(1, excite + 0.45);
          // 轻微惊起边缘蝙蝠加速掠过
          if (bats.length) {
            var b = bats[Math.floor(rnd() * bats.length)];
            b.vx = b.dir * (48 + rnd() * 24);
          }
          // 光标旁：骷髅从字里冒出来；每 4 个字点亮一只小南瓜灯
          if (caret.on && typeof delta === "number") {
            charCount = Math.max(0, charCount + delta);
            lights = Math.min(5, Math.floor(charCount / 4));
            if (delta > 0 && caretSkulls.length < 3 && rnd() < 0.55) {
              caretSkulls.push({
                x: caret.x + (rnd() - 0.5) * 16,
                y: caret.y - 8,
                s: 0.62 + rnd() * 0.28,
                ph: rnd() * 6.283,
                rot: (rnd() - 0.5) * 0.4,
                life: 0,
                max: 1.05 + rnd() * 0.35
              });
            }
          }
        },

        onCaret: function (x, y) {
          caret.on = true;
          caret.x = x;
          caret.y = y;
        },

        onBlur: function () {
          caret.on = false;
        },

        /** 回车发送：一整个蝙蝠群从两侧扑出，南瓜灯熄灯 */
        onSubmit: function () {
          batBurst = 1;
          charCount = 0;
          lights = 0;
          for (var i = 0; i < bats.length; i++) {
            bats[i].vx = bats[i].dir * (105 + rnd() * 65);
            bats[i].y = size.baseY - (10 + rnd() * 70);
          }
        },

        onHover: function (x, y) { hover = { x: x, y: y }; },
        onLeave: function () { hover = null; },

        tick: function (dt, time) {
          if (!size.cardW) return;
          if (dt > 0) {
            excite = Math.max(0, excite - dt * 0.9);
            batBurst = Math.max(0, batBurst - dt * 1.4);
          }

          var baseVis = (0.55 + 0.45 * intensity) * palette.alpha;
          var imgs = buildSprites();

          // 1) 左上角细蛛丝
          drawCornerWeb(0.24 * baseVis);

          // 2) 南瓜橘与幽紫磷火
          var activeWisps = Math.max(6, Math.round(MAX_WISPS * (0.45 + 0.55 * intensity)));
          for (var i = 0; i < activeWisps; i++) {
            var w = wisps[i];
            if (dt > 0) {
              w.vx += Math.sin(time * 0.65 + w.ph) * 6 * dt;
              w.vy += Math.cos(time * 0.55 + w.ph * 1.4) * 5 * dt;
              if (hover) {
                var dx = w.x - hover.x;
                var dy = w.y - hover.y;
                var d2 = dx * dx + dy * dy;
                if (d2 < 72 * 72 && d2 > 2) {
                  var d = Math.sqrt(d2);
                  var f = (1 - d / 72) * 48 * dt;
                  w.vx += (dx / d) * f;
                  w.vy += (dy / d) * f;
                }
              }
              w.vx *= 0.975;
              w.vy *= 0.975;
              w.x += w.vx * dt;
              w.y += w.vy * dt;

              // 安全边界约束，不裁切不挡正文
              var margin = 16;
              if (w.x < margin) { w.x = margin; w.vx = Math.abs(w.vx); }
              else if (w.x > size.w - margin) { w.x = size.w - margin; w.vx = -Math.abs(w.vx); }
              if (w.y < margin) { w.y = margin; w.vy = Math.abs(w.vy); }
              else if (w.y > size.h - margin) { w.y = size.h - margin; w.vy = -Math.abs(w.vy); }
              if (w.y > size.baseY + 4 && w.y < size.baseY + size.cardH - 4 && w.x > size.ox + 8 && w.x < size.ox + size.cardW - 8) {
                w.y = w.y < size.baseY + size.cardH / 2 ? size.baseY - 6 : size.baseY + size.cardH + 6;
              }
            }

            var pulse = 0.45 + 0.55 * Math.pow(0.5 + 0.5 * Math.sin(time * 1.6 + w.ph), 1.8);
            var wa = pulse * (0.68 + 0.32 * excite) * baseVis;
            var wr = w.r * (0.85 + 0.25 * pulse);
            g.globalAlpha = clamp01(wa);
            g.drawImage(imgs[w.kind], w.x - wr, w.y - wr, wr * 2, wr * 2);
          }
          g.globalAlpha = 1;

          // 3) 振翅蝙蝠群
          var activeBats = Math.max(3, Math.round(MAX_BATS * (0.45 + 0.55 * intensity)));
          for (var bi = 0; bi < activeBats; bi++) {
            var b = bats[bi];
            if (dt > 0) {
              b.x += b.vx * dt * (0.7 + 0.5 * intensity);
              b.y += Math.sin(time * 2.4 + b.ph) * 14 * dt;
              b.vx += (b.dir * 32 - b.vx) * 0.7 * dt;
              if (b.x < size.ox - 28 || b.x > size.ox + size.cardW + 28) {
                spawnBat(b, false);
                continue;
              }
            }
            var bFade = clamp01(Math.min(b.x - 6, size.w - 6 - b.x) / 22);
            drawBat(b, time, bFade * (0.62 + batBurst * 0.55) * baseVis);
          }

          // 4) 迷你害羞小幽灵
          ghost.homeX = size.ox + size.cardW - 44;
          ghost.homeY = size.baseY - 26;
          if (dt > 0) {
            var gdx = ghost.homeX - ghost.x;
            var gdy = ghost.homeY - ghost.y;
            ghost.vx += gdx * 2.6 * dt;
            ghost.vy += gdy * 2.6 * dt;
            if (hover) {
              var hdx = ghost.x - hover.x;
              var hdy = ghost.y - hover.y;
              var hd = Math.sqrt(hdx * hdx + hdy * hdy) || 1;
              if (hd < 82) {
                var push = (1 - hd / 82) * 140 * dt;
                ghost.vx += (hdx / hd) * push;
                ghost.vy += (hdy / hd) * push * 0.7;
                ghost.shy = Math.min(1, ghost.shy + dt * 3.5);
              } else {
                ghost.shy = Math.max(0, ghost.shy - dt * 1.8);
              }
            } else {
              ghost.shy = Math.max(0, ghost.shy - dt * 1.8);
            }
            ghost.vx *= 0.90;
            ghost.vy *= 0.90;
            ghost.x = Math.max(size.ox + 26, Math.min(size.w - 20, ghost.x + ghost.vx * dt));
            ghost.y = Math.max(18, Math.min(size.baseY - 12, ghost.y + ghost.vy * dt));
          }
          drawGhost(time, (0.78 + 0.22 * excite) * baseVis);

          // 5) 南瓜灯：卡片上沿左右两端各一只，瓜身暖光呼吸
          for (var pu = 0; pu < pumpkins.length; pu++) {
            drawPumpkin(pumpkins[pu], time, baseVis * 0.95);
          }

          // 6) 漂浮骷髅：上方缓慢起伏
          for (var sk = 0; sk < skulls.length; sk++) {
            drawSkull(skulls[sk], time, baseVis * 0.9);
          }

          // 6.5) 光标旁升起的小骷髅：从正在写的字里冒出来，飘一小段即散
          for (var csi = caretSkulls.length - 1; csi >= 0; csi--) {
            var csk = caretSkulls[csi];
            if (dt > 0) {
              csk.life += dt;
              if (csk.life > csk.max) { caretSkulls.splice(csi, 1); continue; }
            }
            var cskFade = clamp01(1 - csk.life / csk.max);
            drawSkull(
              { x: csk.x, y: csk.y - csk.life * 28, s: csk.s, ph: csk.ph, rot: csk.rot },
              time,
              cskFade * 0.85 * baseVis
            );
          }

          // 6.6) 光标旁的一排小南瓜灯：每写 4 个字点亮一只，删除会逐一熄灭
          if (caret.on) {
            for (var li = 0; li < 5; li++) {
              var lit = li < lights;
              drawPumpkin(
                { x: caret.x - 20 + li * 10, y: caret.y - 24, s: 0.34, ph: li * 1.3 },
                time,
                (lit ? 0.72 : 0.14) * baseVis
              );
            }
          }

          // 7) 丧尸：从卡片底边一探一探冒头
          drawZombie(zombie, time, baseVis);

          // 8) 蜘蛛：两只沿底边爬，两只吊在丝上晃
          updateSpiders(dt);
          for (var si = 0; si < spiders.length; si++) {
            drawSpider(spiders[si], time, baseVis * 0.9);
          }
        },

        count: function () {
          return Math.max(6, Math.round(MAX_WISPS * (0.45 + 0.55 * intensity)))
            + Math.max(3, Math.round(MAX_BATS * (0.45 + 0.55 * intensity))) + 1
            + pumpkins.length + skulls.length + 1 + spiders.length
            + caretSkulls.length + (caret.on ? 5 : 0);
        },

        destroy: function () {
          wisps = [];
          bats = [];
          caretSkulls = [];
          sprites = null;
        }
      };

      seed();
      return inst;
    }
  });
})();

/**
 * 新增皮肤 · 矩阵代码雨（黑客帝国意境）
 *
 * 形态：经典半角片假名与十六进制数字雨沿卡片上方与窄边垂落，头部荧光高亮、尾迹逐格渐隐，
 *       触及卡片顶沿后解码散作微光像素碎粒，绝不遮挡正文输入区。
 * 交互：打字触发顶沿数字脉冲与字符加速解码；指针悬停处触发「子弹时间」慢放并高亮解码聚焦。
 */
(function () {
  "use strict";

  var GLYPHS = "ｦｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉ0123456789ABCDEF";
  var COL_STEP = 20;
  var CELL_H = 11.5;
  var CARD_RADIUS = 26;

  function makeRandom(seed) {
    var s = seed | 0;
    return function () {
      s = (s + 0x6D2B79F5) | 0;
      var t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

  function cornerDrop(xLocal, cardW) {
    var r = CARD_RADIUS;
    if (xLocal < r) {
      var dx = r - xLocal;
      return r - Math.sqrt(Math.max(0, r * r - dx * dx));
    }
    if (xLocal > cardW - r) {
      var dx2 = xLocal - (cardW - r);
      return r - Math.sqrt(Math.max(0, r * r - dx2 * dx2));
    }
    return 0;
  }

  AgpSkins.register({
    id: "matrix",
    name: "矩阵代码雨",
    group: "西式与科幻",
    hint: "黑客帝国数字雨 · 顶沿解码碎粒 · 悬停慢放",
    swatch: "linear-gradient(150deg,#0e2416 0%,#22c55e 65%,#b9ffd0 100%)",
    // 荧光绿在深底上才有终端感，浅色下会发灰
    prefer: "dark",

    palettes: {
      // 浅色：清冷翡翠终端绿，在白卡与浅灰底上清晰干净
      light: {
        head: "12,148,76",
        leadGlow: "28,184,102",
        tail: "34,138,84",
        spark: "24,166,90",
        scan: "28,164,92",
        alpha: 0.82
      },
      // 深色：纯正 Matrix 荧光磷绿 + 白绿亮头
      dark: {
        head: "226,255,236",
        leadGlow: "68,248,136",
        tail: "36,214,104",
        spark: "124,255,172",
        scan: "68,244,132",
        alpha: 0.94
      }
    },

    init: function (api) {
      var g = api.g;
      var size = api.size;
      var palette = api.palette;
      var intensity = api.intensity;

      var rnd = makeRandom(19992026);
      var streams = [];
      var sparks = [];
      var hover = null;
      var pulse = 0;
      // —— 光标交互：正在写的字上方坠落解码字符；发送时整列塌缩成一条扫描线 ——
      var caret = { on: false, x: 0, y: 0 };
      var caretGlyphs = [];
      var collapse = 0;
      var collapseY = 0;
      var lastGlyphAt = 0;

      function randomChar() {
        return GLYPHS.charAt(Math.floor(rnd() * GLYPHS.length));
      }

      function resetStream(st, initial) {
        st.len = 4 + Math.floor(rnd() * 5);
        st.y = initial ? (10 + rnd() * Math.max(20, size.baseY - 6)) : (-rnd() * 56);
        st.vy = 34 + rnd() * 44;
        st.mutateTimer = 0.08 + rnd() * 0.24;
        st.chars = [];
        for (var k = 0; k < st.len; k++) st.chars.push(randomChar());
        return st;
      }

      function rebuild() {
        streams = [];
        sparks = [];
        var startX = size.ox + 16;
        var endX = size.ox + size.cardW - 16;
        for (var x = startX; x <= endX; x += COL_STEP) {
          var st = { x: x + (rnd() - 0.5) * 4, side: false };
          streams.push(resetStream(st, true));
        }
        // 左右两侧各加 1 列极细贴边雨柱，增强立体包围感而不侵占正文
        streams.push(resetStream({ x: size.ox - 12, side: true }, true));
        streams.push(resetStream({ x: size.ox + size.cardW + 12, side: true }, true));
      }

      function emitDecodeSparks(x, y) {
        for (var i = 0; i < 2; i++) {
          if (sparks.length >= 34) sparks.shift();
          sparks.push({
            x: x + (rnd() - 0.5) * 4,
            y: y - 1,
            vx: (rnd() - 0.5) * 28,
            vy: -(12 + rnd() * 24),
            life: 0,
            max: 0.36 + rnd() * 0.24,
            s: 1.4 + rnd() * 1.2
          });
        }
      }

      var inst = {
        resize: function (s) {
          var changed = !size || Math.abs(s.cardW - size.cardW) > 6;
          size = s;
          if (changed) rebuild();
        },

        onTheme: function (p) { palette = p; },
        onIntensity: function (v) { intensity = v; },

        onInput: function (len, delta) {
          if (len <= 0) return;
          pulse = Math.min(1, pulse + 0.52);
          // 触发 2 列字符即时解码闪烁并溅出微像素
          for (var i = 0; i < 2 && streams.length; i++) {
            var st = streams[Math.floor(rnd() * streams.length)];
            if (st.chars.length) st.chars[0] = randomChar();
            if (!st.side) {
              var xl = st.x - size.ox;
              emitDecodeSparks(st.x, size.baseY + cornerDrop(xl, size.cardW));
            }
          }
          // 光标上方：随输入坠落一小串解码字符（半透明，停在文字行上方）
          if (caret.on && typeof delta === "number" && delta > 0) {
            var now = performance.now();
            if (now - lastGlyphAt > 60) {
              lastGlyphAt = now;
              caretGlyphs.push({
                ch: randomChar(),
                x: caret.x + (rnd() - 0.5) * 22,
                y: caret.y - 26 - rnd() * 8,
                vy: 26 + rnd() * 18,
                life: 0,
                max: 0.5 + rnd() * 0.3
              });
              if (caretGlyphs.length > 16) caretGlyphs.shift();
            }
          }
        },

        onCaret: function (x, y) {
          caret.on = true;
          caret.x = x;
          caret.y = y;
        },

        onBlur: function () {
          caret.on = false;
        },

        /** 回车发送：光标所在的这一列字符「塌缩」成一条扫描线 */
        onSubmit: function () {
          collapse = 1;
          collapseY = caret.on ? caret.y - 6 : size.baseY + size.cardH * 0.5;
          pulse = 1;
        },

        onHover: function (x, y) { hover = { x: x, y: y }; },
        onLeave: function () { hover = null; },

        tick: function (dt, time) {
          if (!size.cardW || !streams.length) return;
          if (dt > 0) pulse = Math.max(0, pulse - dt * 1.25);

          var baseVis = (0.52 + 0.48 * intensity) * palette.alpha;
          var speed = 0.62 + 0.62 * intensity + pulse * 0.45;

          // 1) 打字顶沿数据脉冲扫描线
          if (pulse > 0.02) {
            var scanGrad = g.createLinearGradient(size.ox + 22, size.baseY, size.ox + size.cardW - 22, size.baseY);
            scanGrad.addColorStop(0, "rgba(" + palette.scan + ",0)");
            scanGrad.addColorStop(0.5, "rgba(" + palette.scan + "," + (pulse * 0.52 * baseVis).toFixed(3) + ")");
            scanGrad.addColorStop(1, "rgba(" + palette.scan + ",0)");
            g.strokeStyle = scanGrad;
            g.lineWidth = 1.4;
            g.beginPath();
            g.moveTo(size.ox + 24, size.baseY);
            g.lineTo(size.ox + size.cardW - 24, size.baseY);
            g.stroke();
          }

          // 2) 垂落字符雨
          g.save();
          g.font = '600 10.5px "Cascadia Code", Consolas, "Courier New", monospace';
          g.textAlign = "center";
          g.textBaseline = "middle";

          // 按强度平滑过滤活跃列，保证密度可调
          var stride = intensity < 0.45 ? 2 : 1;
          for (var i = 0; i < streams.length; i++) {
            if (stride === 2 && !streams[i].side && i % 2 === 1) continue;
            var st = streams[i];
            var xLocal = st.x - size.ox;
            var floorY = st.side ? (size.baseY + size.cardH + 22) : (size.baseY - 2 + cornerDrop(xLocal, size.cardW));

            // 指针悬停：局部「子弹时间」慢放与高亮解码聚焦
            var inBulletTime = false;
            if (hover) {
              var hdx = st.x - hover.x;
              var hdy = st.y - hover.y;
              if (hdx * hdx + hdy * hdy < 66 * 66) inBulletTime = true;
            }

            if (dt > 0) {
              var timeScale = inBulletTime ? 0.18 : 1;
              st.y += st.vy * dt * speed * timeScale;
              st.mutateTimer -= dt * (1 + pulse * 2.2 + (inBulletTime ? 2.6 : 0));
              if (st.mutateTimer <= 0) {
                st.mutateTimer = 0.09 + rnd() * 0.22;
                var idx = Math.floor(rnd() * st.chars.length);
                st.chars[idx] = randomChar();
              }

              // 头部触及卡片顶沿：解码碎裂并重置
              if (st.y - st.len * CELL_H > floorY) {
                resetStream(st, false);
                continue;
              }
              if (!st.side && st.y >= floorY && st.y - st.vy * dt * speed * timeScale < floorY) {
                emitDecodeSparks(st.x, floorY + 1);
              }
            }

            for (var c = 0; c < st.len; c++) {
              var cy = st.y - c * CELL_H;
              if (cy < 6 || cy > floorY + 2) continue;

              var topFade = clamp01((cy - 4) / 22);
              var tailFade = 1 - c / st.len;
              var alpha = topFade * Math.pow(tailFade, 1.25) * baseVis;
              if (st.side) alpha *= 0.65;
              if (alpha <= 0.02) continue;

              if (c === 0 || inBulletTime) {
                g.fillStyle = "rgba(" + palette.head + "," + clamp01(alpha * (c === 0 ? 1.15 : 0.92)).toFixed(3) + ")";
              } else {
                g.fillStyle = "rgba(" + palette.tail + "," + (alpha * 0.85).toFixed(3) + ")";
              }
              g.fillText(st.chars[c], st.x, cy);
            }
          }
          g.restore();

          // 3) 顶沿解码微像素碎粒
          for (var si = sparks.length - 1; si >= 0; si--) {
            var sp = sparks[si];
            if (dt > 0) {
              sp.life += dt;
              if (sp.life >= sp.max) { sparks.splice(si, 1); continue; }
              sp.vy += 88 * dt;
              sp.x += sp.vx * dt;
              sp.y += sp.vy * dt;
            }
            var sa = (1 - sp.life / sp.max) * 0.78 * baseVis;
            g.fillStyle = "rgba(" + palette.spark + "," + sa.toFixed(3) + ")";
            g.fillRect(sp.x - sp.s / 2, sp.y - sp.s / 2, sp.s, sp.s);
          }

          // 4) 光标上方的解码字符：贴着正在写的字坠落，极低透明度不遮正文
          if (caretGlyphs.length) {
            g.save();
            g.font = '600 9.5px "Cascadia Code", Consolas, "Courier New", monospace';
            g.textAlign = "center";
            g.textBaseline = "middle";
            for (var gi = caretGlyphs.length - 1; gi >= 0; gi--) {
              var gl = caretGlyphs[gi];
              if (dt > 0) {
                gl.life += dt;
                if (gl.life >= gl.max) { caretGlyphs.splice(gi, 1); continue; }
                gl.y += gl.vy * dt;
              }
              var ga = clamp01(1 - gl.life / gl.max) * 0.34 * baseVis;
              g.fillStyle = "rgba(" + (gl.life < 0.08 ? palette.head : palette.tail) + "," + ga.toFixed(3) + ")";
              g.fillText(gl.ch, gl.x, Math.min(gl.y, caret.y - 2));
            }
            g.restore();
          }

          // 5) 发送塌缩：一条自光标横扫而出的解码扫描线
          if (dt > 0) collapse = Math.max(0, collapse - dt * 1.6);
          if (collapse > 0.01) {
            var cw = Math.min(size.cardW - 20, 120 + (1 - collapse) * size.cardW);
            var cxc = caret.on ? caret.x : size.ox + size.cardW / 2;
            var cx0 = Math.max(size.ox + 12, cxc - cw / 2);
            var cx1 = Math.min(size.ox + size.cardW - 12, cxc + cw / 2);
            var cgrad = g.createLinearGradient(cx0, collapseY, cx1, collapseY);
            cgrad.addColorStop(0, "rgba(" + palette.scan + ",0)");
            cgrad.addColorStop(0.5, "rgba(" + palette.scan + "," + (0.5 * collapse).toFixed(3) + ")");
            cgrad.addColorStop(1, "rgba(" + palette.scan + ",0)");
            g.strokeStyle = cgrad;
            g.lineWidth = 1.6;
            g.beginPath();
            g.moveTo(cx0, collapseY);
            g.lineTo(cx1, collapseY);
            g.stroke();
          }
        },

        count: function () { return streams.length + sparks.length + caretGlyphs.length + (collapse > 0.05 ? 1 : 0); },

        destroy: function () {
          streams = [];
          sparks = [];
          caretGlyphs = [];
        }
      };

      rebuild();
      return inst;
    }
  });
})();

/**
 * 新增皮肤 · 夜之城 2077（赛博朋克意境）
 *
 * 形态：卡片外缘精密 HUD 切角支架、双轨霓虹数据流脉冲（赛博青 / 夜城洋红 / 2077 赛博黄）
 *       沿圆角边框环绕游走，附带极克制的角落遥测刻度与偶发全息轻故障线。
 * 交互：打字触发「超频电弧」充能脉冲与极短色差微颤；指针靠近时光学准星顺边扫瞄跟随。
 */
(function () {
  "use strict";

  var CARD_RADIUS = 26;

  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

  AgpSkins.register({
    id: "cyberpunk",
    name: "夜之城 2077",
    group: "西式与科幻",
    hint: "赛博 HUD 折角 · 霓虹双脉冲 · 超频微颤",
    swatch: "linear-gradient(135deg,#00f0ff 0%,#fcee0a 52%,#ff2a85 100%)",

    palettes: {
      // 浅色：未来荒坂白机甲风格（电光青 + 工业金黄 + 霓虹洋红）
      light: {
        cyan: "0,152,188",
        yellow: "214,154,0",
        magenta: "224,38,112",
        hud: "74,98,118",
        alpha: 0.88
      },
      // 深色：纯正 Cyberpunk 2077 霓虹夜城配色
      dark: {
        cyan: "0,240,255",
        yellow: "252,238,10",
        magenta: "255,42,133",
        hud: "126,184,210",
        alpha: 0.96
      }
    },

    init: function (api) {
      var g = api.g;
      var size = api.size;
      var palette = api.palette;
      var intensity = api.intensity;

      var charge = 0;       // 打字充能，0..1
      var glitch = 0;       // 短暂色差轻颤时长
      var phase = 0;
      var hover = null;
      var reticle = { x: 0, y: 0, alpha: 0 };
      // —— 光标交互：字旁出现极细充能刻度；发送时超频，一圈黄光扫过边框 ——
      var caret = { on: false, x: 0, y: 0 };
      var overdrive = 0;
      var caretTicks = [];

      var trackPath = null;
      var trackKey = "";

      function roundRectPath(x, y, w, h, r) {
        var p = new Path2D();
        if (typeof p.roundRect === "function") {
          p.roundRect(x, y, w, h, r);
          return p;
        }
        var rr = Math.min(r, w / 2, h / 2);
        p.moveTo(x + rr, y);
        p.lineTo(x + w - rr, y);
        p.quadraticCurveTo(x + w, y, x + w, y + rr);
        p.lineTo(x + w, y + h - rr);
        p.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
        p.lineTo(x + rr, y + h);
        p.quadraticCurveTo(x, y + h, x, y + h - rr);
        p.lineTo(x, y + rr);
        p.quadraticCurveTo(x, y, x + rr, y);
        p.closePath();
        return p;
      }

      function getTrack() {
        var key = size.ox + ":" + size.baseY + ":" + size.cardW + ":" + size.cardH;
        if (!trackPath || trackKey !== key) {
          trackPath = roundRectPath(size.ox - 1.5, size.baseY - 1.5, size.cardW + 3, size.cardH + 3, CARD_RADIUS + 1.5);
          trackKey = key;
        }
        return trackPath;
      }

      /** 把归一化进度 u ∈ [0,1) 映射到卡片外圈圆角矩形周长上的点 */
      function perimeterPoint(u) {
        var x = size.ox - 1.5;
        var y = size.baseY - 1.5;
        var w = size.cardW + 3;
        var h = size.cardH + 3;
        var r = Math.min(CARD_RADIUS + 1.5, w / 2, h / 2);
        var sw = Math.max(0, w - 2 * r);
        var sh = Math.max(0, h - 2 * r);
        var arc = 0.5 * Math.PI * r;
        var total = 2 * sw + 2 * sh + 4 * arc;
        var d = (((u % 1) + 1) % 1) * total;

        if (d < sw) return { x: x + r + d, y: y };
        d -= sw;
        if (d < arc) {
          var a1 = -Math.PI / 2 + (d / arc) * (Math.PI / 2);
          return { x: x + w - r + Math.cos(a1) * r, y: y + r + Math.sin(a1) * r };
        }
        d -= arc;
        if (d < sh) return { x: x + w, y: y + r + d };
        d -= sh;
        if (d < arc) {
          var a2 = (d / arc) * (Math.PI / 2);
          return { x: x + w - r + Math.cos(a2) * r, y: y + h - r + Math.sin(a2) * r };
        }
        d -= arc;
        if (d < sw) return { x: x + w - r - d, y: y + h };
        d -= sw;
        if (d < arc) {
          var a3 = Math.PI / 2 + (d / arc) * (Math.PI / 2);
          return { x: x + r + Math.cos(a3) * r, y: y + h - r + Math.sin(a3) * r };
        }
        d -= arc;
        if (d < sh) return { x: x, y: y + h - r - d };
        d -= sh;
        var a4 = Math.PI + (d / Math.max(1, arc)) * (Math.PI / 2);
        return { x: x + r + Math.cos(a4) * r, y: y + r + Math.sin(a4) * r };
      }

      function nearestBorder(px, py) {
        var l = size.ox - 1.5, t = size.baseY - 1.5;
        var r = l + size.cardW + 3, b = t + size.cardH + 3;
        var cx = Math.max(l, Math.min(r, px));
        var cy = Math.max(t, Math.min(b, py));
        if (px > l && px < r && py > t && py < b) {
          var m = Math.min(px - l, r - px, py - t, b - py);
          if (m === py - t) cy = t;
          else if (m === b - py) cy = b;
          else if (m === px - l) cx = l;
          else cx = r;
        }
        return { x: cx, y: cy };
      }

      /** 绘制四角精密赛博 HUD 切角支架与遥测刻度 */
      function drawHudCorners(baseVis, gx) {
        var l = size.ox - 6;
        var t = size.baseY - 6;
        var r = size.ox + size.cardW + 6;
        var b = size.baseY + size.cardH + 6;
        var cut = 8;
        var arm = 18;
        var a = (0.48 + 0.34 * charge) * baseVis;

        g.save();
        g.lineCap = "square";
        g.lineJoin = "miter";

        // 左上角：赛博青切角 + 微型状态刻度条
        g.strokeStyle = "rgba(" + palette.cyan + "," + a.toFixed(3) + ")";
        g.lineWidth = 1.4;
        g.beginPath();
        g.moveTo(l + gx, t + arm);
        g.lineTo(l + gx, t + cut);
        g.lineTo(l + cut + gx, t);
        g.lineTo(l + arm + 10 + gx, t);
        g.stroke();

        // 右上角：2077 赛博黄装饰短轨
        g.strokeStyle = "rgba(" + palette.yellow + "," + (a * 0.95).toFixed(3) + ")";
        g.lineWidth = 1.6;
        g.beginPath();
        g.moveTo(r - arm - 12 - gx, t);
        g.lineTo(r - cut - gx, t);
        g.lineTo(r - gx, t + cut);
        g.lineTo(r - gx, t + arm);
        g.stroke();

        // 左下角：洋红切角
        g.strokeStyle = "rgba(" + palette.magenta + "," + (a * 0.85).toFixed(3) + ")";
        g.lineWidth = 1.3;
        g.beginPath();
        g.moveTo(l - gx, b - arm);
        g.lineTo(l - gx, b - cut);
        g.lineTo(l + cut - gx, b);
        g.lineTo(l + arm - gx, b);
        g.stroke();

        // 右下角：青色切角
        g.strokeStyle = "rgba(" + palette.cyan + "," + (a * 0.85).toFixed(3) + ")";
        g.lineWidth = 1.3;
        g.beginPath();
        g.moveTo(r - arm + gx, b);
        g.lineTo(r - cut + gx, b);
        g.lineTo(r + gx, b - cut);
        g.lineTo(r + gx, b - arm);
        g.stroke();

        // 顶部左侧极细遥测标签与动态充能小格（保持小巧锐利）
        g.font = '600 9px "Cascadia Code", Consolas, monospace';
        g.fillStyle = "rgba(" + palette.hud + "," + (0.58 * baseVis).toFixed(3) + ")";
        g.fillText("NC//77", l + arm + 16, t + 3);

        var bars = 4;
        var litBars = Math.max(1, Math.round((0.35 + 0.65 * Math.max(intensity * 0.6, charge)) * bars));
        for (var i = 0; i < bars; i++) {
          g.fillStyle = i < litBars
            ? "rgba(" + (i === bars - 1 ? palette.magenta : palette.yellow) + "," + (0.76 * baseVis).toFixed(3) + ")"
            : "rgba(" + palette.hud + "," + (0.20 * baseVis).toFixed(3) + ")";
          g.fillRect(r - arm - 42 + i * 6, t - 3, 4, 3);
        }
        g.restore();
      }

      /** 绘制沿周长游走的霓虹能量流脉冲 */
      function drawPulsePacket(uHead, span, rgb, baseVis, width) {
        var segs = 16;
        g.save();
        g.lineCap = "round";
        for (var i = 0; i < segs; i++) {
          var t0 = uHead - span * ((i + 1) / segs);
          var t1 = uHead - span * (i / segs);
          var p0 = perimeterPoint(t0);
          var p1 = perimeterPoint(t1);
          var fade = 1 - i / segs;
          var a = Math.pow(fade, 1.5) * baseVis;
          g.strokeStyle = "rgba(" + rgb + "," + a.toFixed(3) + ")";
          g.lineWidth = width * (0.45 + 0.55 * fade);
          g.beginPath();
          g.moveTo(p0.x, p0.y);
          g.lineTo(p1.x, p1.y);
          g.stroke();
        }
        // 脉冲头部高亮电弧点
        var head = perimeterPoint(uHead);
        var glow = g.createRadialGradient(head.x, head.y, 0, head.x, head.y, 9);
        glow.addColorStop(0, "rgba(" + rgb + "," + (0.95 * baseVis).toFixed(3) + ")");
        glow.addColorStop(1, "rgba(" + rgb + ",0)");
        g.fillStyle = glow;
        g.beginPath();
        g.arc(head.x, head.y, 9, 0, Math.PI * 2);
        g.fill();
        g.restore();
      }

      var inst = {
        resize: function (s) {
          size = s;
          trackPath = null;
        },

        onTheme: function (p) { palette = p; },
        onIntensity: function (v) { intensity = v; },

        onInput: function (len, delta) {
          if (len <= 0) return;
          charge = Math.min(1, charge + 0.5);
          glitch = 0.14; // 极短暂 140ms 边角色差微颤
          // 光标旁：每次新增字符冒出一枚极小的数据刻度
          if (caret.on && typeof delta === "number" && delta > 0 && caretTicks.length < 10) {
            caretTicks.push({
              x: caret.x + (rnd() - 0.5) * 16,
              y: caret.y - 18 - rnd() * 6,
              len: 3 + rnd() * 4,
              life: 0,
              max: 0.28 + rnd() * 0.2
            });
          }
        },

        onCaret: function (x, y) {
          caret.on = true;
          caret.x = x;
          caret.y = y;
        },

        onBlur: function () {
          caret.on = false;
        },

        /** 回车发送：超频放电，黄色光弧沿边框扫过一圈 */
        onSubmit: function () {
          charge = 1;
          overdrive = 1;
          glitch = 0.18;
        },

        onHover: function (x, y) { hover = { x: x, y: y }; },
        onLeave: function () { hover = null; },

        tick: function (dt, time) {
          if (!size.cardW) return;
          if (dt > 0) {
            charge = Math.max(0, charge - dt * 1.15);
            glitch = Math.max(0, glitch - dt);
            overdrive = Math.max(0, overdrive - dt * 0.9);
            phase += dt * (0.095 + 0.075 * intensity + charge * 0.24);
          }

          var baseVis = (0.56 + 0.44 * intensity) * palette.alpha;
          var track = getTrack();
          var gx = glitch > 0 ? Math.sin(time * 95) * 2.2 : 0;

          // 1) 外框微弱电路底轨
          g.save();
          g.strokeStyle = "rgba(" + palette.cyan + "," + ((0.14 + 0.16 * charge) * baseVis).toFixed(3) + ")";
          g.lineWidth = 1;
          g.stroke(track);
          g.restore();

          // 2) 双轨相向/追逐霓虹能量脉冲
          var u1 = dt > 0 ? phase : 0.14;
          var u2 = dt > 0 ? (phase * 0.78 + 0.52) : 0.66;
          drawPulsePacket(u1, 0.14 + charge * 0.06, palette.cyan, baseVis, 2.2);
          drawPulsePacket(u2, 0.11 + charge * 0.05, palette.magenta, baseVis * 0.9, 1.9);

          // 充能高时追加一道 2077 赛博黄超频短脉冲
          if (charge > 0.22) {
            drawPulsePacket(-u1 * 1.35 + 0.3, 0.09, palette.yellow, charge * baseVis, 2.0);
          }

          // 2.5) 发送超频：一道赛博黄光弧沿卡片边框整体扫过
          if (overdrive > 0.01) {
            drawPulsePacket(1 - overdrive, 0.22, palette.yellow, overdrive * baseVis, 3.2);
          }

          // 2.6) 光标旁的充能刻度：四小格 + 一条极细进度线，随输入充能
          for (var ti2 = caretTicks.length - 1; ti2 >= 0; ti2--) {
            var ck = caretTicks[ti2];
            if (dt > 0) {
              ck.life += dt;
              if (ck.life >= ck.max) { caretTicks.splice(ti2, 1); continue; }
            }
            var cka = clamp01(1 - ck.life / ck.max) * 0.7 * baseVis;
            g.fillStyle = "rgba(" + palette.yellow + "," + cka.toFixed(3) + ")";
            g.fillRect(ck.x, ck.y, 1, ck.len);
          }
          if (caret.on) {
            var tickY = caret.y - 20;
            var tickX0 = caret.x - 12;
            var lit = Math.max(0, Math.min(1, charge));
            g.save();
            for (var bi = 0; bi < 4; bi++) {
              var onBar = lit > (bi + 0.5) / 4;
              g.fillStyle = onBar
                ? "rgba(" + (bi === 3 ? palette.magenta : palette.cyan) + "," + (0.55 * baseVis).toFixed(3) + ")"
                : "rgba(" + palette.hud + "," + (0.18 * baseVis).toFixed(3) + ")";
              g.fillRect(tickX0 + bi * 5, tickY, 3.2, 3);
            }
            g.fillStyle = "rgba(" + palette.hud + "," + (0.16 * baseVis).toFixed(3) + ")";
            g.fillRect(tickX0, tickY + 5, 18.2, 1);
            g.fillStyle = "rgba(" + palette.yellow + "," + (0.5 * baseVis).toFixed(3) + ")";
            g.fillRect(tickX0, tickY + 5, 18.2 * lit, 1);
            g.restore();
          }

          // 3) 四角精密 HUD 折角与刻度
          drawHudCorners(baseVis, gx);

          // 4) 极克制的顶部外沿短故障扫描线（仅在打字轻颤或低频周期触发，绝不越入输入正文）
          if (glitch > 0.02 || Math.sin(time * 0.9) > 0.985) {
            var yLine = size.baseY - 12 - (Math.abs(Math.sin(time * 31)) * 18);
            var xStart = size.ox + 44 + Math.abs(Math.cos(time * 17)) * Math.max(20, size.cardW - 140);
            var segLen = 28 + charge * 36;
            g.fillStyle = "rgba(" + palette.cyan + "," + (0.48 * baseVis).toFixed(3) + ")";
            g.fillRect(xStart + gx, yLine, segLen, 1.2);
            g.fillStyle = "rgba(" + palette.magenta + "," + (0.42 * baseVis).toFixed(3) + ")";
            g.fillRect(xStart - gx + 4, yLine + 2.2, segLen * 0.65, 1);
          }

          // 5) 指针光学准星顺边跟随
          if (hover) {
            var bp = nearestBorder(hover.x, hover.y);
            if (reticle.alpha < 0.02) { reticle.x = bp.x; reticle.y = bp.y; }
            else if (dt > 0) {
              var k = Math.min(1, dt * 12);
              reticle.x += (bp.x - reticle.x) * k;
              reticle.y += (bp.y - reticle.y) * k;
            }
            if (dt > 0) reticle.alpha = Math.min(1, reticle.alpha + dt * 5);
          } else if (dt > 0) {
            reticle.alpha = Math.max(0, reticle.alpha - dt * 3.5);
          }

          if (reticle.alpha > 0.02) {
            var ra = reticle.alpha * 0.8 * baseVis;
            var rg = g.createRadialGradient(reticle.x, reticle.y, 0, reticle.x, reticle.y, 54);
            rg.addColorStop(0, "rgba(" + palette.yellow + "," + ra.toFixed(3) + ")");
            rg.addColorStop(0.45, "rgba(" + palette.cyan + "," + (ra * 0.35).toFixed(3) + ")");
            rg.addColorStop(1, "rgba(" + palette.cyan + ",0)");
            g.strokeStyle = rg;
            g.lineWidth = 2.4;
            g.stroke(track);

            // 微型光学十字准星
            g.strokeStyle = "rgba(" + palette.yellow + "," + ra.toFixed(3) + ")";
            g.lineWidth = 1;
            g.beginPath();
            g.moveTo(reticle.x - 5, reticle.y);
            g.lineTo(reticle.x + 5, reticle.y);
            g.moveTo(reticle.x, reticle.y - 5);
            g.lineTo(reticle.x, reticle.y + 5);
            g.stroke();
          }
        },

        count: function () { return (charge > 0.22 ? 3 : 2) + caretTicks.length + (overdrive > 0.05 ? 1 : 0); },

        destroy: function () {
          trackPath = null;
          caretTicks = [];
        }
      };

      return inst;
    }
  });
})();


  /* ---------------- 生产环境挂载 ---------------- */

  var LS_ENABLED = "agp-input-skin-enabled";
  var LS_SKIN = "agp-input-skin-id";
  var LS_THEME = "agp-input-skin-theme";
  var LS_INTENSITY = "agp-input-skin-intensity";
  // 宿主主界面 origin 带随机端口（https://127.0.0.1:<每次启动不同>），localStorage 按 origin 隔离，
  // 重启后读不到旧值。cookie 只按主机作用、不区分端口，Electron 的 Cookies 库又会持久化，因此用它做主存储。
  var CK_NAME = "agp-input-skin";
  var themePref = "auto";   // 用户选择的主题偏好（auto = 跟随宿主），避免把解析后的 light/dark 写死

  function lsGet(k, d) {
    try { var v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; }
  }
  function lsSet(k, v) {
    try { localStorage.setItem(k, String(v)); } catch (e) { /* 隐私模式忽略 */ }
  }

  /** 读 cookie：enabled|skinId|intensity|theme */
  function ckGet() {
    try {
      var all = String(document.cookie || "").split(";");
      for (var i = 0; i < all.length; i++) {
        var part = all[i].replace(/^\s+/, "");
        if (part.indexOf(CK_NAME + "=") === 0) {
          var f = decodeURIComponent(part.slice(CK_NAME.length + 1)).split("|");
          if (f.length >= 2 && f[1]) return {
            enabled: f[0] !== "0",
            id: f[1],
            intensity: Number(f[2]) || 0.7,
            theme: f[3] === "dark" || f[3] === "light" ? f[3] : "auto"
          };
        }
      }
    } catch (e) { /* 读不到按无记录处理 */ }
    return null;
  }

  function ckSet(st) {
    try {
      var v = (st.enabled ? "1" : "0") + "|" + st.id + "|" + st.intensity + "|" + (st.theme || "auto");
      document.cookie = CK_NAME + "=" + encodeURIComponent(v) + "; path=/; max-age=31536000; SameSite=Lax";
    } catch (e) { /* cookie 被禁用时退回 localStorage */ }
  }

  /** 保存皮肤设置：cookie 为主（跨端口、跨重启），localStorage 双写兼容旧版本 */
  function persist() {
    var st = AgpSkins.getState();
    ckSet({ enabled: st.enabled, id: st.skinId, intensity: st.intensity, theme: themePref });
    lsSet(LS_ENABLED, st.enabled ? "1" : "0");
    lsSet(LS_SKIN, st.skinId);
    lsSet(LS_THEME, themePref);
    lsSet(LS_INTENSITY, st.intensity);
  }

  /** 设置图标：双星芒（主星更大，24px 下也能一眼看出「动效」；不再借用初雪的雪花） */
  function sparkleSvg() {
    return '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M6.5 2.3l1.05 3.15 3.15 1.05-3.15 1.05L6.5 10.7 5.45 7.55 2.3 6.5l3.15-1.05z"/>' +
      '<path d="M12.1 8.7l.68 1.92 1.92.68-1.92.68-.68 1.92-.68-1.92-1.92-.68 1.92-.68z"/>' +
      '</svg>';
  }

  /** 启用时在图标右下叠一个当前皮肤色的小圆点，一眼看出「现在用的是哪套」 */
  function dotHtml(st) {
    if (!st.enabled) return "";
    var list = AgpSkins.list();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === st.skinId) return '<i class="agp-dot" style="background:' + list[i].swatch + '"></i>';
    }
    return "";
  }

  /** 跟随宿主主题：优先 data-theme，其次色彩方案 */
  function detectTheme() {
    try {
      var el = document.documentElement;
      var t = (el.getAttribute("data-theme") || "").toLowerCase();
      if (t === "dark" || t === "light") return t;
      if (document.body) {
        t = (document.body.getAttribute("data-theme") || "").toLowerCase();
        if (t === "dark" || t === "light") return t;
      }
      // 宿主没写 data-theme 时按页面背景亮度判断，IDE 深色主题下更可靠
      var bg = getComputedStyle(document.body).backgroundColor || "";
      var m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        var lum = Number(m[1]) * 0.299 + Number(m[2]) * 0.587 + Number(m[3]) * 0.114;
        if (lum < 110) return "dark";
      }
      var pref = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)");
      if (pref && pref.matches) return "dark";
    } catch (e) { /* 忽略 */ }
    return "light";
  }

  var CARD_SEL = '[data-testid="agent-input-box"]';

  /** 元素是否真正渲染在页面上（隐藏的输入卡片不挂皮肤） */
  function isVisible(el) {
    return el.getClientRects().length > 0 && el.offsetWidth > 0 && el.offsetHeight > 0;
  }

  /**
   * 找到应挂皮肤的输入卡片：页面里可能同时有多个 agent-input-box（含隐藏的），优先取第一个可见的；
   * 都不可见时退回第一个匹配（例如页面在后台、尚未布局），等它显示或被替换时再由自愈检查纠正。
   */
  function findCard() {
    var list = document.querySelectorAll(CARD_SEL);
    for (var i = 0; i < list.length; i++) {
      if (isVisible(list[i])) return list[i];
    }
    return list[0] || null;
  }

  /**
   * 确保卡片有一份可用的定位上下文，供画布层与按钮绝对定位。
   * 不再给卡片写 id：挂载改为直接传元素，换卡片后旧节点残留同名 id 反而会造成重复 id。
   */
  function prepareCard(card) {
    try {
      var pos = getComputedStyle(card).position;
      if (pos === "static") card.style.position = "relative";
    } catch (e) { /* 忽略 */ }
  }

  function findInput(card) {
    var inputs = card.querySelectorAll("textarea, [contenteditable='true']");
    for (var i = 0; i < inputs.length; i++) {
      if (isVisible(inputs[i])) return inputs[i];
    }
    return inputs[0] || null;
  }

  // 当前挂载的卡片：宿主替换节点后据此判断是否需要把皮肤与按钮搬到新卡片
  var mountedCard = null;

  /* ---------------- 输入区右上角的小控件：开关 + 切换 ---------------- */

  var CSS = [
    "#agp-skin-toggle{position:absolute;right:10px;width:24px;height:24px;padding:0;border:0;",
    "border-radius:50%;background:transparent;color:var(--agp-icon,#7d8794);font-size:13px;line-height:24px;cursor:pointer;",
    // 按钮常驻：默认半透明（深浅色主题都看得见），卡片悬停 / 按钮聚焦 / 动画开启时完全不透明
    "opacity:.55;transition:opacity .18s ease,background .18s ease;z-index:3}",
    "[data-testid='agent-input-box']:hover #agp-skin-toggle,#agp-skin-toggle:focus-visible,#agp-skin-toggle.on{opacity:1}",
    "#agp-skin-toggle:hover{background:rgba(120,140,170,.14)}",
    // 菜单挂在 body 上做 fixed 浮层：不会被输入卡片的 overflow 裁掉，也不会被卡片层级压住
    ".agp-skin-menu{position:fixed;z-index:2147483646;width:196px;padding:6px;box-sizing:border-box;border-radius:12px;",
    "border:1px solid var(--agp-border,rgba(20,40,70,.10));background:var(--agp-bg,#fff);color:var(--agp-fg,#25303f);",
    "box-shadow:0 14px 38px rgba(12,24,45,.28);font:13px/1.45 system-ui,'PingFang SC','Microsoft YaHei',sans-serif;",
    "display:none;flex-direction:column;max-height:min(62vh,420px);overflow:auto;overscroll-behavior:contain}",
    ".agp-skin-menu.open{display:flex}",
    ".agp-skin-menu .head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 6px 7px;",
    "font-size:12px;font-weight:600;letter-spacing:.03em;opacity:.72}",
    ".agp-skin-menu .head .x{width:20px;height:20px;padding:0;border:0;border-radius:6px;background:transparent;",
    "color:inherit;font-size:14px;line-height:20px;cursor:pointer;opacity:.8}",
    ".agp-skin-menu .head .x:hover{background:var(--agp-hover,rgba(90,120,170,.10));opacity:1}",
    ".agp-skin-menu .row{display:flex;align-items:center;gap:9px;width:100%;padding:7px 8px;border:0;border-radius:8px;",
    "background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background .12s ease}",
    ".agp-skin-menu .row:hover{background:var(--agp-hover,rgba(90,120,170,.10))}",
    ".agp-skin-menu .row.active{background:var(--agp-active,rgba(120,160,220,.18));font-weight:600}",
    ".agp-skin-menu .sw{width:13px;height:13px;border-radius:50%;flex:0 0 auto;box-shadow:inset 0 0 0 1px rgba(255,255,255,.35)}",
    ".agp-skin-menu .check{margin-left:auto;font-size:11px;opacity:.75}",
    ".agp-skin-menu .sep{height:1px;margin:4px 6px;background:var(--agp-border,rgba(20,40,70,.10))}",
    ".agp-skin-menu .row .ico{width:13px;text-align:center;font-size:12px;opacity:.85}",
    // 设置图标改为星芒 SVG，按钮内居中；启用时右下角叠当前皮肤色小点
    "#agp-skin-toggle{display:flex;align-items:center;justify-content:center}",
    "#agp-skin-toggle[hidden]{display:none}",
    "#agp-skin-toggle svg{display:block}",
    "#agp-skin-toggle .agp-dot{position:absolute;right:3px;bottom:3px;width:4px;height:4px;border-radius:50%;box-shadow:0 0 0 1px rgba(255,255,255,.7)}"
  ].join("");

  // 按钮与刷新函数留引用：换卡片时直接搬按钮，挂载后同步一次开关状态
  var toggleBtn = null;
  var paintUI = null;
  var positionToggle = null;
  var toggleObs = null;
  // document / window 级监听的解绑函数，重复注入前由 destroy 统一清理
  var uiCleanups = [];

  /** 注册一个全局监听并记下解绑方式 */
  function listen(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    uiCleanups.push(function () { target.removeEventListener(type, fn, opts); });
  }

  function buildUI(card, input) {
    if (toggleObs) {
      toggleObs.disconnect();
      toggleObs.observe(card);
      if (input) toggleObs.observe(input);
    }
    // 按钮已建过：不在当前卡片里就搬过去（宿主替换卡片后旧节点连同按钮一起被移除）
    if (toggleBtn) {
      if (toggleBtn.parentNode !== card) card.appendChild(toggleBtn);
      positionToggle(card, input);
      return;
    }
    var style = document.createElement("style");
    style.id = "agp-skin-style";
    style.textContent = CSS;
    document.head.appendChild(style);

    var btn = document.createElement("button");
    btn.id = "agp-skin-toggle";
    btn.type = "button";
    btn.title = "输入框动画皮肤";
    btn.setAttribute("aria-haspopup", "menu");
    btn.setAttribute("aria-expanded", "false");
    btn.innerHTML = sparkleSvg();

    // 浮层挂在 body 上，脱离卡片布局
    var menu = document.createElement("div");
    menu.className = "agp-skin-menu";
    menu.setAttribute("role", "menu");
    document.body.appendChild(menu);

    /** 按主题给浮层配色，避免深色界面里一块死白 */
    function applyTheme() {
      var dark = detectTheme() === "dark";
      menu.style.setProperty("--agp-bg", dark ? "#252b35" : "#ffffff");
      menu.style.setProperty("--agp-fg", dark ? "#e7ecf3" : "#25303f");
      menu.style.setProperty("--agp-border", dark ? "rgba(255,255,255,.10)" : "rgba(20,40,70,.10)");
      menu.style.setProperty("--agp-hover", dark ? "rgba(255,255,255,.08)" : "rgba(90,120,170,.10)");
      menu.style.setProperty("--agp-active", dark ? "rgba(120,160,220,.26)" : "rgba(120,160,220,.18)");
    }

    /** 贴着按钮摆放，空间不够就翻到上方，并夹在视口内 */
    function place() {
      var r = btn.getBoundingClientRect();
      var mw = menu.offsetWidth || 196;
      var mh = menu.offsetHeight || 320;
      var left = Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw));
      var top = r.bottom + 8;
      if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 8);
      menu.style.left = Math.round(left) + "px";
      menu.style.top = Math.round(top) + "px";
    }

    function close() {
      if (!menu.classList.contains("open")) return;
      menu.classList.remove("open");
      btn.setAttribute("aria-expanded", "false");
    }

    function paint() {
      var st = AgpSkins.getState();
      btn.classList.toggle("on", st.enabled);
      btn.innerHTML = sparkleSvg() + dotHtml(st);
      // 悬停提示带上当前皮肤名，回答「这个按钮现在是什么状态」
      var nameNow = "";
      AgpSkins.list().forEach(function (s) { if (s.id === st.skinId) nameNow = s.name; });
      btn.title = "输入框动画" + (nameNow ? " · " + nameNow : "") + (st.enabled ? "" : "（已关闭）");
      menu.innerHTML = "";

      var head = document.createElement("div");
      head.className = "head";
      head.innerHTML = "<span>输入框动画</span>";
      var x = document.createElement("button");
      x.type = "button";
      x.className = "x";
      x.title = "关闭菜单";
      x.setAttribute("aria-label", "关闭菜单");
      x.textContent = "×";
      x.addEventListener("click", function (e) { e.stopPropagation(); close(); });
      head.appendChild(x);
      menu.appendChild(head);

      AgpSkins.list().forEach(function (s) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "row" + (s.id === st.skinId && st.enabled ? " active" : "");
        b.setAttribute("role", "menuitemradio");
        b.setAttribute("aria-checked", s.id === st.skinId && st.enabled ? "true" : "false");
        b.innerHTML = '<span class="sw" style="background:' + s.swatch + '"></span><span>' + s.name + "</span>" +
          (s.id === st.skinId && st.enabled ? '<span class="check">✓</span>' : "");
        b.addEventListener("click", function (e) {
          e.stopPropagation();
          AgpSkins.setSkin(s.id);
          AgpSkins.setEnabled(true);
          persist();
          paint();
          close();
        });
        menu.appendChild(b);
      });

      var sep = document.createElement("div");
      sep.className = "sep";
      menu.appendChild(sep);

      var off = document.createElement("button");
      off.type = "button";
      off.className = "row";
      off.innerHTML = '<span class="ico">' + (st.enabled ? "✕" : "◉") + "</span><span>" + (st.enabled ? "关闭动画" : "开启动画") + "</span>";
      off.addEventListener("click", function (e) {
        e.stopPropagation();
        var on = !AgpSkins.getState().enabled;
        AgpSkins.setEnabled(on);
        persist();
        paint();
        close();
      });
      menu.appendChild(off);
    }

    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (menu.classList.contains("open")) { close(); return; }
      applyTheme();
      paint();
      menu.classList.add("open");
      btn.setAttribute("aria-expanded", "true");
      place();
    });

    // 点菜单外任意位置关闭（用 pointerdown 更早于宿主的其它点击处理）
    listen(document, "pointerdown", function (e) {
      if (!menu.classList.contains("open")) return;
      if (menu.contains(e.target) || btn.contains(e.target)) return;
      close();
    }, true);
    listen(document, "keydown", function (e) { if (e.key === "Escape") close(); });
    listen(window, "resize", close);
    listen(window, "resize", scheduleCheck);
    listen(window, "scroll", close, true);

    toggleBtn = btn;
    paintUI = paint;
    card.appendChild(btn);
    // #217：跨工作区横幅插在输入区上方，不能再按整张卡片顶部定位。保留卡片直系子节点，避免修改编辑器正文。
    positionToggle = function (box, editor) {
      var rect = box.getBoundingClientRect();
      if (!editor || !isVisible(editor) || !rect.height) {
        if (!btn.hidden) btn.hidden = true;
        close();
        return;
      }
      // 视口差值换回卡片局部坐标，抵消缩放、边框与卡片自身滚动。
      var offset = (editor.getBoundingClientRect().top - rect.top) * box.offsetHeight / rect.height;
      var top = Math.max(8, Math.ceil(offset - box.clientTop + box.scrollTop)) + "px";
      if (btn.style.top !== top) btn.style.top = top;
      if (btn.hidden) btn.hidden = false;
      if (menu.classList.contains("open")) place();
    };
    positionToggle(card, input);
  }

  /** 首次挂载：启动宿主画布、建按钮、恢复用户设置 */
  function mount(card) {
    prepareCard(card);
    var input = findInput(card);
    AgpSkins.boot({ card: card, input: input });
    buildUI(card, input);

    // cookie 优先（跨端口、跨重启）；没有时读 localStorage 旧值，并立刻迁移进 cookie
    var saved = ckGet();
    var enabled = saved ? saved.enabled : lsGet(LS_ENABLED, "1") !== "0";
    var skin = saved ? saved.id : lsGet(LS_SKIN, "first-snow");
    var theme = saved ? saved.theme : lsGet(LS_THEME, "auto");
    var intens = saved ? saved.intensity : (Number(lsGet(LS_INTENSITY, "0.7")) || 0.7);
    themePref = theme;
    AgpSkins.setIntensity(intens);
    AgpSkins.setTheme(theme === "auto" ? detectTheme() : theme);
    AgpSkins.setSkin(skin);
    AgpSkins.setEnabled(enabled);
    // 把恢复结果写回：既迁移旧 localStorage，也保证 cookie 里始终是「用户偏好」而不是解析后的主题。
    // id 用实际生效的皮肤（旧版本记录里可能已是删除的皮肤，applySkin 会回退到第一套）
    var applied = AgpSkins.getState();
    ckSet({ enabled: applied.enabled, id: applied.skinId, intensity: applied.intensity, theme: theme });
    // 与点击菜单后同一套刷新：保证刷新页面后按钮的开关态（.on / 图标）与已保存设置一致
    if (paintUI) paintUI();
    mountedCard = card;
  }

  /**
   * 自愈检查（每帧至多一次）：
   *   - 还没挂上：找到卡片就首次挂载；
   *   - 已挂卡片仍可见时只检查卡片内部，横幅增删无需重新挂载；
   *   - 否则（宿主开始对话 / 切换会话替换了卡片节点，或卡片被藏起）：把同一套皮肤与按钮搬到当前可见的卡片。
   */
  function check() {
    var c = mountedCard;
    var alive = !!c && c.isConnected;
    if (alive && isVisible(c)) {
      // 卡片还在且可见：只有画布层 / 输入框 / 按钮被宿主重绘掉时才原地补挂
      var input = findInput(c);
      if (!toggleBtn || toggleBtn.parentNode !== c || !AgpSkins.isAttachedTo(c, input)) relocate(c);
      else positionToggle(c, input);
      return;
    }
    var next = findCard();
    if (!next) return;
    if (!c) { mount(next); return; }
    if (next === c) return;
    // 原卡片仍在、只是暂时被藏起，而且也没有可见的新卡片：先不动，避免在几个隐藏卡片之间来回搬
    if (alive && !isVisible(next)) return;
    relocate(next);
  }

  /** 把同一套皮肤画布层与按钮搬到指定卡片（不重建实例、不重复绑定） */
  function relocate(card) {
    prepareCard(card);
    var input = findInput(card);
    AgpSkins.attach(card, input);
    buildUI(card, input);
    mountedCard = card;
  }

  // 用 MutationObserver 感知宿主的节点替换，回调里只做 rAF 节流（流式输出时 DOM 变动很频繁，同一帧只检查一次）
  var checkRaf = 0;
  function scheduleCheck() {
    if (checkRaf) return;
    checkRaf = window.requestAnimationFrame(function () {
      checkRaf = 0;
      try { check(); } catch (e) { console.warn("[agp-skills] 输入卡片挂载检查异常：", e); }
    });
  }

  var domObs = null;
  function startWatch() {
    if (window.ResizeObserver) toggleObs = new ResizeObserver(scheduleCheck);
    // 注入时 body 可能尚未就绪，退回观察 documentElement（子树同样覆盖 body）
    var root = document.body || document.documentElement;
    if (window.MutationObserver && root) {
      domObs = new MutationObserver(scheduleCheck);
      domObs.observe(root, { childList: true, subtree: true });
    }
    scheduleCheck();
  }

  /** 断开节点观察并取消待执行的检查（重复注入前清理） */
  function stopWatch() {
    if (toggleObs) { toggleObs.disconnect(); toggleObs = null; }
    if (domObs) { domObs.disconnect(); domObs = null; }
    if (checkRaf) { window.cancelAnimationFrame(checkRaf); checkRaf = 0; }
  }

  /** 移除按钮、浮层菜单、样式与全局监听（重复注入前清理） */
  function teardownUI() {
    uiCleanups.forEach(function (fn) { try { fn(); } catch (e) { /* 忽略 */ } });
    uiCleanups = [];
    toggleBtn = null;
    paintUI = null;
    positionToggle = null;
    mountedCard = null;
  }

  startWatch();


  // 记住本次注入的宿主 API，destroy 时只清理自己这一份
  var skinsApi = window.AgpSkins;
  window.__AGP_INPUT_SKINS__ = {
    AgpSkins: skinsApi,
    destroy: function () {
      // 先断开节点观察，避免清理过程中又触发自愈重挂
      try { stopWatch(); } catch (e) { /* 忽略 */ }
      // 宿主层：停 rAF、销毁皮肤实例、断开 Resize/Intersection 观察器、解绑全部监听、移除画布层
      // （用闭包内的 AgpSkins：此时 window.AgpSkins 可能已被新注入的脚本覆盖）
      try { skinsApi.teardown(); } catch (e) { /* 忽略 */ }
      // 按钮菜单挂在 document / window 上的全局监听一并解绑
      try { teardownUI(); } catch (e) { /* 忽略 */ }
      // 浮层与按钮挂在卡片/body 上，重注入时一并清掉，避免叠加
      ["agp-skin-toggle", "agp-skin-style"].forEach(function (id) {
        var n = document.getElementById(id);
        if (n && n.parentNode) n.parentNode.removeChild(n);
      });
      var menus = document.querySelectorAll(".agp-skin-menu");
      for (var i = 0; i < menus.length; i++) {
        if (menus[i].parentNode) menus[i].parentNode.removeChild(menus[i]);
      }
    }
  };
})();
