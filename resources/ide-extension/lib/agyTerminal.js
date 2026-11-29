// @ts-check
"use strict";

/**
 * 带代理的 agy 终端（单一职责：由 config.json 的代理生成终端级环境变量，并拉起 agy；不写 $PROFILE、不改系统环境）。
 *
 * 设计要点：
 * - 环境变量只作用于新建的这个终端进程树（VS Code TerminalOptions.env），关闭终端即失效，不污染全局；
 * - 终端 shell 按 PS7 → Windows PowerShell → cmd 探测，在其中运行 agy 并保留终端；一个都探测不到时退回以 shellPath 直接启动 agy.exe（没有 PS7 也能用）；
 * - agy 是 Go 程序，Go 标准库只读 HTTP_PROXY / HTTPS_PROXY / NO_PROXY（见 docs/doctor.md），不读 ALL_PROXY，故不设置它；
 * - socks5 代理使用 socks5h 方案，让域名由代理端解析，避免本地 DNS 污染；
 * - 纯函数与 vscode 调用分离，前者可在无 IDE 环境下单元测试。
 */

const fs = require("fs");
const path = require("path");
const { findAgyCandidates } = require("./acpSupport");

/** 环境变量名大小写不敏感（Windows 的 Path / PATH）：返回 env 里实际存在的键，不存在时返回传入名 */
function envKey(env, name) {
  const lower = name.toLowerCase();
  return Object.keys(env).find((k) => k.toLowerCase() === lower) || name;
}
const envGet = (env, name) => String(env[envKey(env, name)] || "");
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/**
 * 终端 shell 探测（只读，只检查文件是否存在）：PowerShell 7（pwsh）→ Windows PowerShell → cmd。
 * 路径一律按 Windows 语义拼接，便于在任意系统上单测；一个都找不到时返回 null，调用方退回直接运行 agy.exe。
 * @param {{ env?: NodeJS.ProcessEnv, exists?: (p: string) => boolean }} [opts]
 * @returns {{ kind: "pwsh" | "powershell" | "cmd", path: string } | null}
 */
function detectShell(opts = {}) {
  const env = opts.env || process.env;
  const exists = opts.exists || isFile;
  const w = path.win32;
  const programFiles = envGet(env, "ProgramFiles");
  const localApp = envGet(env, "LOCALAPPDATA");
  const sysRoot = envGet(env, "SystemRoot") || envGet(env, "windir");
  const pathDirs = envGet(env, "PATH").split(";").map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean);
  /** 按顺序取第一个存在的候选；空路径（对应环境变量缺失）直接跳过 */
  const pick = (kind, files) => {
    const found = files.find((p) => p && exists(p));
    return found ? { kind, path: found } : null;
  };
  return (
    pick("pwsh", [programFiles && w.join(programFiles, "PowerShell", "7", "pwsh.exe"), ...pathDirs.map((d) => w.join(d, "pwsh.exe")), localApp && w.join(localApp, "Microsoft", "WindowsApps", "pwsh.exe")]) ||
    pick("powershell", [sysRoot && w.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ...pathDirs.map((d) => w.join(d, "powershell.exe"))]) ||
    pick("cmd", [envGet(env, "ComSpec"), sysRoot && w.join(sysRoot, "System32", "cmd.exe")])
  );
}

/** 本机地址不走代理，避免本地回环服务被误转发 */
const LOCAL_NO_PROXY = Object.freeze(["localhost", "127.0.0.1", "::1"]);
const TERMINAL_NAME = "agy (Proxy)";

/**
 * @typedef {Object} ProxyLike
 * @property {string} [type]      socks5 | http
 * @property {string} [host]
 * @property {number} [port]
 * @property {string} [username]
 * @property {string} [password]
 */

/**
 * 由代理配置生成代理 URL；代理缺失或 port=0（用户主动禁用）返回空串。
 * 用户名与密码做 URL 编码，避免特殊字符破坏 URL 结构。
 * @param {ProxyLike | null | undefined} proxy
 * @returns {string}
 */
function buildProxyUrl(proxy) {
  if (!proxy || !proxy.host || !(Number(proxy.port) > 0)) return "";
  const scheme = proxy.type === "http" ? "http" : "socks5h";
  const auth = proxy.username
    ? `${encodeURIComponent(proxy.username)}${proxy.password ? ":" + encodeURIComponent(proxy.password) : ""}@`
    : "";
  // IPv6 字面量必须加方括号
  const host = proxy.host.includes(":") && !proxy.host.startsWith("[") ? `[${proxy.host}]` : proxy.host;
  return `${scheme}://${auth}${host}:${proxy.port}`;
}

/**
 * 日志与提示里展示代理地址时隐藏凭据。
 * @param {string} url
 * @returns {string}
 */
function redactProxyUrl(url) {
  const s = String(url);
  const scheme = s.indexOf("://");
  const at = s.indexOf("@");
  return scheme >= 0 && at > scheme ? `${s.slice(0, scheme + 3)}***${s.slice(at)}` : s;
}

/**
 * 生成要追加给终端的环境变量（VS Code 会把它合并到继承的环境之上）。
 * NO_PROXY 在已有值的基础上补上本机地址，不覆盖用户原有的排除项。
 * @param {ProxyLike | null | undefined} proxy
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {Record<string, string> | null} 代理不可用时返回 null
 */
