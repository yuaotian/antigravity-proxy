// @ts-check
"use strict";

/**
 * G 方案监控页的只读数据视图：按自然日用量、区间汇总、内置与用户价目、摘要设置（含字段显示名与默认值）。
 *
 * 为什么单独成模块（SRP）：IDE 监控面板与摘要数据桥都要给出同一份数据，桌面 MCP App 又经数据桥取用，
 * 放在这里只维护一份，三处口径不会漂移。读库失败不抛出，只返回 available=false，页面显示「暂时读不到」，绝不填假数据。
 */

const { SummaryCore } = require("./monitorShared");

/**
 * 摘要设置的只读视图：当前值、默认值与字段显示名（按界面语言取），设置页据此渲染，前端不再重复维护字段注册表。
 * @param {any} cfg 已校验的摘要配置（含 lang）
 */
function buildConfigView(cfg) {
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
  const pick = (/** @type {any} */ c) => ({ enabled: c.enabled, style: c.style, unit: c.unit, clientPlacement: c.clientPlacement, titleFields: c.titleFields, usageFields: c.usageFields, clientTitleFields: c.clientTitleFields, clientUsageFields: c.clientUsageFields });
  return { ...pick(cfg), defaults: pick(def), names };
}

/**
 * 组装概览 / 价格 / 设置 / 摘要位页所需的只读数据：按自然日用量（近 140 天）、区间汇总、内置价目与用户价目、摘要设置。
 * @param {{ summaryData?: any, getSummaryConfig?: () => any, getUserPrices?: () => any }} deps
 */
function buildUsageView(deps) {
  const { summaryData, getSummaryConfig, getUserPrices } = deps || {};
  if (!summaryData || !getSummaryConfig) return { available: false };
  try {
    const cfg = getSummaryConfig();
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
      config: buildConfigView(cfg),
    };
  } catch {
    return { available: false };
  }
}

module.exports = { buildConfigView, buildUsageView };
