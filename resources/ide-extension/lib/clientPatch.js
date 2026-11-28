// @ts-check
"use strict";

/**
 * 桌面客户端（Antigravity.exe）补丁检测与部署（单一职责：路径探测 + 文件复制，不弹窗、不结束任何进程）。
 *
 * 背景：桌面客户端与 IDE 是两个独立的安装目录，各自都需要 version.dll + config.json。
 * 客户端缺补丁时，后端 language_server.exe 会裸直连 Google，表现为 loadCodeAssist 超时（context deadline exceeded）。
 * 只补齐缺失文件，已存在的文件一律不覆盖，避免误替换用户自己升级的 DLL / 修改过的配置。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { atomicCopy } = require("./patchGuard");
const { statOrNull } = require("./installInfo");

const CLIENT_EXE_NAME = "Antigravity.exe";

/**
 * @typedef {Object} ClientPatchStatus
 * @property {string} dir         客户端安装目录
 * @property {string} exePath     Antigravity.exe 路径
 * @property {string} dllPath     version.dll 路径
 * @property {string} configPath  config.json 路径
 * @property {boolean} dllExists
 * @property {boolean} configExists
 * @property {string[]} missing   缺失的文件名
 * @property {boolean} needsPatch 任一关键文件缺失
 */

/**
 * 探测本机桌面客户端安装目录：只认含 Antigravity.exe 的目录，并排除 IDE 自身目录。
 * 已知路径与 scripts/doctor.ps1 的 Find-InstallDirs 保持一致（%LOCALAPPDATA%/Programs/antigravity）。
 * @param {{ env?: NodeJS.ProcessEnv, ideInstallDir?: string, extraDirs?: string[] }} [opts]
 * @returns {string[]}
 */
function findClientDirs(opts = {}) {
  const env = opts.env || process.env;
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const ide = opts.ideInstallDir ? path.resolve(opts.ideInstallDir).toLowerCase() : "";
  const candidates = [path.join(localAppData, "Programs", "antigravity"), ...(opts.extraDirs || [])];
  const seen = new Set();
  /** @type {string[]} */
  const result = [];
  for (const dir of candidates) {
    const key = path.resolve(dir).toLowerCase();
    if (seen.has(key) || key === ide) continue;
    seen.add(key);
    if (statOrNull(path.join(dir, CLIENT_EXE_NAME))) result.push(dir);
  }
  return result;
}

/**
 * 只读检查客户端目录里的补丁文件是否齐全。
 * @param {string} clientDir
 * @returns {ClientPatchStatus}
 */
function checkClientPatch(clientDir) {
  const dllPath = path.join(clientDir, "version.dll");
  const configPath = path.join(clientDir, "config.json");
  const dllExists = !!statOrNull(dllPath);
  const configExists = !!statOrNull(configPath);
  const missing = [];
  if (!dllExists) missing.push("version.dll");
  if (!configExists) missing.push("config.json");
  return {
    dir: clientDir,
    exePath: path.join(clientDir, CLIENT_EXE_NAME),
    dllPath,
    configPath,
    dllExists,
    configExists,
    missing,
    needsPatch: missing.length > 0,
  };
}

/**
 * 读取 PE 文件的 Machine 字段（0x8664=x64，0x014c=x86）；读不到返回 null。
 * @param {string} filePath
 * @returns {number | null}
 */
function readPeMachine(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const head = Buffer.alloc(4096);
      const n = fs.readSync(fd, head, 0, head.length, 0);
      if (n < 0x40) return null;
      const peOffset = head.readUInt32LE(0x3c);
      if (peOffset + 6 > n) return null;
      // 0x00004550 即 "PE\0\0" 签名（小端）
      if (head.readUInt32LE(peOffset) !== 0x00004550) return null;
      return head.readUInt16LE(peOffset + 4);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** @param {number | null} v */
const hex = (v) => (v === null ? "unknown" : "0x" + v.toString(16));

/** @param {string[] | undefined} candidates 按优先级排列的候选源文件 */
function firstExisting(candidates) {
  return (candidates || []).find((p) => p && statOrNull(p)) || "";
}

/**
 * 把缺失的 version.dll / config.json 复制到客户端目录（已存在的文件不覆盖）。
 * 复制源按优先级给出：DLL 优先插件内置 payload，其次 IDE 目录里已验证可用的那份；
 * config 优先 IDE 目录（沿用用户的端口与规则），其次 payload 默认模板。
 * 失败原因 reason：noDllSource / noConfigSource / archMismatch / io。
 * @param {string} clientDir
 * @param {{ dll: string[], config: string[] }} sources
 * @param {(key: string, params?: Record<string, any>) => string} [t]
 * @returns {{ ok: true, restored: string[] } | { ok: false, restored: string[], reason: string, error?: string }}
 */
function deployClientPatch(clientDir, sources, t) {
  const status = checkClientPatch(clientDir);
  /** @type {string[]} */
  const restored = [];
  const dllSrc = status.dllExists ? "" : firstExisting(sources.dll);
  const configSrc = status.configExists ? "" : firstExisting(sources.config);

  // 先把前置条件查清再动手，避免只复制一半（缺 config.json 时 DLL 会进入 BYPASS，不安装 Hook）
  if (!status.dllExists && !dllSrc) return { ok: false, restored, reason: "noDllSource" };
  if (!status.configExists && !configSrc) return { ok: false, restored, reason: "noConfigSource" };
  if (dllSrc) {
    // 架构必须一致：x86 的 version.dll 被 x64 主程序加载会直接启动失败；读不到架构时同样保守拒绝
    const exeMachine = readPeMachine(status.exePath);
    const dllMachine = readPeMachine(dllSrc);
    if (exeMachine === null || dllMachine === null || exeMachine !== dllMachine) {
      return { ok: false, restored, reason: "archMismatch", error: `exe=${hex(exeMachine)}, dll=${hex(dllMachine)}` };
    }
  }

  try {
    if (dllSrc) {
      atomicCopy(dllSrc, status.dllPath, t);
      restored.push("version.dll");
    }
    if (configSrc) {
      atomicCopy(configSrc, status.configPath, t);
      restored.push("config.json");
    }
    return { ok: true, restored };
  } catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    return { ok: false, restored, reason: "io", error: `${err.code || "ERROR"}: ${err.message}` };
  }
}

module.exports = { CLIENT_EXE_NAME, findClientDirs, checkClientPatch, deployClientPatch, readPeMachine };
