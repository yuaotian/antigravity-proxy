/**
 * DOM 翻译引擎核心（纯函数，无 DOM 依赖）：词典编译与文本匹配。
 *
 * 约束：词典驱动的精确匹配（含 {占位符} 模板），不联网、不做机器翻译；未命中的文本保持英文原样。
 * 页面内由注入器经 Runtime.evaluate 载入（暴露 __AGP_I18N_CORE__），Node 单测直接 require。
 * 词典格式：exact 为「英文 → 译文」对象；templates 为 [英文模板, 译文模板] 数组，模板用 {name} 表示可变部分。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.__AGP_I18N_CORE__ = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * 超过该长度的文本一律不翻译（界面标签都很短，长文本多为对话或文档正文）。
   * 放宽到 300：IDE 设置页里有两句 205 / 261 字符的整句说明（Token 用量、快捷键方案），200 会让它们保持英文；
   * 匹配仍是词典精确匹配，只有与词典键完全一致的文本才会被改，放宽不会误改聊天正文。
   */
  const MAX_TEXT_LEN = 300;

  /** 折叠空白并去除首尾空白 */
  function normalize(s) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  }

  /** 按名称排序的占位符名列表 */
  function placeholders(s) {
    return [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  }

  /**
   * 编译词典：exact 精确表（另建忽略大小写的回退表）+ templates 模板表。
   * 模板按书写顺序匹配，越具体的越靠前。
   */
  function compileDict(dict) {
    const exact = new Map();
    const lower = new Map();
    const src = dict && dict.exact && typeof dict.exact === 'object' ? dict.exact : {};
    for (const [k, v] of Object.entries(src)) {
      const nk = normalize(k);
      if (!nk || typeof v !== 'string' || !v) continue;
      exact.set(nk, v);
      if (!lower.has(nk.toLowerCase())) lower.set(nk.toLowerCase(), v);
    }
    const templates = [];
    for (const pair of Array.isArray(dict && dict.templates) ? dict.templates : []) {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string' || !pair[1]) continue;
      const names = [];
      const pattern = normalize(pair[0]).split(/(\{\w+\})/).map((part) => {
        const m = /^\{(\w+)\}$/.exec(part);
        if (m) { names.push(m[1]); return '(.+?)'; }
        return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }).join('');
      if (names.length === 0) continue;
      templates.push({ re: new RegExp('^' + pattern + '$'), names, out: pair[1] });
    }
    return { exact, lower, templates };
  }

  /**
   * 翻译单个文本：命中返回译文（保留原文首尾空白），未命中返回 null。
   */
  function translateString(text, compiled) {
    const raw = String(text == null ? '' : text);
    const n = normalize(raw);
    if (!n || n.length > MAX_TEXT_LEN) return null;
    let out = compiled.exact.get(n);
    if (out === undefined) out = compiled.lower.get(n.toLowerCase());
    if (out === undefined) {
      for (const t of compiled.templates) {
        const m = t.re.exec(n);
        if (!m) continue;
        out = t.out.replace(/\{(\w+)\}/g, (all, name) => {
          const i = t.names.indexOf(name);
          if (i < 0) return all;
          const val = m[i + 1];
          const sub = compiled.exact.get(val) ?? compiled.lower.get(val.toLowerCase());
          return sub !== undefined ? sub : val;
        });
        break;
      }
    }
    if (out === undefined || out === n) return null;
    return /^\s*/.exec(raw)[0] + out + /\s*$/.exec(raw)[0];
  }

  /**
   * 校验词典，返回问题列表（空数组表示通过）：空键或空译文、归一化后重复键、模板占位符不一致。
   */
  function validateDict(dict) {
    const problems = [];
    const seen = new Set();
    const exact = dict && dict.exact && typeof dict.exact === 'object' ? dict.exact : {};
    for (const [k, v] of Object.entries(exact)) {
      const nk = normalize(k);
      if (!nk) problems.push('exact: 存在空键');
      else if (seen.has(nk)) problems.push('exact: 归一化后重复键 ' + nk);
      else seen.add(nk);
      if (typeof v !== 'string' || !v.trim()) problems.push('exact[' + nk + ']: 译文为空');
    }
    const templates = dict && Array.isArray(dict.templates) ? dict.templates : [];
    templates.forEach((pair, i) => {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
        problems.push('templates[' + i + ']: 必须是 [原文, 译文] 字符串对');
        return;
      }
      const a = placeholders(pair[0]);
      if (a.length === 0) problems.push('templates[' + i + ']: 原文不含占位符，请改放 exact');
      if (a.join() !== placeholders(pair[1]).join()) problems.push('templates[' + i + ']: 译文占位符与原文不一致');
    });
    return problems;
  }

  return { MAX_TEXT_LEN, normalize, placeholders, compileDict, translateString, validateDict };
});
