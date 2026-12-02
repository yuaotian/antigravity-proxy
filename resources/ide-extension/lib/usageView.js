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
 * @param {{ host?: 'ide'|'desktop', summaryData?: any, getSummaryConfig?: () => any, getUserPrices?: () => any }} deps
 */
function buildUsageView(deps) {
  const { summaryData, getSummaryConfig, getUserPrices } = deps || {};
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
    return {
      available: true,
      sampledAt: Date.now(),
      daily: summaryData.daily(cfg.prices, 140),
      periods: summaryData.periods(cfg.prices),
      prices: { builtin, user: getUserPrices ? getUserPrices() : {} },
      config,
    };
  } catch {
    return config ? { available: false, config } : { available: false };
  }
}

module.exports = { buildConfigView, buildUsageView };
