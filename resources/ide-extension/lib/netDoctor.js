// @ts-check
"use strict";

/**
 * 联网自检与修复（单一职责：诊断宿主的代理链路并生成 / 执行修复方案；不依赖 vscode，IDE 插件与桌面插件共用）。
 *
 * 诊断四步（各步结果都返回给页面，按步骤显示进度）：
 *   dll       安装目录有 version.dll；IDE 额外判断本进程是否已加载；安装目录 logs/load-status.json 最近一次是否进入 BYPASS
 *   config    config.json 存在且能解析；proxy.port 为 0 视为用户主动关闭了代理（判定正常，不打扰）
 *   port      代理端口可连（TCP）
 *   protocol  按配置的协议完成握手并建立到目标站点的隧道；握手失败时在同一端口改用另一种协议重试，
 *             另一种协议可用即判定为「协议配置错误」（例如配置 socks5、该端口实际是 http 代理）
 * 修复：
 *   plan      生成方案：协议错误 → 改协议；端口不通 / 握手失败 / 隧道失败 / 配置缺失 → 扫描本机代理取第一个可用的；
 *             IDE 的 DLL 缺失 → 从插件内置载荷恢复；DLL 未加载 / 配置已改未生效 → 只需重启
 *   apply     只接受本模块刚生成的方案 ID（页面不能指定任意代理地址，防止被借来改写流量去向），
 *             只改 proxy.host / port / type，其余配置原样保留；经 ConfigStore 原子写入并备份，标记待重启
 *   restart   由宿主注入（IDE：重启器 + 退出；客户端：脱离进程树的重启器）
 *
 * 只读探测：诊断只连本机代理端口，经代理做一次到 www.gstatic.com:443 的隧道握手，不发送任何业务数据。
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const Core = require("./core");
const I18n = require("../media/i18n");
const { probeProxy } = require("./proxyProbe");
const { scanLocalProxies } = require("./proxyScan");
const { readLoadStatus } = require("./loadStatus");

/** 普通轮询的缓存时长：多个页面同时轮询也只探测一次 */
const CACHE_MS = 60000;
/** fresh=1 的最小间隔：防止页面连续强制刷新反复探测 */
const FRESH_MIN_MS = 10000;
/** 修复方案的有效期：过期后必须重新检测 */
const PLAN_TTL_MS = 5 * 60000;
/** 摘要页语言 → 探测文案语言 */
const PROBE_LANGS = Object.freeze({ zh: "zh-cn", en: "en", ru: "ru" });
const STEP_KEYS = /** @type {const} */ (["dll", "config", "port", "protocol"]);
/** 由扫描本机代理来修复的问题 */
const SCAN_ISSUES = Object.freeze(["portClosed", "handshake", "tunnel", "configMissing"]);

/**
 * @typedef {"ok" | "warn" | "fail" | "skip"} StepStatus
 * @typedef {{ key: "dll" | "config" | "port" | "protocol", status: StepStatus, code: string, message?: string, params?: Record<string, any> }} Step
 * @typedef {{ host: string, port: number, type: "socks5" | "http" }} Endpoint
 * @typedef {{
 *   at: number, target: "ide" | "client", ok: boolean, issue: string, steps: Step[],
 *   proxy: Endpoint | null, altType?: "socks5" | "http", fixable: boolean, configPath: string, pendingRestart: boolean,
 * }} Health
 * @typedef {{ kind: "proxy", proxy: Endpoint, reason: "protocol" | "scan", sources?: string[], latencyMs?: number } | { kind: "restart" } | { kind: "dll" }} Proposal
 */

/** @param {any} v @returns {"socks5" | "http"} */
const normType = (v) => (String(v || "").toLowerCase() === "http" ? "http" : "socks5");
/** @param {"socks5" | "http"} t @returns {"socks5" | "http"} */
const otherType = (t) => (t === "http" ? "socks5" : "http");
/** @param {{ host: string, port: number }} a @param {{ host: string, port: number }} b */
const sameEndpoint = (a, b) => String(a.host).toLowerCase() === String(b.host).toLowerCase() && Number(a.port) === Number(b.port);

