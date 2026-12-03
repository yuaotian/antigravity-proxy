// @ts-check
"use strict";

/**
 * 桌面客户端补丁检测与部署核心（IDE 插件与桌面 MCP 插件共用，零外部依赖）。
 *
 * 约定：deployClientPatch 只补缺失文件、已存在的文件一律不覆盖；不弹窗、不结束任何进程；
 * 唯一例外是 updateClientDll：只在用户明确点击「更新 DLL」后调用，先把旧 DLL 改名保留再换入新文件，失败回滚；
 * 单文件复制走「同目录临时文件 + SHA-256 校验 + rename」。
 * 唯一源文件在 resources/shared/，由 build.ps1 复制进 VSIX 与桌面插件，避免两份拷贝漂移。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const CLIENT_EXE_NAME = "Antigravity.exe";

/** @param {string} filePath */
function statOrNull(filePath) {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null;
  } catch {
    return null;
  }
}

/** @param {string} filePath */
function sha256OrUndefined(filePath) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return undefined;
  }
}

/**
 * 原子复制单个文件：先写同目录临时文件并校验 SHA-256，再 rename 到目标。
 * @param {string} src
 * @param {string} dst
 * @param {(key: string, params?: Record<string, any>) => string} [t]
 */
function atomicCopyFile(src, dst, t) {
  const tmp = `${dst}.agp-${process.pid}-${Date.now()}.tmp`;
  fs.copyFileSync(src, tmp);
  try {
    if (sha256OrUndefined(src) !== sha256OrUndefined(tmp)) {
      throw new Error(t ? t("guard.shaMismatch") : "SHA-256 mismatch");
    }
    fs.renameSync(tmp, dst);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 忽略清理失败 */ }
    throw e;
  }
}

/**
 * 探测本机桌面客户端安装目录：只认含 Antigravity.exe 的目录，并排除 IDE 自身目录。
 * @param {{ env?: NodeJS.ProcessEnv, ideInstallDir?: string, extraDirs?: string[] }} [opts]
 * @returns {string[]}
 */
function findClientDirs(opts = {}) {
  const env = opts.env || process.env;
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const ide = opts.ideInstallDir ? path.resolve(opts.ideInstallDir).toLowerCase() : "";
  // 按用户安装（默认）→ 所有用户安装（%ProgramFiles%Antigravity，与 install-online / doctor 的候选一致）的顺序探测
  const candidates = [path.join(localAppData, "Programs", "antigravity"), ...(env.ProgramFiles ? [path.join(env.ProgramFiles, "Antigravity")] : []), ...(opts.extraDirs || [])];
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
 */
function checkClientPatch(clientDir) {
  const dllPath = path.join(clientDir, "version.dll");
  const configPath = path.join(clientDir, "config.json");
  const dllExists = !!statOrNull(dllPath);
  const configExists = !!statOrNull(configPath);
  /** @type {string[]} */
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

  // 先查清前置条件再动手，避免只复制一半（缺 config.json 时 DLL 会进入 BYPASS，不安装 Hook）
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
      atomicCopyFile(dllSrc, status.dllPath, t);
      restored.push("version.dll");
    }
    if (configSrc) {
      atomicCopyFile(configSrc, status.configPath, t);
      restored.push("config.json");
    }
    return { ok: true, restored };
  } catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    return { ok: false, restored, reason: "io", error: `${err.code || "ERROR"}: ${err.message}` };
  }
}

/** updateClientDll 改名保留的旧 DLL 文件名前缀；清理只认这个前缀，不碰用户自己命名的备份 */
const OLD_DLL_PREFIX = "version.dll.agp-old-";
const KEEP_OLD_DLLS = 3;

/**
 * 只读比对客户端目录里的 version.dll 与插件内置的 version.dll。
 * status：noPayload（插件没带 DLL）/ missing（客户端目录没有 DLL）/ same / different。
 * @param {string} clientDir
 * @param {string} payloadDll
 */
