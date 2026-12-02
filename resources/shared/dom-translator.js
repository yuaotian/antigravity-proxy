/**
 * 页面内 DOM 翻译器：基于词典把界面文本节点与 placeholder/title/aria-label 精确替换为译文。
 *
 * 安全约束：
 * - 只做词典精确匹配（见 i18n-engine-core.js），不联网；跳过 script/style/pre/code/textarea、
 *   contenteditable、Monaco 编辑器、终端、role=textbox 以及对话正文/用户消息/引用与项目名容器，不改写代码、输入与对话内容；
 * - 记录被改写节点的原文，stop(true) 可完整还原为英文；切换语言时先还原再按新词典重译；
 * - MutationObserver 批处理，单次执行有时间预算，避免拖慢界面；
 * - 采集模式（collect）只记录按钮、链接、标题、菜单等控件上的未命中短文本，仅保存在页面内存，由宿主按需读取。
 * 页面内通过 Runtime.evaluate 载入（暴露 __AGP_I18N_ENGINE__），Node 单测注入假 DOM 环境。
 */
(function (root, factory) {
  let core = root && root.__AGP_I18N_CORE__;
  if (!core && typeof require === 'function') core = require('./i18n-engine-core.js');
  const api = factory(core);
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.__AGP_I18N_ENGINE__ = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (core) {
  'use strict';

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'PRE', 'CODE', 'KBD', 'SAMP', 'CANVAS', 'IFRAME', 'OBJECT', 'TEMPLATE', 'SVG']);
  const SKIP_SELECTOR = [
    '[contenteditable]:not([contenteditable=false])',
    '[data-agp-no-i18n]',
    '[translate=no]',
    '.monaco-editor',
    '.xterm',
    '[role=textbox]',
    '[data-markdown-root]',
    '[data-testid=planner-response-text]',
    '[data-testid=user-message-content]',
    '[data-quotable-inline]',
    '.context-scope-mention',
    '[data-project-label]',
  ].join(',');
  const COLLECT_SELECTOR = 'button,a,label,th,legend,summary,h1,h2,h3,h4,h5,h6,option,[role=button],[role=menuitem],[role=tab],[role=option],[role=tooltip],[role=treeitem]';
  const ATTRS = ['placeholder', 'title', 'aria-label'];
  const OBSERVE_OPTS = { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS };
  const BUDGET_MS = 8;
  const FLUSH_DELAY_MS = 30;
  const MAX_MISSES = 3000;
  const PRUNE_THRESHOLD = 5000;

  /** 页面内的默认运行环境（单测注入假环境以脱离真实 DOM） */
  function defaultEnv() {
    const w = globalThis;
    return {
      document: w.document,
      MutationObserver: w.MutationObserver,
      setTimeout: (fn, ms) => w.setTimeout(fn, ms),
      clearTimeout: (id) => w.clearTimeout(id),
      now: () => (w.performance && typeof w.performance.now === 'function' ? w.performance.now() : Date.now()),
    };
  }

  function ownSkip(el) {
    if (SKIP_TAGS.has(String(el.tagName || '').toUpperCase())) return true;
    return typeof el.matches === 'function' && el.matches(SKIP_SELECTOR);
  }

  /** 自身或任一祖先（含 Shadow 宿主）属于排除区 */
  function excludedAncestor(el) {
    for (let cur = el; cur; cur = cur.parentNode || cur.host) {
      if (cur.nodeType === 1 && ownSkip(cur)) return true;
    }
    return false;
  }

  function createEngine(dict, opts, env) {
    const e = env || defaultEnv();
    const compiled = core.compileDict(dict);
    const collect = Boolean(opts && opts.collect);
    const textRecs = new WeakMap();
    const attrRecs = new WeakMap();
    const touchedText = new Set();
    const touchedEls = new Set();
    const observedShadows = new WeakSet();
    const misses = new Map();
    const pending = new Set();
    const pendingAttr = new Set();
    let observer = null;
    let timer = null;
    let stopped = false;
    let translated = 0;

    function maybeCollect(text, el, isAttr) {
      if (text.length < 2 || text.length > 60 || !/[A-Za-z]/.test(text)) return;
      if (misses.size >= MAX_MISSES && !misses.has(text)) return;
      if (!isAttr && (!el || el.nodeType !== 1 || typeof el.closest !== 'function' || !el.closest(COLLECT_SELECTOR))) return;
      misses.set(text, (misses.get(text) || 0) + 1);
    }

    function applyText(node) {
      const value = node.nodeValue;
      if (!value) return;
      const rec = textRecs.get(node);
      if (rec && rec.translated === value) return;
      const out = core.translateString(value, compiled);
      if (out === null) {
        if (collect) maybeCollect(core.normalize(value), node.parentNode, false);
        return;
      }
      textRecs.set(node, { original: value, translated: out });
      touchedText.add(node);
      node.nodeValue = out;
      translated += 1;
    }

    function applyAttrs(el) {
      if (typeof el.getAttribute !== 'function') return;
      for (const name of ATTRS) {
        const value = el.getAttribute(name);
        if (!value) continue;
        const recs = attrRecs.get(el);
        const rec = recs && recs[name];
        if (rec && rec.translated === value) continue;
        const out = core.translateString(value, compiled);
        if (out === null) {
          if (collect) maybeCollect(core.normalize(value), el, true);
          continue;
        }
        const next = recs || {};
        next[name] = { original: value, translated: out };
        attrRecs.set(el, next);
        touchedEls.add(el);
        el.setAttribute(name, out);
        translated += 1;
      }
    }

    function observeShadow(sr) {
      if (!observer || observedShadows.has(sr)) return;
      observedShadows.add(sr);
      observer.observe(sr, OBSERVE_OPTS);
    }

    /** 处理一棵子树；超过时间预算时把剩余节点放回待处理队列 */
    function processRoot(node, deadline) {
      if (node.nodeType === 3) {
        if (!excludedAncestor(node.parentNode)) applyText(node);
        return;
      }
      if (node.nodeType === 1 && excludedAncestor(node)) return;
      const stack = [node];
      let steps = 0;
      while (stack.length > 0) {
        steps += 1;
        if (steps % 200 === 0 && e.now() > deadline) {
          for (const rest of stack) pending.add(rest);
          return;
        }
        const cur = stack.pop();
        if (cur.nodeType === 3) {
          applyText(cur);
          continue;
        }
        if (cur.nodeType === 1) {
          if (ownSkip(cur)) continue;
          applyAttrs(cur);
          if (cur.shadowRoot) {
            observeShadow(cur.shadowRoot);
            stack.push(cur.shadowRoot);
          }
        } else if (cur.nodeType !== 9 && cur.nodeType !== 11) {
          continue;
        }
        const kids = cur.childNodes;
        if (!kids) continue;
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
    }

    function prune() {
      if (touchedText.size > PRUNE_THRESHOLD) {
        for (const n of touchedText) if (n.isConnected === false) touchedText.delete(n);
      }
      if (touchedEls.size > PRUNE_THRESHOLD) {
        for (const n of touchedEls) if (n.isConnected === false) touchedEls.delete(n);
      }
    }

    function flush() {
      timer = null;
      if (stopped) return;
      const deadline = e.now() + BUDGET_MS;
      try {
        for (const el of pendingAttr) {
          pendingAttr.delete(el);
          if (!excludedAncestor(el)) applyAttrs(el);
        }
        for (const node of pending) {
          pending.delete(node);
          processRoot(node, deadline);
          if (e.now() > deadline) break;
        }
      } catch (err) {
        /* 页面结构异常时放弃本轮，不影响页面运行 */
      }
      // 本轮同步写入产生的记录全部来自自身，直接丢弃，避免回声
      if (observer && typeof observer.takeRecords === 'function') observer.takeRecords();
      prune();
      if (pending.size > 0 || pendingAttr.size > 0) timer = e.setTimeout(flush, 0);
    }

    function schedule() {
      if (timer === null && !stopped) timer = e.setTimeout(flush, FLUSH_DELAY_MS);
    }

    function onMutations(list) {
      for (const m of list) {
        if (m.type === 'childList') {
          for (const n of m.addedNodes) pending.add(n);
        } else if (m.type === 'characterData') {
          pending.add(m.target);
        } else if (m.type === 'attributes') {
          pendingAttr.add(m.target);
        }
      }
      schedule();
    }

    function begin() {
      const doc = e.document;
      observer = new e.MutationObserver(onMutations);
      observer.observe(doc, OBSERVE_OPTS);
      const first = doc.body || doc.documentElement;
      if (first) pending.add(first);
      schedule();
    }

    /** 停止观察；restore=true 时把仍保持译文的节点还原为英文原文（页面已改写的内容不动） */
    function stop(restore) {
      stopped = true;
      if (timer !== null) e.clearTimeout(timer);
      timer = null;
      if (observer) observer.disconnect();
      if (restore) {
        for (const node of touchedText) {
          const rec = textRecs.get(node);
          if (rec && node.nodeValue === rec.translated) node.nodeValue = rec.original;
        }
        for (const el of touchedEls) {
          const recs = attrRecs.get(el);
          if (!recs) continue;
          for (const name of Object.keys(recs)) {
            if (el.getAttribute(name) === recs[name].translated) el.setAttribute(name, recs[name].original);
          }
        }
      }
      touchedText.clear();
      touchedEls.clear();
    }

    return {
      begin,
      stop,
      flush,
      scanNow: (node) => processRoot(node, Infinity),
      stats: () => ({ translated, misses: misses.size, pending: pending.size + pendingAttr.size, collect }),
      getMisses: () => Array.from(misses.entries()).sort((a, b) => b[1] - a[1]),
    };
  }

  /** 启动（或以新词典重启）页面内翻译；先还原上一次的译文，保证语言切换干净 */
  function start(dict, opts, env) {
    // 幂等：相同 key（语言 + 词典指纹）已在运行时直接返回，IDE 守护与 Sidecar 同时注入不会互相重启
    const key = String((opts && opts.key) || '');
    const prev = globalThis.__AGP_I18N_ACTIVE__;
    if (key && prev && prev.key === key) return prev.stats();
    stopActive(true);
    const engine = createEngine(dict, opts, env);
    engine.key = key;
    globalThis.__AGP_I18N_ACTIVE__ = engine;
    engine.begin();
    return engine.stats();
  }

  function stopActive(restore) {
    const prev = globalThis.__AGP_I18N_ACTIVE__;
    if (!prev) return false;
    try { prev.stop(Boolean(restore)); } catch (err) { /* 忽略 */ }
    globalThis.__AGP_I18N_ACTIVE__ = null;
    return true;
  }

  function getMisses() {
    const active = globalThis.__AGP_I18N_ACTIVE__;
    return active ? active.getMisses() : [];
  }

  function status() {
    const active = globalThis.__AGP_I18N_ACTIVE__;
    return active ? active.stats() : null;
  }

  return { SKIP_SELECTOR, createEngine, start, stopActive, getMisses, status };
});
