// @ts-check
"use strict";

/**
 * Antigravity-Proxy 网络流量聚合读取器（零外部依赖，纯 Node）
 *
 * 双数据源设计（严格遵循「实测与缺失分明、绝不伪造字节数」原则）：
 * 1. 优先读取 `version.dll` 输出的原子统计快照 `traffic-stats-*.json`（若存在且未过期），
 *    精确汇总全部 Antigravity 进程的 代理(proxied) / 非代理直连(direct) / 本地回环(local) 上下行字节与连接数；
 * 2. 兼容当前未输出字节快照的旧版 `version.dll`：增量解析 `proxy-YYYYMMDD.log`，
 *    提取真实路由连接数（代理 / 直连 / 阻断）、出口 IP 与活跃目标域名；字节字段保持 null（展示 "—"），
 *    如宿主额外提供了渲染层 CDP Network 实测字节，则在 `rendererBytes` 单独标注展示。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const STATS_FILE_RE = /^traffic-stats-(\d+)\.json$/i;
const LOG_FILE_RE = /^proxy-\d{8}\.log$/i;
const STALE_PID_MS = 30 * 1000;
const MAX_LOG_TAIL_BYTES = 512 * 1024;

function toInt(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

/** 候选日志/统计目录 */
function defaultTrafficDirs(installDirs = []) {
  const dirs = [];
  for (const d of installDirs) {
    if (d) {
      dirs.push(path.join(d, "logs"));
      dirs.push(d);
    }
  }
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  // Antigravity Desktop / IDE 主程序安装目录（version.dll 同级 logs 目录优先级最高）
  for (const rel of [
    path.join("Programs", "Antigravity", "logs"),
    path.join("Programs", "Antigravity IDE", "logs"),
    path.join("Antigravity", "logs"),
  ]) {
    const p = path.join(localAppData, rel);
    if (fs.existsSync(p)) dirs.push(p);
  }
  const agpRoot = path.join(localAppData, "antigravity-proxy");
  try {
    if (fs.existsSync(agpRoot)) {
      const entries = fs.readdirSync(agpRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();
      for (const ver of entries.slice(0, 3)) {
        const sub = path.join(agpRoot, ver, "ide-win-x64", "logs");
        if (fs.existsSync(sub)) dirs.push(sub);
      }
      const ideLogs = path.join(agpRoot, "ide", "logs");
      if (fs.existsSync(ideLogs)) dirs.push(ideLogs);
    }
  } catch {}
  dirs.push(path.join(os.tmpdir(), "antigravity-proxy-logs"));
  return Array.from(new Set(dirs));
}

/** 解析 `traffic-stats-<pid>.json` 快照聚合 */
function readDllTrafficStats(dirs, nowMs = Date.now()) {
  const files = [];
  for (const dir of dirs) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!STATS_FILE_RE.test(name)) continue;
      const fp = path.join(dir, name);
      try {
        const st = fs.statSync(fp);
        if (!st.isFile()) continue;
        if (nowMs - st.mtimeMs > STALE_PID_MS) continue;
        files.push({ fp, mtimeMs: st.mtimeMs });
      } catch {}
    }
  }
  if (!files.length) return null;

  const agg = {
    source: "dll-traffic-stats",
    hasByteStats: true,
    pids: 0,
    proxiedTx: 0,
    proxiedRx: 0,
    directTx: 0,
    directRx: 0,
    localTx: 0,
    localRx: 0,
    proxiedConns: 0,
    directConns: 0,
    blockedConns: 0,
    proxyEndpoint: "",
    exitIp: "",
    sampledAt: 0,
  };

  for (const f of files) {
    try {
      const obj = JSON.parse(fs.readFileSync(f.fp, "utf8"));
      if (!obj || typeof obj !== "object") continue;
      agg.pids += 1;
      agg.proxiedTx += toInt(obj.proxied_tx_bytes ?? obj.proxiedTx) || 0;
      agg.proxiedRx += toInt(obj.proxied_rx_bytes ?? obj.proxiedRx) || 0;
      agg.directTx += toInt(obj.direct_tx_bytes ?? obj.directTx) || 0;
      agg.directRx += toInt(obj.direct_rx_bytes ?? obj.directRx) || 0;
      agg.localTx += toInt(obj.local_tx_bytes ?? obj.localTx) || 0;
      agg.localRx += toInt(obj.local_rx_bytes ?? obj.localRx) || 0;
      agg.proxiedConns += toInt(obj.proxied_conns ?? obj.proxiedConns) || 0;
      agg.directConns += toInt(obj.direct_conns ?? obj.directConns) || 0;
      agg.blockedConns += toInt(obj.blocked_conns ?? obj.blockedConns) || 0;
      if (obj.proxy_endpoint && !agg.proxyEndpoint) agg.proxyEndpoint = String(obj.proxy_endpoint);
      if (obj.exit_ip && !agg.exitIp) agg.exitIp = String(obj.exit_ip);
      agg.sampledAt = Math.max(agg.sampledAt, Math.trunc(f.mtimeMs));
    } catch {}
  }

  return agg.pids > 0 ? agg : null;
}

