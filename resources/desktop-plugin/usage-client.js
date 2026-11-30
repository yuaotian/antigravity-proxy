// @ts-check
"use strict";

/**
 * 桌面 MCP App 访问 IDE 摘要数据桥的最小客户端（本机回环 HTTP）。
 *
 * 为什么走数据桥（KISS）：摘要设置与价目存在 IDE 的用户设置里，桌面插件进程写不了；按天用量的聚合口径也只在 IDE 侧维护一份。
 * 所以桌面端的用量读取和设置写回都转发给 IDE 的数据桥，由 IDE 校验并落盘，不另存第二份文件，也就不会出现两份设置互相打架。
 * 代价：桌面端的概览 / 价格 / 设置页需要 IDE 正在运行；找不到可用数据桥时返回 available=false，页面显示「暂时读不到」，不填假数据。
 *
 * 安全边界：只连 127.0.0.1；令牌取自当前用户目录下的登记文件，只放在请求头里，不写日志、不回传给页面。
 */

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TIMEOUT_MS = 8000;
const MAX_RESPONSE = 4 * 1024 * 1024;
// 数据桥的请求体上限是 16 KB，这里留一点余量
const MAX_BODY = 12 * 1024;
const TOKEN_RE = /^[0-9a-f]{32,128}$/i;
/** 允许转发的设置键（白名单）；取值与条目数由 IDE 侧再校验一次 */
const SETTING_KEYS = ["enabled", "style", "unit", "titleFields", "usageFields", "clientPlacement", "clientTitleFields", "clientUsageFields", "prices"];

/** @param {string} [home] */
function registryDir(home) {
  return path.join(home || os.homedir(), ".gemini", "antigravity-proxy", "summary-bridge");
}

/** 进程是否仍存活（用于跳过崩溃残留的登记文件） */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return /** @type {any} */ (e).code === "EPERM";
  }
}

/**
 * 读取登记目录里仍存活的数据桥，按登记时间从新到旧排列。
 * @param {string} [home]
 * @returns {{ port: number, token: string, updatedAt: number }[]}
 */
function listBridges(home) {
  const dir = registryDir(home);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!/^bridge-\d+\.json$/.test(name)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      const port = Number(j.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      if (typeof j.token !== "string" || !TOKEN_RE.test(j.token)) continue;
      if (!isPidAlive(Number(j.pid))) continue;
      out.push({ port, token: j.token, updatedAt: Number(j.updatedAt) || 0 });
    } catch { /* 登记文件损坏或正在被替换，跳过 */ }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * 向一个数据桥发请求；任何失败都以 { ok: false, reason } 返回，不抛出。
 * @param {{ port: number, token: string }} bridge
 * @param {"GET" | "POST"} method
 * @param {string} urlPath
 * @param {any} [body]
 * @returns {Promise<{ ok: boolean, status?: number, json?: any, reason?: string }>}
 */
function callBridge(bridge, method, urlPath, body) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (/** @type {any} */ v) => { if (!done) { done = true; resolve(v); } };
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    if (payload && payload.length > MAX_BODY) { finish({ ok: false, reason: "tooLarge" }); return; }
    /** @type {Record<string, string | number>} */
    const headers = { "x-agp-token": bridge.token };
    if (payload) { headers["content-type"] = "application/json"; headers["content-length"] = payload.length; }
    const req = http.request({ host: "127.0.0.1", port: bridge.port, path: urlPath, method, headers, timeout: TIMEOUT_MS }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > MAX_RESPONSE) { finish({ ok: false, reason: "tooLarge" }); req.destroy(); return; }
        chunks.push(c);
      });
      res.on("end", () => {
        try {
          const status = res.statusCode || 0;
          finish({ ok: status >= 200 && status < 300, status, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") });
        } catch { finish({ ok: false, reason: "badJson" }); }
      });
      res.on("error", () => finish({ ok: false, reason: "network" }));
    });
    req.on("timeout", () => { finish({ ok: false, reason: "timeout" }); req.destroy(); });
    req.on("error", () => finish({ ok: false, reason: "network" }));
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * @param {{ home?: string }} [opts] home 仅供单测注入临时目录
 */
function createUsageClient(opts = {}) {
  /** 依次尝试各数据桥：登记文件可能残留已失效的端口，连不上就换下一个；请求本身被拒（4xx 且不是令牌错误）时换桥没有意义 */
  async function firstOk(/** @type {"GET" | "POST"} */ method, /** @type {string} */ urlPath, /** @type {any} */ body) {
    const bridges = listBridges(opts.home);
    if (bridges.length === 0) return { ok: false, reason: "noBridge" };
    /** @type {{ ok: boolean, status?: number, json?: any, reason?: string }} */
    let last = { ok: false, reason: "network" };
    for (const b of bridges) {
      const r = await callBridge(b, method, urlPath, body);
      if (r.ok) return r;
      last = r;
      if (r.status && r.status < 500 && r.status !== 401) break;
    }
    return last;
  }

  return {
    /** 额度或子调用包含当前宿主归属信息，多窗口时绝不尝试首个可用桥。 @param {string} [id] */
    async getHostMeta(id = "") {
      const bridges = listBridges(opts.home);
      const none = (/** @type {string} */ status) => ({ quota: { status, groups: [], sampledAt: null }, subagentCalls: null });
      if (bridges.length !== 1) return none(bridges.length ? "ambiguous" : "unavailable");
      const query = id && /^[0-9a-zA-Z][0-9a-zA-Z_-]{5,80}$/.test(id) ? "?id=" + encodeURIComponent(id) : "";
      const r = await callBridge(bridges[0], "GET", "/v1/host-meta" + query);
      return r.ok && r.json?.hostMeta?.quota ? r.json.hostMeta : none("unavailable");
    },
    /** 读取监控页用量视图；找不到数据桥或读取失败时返回 { available: false } */
    async getUsage() {
      const r = await firstOk("GET", "/v1/usage");
      return r.ok && r.json && r.json.usage && typeof r.json.usage === "object" ? r.json.usage : { available: false };
    },
    /** 写回摘要设置 / 用户价目：先按白名单挑键，再转发给数据桥，由 IDE 校验后写入用户设置 */
    async saveConfig(/** @type {any} */ patch) {
      /** @type {Record<string, any>} */
      const body = {};
      const src = patch && typeof patch === "object" ? patch : {};
      for (const k of SETTING_KEYS) if (src[k] !== undefined) body[k] = src[k];
      // 页面里的字段清单是 [{ id, on }]，数据桥只收字符串数组：转成「已勾选 id 的有序列表」（与设置里保存的形式一致，未勾选项由 IDE 侧补回）
      for (const k of ["titleFields", "usageFields", "clientTitleFields", "clientUsageFields"]) {
        if (Array.isArray(body[k])) body[k] = body[k].map((x) => (typeof x === "string" ? x : x && x.on ? x.id : null)).filter((x) => typeof x === "string");
      }
      const r = await firstOk("POST", "/v1/config", body);
      return r.ok ? { ok: true } : { ok: false, reason: r.reason || `http_${r.status}` };
    },
  };
}

module.exports = { createUsageClient, listBridges, callBridge, SETTING_KEYS };
