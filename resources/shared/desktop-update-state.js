// @ts-check
"use strict";

/**
 * 桌面插件更新状态（IDE 扩展与桌面 MCP 插件共用，零外部依赖）。
 *
 * 为什么需要它：方案 A 之后客户端插件会自行升级，IDE 侧只保留「检测 + 提示」。
 * 两边都可能在同一时间看到「已安装版本落后」，必须有一个共享的、跨进程可读的状态，
 * 否则会出现客户端正在下载时 IDE 也弹窗、用户点一下又触发第二次替换。
 *
 * 约定：
 * - 文件路径固定为 ~/.gemini/antigravity-proxy/desktop-plugin-update.json，与其它跨进程状态放在一起；
 * - 只读写 JSON，不依赖任何宿主 API；读取失败一律当作「没有状态」，绝不阻塞更新流程；
 * - phase 取值：checking / downloading / extracting / installing / ready-to-restart / done / up-to-date / failed；
 * - updatedAt 由本模块在每次写入时刷新，用于判断进行中状态是否已经过期（进程被结束、下载中断等）。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const VERSION = 1;
/** 进行中状态的最长保护期：超过这个时间仍未刷新，视为上次运行遗留，允许重新检测 */
const ACTIVE_MS = 30 * 60 * 1000;
/** 「已装好、等待重启」的保护期：用户长期不重启时，超过一天后允许 IDE 兜底提示，避免状态永久卡死 */
const READY_MS = 24 * 60 * 60 * 1000;

/** 状态文件路径；home 只用于单测注入，生产一律用当前用户目录 */
const statePath = (home = os.homedir()) => path.join(home, ".gemini", "antigravity-proxy", "desktop-plugin-update.json");

/**
 * 读取状态；文件不存在、内容损坏或不是对象时返回 null。
 * @param {string} [home]
 * @returns {Record<string, any> | null}
 */
function read(home) {
  try {
    const text = fs.readFileSync(statePath(home), "utf8").replace(/^﻿/, "");
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * 合并写入状态：先读旧值再覆盖本次字段，避免不同阶段互相抹掉信息。
 * 同目录临时文件 + rename，读到的永远是完整 JSON；失败静默返回 null（调用方不因状态文件失败而中断更新）。
 * @param {string} [home]
 * @param {Record<string, any>} patch
 * @returns {Record<string, any> | null}
 */
function write(home, patch) {
  const file = statePath(home);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const next = { ...(read(home) || {}), v: VERSION, ...patch, updatedAt: Date.now() };
    fs.writeFileSync(tmp, JSON.stringify(next), { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
    return next;
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件没写成 */ }
    return null;
  }
}

/** 归一化版本号：去掉前缀 v/V 与首尾空白，便于和安装包版本直接比较 */
const normalize = (value) => String(value ?? "").trim().replace(/^[vV]/, "");

/**
 * 客户端是否正在升级（或刚装好、等待重启）。
 * IDE 侧看到 true 就不再提示、更不触发升级，避免两边同时改插件目录。
 * @param {Record<string, any> | null} state
 * @param {number} [now]
 */
function isBusy(state, now = Date.now()) {
  if (!state) return false;
  const at = Number(state.updatedAt || 0);
  if (state.phase === "ready-to-restart") return at > 0 && now - at < READY_MS;
  if (!["checking", "downloading", "extracting", "installing"].includes(String(state.phase || ""))) return false;
  return at > 0 && now - at < ACTIVE_MS;
}

/**
 * 客户端已经把某个安装包版本装好（含等待重启）：IDE 读到的「安装包内版本」与之相同时不再提示。
 * 这样用户在客户端点过一次「重启」之前，IDE 不会重复弹同一条升级提示。
 * @param {Record<string, any> | null} state
 * @param {string} packaged 安装包内 plugin.json 的版本
 */
function alreadyApplied(state, packaged, now = Date.now()) {
  const want = normalize(packaged);
  if (!state || !want) return false;
  if (!["ready-to-restart", "done"].includes(String(state.phase || ""))) return false;
  const at = Number(state.updatedAt || 0);
  if (at > 0 && now - at > READY_MS) return false;
  return normalize(state.to) === want;
}

module.exports = { statePath, read, write, isBusy, alreadyApplied, normalize, ACTIVE_MS, READY_MS, VERSION };