function buildProxyEnv(proxy, baseEnv = process.env) {
  const url = buildProxyUrl(proxy);
  if (!url) return null;
  const existing = String(baseEnv.NO_PROXY || baseEnv.no_proxy || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const noProxy = [...new Set([...existing, ...LOCAL_NO_PROXY])].join(",");
  return { HTTP_PROXY: url, HTTPS_PROXY: url, NO_PROXY: noProxy };
}

/**
 * @typedef {Object} AgyLaunch
 * @property {true} ok
 * @property {string} agyPath    agy.exe 绝对路径
 * @property {Record<string, string>} env
 * @property {string} proxyUrl   已隐藏凭据的代理地址，仅用于展示
 * @property {{ kind: "pwsh" | "powershell" | "cmd", path: string } | null} [shell]  终端 shell；为 null 时直接以 agy.exe 作为终端进程
 */

/**
 * 准备启动参数（只读：不创建终端、不写任何文件）。
 * agy 查找沿用 ACP 向导的探测顺序：IDE 托管的 ~/.gemini/bin/agy.exe 优先，其次独立安装的 CLI。
 * 失败原因 reason：noProxy（代理缺失或已禁用）/ noAgy（本机找不到 agy.exe）。
 * @param {{ proxy: ProxyLike | null | undefined, agyPath?: string, env?: NodeJS.ProcessEnv, homeDir?: string, fsImpl?: any, shell?: { kind: "pwsh" | "powershell" | "cmd", path: string } | null }} opts
 * @returns {AgyLaunch | { ok: false, reason: "noProxy" | "noAgy" }}
 */
function prepareAgyLaunch(opts) {
  const baseEnv = opts.env || process.env;
  const env = buildProxyEnv(opts.proxy, baseEnv);
  if (!env) return { ok: false, reason: "noProxy" };
  const found = findAgyCandidates({ env: baseEnv, homeDir: opts.homeDir, fsImpl: opts.fsImpl });
  const agyPath = opts.agyPath || (found[0] ? found[0].path : "");
  if (!agyPath) return { ok: false, reason: "noAgy" };
  // 终端 shell：显式传入优先（含 null），否则探测 PS7 → Windows PowerShell → cmd；agy 所在目录临时加进该终端的 PATH
  const shell = opts.shell !== undefined ? opts.shell : detectShell({ env: baseEnv });
  return { ok: true, agyPath, env: { ...env, ...buildPathEnv(agyPath, baseEnv) }, proxyUrl: redactProxyUrl(env.HTTPS_PROXY), shell };
}

/**
 * 把 agy 所在目录加到终端 PATH 最前（只作用于新建的终端；沿用 env 里实际的键名 Path / PATH）。
 * 目录已在 PATH 中时返回空对象，不重复追加。
 * @param {string} agyPath
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {Record<string, string>}
 */
function buildPathEnv(agyPath, baseEnv = process.env) {
  const dir = path.win32.dirname(agyPath);
  const key = envKey(baseEnv, "PATH");
  const parts = String(baseEnv[key] || "").split(";").filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === dir.toLowerCase())) return {};
  return { [key]: [dir, ...parts].join(";") };
}

/** PowerShell 单引号字符串：内部单引号写成两个 */
const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * 按 shell 种类生成终端启动参数与要自动执行的命令（纯函数）：
 * - pwsh / powershell：-NoLogo 打开，再发送 `& '<agy>'`；
 * - cmd：直接发送 `"<agy>"`；
 * - 没有 shell：直接以 agy.exe 为终端进程（原行为，agy 退出后终端随之关闭）。
 * 有 shell 时 agy 退出后终端保留，代理环境变量仍然有效。
 * @param {{ kind: string, path: string } | null | undefined} shell
 * @param {string} agyPath
 */
function buildTerminalSpec(shell, agyPath) {
  if (!shell) return { shellPath: agyPath, shellArgs: undefined, command: "" };
  if (shell.kind === "cmd") return { shellPath: shell.path, shellArgs: undefined, command: `"${agyPath}"` };
  return { shellPath: shell.path, shellArgs: ["-NoLogo"], command: `& ${psQuote(agyPath)}` };
}

/**
 * 新建终端并运行 agy：env 只对该终端生效（关闭终端即失效）；有 shell 时在该 shell 里发送 agy 命令，agy 退出后终端保留。
 * @param {typeof import("vscode")} vscode
 * @param {AgyLaunch} launch
 */
function openAgyTerminal(vscode, launch) {
  const spec = buildTerminalSpec(launch.shell, launch.agyPath);
  /** @type {any} */
  const options = { name: TERMINAL_NAME, shellPath: spec.shellPath, env: launch.env };
  if (spec.shellArgs) options.shellArgs = spec.shellArgs;
  const terminal = vscode.window.createTerminal(options);
  terminal.show();
  if (spec.command) terminal.sendText(spec.command, true);
  return terminal;
}

module.exports = { TERMINAL_NAME, buildProxyUrl, redactProxyUrl, buildProxyEnv, detectShell, buildPathEnv, buildTerminalSpec, prepareAgyLaunch, openAgyTerminal };
