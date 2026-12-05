// @ts-check
"use strict";

/**
 * G 方案监控页的只读数据视图：按自然日用量、区间汇总、内置与用户价目、摘要设置（含字段显示名与默认值）。
 *
 * 两端各自提供数据源、自己的设置与价目；只共享显示口径，不复用另一端的存储。
 * 读库失败时统计 unavailable，但设置区不随之消失。
 */

// 桌面包内本模块与纯逻辑核心同目录，IDE 则用既有的打包加载器。
const SummaryCore = require("fs").existsSync(require("path").join(__dirname, "summary-core.js")) ? require("./summary-core.js") : require("./monitorShared").SummaryCore;

/**
 * 摘要设置的只读视图：当前值、默认值与字段显示名（按界面语言取），设置页据此渲染，前端不再重复维护字段注册表。
 * @param {any} cfg 已校验的摘要配置（含 lang）
 */
function buildConfigView(cfg, host = "ide") {
  const lang = cfg.lang === "ru" || cfg.lang === "en" ? cfg.lang : "zh";
  const def = SummaryCore.sanitizeConfig({});
  /** @type {Record<string, Record<string, string>>} */
  const names = {};
  for (const kind of ["title", "usage"]) {
    names[kind] = {};
    for (const [id, f] of Object.entries(SummaryCore.FIELDS[kind] || {})) {
      names[kind][id] = lang === "zh" ? f.zh : lang === "ru" ? (f.ru || f.en) : f.en;
    }
  }
  // 设置页的两张「显示位置」卡读取 clientTitlePlacement / clientUsagePlacement，这里必须一并下发，否则分段控件没有选中项
  const pick = (/** @type {any} */ c) => ({ enabled: c.enabled, style: c.style, unit: c.unit, ...(host === "desktop"
    ? { clientPlacement: c.clientPlacement, clientTitlePlacement: c.clientTitlePlacement, clientUsagePlacement: c.clientUsagePlacement, clientTitleFields: c.clientTitleFields, clientUsageFields: c.clientUsageFields, clientTitleFloat: c.clientTitleFloat, clientUsageFloat: c.clientUsageFloat, clientAutoSide: c.clientAutoSide, clientRailPinned: c.clientRailPinned, clientUiLang: c.clientUiLang }
    : { titleFields: c.titleFields, usageFields: c.usageFields }) });
  return { ...pick(cfg), defaults: pick(def), names };
}

/**
 * 组装概览 / 价格 / 设置 / 摘要位页所需的只读数据：按自然日用量（近 140 天）、区间汇总、内置价目与用户价目、摘要设置。
 * 另附语义优化（提示词优化）用量 optimizer：今天 / 近 3 / 7 / 30 天与近 140 天按天分桶，各段带内置 / 第三方小计；取不到时为 null，界面不显示该卡。
 * @param {{ host?: 'ide'|'desktop', summaryData?: any, getSummaryConfig?: () => any, getUserPrices?: () => any, getOptimizerUsage?: (prices: any) => any }} deps
 */
function buildUsageView(deps) {
  const { summaryData, getSummaryConfig, getUserPrices, getOptimizerUsage } = deps || {};
  if (!getSummaryConfig) return { available: false };
  let config;
  try {
    const cfg = getSummaryConfig();
    // 用量库可能不可用或为空；本端设置仍应能够显示、保存和重置。
    config = buildConfigView(cfg, deps.host);
    if (!summaryData) return { available: false, config };
    /** @type {Record<string, { input: number, cacheRead: number, output: number }>} */
    const builtin = {};
    for (const [k, v] of Object.entries(SummaryCore.DEFAULT_PRICES || {})) {
      builtin[k] = { input: v.input, cacheRead: v.cacheRead, output: v.output };
    }
    const optimizer = optimizerView(getOptimizerUsage, cfg.prices);
    return {
      available: true,
      sampledAt: Date.now(),
      // 口径 A：区间与按天合计并入内置模型的语义优化消耗（与会话概览同一个 SummaryCore.mergeOptBuiltin），第三方只在「语义优化」卡里单列
      daily: mergeDailyOpt(summaryData.daily(cfg.prices, 140), optimizer),
      periods: mergePeriodsOpt(summaryData.periods(cfg.prices), optimizer),
      prices: { builtin, user: getUserPrices ? getUserPrices() : {} },
      optimizer,
      config,
    };
  } catch {
    return config ? { available: false, config } : { available: false };
  }
}