function compareClientDll(clientDir, payloadDll) {
  const dllPath = path.join(clientDir, "version.dll");
  const payloadSha = payloadDll ? sha256OrUndefined(payloadDll) : undefined;
  if (!payloadSha) return { status: "noPayload", dllPath };
  const installedSha = sha256OrUndefined(dllPath);
  if (!installedSha) return { status: "missing", dllPath, payloadSha };
  return { status: installedSha === payloadSha ? "same" : "different", dllPath, installedSha, payloadSha };
}

/** 只清理本工具改名保留的旧 DLL，保留最近 KEEP_OLD_DLLS 份；仍被运行中的客户端占用而删不掉时静默跳过 */
function pruneOldDlls(clientDir) {
  try {
    const names = fs.readdirSync(clientDir).filter((n) => n.startsWith(OLD_DLL_PREFIX)).sort();
    for (const n of names.slice(0, Math.max(0, names.length - KEEP_OLD_DLLS))) fs.unlinkSync(path.join(clientDir, n));
  } catch { /* 清理失败不影响更新结果 */ }
}

/**
 * 用插件内置的 version.dll 更新客户端目录里的 DLL（仅在用户明确点击后调用；deployClientPatch 仍然只补缺失）。
 * 顺序：校验新文件 → 旧 DLL 改名保留 → 新文件 rename 换入；换入失败时把旧 DLL 改回。
 * Windows 上运行中的 DLL 通常可以改名、不能覆盖（待在隔离副本实测）；新 DLL 要等客户端下次启动才会加载，本函数不结束任何进程。
 * 失败原因 reason：noDllSource / archMismatch / io。
 * IDE 自身目录也走同一流程（exeName 传 IDE 主程序文件名），旧 IDE 的 DLL 不认识新功能脚本时由此更新。
 * @param {string} clientDir
 * @param {string} payloadDll
 * @param {(key: string, params?: Record<string, any>) => string} [t]
 * @param {string} [exeName] 用于架构校验的主程序文件名，默认桌面客户端 Antigravity.exe
 * @returns {{ ok: true, changed: boolean, backupPath?: string } | { ok: false, reason: string, error?: string }}
 */
function updateClientDll(clientDir, payloadDll, t, exeName = CLIENT_EXE_NAME) {
  const cmp = compareClientDll(clientDir, payloadDll);
  if (cmp.status === "noPayload") return { ok: false, reason: "noDllSource" };
  if (cmp.status === "same") return { ok: true, changed: false };
  // 架构必须一致：x86 的 version.dll 被 x64 主程序加载会直接启动失败；读不到架构时同样保守拒绝
  const exeMachine = readPeMachine(path.join(clientDir, exeName));
  const dllMachine = readPeMachine(payloadDll);
  if (exeMachine === null || dllMachine === null || exeMachine !== dllMachine) {
    return { ok: false, reason: "archMismatch", error: `exe=${hex(exeMachine)}, dll=${hex(dllMachine)}` };
  }
  const tmp = `${cmp.dllPath}.agp-${process.pid}-${Date.now()}.tmp`;
  let oldPath = "";
  try {
    fs.copyFileSync(payloadDll, tmp);
    if (sha256OrUndefined(tmp) !== cmp.payloadSha) throw new Error(t ? t("guard.shaMismatch") : "SHA-256 mismatch");
    if (cmp.status === "different") {
      const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
      oldPath = path.join(clientDir, OLD_DLL_PREFIX + stamp);
      fs.renameSync(cmp.dllPath, oldPath);
    }
    try {
      fs.renameSync(tmp, cmp.dllPath);
    } catch (e) {
      if (oldPath) { try { fs.renameSync(oldPath, cmp.dllPath); } catch { /* 改回失败时旧 DLL 仍以改名后的文件保留 */ } }
      throw e;
    }
    pruneOldDlls(clientDir);
    return { ok: true, changed: true, ...(oldPath ? { backupPath: oldPath } : {}) };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 临时文件可能不存在 */ }
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    return { ok: false, reason: "io", error: `${err.code || "ERROR"}: ${err.message}` };
  }
}

module.exports = {
  CLIENT_EXE_NAME,
  statOrNull,
  sha256OrUndefined,
  atomicCopyFile,
  findClientDirs,
  checkClientPatch,
  readPeMachine,
  deployClientPatch,
  compareClientDll,
  updateClientDll,
};