/** 从最新 `proxy-*.log` 尾部解析连接路由计数、代理端点、出口 IP 与 Top 域名 */
function readProxyLogSummary(dirs) {
  let latest = null;
  for (const dir of dirs) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!LOG_FILE_RE.test(name)) continue;
      const fp = path.join(dir, name);
      try {
        const st = fs.statSync(fp);
        if (!st.isFile()) continue;
        if (!latest || st.mtimeMs > latest.mtimeMs) {
          latest = { fp, size: st.size, mtimeMs: st.mtimeMs };
        }
      } catch {}
    }
  }
  if (!latest) return null;

  let text = "";
  let fd = -1;
  try {
    const start = Math.max(0, latest.size - MAX_LOG_TAIL_BYTES);
    const len = latest.size - start;
    fd = fs.openSync(latest.fp, "r");
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    text = buf.toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd >= 0) try { fs.closeSync(fd); } catch {}
  }

  let proxiedConns = 0;
  let directConns = 0;
  let blockedConns = 0;
  let trafficLogTx = 0;
  let trafficLogRx = 0;
  let sawTrafficLen = false;
  let proxyEndpoint = "";
  let exitIp = "";
  /** @type {Map<string, { route: "proxy" | "direct" | "block", count: number }>} */
  const hostMap = new Map();

  function addHost(host, route) {
    const clean = String(host || "").trim().replace(/^\[|\]$/g, "");
    if (!clean || clean === "127.0.0.1" || clean === "::1" || clean === "localhost") return;
    const prev = hostMap.get(clean);
    if (prev) prev.count += 1;
    else hostMap.set(clean, { route, count: 1 });
  }

  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine) continue;
    // TrafficMonitor [SEND] / [RECV] Len=xxx（若用户开启 trafficLogging）
    const mSend = /\[SEND\]\s+Socket=\d+\s+Len=(\d+)/.exec(rawLine);
    if (mSend) { trafficLogTx += Number(mSend[1]) || 0; sawTrafficLen = true; continue; }
    const mRecv = /\[RECV\]\s+Socket=\d+\s+Len=(\d+)/.exec(rawLine);
    if (mRecv) { trafficLogRx += Number(mRecv[1]) || 0; sawTrafficLen = true; continue; }

    // 出口 IP 探测
    const mIp = /当前代理出口探测完成[:：]\s*(.+)$/.exec(rawLine);
    if (mIp) {
      const ipMatch = /\b((?:\d{1,3}\.){3}\d{1,3})\b/.exec(mIp[1]);
      if (ipMatch) exitIp = ipMatch[1];
    }

    // 代理端点（匹配 "proxy=..."、"代理=127.0.0.1:10808"、"type=socks5, 代理=..."）
    const mTypeAndProxy = /type=(socks5|http)\s*,\s*代理=([a-zA-Z0-9.:_-]+:\d+)/i.exec(rawLine);
    if (mTypeAndProxy) {
      proxyEndpoint = `${mTypeAndProxy[1].toLowerCase()}://${mTypeAndProxy[2]}`;
    } else {
      const mProxyEp = /proxy=([a-zA-Z0-9.:_-]+:\d+)/i.exec(rawLine) || /代理[=:：]\s*((?:socks5|http):\/\/[^\s,]+|[a-zA-Z0-9.:_-]+:\d+)/i.exec(rawLine);
      if (mProxyEp) proxyEndpoint = mProxyEp[1];
    }

    // 代理连接命中（匹配实机 version.dll 的 "代理隧道就绪" 及历史日志文案）
    if (/代理隧道就绪|SOCKS5 握手成功|HTTP CONNECT 握手成功|走代理|->\s*PROXY|代理连接成功/i.test(rawLine)) {
      proxiedConns += 1;
      const mHost = /(?:target|host|域名|目标)[=:\s]+([a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|(?:\d{1,3}\.){3}\d{1,3})/i.exec(rawLine);
      if (mHost) addHost(mHost[1], "proxy");
      continue;
    }

    // 阻断连接
    if (/已阻断|阻断\s*\(|blocked|UDP 阻断|IPv6.*block/i.test(rawLine)) {
      blockedConns += 1;
      const mHost = /(?:target|host|目标)[=:\s]+([a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|(?:\d{1,3}\.){3}\d{1,3})/i.exec(rawLine);
      if (mHost) addHost(mHost[1], "block");
      continue;
    }

    // 直连/旁路连接
    if (/直连|旁路|DIRECT/i.test(rawLine) && !/本地目标全透明旁路/.test(rawLine)) {
      directConns += 1;
      const mHost = /(?:直连|target|host|目标)[=:\s]+([a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|(?:\d{1,3}\.){3}\d{1,3})/i.exec(rawLine);
      if (mHost) addHost(mHost[1], "direct");
    }
  }

  const topHosts = Array.from(hostMap.entries())
    .map(([host, info]) => ({ host, route: info.route, count: info.count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);

  return {
    source: "dll-proxy-log",
    logFile: path.basename(latest.fp),
    hasByteStats: sawTrafficLen,
    proxiedTx: sawTrafficLen ? trafficLogTx : null,
    proxiedRx: sawTrafficLen ? trafficLogRx : null,
    directTx: null,
    directRx: null,
    localTx: null,
    localRx: null,
    proxiedConns,
    directConns,
    blockedConns,
    proxyEndpoint,
    exitIp,
    topHosts,
    sampledAt: Math.trunc(latest.mtimeMs),
  };
}

/**
 * 流量追踪器：支持总计流量、会话增量（按 convId 切换自动记录基线或手动清零）、实时速率 (B/s) 以及渲染层补充流量。
 */
class TrafficTracker {
  /** @param {{ dirs?: string[], installDirs?: string[] }} [opts] */
  constructor(opts = {}) {
    this.dirs = Array.isArray(opts.dirs) && opts.dirs.length ? opts.dirs : defaultTrafficDirs(opts.installDirs);
    this.prevSample = null;
    this.sessionKey = "";
    this.sessionBase = null;
    this.rendererSession = { externalBytes: 0, localBytes: 0, requests: 0 };
    this.rendererTotal = { externalBytes: 0, localBytes: 0, requests: 0 };
  }

  /** 记录来自 CDP Network.loadingFinished 的渲染层实测字节（单列展示，不与 DLL 内核字节混算） */
  recordRendererTransfer(bytes, isLocal) {
    const b = toInt(bytes) || 0;
    if (b <= 0) return;
    if (isLocal) {
      this.rendererTotal.localBytes += b;
      this.rendererSession.localBytes += b;
    } else {
      this.rendererTotal.externalBytes += b;
      this.rendererSession.externalBytes += b;
    }
    this.rendererTotal.requests += 1;
    this.rendererSession.requests += 1;
  }

  /** 切换会话或手动重置当前会话流量基线 */
  resetSession(sessionKey = this.sessionKey, currentRaw = null) {
    this.sessionKey = String(sessionKey || "");
    this.rendererSession = { externalBytes: 0, localBytes: 0, requests: 0 };
    if (currentRaw && currentRaw.hasByteStats) {
      this.sessionBase = {
        proxiedTx: currentRaw.proxiedTx || 0,
        proxiedRx: currentRaw.proxiedRx || 0,
        directTx: currentRaw.directTx || 0,
        directRx: currentRaw.directRx || 0,
        localTx: currentRaw.localTx || 0,
        localRx: currentRaw.localRx || 0,
      };
    } else {
      this.sessionBase = null;
    }
  }

  /** 读取当前完整网络流量快照（含速率与会话增量） */
  sample(sessionKey = "", nowMs = Date.now()) {
    const dllStats = readDllTrafficStats(this.dirs, nowMs);
    const logStats = readProxyLogSummary(this.dirs);
    const raw = dllStats || logStats;

    const sk = String(sessionKey || "");
    if (sk !== this.sessionKey) {
      this.resetSession(sk, raw);
    } else if (!this.sessionBase && raw && raw.hasByteStats) {
      this.resetSession(sk, raw);
    }

    if (!raw && this.rendererTotal.requests === 0) {
      return {
        available: false,
        source: "none",
        hasByteStats: false,
        proxyEndpoint: "",
        exitIp: "",
        total: null,
        session: null,
        rates: null,
        conns: { proxied: 0, direct: 0, blocked: 0 },
        topHosts: [],
        renderer: { total: { ...this.rendererTotal }, session: { ...this.rendererSession } },
        sampledAt: nowMs,
      };
    }

    const proxiedTx = raw ? raw.proxiedTx : null;
    const proxiedRx = raw ? raw.proxiedRx : null;
    const directTx = raw ? raw.directTx : null;
    const directRx = raw ? raw.directRx : null;
    const localTx = raw ? raw.localTx : null;
    const localRx = raw ? raw.localRx : null;

    const sumPair = (a, b) => (a === null && b === null ? null : (a || 0) + (b || 0));
    const proxiedTotal = sumPair(proxiedTx, proxiedRx);
    const directTotal = sumPair(directTx, directRx);
    const localTotal = sumPair(localTx, localRx);
    const grandTotal = proxiedTotal === null && directTotal === null
      ? null
      : (proxiedTotal || 0) + (directTotal || 0);

    let session = null;
    if (raw && raw.hasByteStats && this.sessionBase) {
      const dPTx = Math.max(0, (proxiedTx || 0) - this.sessionBase.proxiedTx);
      const dPRx = Math.max(0, (proxiedRx || 0) - this.sessionBase.proxiedRx);
      const dDTx = Math.max(0, (directTx || 0) - this.sessionBase.directTx);
      const dDRx = Math.max(0, (directRx || 0) - this.sessionBase.directRx);
      const dLTx = Math.max(0, (localTx || 0) - this.sessionBase.localTx);
      const dLRx = Math.max(0, (localRx || 0) - this.sessionBase.localRx);
      session = {
        proxiedTx: dPTx,
        proxiedRx: dPRx,
        proxiedTotal: dPTx + dPRx,
        directTx: directTx === null ? null : dDTx,
        directRx: directRx === null ? null : dDRx,
        directTotal: directTotal === null ? null : dDTx + dDRx,
        localTotal: localTotal === null ? null : dLTx + dLRx,
        grandTotal: dPTx + dPRx + (directTotal === null ? 0 : dDTx + dDRx),
      };
    }

    let rates = null;
    if (raw && raw.hasByteStats && this.prevSample && nowMs > this.prevSample.ts) {
      const dtSec = (nowMs - this.prevSample.ts) / 1000;
      if (dtSec >= 0.2) {
        const pDelta = Math.max(0, (proxiedTotal || 0) - (this.prevSample.proxiedTotal || 0));
        const dDelta = Math.max(0, (directTotal || 0) - (this.prevSample.directTotal || 0));
        rates = {
          proxiedBps: Math.round(pDelta / dtSec),
          directBps: directTotal === null ? null : Math.round(dDelta / dtSec),
          totalBps: Math.round((pDelta + (directTotal === null ? 0 : dDelta)) / dtSec),
        };
      }
    }
    if (raw && raw.hasByteStats) {
      this.prevSample = { ts: nowMs, proxiedTotal, directTotal };
    }

    const proxiedPct = grandTotal && grandTotal > 0 && proxiedTotal !== null
      ? Math.round((proxiedTotal / grandTotal) * 1000) / 10
      : null;

    return {
      available: true,
      source: raw ? raw.source : "cdp-renderer",
      logFile: logStats?.logFile || "",
      hasByteStats: Boolean(raw && raw.hasByteStats),
      pids: dllStats?.pids || 0,
      proxyEndpoint: dllStats?.proxyEndpoint || logStats?.proxyEndpoint || "",
      exitIp: dllStats?.exitIp || logStats?.exitIp || "",
      total: raw && raw.hasByteStats ? {
        proxiedTx,
        proxiedRx,
        proxiedTotal,
        directTx,
        directRx,
        directTotal,
        localTx,
        localRx,
        localTotal,
        grandTotal,
        proxiedPct,
      } : null,
      session,
      rates,
      conns: {
        proxied: dllStats ? dllStats.proxiedConns : (logStats?.proxiedConns || 0),
        direct: dllStats ? dllStats.directConns : (logStats?.directConns || 0),
        blocked: dllStats ? dllStats.blockedConns : (logStats?.blockedConns || 0),
      },
      topHosts: logStats?.topHosts || [],
      renderer: {
        total: { ...this.rendererTotal },
        session: { ...this.rendererSession },
      },
      sampledAt: raw?.sampledAt || nowMs,
    };
  }
}

module.exports = {
  TrafficTracker,
  defaultTrafficDirs,
  readDllTrafficStats,
  readProxyLogSummary,
};
