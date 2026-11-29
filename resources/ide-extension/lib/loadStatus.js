// @ts-check
"use strict";

/**
 * DLL 加载状态（日志目录里的 load-status.json）的读取与提示判定：纯逻辑，不依赖 vscode，单测直接覆盖。
 * DLL 不再弹 Windows 原生窗口，改为把加载结果写进该文件；IDE 插件读取后用内置通知提示：
 * - 成功：按 DLL 版本标识只提示一次；
 * - 失败（BYPASS 模式，代理不生效）：按状态时间戳，每出现一次新的失败状态提示一次。
 */

const fs = require("fs");
const path = require("path");

const FILE_NAME = "load-status.json";
const MAX_BYTES = 16 * 1024;

/** @typedef {{ identity: string, success: boolean, pid: number, process: string, time: number }} LoadStatus */
/** @typedef {{ identity?: string, failTime?: number }} SeenState */

/**
 * 解析状态文件；版本不是 1、字段缺失或类型不对一律返回 null。
 * @param {string} text
 * @returns {LoadStatus | null}
 */
function parseLoadStatus(text) {
  /** @type {any} */
  let j;
  try { j = JSON.parse(String(text).replace(/^﻿/, "")); } catch { return null; }
  if (!j || typeof j !== "object" || j.v !== 1) return null;
  if (typeof j.identity !== "string" || !j.identity || j.identity.length > 2000) return null;
  if (typeof j.success !== "boolean") return null;
  if (typeof j.time !== "number" || !Number.isFinite(j.time) || j.time < 0) return null;
  return {
    identity: j.identity,
    success: j.success,
    pid: Number.isInteger(j.pid) ? j.pid : 0,
    process: typeof j.process === "string" ? j.process.slice(0, 200) : "",
    time: j.time,
  };
}

/**
 * 在候选日志目录里读取状态文件，多份时取时间最新的一份；缺失、过大或损坏的文件直接跳过。
 * @param {string[]} dirs
 * @param {{ statSync: Function, readFileSync: Function }} [fsImpl]
 * @returns {LoadStatus | null}
 */
function readLoadStatus(dirs, fsImpl = fs) {
  /** @type {LoadStatus | null} */
  let best = null;
  for (const dir of dirs) {
    try {
      const file = path.join(dir, FILE_NAME);
      const st = fsImpl.statSync(file);
      if (!st.isFile() || st.size > MAX_BYTES) continue;
      const status = parseLoadStatus(fsImpl.readFileSync(file, "utf8"));
      if (status && (!best || status.time > best.time)) best = status;
    } catch { /* 文件不存在或不可读：跳过 */ }
  }
  return best;
}

/**
 * 判定是否需要提示。返回 null 表示不提示；否则给出提示类型与更新后的“已提示”记录（由调用方持久化）。
 * @param {LoadStatus | null} status
 * @param {SeenState | undefined | null} seen
 * @returns {{ kind: "success" | "failure", seen: SeenState } | null}
 */
function decideNotice(status, seen) {
  if (!status) return null;
  const prev = seen && typeof seen === "object" ? seen : {};
  if (status.success) {
    if (prev.identity === status.identity) return null;
    return { kind: "success", seen: { ...prev, identity: status.identity } };
  }
  if (prev.failTime === status.time) return null;
  return { kind: "failure", seen: { ...prev, failTime: status.time } };
}

module.exports = { FILE_NAME, parseLoadStatus, readLoadStatus, decideNotice };
