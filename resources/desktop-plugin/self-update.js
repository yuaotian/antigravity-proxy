// @ts-check
"use strict";

/**
 * 桌面插件自更新（客户端侧，优先级最高）。
 *
 * 背景：桌面插件由 IDE 扩展安装，安装包只存在于 VSIX 的 payload/desktop-plugin 里，
 * 插件自身拿不到「新版本文件」，所以历史上只能由 IDE 检测并触发升级。
 * 本模块让插件在确认由桌面客户端启动后自行检查 GitHub Release：
 *   检查版本 → 下载同一个 VSIX 资产 → 校验 SHA256 → 解压取出 payload/desktop-plugin
 *   → 备份并替换已安装插件目录 → 询问是否重启客户端。
 *
 * 约束（与方案 A 一致）：
 * - 只在客户端会话里运行（server.js 的 onDesktopOwner 调用），IDE / CLI 启动不触发；
 * - 进行中会写共享状态（shared/desktop-update-state.js），IDE 侧据此不提示、不重复升级；
 * - 任何失败都静默：只写日志与状态，交给 IDE 的「检测 + 手动升级」兜底；
 * - 升级前完整备份（复用 desktopPluginDeploy.repairDesktopPlugin），重启必须先经用户确认；
 * - 不新增发布资产：下载的就是 IDE 更新用的同一份 VSIX，避免打包流程出现第二套产物。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

/** 与 IDE 更新器一致的镜像：必须是 https，且能转发 api.github.com / github.com */
const DEFAULT_MIRRORS = Object.freeze(["https://gh-proxy.com/", "https://wget.la/"]);
/** 客户端启动后稍等再检查：先让补丁守护与摘要桥完成初始化 */
const FIRST_DELAY_MS = 20000;
/** 同一客户端会话内的检查间隔；跨会话由状态文件的 lastCheckAt 继续节流 */
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 10000;
const DOWNLOAD_TIMEOUT_MS = 120000;
/** VSIX 体积上限（含 DLL 与全部前端资源），防止异常响应把磁盘写满 */
const MAX_VSIX_BYTES = 200 * 1024 * 1024;
const ACTIVE_PHASES = ["checking", "downloading", "extracting", "installing"];

/** 依次尝试打包后路径与仓库开发路径（与 server.js 的 loadShared 同款，便于单测直接 require 源码） */
function loadShared(relPackaged, relDev) {
  const packaged = path.join(__dirname, relPackaged);
  // eslint-disable-next-line global-require
  if (fs.existsSync(packaged)) return require(packaged);
  // eslint-disable-next-line global-require
  return require(path.join(__dirname, relDev));
}

const State = loadShared("shared/desktop-update-state.js", "../shared/desktop-update-state.js");
const Releases = loadShared("shared/githubRelease.js", "../ide-extension/lib/githubRelease.js");
const Deploy = loadShared("shared/desktopPluginDeploy.js", "../ide-extension/lib/desktopPluginDeploy.js");

const TEXT = {
  title: {
    "zh-cn": "Antigravity Proxy 更新",
    en: "Antigravity Proxy update",
    ru: "Обновление Antigravity Proxy",
  },
  ready: {
    "zh-cn": "桌面监控插件 {from} → {to} 已下载并替换完成，原文件已备份。\n\n重启客户端后生效。现在重启吗？",
    en: "Desktop monitor plugin {from} → {to} has been downloaded and applied. The original files were backed up.\n\nRestart the client to take effect. Restart now?",
    ru: "Плагин монитора {from} → {to} загружен и применён, исходные файлы сохранены в резервную копию.\n\nПерезапустить клиент сейчас, чтобы изменения вступили в силу?",
  },
};

const normLang = (lang) => (lang === "en" || lang === "ru" ? lang : "zh-cn");

/** @param {Record<string, Record<string, string>>} map @param {string} lang @param {Record<string, string>} [params] */
const fmt = (map, lang, params = {}) =>
  (map[normLang(lang)] || map["zh-cn"]).replace(/\{(\w+)\}/g, (all, k) => (k in params ? String(params[k]) : all));

/** 读取安装目录里的实际版本（每次都读文件：替换完成后同一会话也能看到新版本） */
function readPluginVersion(pluginDir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8").replace(/^﻿/, ""));
    return typeof data?.version === "string" ? data.version.trim() : "";
  } catch {
    return "";
  }
}

