// @ts-check
"use strict";

/**
 * PowerShell 7 自动安装（MSI）：选最新的“带 MSI 的稳定版”→ 取 hashes.sha256 与 MSI（本地代理 → 镜像 → 直连）→ 校验 SHA256 → msiexec 安装。
 * - 官方 Release 从 7.7.0 起只有 zip 与 msixbundle、没有 MSI，所以在发布列表里取最新的、同时带 MSI 与 hashes.sha256 的稳定版；
 * - hashes.sha256 是 UTF-16 编码，按 BOM / 空字节判断后再解码；SHA256 不符一律拒绝安装，且不换源重试；
 * - 网络与进程调用都可注入，单测不联网、不安装任何东西。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const R = require("./githubRelease");
const H = require("./httpClient");

const RELEASES_URL = "https://api.github.com/repos/PowerShell/PowerShell/releases?per_page=12";
const ARCH_TAG = { x64: "x64", arm64: "arm64", ia32: "x86" };
const MSI_RE = /^PowerShell-([0-9]+[.][0-9]+[.][0-9]+)-win-(x64|arm64|x86)[.]msi$/i;
const HASH_FILE = "hashes.sha256";
const MAX_MSI_BYTES = 400 * 1024 * 1024;

const versionParts = (tag) => String(tag).replace(/^v/i, "").split(".").map(Number);

/** 版本从新到旧排序 */
function newerFirst(a, b) {
  const x = versionParts(a.tag);
  const y = versionParts(b.tag);
  for (let i = 0; i < 3; i++) if ((y[i] || 0) !== (x[i] || 0)) return (y[i] || 0) - (x[i] || 0);
  return 0;
}

/**
 * 从 GitHub releases 列表里选最新的稳定版：必须同时有当前架构的 MSI 与 hashes.sha256；预发布与草稿跳过。
 * @param {any[]} releases
 * @param {string} arch process.arch
 * @returns {{ tag: string, name: string, url: string, size: number, sumsUrl: string } | null}
 */
function pickMsiRelease(releases, arch) {
  const want = ARCH_TAG[/** @type {keyof typeof ARCH_TAG} */ (arch)];
  if (!want || !Array.isArray(releases)) return null;
  const found = [];
  for (const r of releases) {
    if (!r || r.draft || r.prerelease || !Array.isArray(r.assets)) continue;
    const msi = r.assets.find((a) => { const m = a && MSI_RE.exec(String(a.name)); return Boolean(m) && m[2].toLowerCase() === want; });
    const sums = r.assets.find((a) => a && a.name === HASH_FILE);
    if (msi && sums && msi.browser_download_url && sums.browser_download_url) {
      found.push({ tag: String(r.tag_name), name: String(msi.name), url: String(msi.browser_download_url), size: Number(msi.size) || 0, sumsUrl: String(sums.browser_download_url) });
    }
  }
  return found.sort(newerFirst)[0] || null;
}

/** hashes.sha256 可能是 UTF-16LE（带 BOM）：先判断编码再解码，并去掉开头的 BOM */
function decodeText(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || "");
  const utf16 = (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) || (b.length >= 4 && b[1] === 0 && b[3] === 0);
  const s = utf16 ? b.toString("utf16le") : b.toString("utf8");
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** @returns {Map<string, string>} 文件名 → 小写 SHA256 */
const parseHashes = (buf) => R.parseSha256Sums(decodeText(buf));

/**
 * 提权运行 msiexec 的 PowerShell 命令：被 UAC 拒绝（Start-Process 抛错）时以 1223 退出，与 msiexec 自身的退出码一起交给 classifyExit。
 * ADD_PATH=1 让安装器把 pwsh 加进系统 PATH，IDE 终端配置与本插件的 shell 探测才能识别。
 */
function buildInstallCommand(msiPath) {
  const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const args = `/i "${msiPath}" /passive /norestart ADD_PATH=1 REGISTER_MANIFEST=1`;
  return `try { $p = Start-Process -FilePath msiexec.exe -ArgumentList ${quote(args)} -Verb RunAs -Wait -PassThru; exit $p.ExitCode } catch { exit 1223 }`;
}