/**
 * @param {{
 *   target: "ide" | "client",
 *   getDir: () => string,
 *   getStore: (dir: string) => { read: () => any, write: (obj: any) => { ok: boolean, error?: string, backupPath?: string } },
 *   dllLoaded?: () => boolean | null,
 *   repairDll?: () => Promise<{ ok: boolean, reason?: string }> | { ok: boolean, reason?: string },
 *   restart?: () => Promise<{ ok: boolean, reason?: string }>,
 *   onWritten?: () => void,
 *   probe?: typeof probeProxy,
 *   scan?: typeof scanLocalProxies,
 *   readStatus?: (dir: string) => { success: boolean, time: number } | null,
 *   now?: () => number,
 * }} deps
 */
function createNetDoctor(deps) {
  const probe = deps.probe || probeProxy;
  const scan = deps.scan || scanLocalProxies;
  // 只读本安装目录的 logs/：系统临时目录里的状态文件 IDE 与客户端共用，读它会把另一个宿主的失败算到本宿主头上
  const readStatus = deps.readStatus || ((dir) => readLoadStatus([path.join(dir, "logs")]));
  const now = deps.now || Date.now;
  /** @type {{ health: Health, at: number } | null} */
  let cache = null;
  /** @type {Promise<Health> | null} */
  let inflight = null;
  /** 本模块写过配置、宿主还没重启 */
  let pendingRestart = false;
  /** @type {{ id: string, at: number, proposal: Proposal } | null} */
  let lastPlan = null;

  const dir = () => { try { return deps.getDir() || ""; } catch { return ""; } };
  /** @param {string} [lang] */
  const tFor = (lang) => I18n.createT(PROBE_LANGS[/** @type {"zh"|"en"|"ru"} */ (lang)] || "zh-cn");

  /**
   * 按四步诊断；每步只依赖前面已得到的事实，失败的第一步决定 issue。
   * @param {string} [lang]
   * @returns {Promise<Health>}
   */
  async function diagnose(lang) {
    const t = tFor(lang);
    const d = dir();
    /** @type {Step[]} */
    const steps = [];
    /** @type {Health} */
    const out = { at: now(), target: deps.target, ok: false, issue: "", steps, proxy: null, fixable: false, configPath: d ? path.join(d, "config.json") : "", pendingRestart };
    /** @param {number} from */
    const skipFrom = (from) => { for (const key of STEP_KEYS.slice(from)) steps.push({ key, status: "skip", code: "skipped" }); };
    const finish = () => {
      const failed = steps.find((s) => s.status === "fail");
      const warned = steps.find((s) => s.status === "warn" && s.code === "needRestart");
      out.ok = !failed;
      out.issue = failed ? failed.code : warned ? warned.code : "";
      out.fixable = isFixable(out);
      return out;
    };

    // 1) DLL
    if (!d) { steps.push({ key: "dll", status: "fail", code: "noDir" }); skipFrom(1); return finish(); }
    const configMtime = (() => { try { return fs.statSync(path.join(d, "config.json")).mtimeMs; } catch { return 0; } })();
    if (!fs.existsSync(path.join(d, "version.dll"))) {
      steps.push({ key: "dll", status: "fail", code: "dllMissing" });
    } else if (deps.dllLoaded && deps.dllLoaded() === false) {
      // IDE：DLL 在目录里但本进程没加载（安装后还没重启）
      steps.push({ key: "dll", status: "fail", code: "dllNotLoaded" });
    } else {
      const st = (() => { try { return readStatus(d); } catch { return null; } })();
      if (st && !st.success) {
        // 失败记录之后配置又被改过：多半已修好，只是还没重启；否则是 DLL 读配置失败进入直连（BYPASS）
        steps.push(configMtime > st.time ? { key: "dll", status: "warn", code: "needRestart" } : { key: "dll", status: "fail", code: "dllBypass" });
      } else {
        steps.push({ key: "dll", status: st || (deps.dllLoaded && deps.dllLoaded() === true) ? "ok" : "warn", code: st || deps.dllLoaded?.() ? "loaded" : "unknown" });
      }
    }

    // 2) 配置文件
    const read = (() => { try { return deps.getStore(d).read(); } catch (e) { return { status: "error", error: String(/** @type {any} */ (e)?.message || e) }; } })();
    if (read.status === "missing") { steps.push({ key: "config", status: "fail", code: "configMissing" }); skipFrom(2); return finish(); }
    if (read.status !== "ok") { steps.push({ key: "config", status: "fail", code: "configInvalid", message: String(read.error || "") }); skipFrom(2); return finish(); }
    const form = Core.normalizeForm(read.raw);
    const fp = form.proxy || {};
    /** @type {Endpoint} */
    const proxy = { host: String(fp.host || ""), port: Number(fp.port), type: normType(fp.type) };
    out.proxy = proxy;
    if (proxy.port === 0) {
      // 用户主动关闭代理：不探测、不提示
      steps.push({ key: "config", status: "ok", code: "proxyOff" });
      skipFrom(2);
      return finish();
    }
    const configStep = { key: "config", status: /** @type {StepStatus} */ ("ok"), code: "configOk", params: { host: proxy.host, port: proxy.port, type: proxy.type } };
    steps.push(configStep);

    const candidates = typeof Core.getProxyCandidates === "function" ? Core.getProxyCandidates(fp) : [];
    const hasBackups = candidates.length > 1;

    // 3) 端口（配置了备用代理时并发探测全部候选，按主 → 备顺序取可达节点，避免主地址切场地不可达时误报异常）
    if (!hasBackups) {
      const tcp = await probe(proxy, { tcpOnly: true, timeoutMs: 2000, t });
      if (!tcp.ok) {
        steps.push({ key: "port", status: "fail", code: tcp.stage === "config" ? "configInvalid" : "portClosed", message: tcp.message, params: { host: proxy.host, port: proxy.port } });
        skipFrom(3);
        return finish();
      }
      steps.push({ key: "port", status: "ok", code: "portOk", params: { ms: tcp.latencyMs } });

      // 4) 协议与隧道（带上用户配置的账密）
      const creds = { username: String(fp.username || ""), password: String(fp.password || "") };
      const full = await probe({ ...proxy, ...creds }, { timeoutMs: 6000, t });
      if (full.ok) {
        steps.push({ key: "protocol", status: "ok", code: "tunnelOk", params: { ms: full.latencyMs, type: proxy.type } });
        return finish();
      }
      if (full.stage === "handshake") {
        const alt = otherType(proxy.type);
        const altRes = await probe({ ...proxy, type: alt, ...creds }, { timeoutMs: 6000, t });
        if (altRes.ok) {
          out.altType = alt;
          steps.push({ key: "protocol", status: "fail", code: "protocolMismatch", message: full.message, params: { type: proxy.type, alt } });
          return finish();
        }
        steps.push({ key: "protocol", status: "fail", code: "handshake", message: full.message });
        return finish();
      }
      steps.push({ key: "protocol", status: "fail", code: full.stage === "auth" ? "auth" : "tunnel", message: full.message });
      return finish();
    }

    const tcpResults = await Promise.all(candidates.map(async (ep, index) => {
      const endpoint = { host: String(ep.host || ""), port: Number(ep.port), type: normType(ep.type) };
      const tcp = await probe(endpoint, { tcpOnly: true, timeoutMs: 2000, t, skipBackups: true });
      return { index, ep, endpoint, tcp };
    }));
    const reachable = tcpResults.filter((r) => r.tcp.ok);
    if (!reachable.length) {
      const primaryTcp = tcpResults[0].tcp;
      steps.push({ key: "port", status: "fail", code: primaryTcp.stage === "config" ? "configInvalid" : "portClosed", message: primaryTcp.message, params: { host: proxy.host, port: proxy.port } });
      skipFrom(3);
      return finish();
    }

    const firstReachable = reachable[0];
    out.proxy = firstReachable.endpoint;
    configStep.params = { host: firstReachable.endpoint.host, port: firstReachable.endpoint.port, type: firstReachable.endpoint.type };
    steps.push({ key: "port", status: "ok", code: "portOk", params: { ms: firstReachable.tcp.latencyMs } });

    // 4) 协议与隧道：按优先级依次验证可达候选，任一可用即判定代理链路健康
    /** @type {{ item: typeof firstReachable, full: any } | null} */
    let firstFailure = null;
    for (const item of reachable) {
      const creds = { username: String(item.ep.username || ""), password: String(item.ep.password || "") };
      const full = await probe({ ...item.endpoint, ...creds }, { timeoutMs: 6000, t, skipBackups: true });
      if (full.ok) {
        out.proxy = item.endpoint;
        configStep.params = { host: item.endpoint.host, port: item.endpoint.port, type: item.endpoint.type };
        steps.push({ key: "protocol", status: "ok", code: "tunnelOk", params: { ms: full.latencyMs, type: item.endpoint.type } });
        return finish();
      }
      if (!firstFailure) firstFailure = { item, full };
    }

    const failItem = /** @type {{ item: typeof firstReachable, full: any }} */ (firstFailure).item;
    const failRes = /** @type {{ item: typeof firstReachable, full: any }} */ (firstFailure).full;
    const failCreds = { username: String(failItem.ep.username || ""), password: String(failItem.ep.password || "") };
    if (failRes.stage === "handshake") {
      const alt = otherType(failItem.endpoint.type);
      const altRes = await probe({ ...failItem.endpoint, type: alt, ...failCreds }, { timeoutMs: 6000, t, skipBackups: true });
      if (altRes.ok) {
        out.proxy = failItem.endpoint;
        out.altType = alt;
        steps.push({ key: "protocol", status: "fail", code: "protocolMismatch", message: failRes.message, params: { type: failItem.endpoint.type, alt } });
        return finish();
      }
      steps.push({ key: "protocol", status: "fail", code: "handshake", message: failRes.message });
      return finish();
    }
    steps.push({ key: "protocol", status: "fail", code: failRes.stage === "auth" ? "auth" : "tunnel", message: failRes.message });
    return finish();
  }

  /** @param {Health} h */
  function isFixable(h) {
    if (h.issue === "protocolMismatch" || SCAN_ISSUES.includes(h.issue)) return true;
    if (h.issue === "dllNotLoaded" || h.issue === "needRestart") return Boolean(deps.restart);
    if (h.issue === "dllMissing") return Boolean(deps.repairDll);
    return false;
  }

  /**
   * 读取健康状态：默认用 60 秒缓存；fresh 时重新探测（10 秒内重复的 fresh 仍返回缓存）。并发请求共用同一次探测。
   * @param {{ fresh?: boolean, lang?: string }} [opts]
   * @returns {Promise<Health>}
   */
  async function health(opts = {}) {
    const age = cache ? now() - cache.at : Infinity;
    if (cache && age < (opts.fresh ? FRESH_MIN_MS : CACHE_MS)) return { ...cache.health, pendingRestart };
    if (!inflight) {
      inflight = diagnose(opts.lang).then((h) => { cache = { health: h, at: now() }; return h; }).finally(() => { inflight = null; });
    }
    const h = await inflight;
    return { ...h, pendingRestart };
  }

  /**
   * 生成修复方案（会重新检测；需要时扫描本机代理）。返回的 id 是 apply 的唯一凭据。
   * @param {{ lang?: string }} [opts]
   */
  async function plan(opts = {}) {
    cache = null;
    const h = await health({ fresh: true, lang: opts.lang });
    /** @type {Proposal | null} */
    let proposal = null;
    /** @type {{ host: string, port: number, type: string, latencyMs: number, sources: string[] }[]} */
    let candidates = [];
    if (h.issue === "protocolMismatch" && h.proxy && h.altType) {
      proposal = { kind: "proxy", proxy: { ...h.proxy, type: h.altType }, reason: "protocol" };
    } else if (SCAN_ISSUES.includes(h.issue)) {
      const cur = h.proxy && h.proxy.port > 0 ? h.proxy : null;
      const r = await scan({ current: cur ? { host: cur.host, port: cur.port } : undefined, t: tFor(opts.lang) });
      candidates = r.candidates.slice(0, 5).map((c) => ({ host: c.host, port: c.port, type: c.type, latencyMs: c.latencyMs, sources: c.sources }));
      // 与当前失败配置完全相同的端点不算方案（隧道刚失败过）
      const pick = r.candidates.find((c) => !cur || !(sameEndpoint(c, cur) && c.type === cur.type));
      if (pick) proposal = { kind: "proxy", proxy: { host: pick.host, port: pick.port, type: pick.type }, reason: "scan", sources: pick.sources, latencyMs: pick.latencyMs };
    } else if ((h.issue === "dllNotLoaded" || h.issue === "needRestart") && deps.restart) {
      proposal = { kind: "restart" };
    } else if (h.issue === "dllMissing" && deps.repairDll) {
      proposal = { kind: "dll" };
    }
    const id = proposal ? crypto.randomBytes(12).toString("hex") : "";
    lastPlan = proposal ? { id, at: now(), proposal } : null;
    return { id, proposal, candidates, health: h };
  }

  /**
   * 执行刚生成的方案。
   * @param {string} id
   * @param {{ lang?: string }} [opts]
   */
  async function apply(id, opts = {}) {
    const p = lastPlan;
    if (!p || typeof id !== "string" || id !== p.id || now() - p.at > PLAN_TTL_MS) return { ok: false, reason: "expired" };
    lastPlan = null;
    const prop = p.proposal;
    if (prop.kind === "restart") return { ok: true, restart: true };
    if (prop.kind === "dll") {
      const r = await (deps.repairDll ? deps.repairDll() : { ok: false, reason: "unsupported" });
      if (!r || !r.ok) return { ok: false, reason: (r && r.reason) || "dllFailed" };
      pendingRestart = true;
      cache = null;
      return { ok: true, restart: true };
    }
    const d = dir();
    if (!d) return { ok: false, reason: "noDir" };
    const store = deps.getStore(d);
    const read = store.read();
    // 用户的文件解析不了时不覆盖（避免丢掉其中的规则），交给手动修复
    if (read.status !== "ok" && read.status !== "missing") return { ok: false, reason: "configInvalid" };
    const base = read.status === "ok" ? read.raw : Core.exportObject(Core.defaultForm(), {});
    const next = JSON.parse(JSON.stringify(base));
    const old = next.proxy && typeof next.proxy === "object" && !Array.isArray(next.proxy) ? next.proxy : {};
    const np = { ...old, host: prop.proxy.host, port: prop.proxy.port, type: prop.proxy.type };
    // 换到另一个端点时清掉旧账密（扫描到的候选是在不带账密的情况下验证可用的）
    if (!sameEndpoint(prop.proxy, { host: String(old.host || ""), port: Number(old.port) })) {
      if ("username" in np) np.username = "";
      if ("password" in np) np.password = "";
    }
    next.proxy = np;
    const w = store.write(next);
    if (!w.ok) return { ok: false, reason: w.error || "writeFailed" };
    pendingRestart = true;
    cache = null;
    // 通知宿主刷新（IDE：状态栏与配置面板显示「待重启」）；回调失败不影响修复结果
    try { deps.onWritten?.(); } catch { /* 忽略 */ }
    // 写入后立刻用新配置再验一次（当前进程的 DLL 仍按旧配置工作，所以仍需重启）
    const v = await probe({ ...prop.proxy, ...(sameEndpoint(prop.proxy, { host: String(old.host || ""), port: Number(old.port) }) ? { username: String(old.username || ""), password: String(old.password || "") } : {}) }, { timeoutMs: 6000, t: tFor(opts.lang) });
    return { ok: true, restart: true, proxy: prop.proxy, backupPath: w.backupPath || "", verify: { ok: v.ok, message: v.message, latencyMs: v.latencyMs } };
  }

  /** 重启宿主（IDE / 客户端）；成功后清除待重启标记 */
  async function restart() {
    if (!deps.restart) return { ok: false, reason: "unsupported" };
    const r = await deps.restart();
    if (r && r.ok) pendingRestart = false;
    return r || { ok: false, reason: "restartFailed" };
  }

  return { health, plan, apply, restart };
}

module.exports = { createNetDoctor, CACHE_MS, FRESH_MIN_MS, PLAN_TTL_MS };