/** 用 .NET 的 ZipFile 解压 VSIX（VSIX 就是 zip；不依赖扩展名，也不依赖第三方库） */
function extractZip(src, dst) {
  return new Promise((resolve) => {
    if (process.platform !== "win32" || !process.env.SystemRoot) return resolve({ ok: false, reason: "unsupported" });
    const lit = (value) => "'" + String(value).replace(/'/g, "''") + "'";
    const script = [
      "$ErrorActionPreference='Stop'",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      `[IO.Compression.ZipFile]::ExtractToDirectory(${lit(src)},${lit(dst)})`,
    ].join(";");
    const exe = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    execFile(exe, ["-NoProfile", "-NoLogo", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { timeout: 120000, windowsHide: true, encoding: "utf8", maxBuffer: 16384 }, (err, _out, stderr) => {
        if (err) return resolve({ ok: false, reason: String(stderr || err.message || "extract").slice(0, 300) });
        resolve({ ok: true });
      });
  });
}

/**
 * @param {{
 *   home?: string,
 *   pluginDir?: string,
 *   request: Function,                 // httpClient.request
 *   download: Function,                // httpClient.downloadToFile
 *   getProxy?: () => any,
 *   log?: (text: string) => void,
 *   dialog?: (kind: "ask" | "info", title: string, text: string) => Promise<"yes" | "no" | "ok">,
 *   restart?: () => Promise<{ ok: boolean, reason?: string }>,
 *   getAutoRestart?: () => boolean,     // 设置里开启「安装后自动重启」时为 true
 *   lang?: () => string,
 *   state?: typeof State,
 *   releases?: typeof Releases,
 *   deploy?: typeof Deploy,
 *   now?: () => number,
 * }} deps
 */
function createSelfUpdate(deps) {
  const home = deps.home || os.homedir();
  const pluginDir = deps.pluginDir || __dirname;
  const log = deps.log || (() => {});
  const now = deps.now || Date.now;
  const stateApi = deps.state || State;
  const releases = deps.releases || Releases;
  const deploy = deps.deploy || Deploy;
  const getProxy = deps.getProxy || (() => null);
  const dialog = deps.dialog || (async () => "no");
  const restart = deps.restart || (async () => ({ ok: false, reason: "unsupported" }));
  const getAutoRestart = deps.getAutoRestart || (() => false);
  const ClientPatch = loadShared("shared/client-patch-core.js", "../shared/client-patch-core.js");
  const lang = deps.lang || (() => "zh-cn");
  const updateRoot = path.join(home, ".gemini", "antigravity-proxy", "desktop-plugin-updates");
  const lockFile = path.join(home, ".gemini", "antigravity-proxy", "desktop-plugin-update.lock");

  let running = false;
  let started = false;
  /** @type {{ first?: NodeJS.Timeout, every?: NodeJS.Timeout } | null} */
  let timers = null;

  /** 只有确认持有者已退出才回收旧锁；读不到或进程仍在，一律按繁忙处理 */
  function acquireLock() {
    try {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      const fd = fs.openSync(lockFile, "wx", 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (!e || /** @type {any} */ (e).code !== "EEXIST") return false;
      try {
        const pid = Number(fs.readFileSync(lockFile, "utf8"));
        if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
        try {
          process.kill(pid, 0);
          return false; // 持有者仍在运行
        } catch (gone) {
          if (!gone || /** @type {any} */ (gone).code !== "ESRCH") return false;
        }
        fs.rmSync(lockFile, { force: true });
        const fd = fs.openSync(lockFile, "wx", 0o600);
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
        return true;
      } catch {
        return false;
      }
    }
  }

  function releaseLock() {
    try {
      if (Number(fs.readFileSync(lockFile, "utf8")) === process.pid) fs.rmSync(lockFile, { force: true });
    } catch { /* 锁已不在或内容不可读 */ }
  }

  /**
   * 按「客户端代理 → 镜像 → 直连」依次请求 url，返回第一个能解析出 Release 的结果；解析不出（错误页等）换下一个源
   * @param {string} url
   * @param {(body: Buffer) => any} parse 返回 ReleaseInfo 或 null
   * @param {Record<string, any>} extra 额外请求选项（headers / maxBytes）
   */
  async function fetchVia(url, parse, extra) {
    const proxy = getProxy();
    for (const candidate of releases.buildSourceCandidates(url, { proxy, mirrors: DEFAULT_MIRRORS })) {
      try {
        const res = await deps.request(candidate.url, {
          ...extra,
          proxy: candidate.kind === "proxy" ? proxy : null,
          timeoutMs: CHECK_TIMEOUT_MS,
        });
        if (res.status !== 200) continue;
        const release = parse(res.body);
        if (release) return release;
      } catch { /* 换下一个源 */ }
    }
    return null;
  }

  /**
   * 获取最新 Release：优先 Release API（带发布说明，更新面板展示）；API 全部失败（匿名限流 403、镜像不转发 API）时，
   * 改读最新 Release 的 SHA256SUMS.txt 由资产名生成 Release（与 IDE 插件 updater 同源，不占 API 配额）。
   * 兜底结果没有发布说明，资产地址为 releases/download/<tag>/<name>，后续取清单、SHA256 校验与替换流程不变
   */
  async function fetchRelease() {
    const viaApi = await fetchVia(releases.API_URL, (body) => releases.parseRelease(JSON.parse(body.toString("utf8"))), {
      headers: { accept: "application/vnd.github+json" },
    });
    if (viaApi) return viaApi;
    log("Release API 不可用，改读发布校验清单获取最新版本");
    return fetchVia(releases.LATEST_SUMS_URL, (body) => releases.releaseFromSha256Sums(body.toString("utf8")), { maxBytes: 64 * 1024 });
  }

  /** 拉取同版本的 SHA256SUMS.txt；拿不到或不含该资产时调用方必须放弃安装 */
  async function fetchChecksums(assetUrl) {
    const url = new URL(assetUrl);
    url.pathname = url.pathname.replace(/[^/]+$/, "SHA256SUMS.txt");
    const proxy = getProxy();
    for (const candidate of releases.buildSourceCandidates(url.toString(), { proxy, mirrors: DEFAULT_MIRRORS })) {
      try {
        const res = await deps.request(candidate.url, {
          proxy: candidate.kind === "proxy" ? proxy : null,
          timeoutMs: CHECK_TIMEOUT_MS,
          maxBytes: 64 * 1024,
        });
        if (res.status !== 200) continue;
        const map = releases.parseSha256Sums(res.body.toString("utf8"));
        if (map.size > 0) return map;
      } catch { /* 换下一个源 */ }
    }
    return null;
  }

  /** 只保留本次下载的版本目录，避免每次更新都留下一份 VSIX */
  function pruneUpdates(keep) {
    let names;
    try { names = fs.readdirSync(updateRoot); } catch { return; }
    for (const name of names) {
      if (name === keep || !/^v[0-9][0-9A-Za-z.+-]*$/.test(name)) continue;
      try { fs.rmSync(path.join(updateRoot, name), { recursive: true, force: true }); } catch { /* 被占用：下次再清 */ }
    }
  }

  /** 版本比较优先用真实插件版本；带 v 前缀的 tag 也能直接比较 */
  const isNewer = (a, b) => releases.isNewer(a, b);

  /** 写进状态文件的 release 摘要（更新面板展示用）；说明正文限长，避免状态文件过大 */
  function releaseInfoOf(release) {
    return {
      name: release.name || release.tag,
      tag: release.tag,
      version: release.version,
      body: typeof release.body === "string" ? release.body.slice(0, 20000) : "",
      htmlUrl: typeof release.htmlUrl === "string" ? release.htmlUrl : "",
      publishedAt: typeof release.publishedAt === "string" ? release.publishedAt : "",
    };
  }

  /**
   * 安装完成后同步客户端目录的 version.dll：哈希不同才替换，替换前备份旧文件。
   * 只处理能确认架构一致的目录；任何失败都跳过，不影响插件本身已完成的升级。
   */
  function replaceClientDll() {
    const payloadDll = path.join(pluginDir, "payload", "version.dll");
    if (!fs.existsSync(payloadDll)) return { replaced: [], reason: "noPayload" };
    const want = ClientPatch.sha256OrUndefined(payloadDll);
    if (!want) return { replaced: [], reason: "noHash" };
    const dirs = ClientPatch.findClientDirs ? ClientPatch.findClientDirs() : [];
    const replaced = [];
    for (const dir of dirs) {
      const dll = path.join(dir, "version.dll");
      const cur = ClientPatch.sha256OrUndefined(dll);
      if (!cur || cur === want) continue;
      const exeMachine = ClientPatch.readPeMachine(path.join(dir, ClientPatch.CLIENT_EXE_NAME || "Antigravity.exe"));
      const dllMachine = ClientPatch.readPeMachine(payloadDll);
      if (exeMachine === null || dllMachine === null || exeMachine !== dllMachine) continue;
      try {
        const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
        fs.copyFileSync(dll, `${dll}.agp-old-${stamp}`);
        ClientPatch.atomicCopyFile(payloadDll, dll, null);
        replaced.push(dir);
      } catch { /* 单个目录失败不影响其它目录 */ }
    }
    return { replaced };
  }

  async function run(opts = {}) {
    const force = opts && opts.force === true;
    if (running) return { action: "busy" };
    if (process.platform !== "win32" || typeof deps.request !== "function" || typeof deps.download !== "function") {
      return { action: "unsupported" };
    }
    running = true;
    let locked = false;
    try {
      const current = readPluginVersion(pluginDir);
      if (!current) return { action: "skip", reason: "noVersion" };
      const previous = stateApi.read(home);
      if (previous && previous.disabled === true) return { action: "skip", reason: "disabled" };
      // 同一会话已经替换完成、只差重启：不再重复下载，也不和 IDE 的提示叠加
      if (previous && previous.phase === "ready-to-restart" && previous.to && isNewer(current, previous.to)) {
        log(`桌面插件 ${previous.to} 已就绪，等待重启客户端`);
        return { action: "pending", to: previous.to };
      }
      // 另一个插件进程正在升级：让给它
      if (previous && ACTIVE_PHASES.includes(String(previous.phase)) && stateApi.isBusy(previous, now())) {
        return { action: "busy" };
      }
      // 跨会话节流：避免每个窗口 / 每次重连都请求 GitHub
      const last = Number(previous && previous.lastCheckAt || 0);
      if (!force && last && now() - last < CHECK_INTERVAL_MS) return { action: "throttled" };
      if (!acquireLock()) return { action: "busy" };
      locked = true;

      stateApi.write(home, { phase: "checking", from: current, lastCheckAt: now(), error: "" });
      const release = await fetchRelease();
      if (!release) {
        stateApi.write(home, { phase: "failed", error: "release" });
        log("检查更新失败：未能获取 GitHub Release");
        return { action: "failed", reason: "release" };
      }
      const info = releaseInfoOf(release);
      if (!isNewer(current, release.version)) {
        stateApi.write(home, { phase: "up-to-date", tag: release.tag, to: release.version, release: info, percent: null, downloaded: null, total: null, error: "" });
        log(`已是最新版本 ${current}`);
        return { action: "uptodate" };
      }

      // 与 IDE 更新器使用同一个资产；Node 架构与客户端架构不一致时按另一种再找一次
      const asset = releases.pickVsixAsset(release.assets, process.arch) ||
        releases.pickVsixAsset(release.assets, process.arch === "x64" ? "ia32" : "x64");
      if (!asset) {
        stateApi.write(home, { phase: "failed", tag: release.tag, release: info, error: "noAsset" });
        log(`版本 ${release.tag} 没有匹配当前架构的 VSIX 资产`);
        return { action: "failed", reason: "noAsset" };
      }
      const sums = await fetchChecksums(asset.url);
      const expected = sums ? sums.get(asset.name) : "";
      if (!expected) {
        // 没有校验值就不安装：宁可留给 IDE 的手动升级，也不冒替换成损坏包的风险
        stateApi.write(home, { phase: "failed", tag: release.tag, release: info, error: "checksumMissing" });
        log("缺少 SHA256SUMS.txt 或其中没有该资产，已放弃自动升级");
        return { action: "failed", reason: "checksumMissing" };
      }

      const dir = path.join(updateRoot, release.tag);
      fs.mkdirSync(dir, { recursive: true });
      const vsixPath = path.join(dir, asset.name);
      const total = Number(asset.size) || 0;
      let lastProgressAt = 0;
      stateApi.write(home, { phase: "downloading", tag: release.tag, to: release.version, asset: asset.name, release: info, downloaded: 0, total, percent: total > 0 ? 0 : null, error: "" });
      const result = await deps.download(asset.url, vsixPath, {
        proxy: getProxy(),
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        maxBytes: MAX_VSIX_BYTES,
        headers: { accept: "application/octet-stream" },
        onProgress: (bytes) => {
          // 进度写盘节流：避免每收到一块就写一次状态文件
          const t = now();
          if (t - lastProgressAt < 300) return;
          lastProgressAt = t;
          const downloaded = Number(bytes) || 0;
          stateApi.write(home, {
            phase: "downloading", tag: release.tag, to: release.version, asset: asset.name, release: info,
            downloaded, total, percent: total > 0 ? Math.max(0, Math.min(100, Math.round((downloaded / total) * 100))) : null, error: "",
          });
        },
      });
      if (!result || result.sha256 !== expected) {
        try { fs.rmSync(vsixPath, { force: true }); } catch { /* 清理失败不影响结论 */ }
        stateApi.write(home, { phase: "failed", tag: release.tag, release: info, error: "checksumMismatch" });
        log("下载校验失败（SHA256 不一致），已删除临时文件");
        return { action: "failed", reason: "checksumMismatch" };
      }

      stateApi.write(home, { phase: "extracting", tag: release.tag, release: info, percent: null, error: "" });
      const extractDir = path.join(dir, "extract");
      try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch { /* 目录不存在 */ }
      const extracted = await extractZip(vsixPath, extractDir);
      const payload = path.join(extractDir, "extension", "payload", "desktop-plugin");
      if (!extracted.ok || !fs.existsSync(path.join(payload, "plugin.json"))) {
        stateApi.write(home, { phase: "failed", tag: release.tag, release: info, error: "extract" });
        log(`解压安装包失败：${extracted.reason || "missing payload"}`);
        return { action: "failed", reason: "extract" };
      }
      const packagedVersion = readPluginVersion(payload);
      if (!packagedVersion || !isNewer(current, packagedVersion)) {
        stateApi.write(home, { phase: "failed", tag: release.tag, release: info, error: "versionMismatch" });
        log(`安装包内版本与 Release 不一致：${packagedVersion || "?"}`);
        return { action: "failed", reason: "versionMismatch" };
      }

      stateApi.write(home, { phase: "installing", tag: release.tag, release: info, percent: null, error: "" });
      // 复用 IDE 侧的修复流程：先完整备份，再按清单原子替换，plugin.json 最后写
      const installed = await deploy.repairDesktopPlugin({ home, srcDir: payload });
      if (!installed.ok) {
        stateApi.write(home, { phase: "failed", tag: release.tag, release: info, error: installed.error || installed.reason });
        log(`替换插件失败：${installed.reason}`);
        return { action: "failed", reason: installed.reason };
      }
      // 插件目录已替换；再比对客户端目录的 version.dll，哈希不同则备份替换（架构不一致时跳过）
      let dll = { replaced: [] };
      try { dll = replaceClientDll(); } catch { dll = { replaced: [], reason: "failed" }; }
      stateApi.write(home, {
        phase: "ready-to-restart", tag: release.tag, from: current, to: packagedVersion,
        backup: installed.backupDir, release: info, dll: dll.replaced || [], dllReason: dll.reason || "", error: "",
      });
      pruneUpdates(release.tag);
      log(`桌面插件已升级 ${current} → ${packagedVersion}，备份在 ${installed.backupDir}`);

      // 自动重启由设置决定；默认仍需用户确认：文件已替换，拒绝也不影响下次手动重启生效
      let auto = false;
      try { auto = getAutoRestart() === true; } catch { auto = false; }
      if (auto) {
        const r = await restart();
        if (!r || !r.ok) log(`自动重启客户端失败：${(r && r.reason) || "unknown"}`);
        else stateApi.write(home, { phase: "done", release: info });
      } else {
        const answer = await dialog("ask", fmt(TEXT.title, lang()),
          fmt(TEXT.ready, lang(), { from: current, to: packagedVersion }));
        if (answer === "yes") {
          const r = await restart();
          if (!r || !r.ok) log(`重启客户端失败：${(r && r.reason) || "unknown"}`);
          else stateApi.write(home, { phase: "done", release: info });
        }
      }
      return { action: "updated", from: current, to: packagedVersion };
    } catch (e) {
      stateApi.write(home, { phase: "failed", error: String((e && /** @type {Error} */ (e).message) || e) });
      log(`自更新异常：${(e && /** @type {Error} */ (e).message) || e}`);
      return { action: "failed", reason: "exception" };
    } finally {
      if (locked) releaseLock();
      running = false;
    }
  }

  /** 客户端会话开始时调用一次；定时器 unref，不影响 MCP 进程退出 */
  function start() {
    if (started) return;
    started = true;
    const first = setTimeout(() => { void run().catch(() => {}); }, FIRST_DELAY_MS);
    const every = setInterval(() => { void run().catch(() => {}); }, CHECK_INTERVAL_MS);
    if (typeof first.unref === "function") first.unref();
    if (typeof every.unref === "function") every.unref();
    timers = { first, every };
  }

  function stop() {
    if (timers?.first) clearTimeout(timers.first);
    if (timers?.every) clearInterval(timers.every);
    timers = null;
    started = false;
  }

  // fetchRelease 一并导出：单测可直接验证「API 失败 → 清单兜底」，不必走完整的 run 流程
  return { start, stop, run, fetchRelease };
}

module.exports = { createSelfUpdate, extractZip, readPluginVersion, TEXT, DEFAULT_MIRRORS };
