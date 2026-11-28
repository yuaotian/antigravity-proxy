// @ts-check
"use strict";

/**
 * 带代理的 agy 终端（单一职责：由 config.json 的代理生成终端级环境变量，并拉起 agy；不写 $PROFILE、不改系统环境）。
 *
 * 设计要点：
 * - 环境变量只作用于新建的这个终端进程树（VS Code TerminalOptions.env），关闭终端即失效，不污染全局；
 * - 以 shellPath 直接启动 agy.exe，不经过 cmd / PowerShell，因此与用户装了哪种 shell 无关（没有 PS7 也能用）；
 * - agy 是 Go 程序，Go 标准库只读 HTTP_PROXY / HTTPS_PROXY / NO_PROXY（见 docs/doctor.md），不读 ALL_PROXY，故不设置它；
 * - socks5 代理使用 socks5h 方案，让域名由代理端解析，避免本地 DNS 污染；
 * - 纯函数与 vscode 调用分离，前者可在无 IDE 环境下单元测试。
 */

const { findAgyCandidates } = require("./acpSupport");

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
 */

/**
 * 准备启动参数（只读：不创建终端、不写任何文件）。
 * agy 查找沿用 ACP 向导的探测顺序：IDE 托管的 ~/.gemini/bin/agy.exe 优先，其次独立安装的 CLI。
 * 失败原因 reason：noProxy（代理缺失或已禁用）/ noAgy（本机找不到 agy.exe）。
 * @param {{ proxy: ProxyLike | null | undefined, agyPath?: string, env?: NodeJS.ProcessEnv, homeDir?: string, fsImpl?: any }} opts
 * @returns {AgyLaunch | { ok: false, reason: "noProxy" | "noAgy" }}
 */
function prepareAgyLaunch(opts) {
  const baseEnv = opts.env || process.env;
  const env = buildProxyEnv(opts.proxy, baseEnv);
  if (!env) return { ok: false, reason: "noProxy" };
  const found = findAgyCandidates({ env: baseEnv, homeDir: opts.homeDir, fsImpl: opts.fsImpl });
  const agyPath = opts.agyPath || (found[0] ? found[0].path : "");
  if (!agyPath) return { ok: false, reason: "noAgy" };
  return { ok: true, agyPath, env, proxyUrl: redactProxyUrl(env.HTTPS_PROXY) };
}

/**
 * 新建终端并直接运行 agy。env 只对该终端生效；agy 退出后终端随之关闭。
 * @param {typeof import("vscode")} vscode
 * @param {AgyLaunch} launch
 */
function openAgyTerminal(vscode, launch) {
  const terminal = vscode.window.createTerminal({
    name: TERMINAL_NAME,
    shellPath: launch.agyPath,
    env: launch.env,
  });
  terminal.show();
  return terminal;
}

module.exports = { TERMINAL_NAME, buildProxyUrl, redactProxyUrl, buildProxyEnv, prepareAgyLaunch, openAgyTerminal };