/** msiexec 退出码：0 成功；3010 成功但需重启；1223（UAC 取消）与 1602（用户取消）算取消；其它为失败 */
function classifyExit(code) {
  if (code === 0 || code === 3010) return { ok: true, reboot: code === 3010 };
  if (code === 1223 || code === 1602) return { ok: false, reason: "cancelled" };
  return { ok: false, reason: "failed", error: `msiexec exit ${code}` };
}

/** 运行 PowerShell 命令，返回退出码（无法启动时返回 1） */
function runPowerShell(command) {
  return new Promise((resolve) => {
    const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command];
    execFile("powershell.exe", args, { windowsHide: true, timeout: 20 * 60 * 1000 }, (err) => {
      resolve(err ? (typeof err.code === "number" ? err.code : 1) : 0);
    });
  });
}

/** 按“本地代理 → 镜像 → 直连”依次尝试；SHA256 不符（code=checksum）立即中止，其它错误换下一个源 */
async function eachSource(url, s, fn) {
  let last = null;
  for (const c of R.buildSourceCandidates(url, { proxy: s.proxy, mirrors: s.mirrors })) {
    try {
      return await fn(c, c.kind === "proxy" ? s.proxy : null);
    } catch (e) {
      last = e;
      if (e && /** @type {any} */ (e).code === "checksum") break;
    }
  }
  throw last || new Error("no source");
}

/**
 * 下载并安装 PowerShell 7（MSI）。返回 { ok, tag, reboot } 或 { ok:false, reason }；
 * reason：noMsi（列表里没有带 MSI 的稳定版）/ noHash / checksum / network / cancelled / failed。
 * @param {{ proxy?: any, mirrors?: string[], onStage?: (stage: string, info: any) => void, deps?: any }} opts
 */
async function installPwsh(opts) {
  const deps = { request: H.request, downloadToFile: H.downloadToFile, run: runPowerShell, arch: process.arch, ...(opts.deps || {}) };
  const s = { proxy: opts.proxy || null, mirrors: Array.isArray(opts.mirrors) ? opts.mirrors : [] };
  const say = opts.onStage || (() => {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agp-pwsh-"));
  const get = (url, accept, maxBytes) => eachSource(url, s, async (c, proxy) => {
    const r = await deps.request(c.url, { proxy, timeoutMs: 20000, maxBytes, headers: { accept } });
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    return r.body;
  });
  try {
    say("find", {});
    const releases = JSON.parse((await get(RELEASES_URL, "application/vnd.github+json", 4 * 1024 * 1024)).toString("utf8"));
    const pick = pickMsiRelease(releases, deps.arch);
    if (!pick) return { ok: false, reason: "noMsi" };
    const expected = parseHashes(await get(pick.sumsUrl, "application/octet-stream", 1024 * 1024)).get(pick.name);
    if (!expected) return { ok: false, reason: "noHash", tag: pick.tag };
    const msi = path.join(dir, pick.name);
    say("download", { tag: pick.tag, name: pick.name, size: pick.size });
    await eachSource(pick.url, s, async (c, proxy) => {
      say("source", { label: c.label });
      const r = await deps.downloadToFile(c.url, msi, { proxy, timeoutMs: 120000, maxBytes: MAX_MSI_BYTES, headers: { accept: "application/octet-stream" } });
      // 字节数不符多半是镜像截断（换源重试）；SHA256 不符说明内容被改动（直接中止）
      const bad = pick.size && r.bytes !== pick.size ? "size" : r.sha256 !== expected ? "checksum" : "";
      if (bad) {
        try { fs.unlinkSync(msi); } catch { /* 已不存在 */ }
        throw Object.assign(new Error(`MSI ${bad} mismatch`), { code: bad });
      }
    });
    say("install", { tag: pick.tag });
    return { ...classifyExit(await deps.run(buildInstallCommand(msi))), tag: pick.tag };
  } catch (e) {
    const err = /** @type {any} */ (e);
    return { ok: false, reason: err && err.code === "checksum" ? "checksum" : "network", error: String((err && err.message) || err) };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结果 */ }
  }
}

module.exports = { RELEASES_URL, pickMsiRelease, decodeText, parseHashes, buildInstallCommand, classifyExit, installPwsh };