/**
 * 监控概览用的语义优化用量：只要区间与按天分桶（不要本会话），失败不影响其余统计（返回 null）。
 * @param {((prices: any) => any) | undefined} get @param {any} prices
 */
function optimizerView(get, prices) {
  if (typeof get !== "function") return null;
  try {
    const u = get(prices);
    if (!u || typeof u !== "object") return null;
    const r = u.ranges || {};
    return { today: u.today || null, d3: r.d3 || null, d7: r.d7 || null, d30: r.d30 || null, daily: Array.isArray(u.daily) ? u.daily : [] };
  } catch {
    return null;
  }
}

/** 一段语义优化用量里的内置小计（没有 byProvider 的旧数据不并入，避免把第三方误算进来） @param {any} a */
const builtinOf = (a) => (a && a.byProvider && a.byProvider.builtin && a.byProvider.builtin.total > 0 ? a.byProvider.builtin : null);

/**
 * 区间汇总并入内置语义优化：合计与费用经 mergeOptBuiltin，模型表追加内置优化的按模型行（带 opt 标记，界面显示「语义优化」标签）。
 * @param {any} periods summaryData.periods() 的结果 @param {any} optimizer optimizerView() 的结果
 */
function mergePeriodsOpt(periods, optimizer) {
  if (!periods || !periods.periods || !optimizer) return periods;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, per] of Object.entries(periods.periods)) {
    const a = optimizer[k];
    const sub = builtinOf(a);
    if (!per || !sub) { out[k] = per; continue; }
    const merged = SummaryCore.mergeOptBuiltin(per, sub);
    const optRows = (Array.isArray(a.byModel) ? a.byModel : []).filter((/** @type {any} */ r) => r && r.pv !== "custom" && r.total > 0)
      .map((/** @type {any} */ r) => ({ model: r.model, reqs: r.reqs, input: r.input, cache: r.cache, output: r.output, total: r.total, costUsd: r.costUsd, opt: true, est: r.est === true }));
    out[k] = { ...merged, byModel: [...(Array.isArray(per.byModel) ? per.byModel : []), ...optRows].sort((x, y) => ((y.total || 0) - (x.total || 0)) || ((y.reqs || 0) - (x.reqs || 0))) };
  }
  return { ...periods, periods: out };
}

/**
 * 按天用量并入内置语义优化（热力图数值与日详情合计）：只改有聊天记录的日子（没有聊天的日子没有小时分布等明细，保持空白日形状）。
 * @param {any} daily summaryData.daily() 的结果 @param {any} optimizer optimizerView() 的结果
 */
function mergeDailyOpt(daily, optimizer) {
  if (!daily || !Array.isArray(daily.days) || !optimizer || !Array.isArray(optimizer.daily) || !optimizer.daily.length) return daily;
  const byDate = new Map(optimizer.daily.map((/** @type {any} */ d) => [d.date, d]));
  const days = daily.days.map((/** @type {any} */ d) => {
    const sub = d && d.has ? builtinOf(byDate.get(d.date)) : null;
    if (!sub) return d;
    const m = SummaryCore.mergeOptBuiltin({ totals: { input: d.input, cache: d.cache, output: d.output, total: d.total }, cost: d.cost, costPartial: d.costPartial }, sub);
    return { ...d, input: m.totals.input, cache: m.totals.cache, output: m.totals.output, total: m.totals.total, cost: m.cost, costPartial: m.costPartial, optBuiltin: m.optBuiltin };
  });
  return { ...daily, days };
}

module.exports = { buildConfigView, buildUsageView, optimizerView, mergePeriodsOpt, mergeDailyOpt };
