// @ts-check
"use strict";

/**
 * 会话摘要位数据桥（扩展宿主侧，本机回环 HTTP）。
 *
 * 链路：version.dll 让 IDE 主进程加载 out/agp-summary/main-hook.js →
 *       该脚本把本插件的 summary-core.js + summary-page.js 注入 Agent 聊天页（http://127.0.0.1:<hub>/…?extensionView=true）→
 *       页面脚本带随机令牌访问本桥读取会话数值、写回摘要设置。
 *
 * 安全边界：
 * - 只监听 127.0.0.1 随机端口；每次启动生成 24 字节随机令牌，只写进当前用户目录下的登记文件；
 * - 校验 Host（防 DNS 重绑定）、Origin（只接受 http(s)://127.0.0.1:<端口>，后者为桌面客户端主界面）与令牌（定长比较）；
 * - 会话类接口只返回数值、模型名与时间戳，不含会话标题、提示词或回复正文；请求体限 16 KB，只接受 JSON。
 * - 例外：提示词优化（/v1/optimizer/*，见 optimizerRoutes.js）由用户点击触发，会接收输入框正文（上限 256 KB），
 *   并连同项目结构与检索到的代码片段发给用户选定的模型；返回给页面的配置一律打码。
 */

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { HostObservations } = require("./hostObservations");
// 桌面插件打包时与本文件同放 shared/，IDE 插件同放 lib/，同目录引用两种布局都成立
const { handleOptimizerRoute } = require("./optimizerRoutes");

// IDE 聊天页是 http://127.0.0.1:<端口>；桌面客户端主界面 2.39 及更早是 https，2.40 起是 http（#221）；都只认回环地址
const ORIGIN_RE = /^https?:\/\/127\.0\.0\.1:\d{2,5}$/;
const SESSION_ID_RE = /^[0-9a-zA-Z][0-9a-zA-Z_-]{5,80}$/;
const MAX_BODY = 16 * 1024;

/** 登记目录：主进程注入脚本从这里发现可用的数据桥 */
function defaultRegistryDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".gemini", "antigravity-proxy", "summary-bridge");
}

/** 进程是否仍存活（用于清理崩溃残留的登记文件） */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return /** @type {any} */ (e).code === "EPERM";
  }
}

class SummaryBridge {
  /**
   * @param {{
   *   host?: 'ide'|'desktop',
   *   desktopOwnerPid?: number,
   *   getActivity?: (id: string) => any,
   *   data: { session: (id: string, prices: any, host?: string) => any, today: (prices: any) => any, periods: (prices: any) => any, speedTurns?: (id: string, host?: string) => any,
   *     progress?: (id: string, host: string, page?: { currentRun: true, beforeIdx?: number, runStartIdx?: number }) => any,
   *     tokenBreakdown?: (id: string, host: string|undefined, opts: { readBodies: boolean }) => any, mcpCalls?: (id: string, host: string) => any },
   *   getConfig: () => any,
   *   updateConfig: (patch: { enabled?: boolean, style?: string, unit?: string, titleFields?: string[], usageFields?: string[], clientPlacement?: string, clientTitleFields?: string[], clientUsageFields?: string[], prices?: Record<string, any> }) => Promise<void>,
   *   getUsage?: () => any,
   *   onAction: (action: { type: string, id?: string, client?: boolean }) => Promise<{ handled: boolean } | void> | { handled: boolean } | void,
   *   scripts: string[],
   *   log: (level: "debug" | "info" | "warn" | "error", text: string) => void,
   *   registryDir?: string,
   *   netDoctor?: { health: (o: { fresh?: boolean, lang?: string }) => Promise<any>, plan: (o: { lang?: string }) => Promise<any>, apply: (id: string, o: { lang?: string }) => Promise<any>, restart: () => Promise<any> },
   *   optimizer?: import("./optimizerRoutes").OptimizerService,
   *   accountVault?: { status: () => Promise<any>, action: (action: string, id: string) => Promise<any> },
   * }} deps
   */
  constructor(deps) {
    this.deps = deps;
    // 归属由创建本桥的插件决定，不采信页面传入的宿主名。
    this.host = deps.host || "ide";
    this.registryDir = deps.registryDir || defaultRegistryDir();
    this.hostObservations = new HostObservations();
    this.token = crypto.randomBytes(24).toString("hex");
    this.port = 0;
    /** @type {http.Server | null} */
    this.server = null;
    this.registryFile = path.join(this.registryDir, `bridge-${process.pid}.json`);
  }

  /** 启动监听并写登记文件；失败只记日志，不影响插件其它功能 */
  async start() {
    if (this.server) return this.port;
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        this.deps.log("warn", `摘要数据桥处理请求失败：${String(e && e.message || e)}`);
        if (!res.headersSent) this.send(res, req, 500, { error: "internal" });
      });
    });
    server.keepAliveTimeout = 5000;
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve(undefined));
    });
    this.server = server;
    const addr = server.address();
    this.port = addr && typeof addr === "object" ? addr.port : 0;
    this.writeRegistry();
    this.deps.log("info", `会话摘要数据桥已启动：127.0.0.1:${this.port}`);
    return this.port;
  }

  /** 写入（或刷新）本进程的登记文件，并顺手清理已退出进程留下的旧文件 */
  writeRegistry() {
    try {
      fs.mkdirSync(this.registryDir, { recursive: true });
      for (const name of fs.readdirSync(this.registryDir)) {
        const m = name.match(/^bridge-(\d+)\.json$/);
        if (m && Number(m[1]) !== process.pid && !isPidAlive(Number(m[1]))) {
          try { fs.unlinkSync(path.join(this.registryDir, name)); } catch { /* 其它进程可能同时清理 */ }
        }
      }
      const body = JSON.stringify({
        v: 1,
        kind: this.host,
        ...(this.host === "desktop" && this.deps.desktopOwnerPid ? { desktopOwnerPid: this.deps.desktopOwnerPid } : {}),
        pid: process.pid,
        port: this.port,
        token: this.token,
        scripts: this.deps.scripts,
        updatedAt: Date.now(),
      });
      const tmp = `${this.registryFile}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, this.registryFile);
    } catch (e) {
      this.deps.log("warn", `会话摘要登记文件写入失败：${String(/** @type {any} */ (e).message || e)}`);
    }
  }

  dispose() {
    // 关闭即失效，重开桥不能带出上一次启动或账号的额度。
    this.hostObservations = new HostObservations();
    try { if (this.server) this.server.close(); } catch { /* ignore */ }
    this.server = null;
    try { fs.unlinkSync(this.registryFile); } catch { /* 已不存在 */ }
  }

  /** 独立读取宿主采样，不触发用量数据库扫描。 @param {'ide'|'desktop'} host @param {string} [sessionId] */
  readHostMeta(host, sessionId = "") {
    const unavailable = { quota: { status: "unavailable", groups: [], sampledAt: null }, subagentCalls: null };
    if (host !== this.host || !this.server || this.deps.getConfig().enabled === false) return unavailable;
    try {
      // 既有发现机制会列出所有 IDE 窗口的桥；多桥时没有当前账户归属证据，不选最近的窗口。
      const active = fs.readdirSync(this.registryDir).filter((name) => {
        const m = /^bridge-(\d+)\.json$/.exec(name);
        if (!m || !isPidAlive(Number(m[1]))) return false;
        // 桌面端只消歧同一主进程拥有的桥；旧登记或其他宿主不会污染当前窗格。
        if (this.host === "desktop" && this.deps.desktopOwnerPid) {
          try { return JSON.parse(fs.readFileSync(path.join(this.registryDir, name), "utf8")).desktopOwnerPid === this.deps.desktopOwnerPid; } catch { return false; }
        }
        return true;
      });
      if (!active.includes(path.basename(this.registryFile))) return unavailable;
      return this.hostObservations.read(host, active.length > 1, sessionId);
    } catch { return unavailable; }
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {number} status
   * @param {any} body
   */
  send(res, req, status, body) {
    const headers = {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...this.corsHeaders(req),
    };
    res.writeHead(status, headers);
    res.end(body === null ? "" : JSON.stringify(body));
  }

  /** 已接受来源的跨域响应头（普通 JSON 响应与优化的 NDJSON 流共用） @param {http.IncomingMessage} req @returns {Record<string, string>} */
  corsHeaders(req) {
    const origin = String(req.headers.origin || "");
    if (!this.acceptsOrigin(origin)) return {};
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type, x-agp-token",
      "access-control-max-age": "600",
      vary: "Origin",
    };
  }

  /** 定长比较令牌，避免按字节提前返回带来的时序差异 */
  tokenOk(value) {
    const a = Buffer.from(String(value || ""));
    const b = Buffer.from(this.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /**
   * 来源只认回环地址。桌面桥同时接受 http / https（客户端 2.40 起主界面改为 http，#221）；IDE 桥只接受 http。
   * 协议已不能区分两个宿主，两边页面互不能写配置靠令牌保证：桌面主界面只拿到 desktop-summary-bridge 的令牌，
   * IDE 聊天页只拿到 summary-bridge 的令牌（见 ClientHookJs.hpp / ConversationSummaryHookJs.hpp）。
   * @param {string} origin
   */
  acceptsOrigin(origin) {
    return ORIGIN_RE.test(origin) && (this.host === "desktop" || origin.startsWith("http:"));
  }

  /** @param {http.IncomingMessage} req @param {number} [max] 请求体上限，默认 16 KB；提示词优化接口传 256 KB */
  readJson(req, max = MAX_BODY) {
    return new Promise((resolve, reject) => {
      let size = 0;
      /** @type {Buffer[]} */
      const chunks = [];
      req.on("data", (c) => {
        size += c.length;
        if (size > max) { reject(new Error("body too large")); req.destroy(); return; }
        chunks.push(c);
      });
      req.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch { reject(new Error("bad json")); }
      });
      req.on("error", reject);
    });
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async handle(req, res) {
    // Host 必须是本桥地址，拒绝 DNS 重绑定
    if (String(req.headers.host || "") !== `127.0.0.1:${this.port}`) return this.send(res, req, 403, { error: "host" });
    const origin = String(req.headers.origin || "");
    if (origin && !this.acceptsOrigin(origin)) return this.send(res, req, 403, { error: "origin" });
    if (req.method === "OPTIONS") return this.send(res, req, 204, null);
    if (!this.tokenOk(req.headers["x-agp-token"])) return this.send(res, req, 401, { error: "token" });

    const url = new URL(req.url || "/", `http://127.0.0.1:${this.port}`);
    // 互检只返回本宿主在线事实，不必读取对方任何设置。
    if (req.method === "GET" && url.pathname === "/v1/status") return this.send(res, req, 200, { host: this.host, active: true });
    // 联网自检（只读）：DLL / 配置 / 端口 / 协议四步；结果由宿主侧缓存，多个页面同时轮询也只探测一次
    if (req.method === "GET" && url.pathname === "/v1/net-health") {
      if (!this.deps.netDoctor) return this.send(res, req, 404, { error: "net" });
      const lang = /^(zh|en|ru)$/.test(String(url.searchParams.get("lang"))) ? String(url.searchParams.get("lang")) : "";
      return this.send(res, req, 200, { health: await this.deps.netDoctor.health({ fresh: url.searchParams.get("fresh") === "1", lang }) });
    }
    // 联网修复（写操作，只接受页面发起）：plan 生成方案（必要时扫描本机代理）；apply 只认宿主刚生成的方案 ID，页面不能指定代理地址；restart 重启本宿主
    if (url.pathname === "/v1/net-repair") {
      if (!this.deps.netDoctor) return this.send(res, req, 404, { error: "net" });
      if (req.method !== "POST" || !origin) return this.send(res, req, 403, { error: "origin" });
      if (!String(req.headers["content-type"] || "").startsWith("application/json")) return this.send(res, req, 415, { error: "type" });
      const body = /** @type {any} */ (await this.readJson(req));
      const action = String(body && body.action || "");
      const lang = /^(zh|en|ru)$/.test(String(body && body.lang)) ? String(body.lang) : "";
      if (action === "plan") return this.send(res, req, 200, { plan: await this.deps.netDoctor.plan({ lang }) });
      if (action === "apply") return this.send(res, req, 200, { result: await this.deps.netDoctor.apply(typeof body.id === "string" ? body.id : "", { lang }) });
      if (action === "restart") return this.send(res, req, 200, { result: await this.deps.netDoctor.restart() });
      return this.send(res, req, 400, { error: "action" });
    }
    // 多账号切换：GET 读状态（不含任何令牌，头像只有 data: 图片）；
    // POST 只接受页面发起的 save / switch / restore / remove，以及浏览器添加账号 login / loginCancel
    if (url.pathname === "/v1/account-vault") {
      if (!this.deps.accountVault) return this.send(res, req, 404, { error: "vault" });
      if (req.method === "GET") return this.send(res, req, 200, { vault: await this.deps.accountVault.status() });
      if (req.method !== "POST" || !origin) return this.send(res, req, 403, { error: "origin" });
      if (!String(req.headers["content-type"] || "").startsWith("application/json")) return this.send(res, req, 415, { error: "type" });
      const body = /** @type {any} */ (await this.readJson(req));
      const action = String(body && body.action || "");
      if (!["save", "switch", "restore", "remove", "login", "loginCancel"].includes(action)) return this.send(res, req, 400, { error: "action" });
      const id = /^[a-f0-9]{16}$/.test(String(body && body.id || "")) ? String(body.id) : "";
      return this.send(res, req, 200, await this.deps.accountVault.action(action, id));
    }
    // 提示词优化与请求事件（只读）：与会话摘要的开关无关（摘要关闭时优化仍可用），未注入优化服务时视为不支持
    if (url.pathname.startsWith("/v1/optimizer/") || url.pathname.startsWith("/v1/request-log/")) {
      if (!this.deps.optimizer) return this.send(res, req, 404, { error: "optimizer" });
      return handleOptimizerRoute(this, req, res, url, this.deps.optimizer);
    }
    const cfg = this.deps.getConfig();
    if (req.method === "GET" && url.pathname === "/v1/activity") {
      const id = url.searchParams.get("id") || "";
      if (url.searchParams.has("hostSource") && url.searchParams.get("hostSource") !== this.host) return this.send(res, req, 400, { error: "scope" });
      if (!SESSION_ID_RE.test(id)) return this.send(res, req, 400, { error: "id" });
      return this.send(res, req, 200, { activity: this.deps.getActivity?.(id) || null });
    }
    // 宿主额度单独按来源存取；沿用外层回环、Origin、令牌和请求体限制，不接受页面自报宿主类型。
    if (url.pathname === "/v1/host-meta") {
      // 浮窗仅能读取本桥宿主的采样；带 Origin 请求已由上层按宿主和令牌校验。
      if (req.method === "GET") {
        const id = url.searchParams.get("id") || "";
        if (id && !SESSION_ID_RE.test(id)) return this.send(res, req, 400, { error: "id" });
        return this.send(res, req, 200, { hostMeta: this.readHostMeta(this.host, id) });
      }
      if (req.method !== "POST" || !origin) return this.send(res, req, 403, { error: "origin" });
      if (cfg.enabled === false || !this.server) return this.send(res, req, 503, { error: "inactive" });
      if (!String(req.headers["content-type"] || "").startsWith("application/json")) return this.send(res, req, 415, { error: "type" });
      const observation = await this.readJson(req);
      const ok = this.hostObservations.observe(this.host, observation);
      return this.send(res, req, ok ? 200 : 400, { ok });
    }
    if (req.method === "GET" && url.pathname === "/v1/config") {
      // 新页面先确认桥支持纯元数据统计；旧桥会忽略查询参数，不能仅凭请求方传参判定。
      return this.send(res, req, 200, this.host === "desktop" ? { config: cfg, activityRailV1: true } : { config: cfg });
    }
    if (req.method === "GET" && url.pathname === "/v1/session") {
      const id = String(url.searchParams.get("id") || "");
      if (!SESSION_ID_RE.test(id)) return this.send(res, req, 400, { error: "id" });
      // IDE 根下的会话库可能早已停更（同 ID 副本在桌面根持续写入），按 ide 根精确读取会读不到本会话，概览被误判为新对话；故 IDE 取各根最新副本，桌面仍精确到 desktop。
      const scope = this.host === "desktop" ? "desktop" : undefined;
      return this.send(res, req, 200, { session: this.deps.data.session(id, cfg.prices, scope), config: cfg });
    }
    // 吐字速度明细（只读；桌面桥与 IDE 桥都提供）：逐轮的速度、首字与生成时长，只在会话概览的速度侧栏打开时请求；范围与 /v1/session 同口径
    if (req.method === "GET" && url.pathname === "/v1/turns") {
      if (typeof this.deps.data?.speedTurns !== "function") return this.send(res, req, 404, { error: "turns" });
      const id = String(url.searchParams.get("id") || "");
      if (!SESSION_ID_RE.test(id)) return this.send(res, req, 400, { error: "id" });
      return this.send(res, req, 200, { turns: this.deps.data.speedTurns(id, this.host === "desktop" ? "desktop" : undefined) });
    }
    // 运行进度（只读，仅桌面桥）：步骤序号 / 状态 / 起止时间，不含计划与正文；IDE 桥没有该接口
    if (req.method === "GET" && url.pathname === "/v1/progress") {
      if (this.host !== "desktop" || typeof this.deps.data?.progress !== "function") return this.send(res, req, 404, { error: "progress" });
      const id = String(url.searchParams.get("id") || "");
      if (!SESSION_ID_RE.test(id)) return this.send(res, req, 400, { error: "id" });
      const q = url.searchParams;
      if (!q.has("currentRun") && !q.has("beforeIdx") && !q.has("runStartIdx")) {
        return this.send(res, req, 200, { progress: this.deps.data.progress(id, "desktop") });
      }
      // 翻页必须携带首屏确认的输入序号；拒绝重复键、隐式数值转换和跨轮游标。
      if (q.get("currentRun") !== "1" || q.getAll("currentRun").length !== 1) return this.send(res, req, 400, { error: "currentRun" });
      /** @type {{ currentRun: true, beforeIdx?: number, runStartIdx?: number }} */
      const page = { currentRun: true };
      if (q.has("beforeIdx") || q.has("runStartIdx")) {
        for (const key of /** @type {const} */ (["beforeIdx", "runStartIdx"])) {
          const values = q.getAll(key);
          if (values.length !== 1 || !/^\d+$/.test(values[0]) || !Number.isSafeInteger(Number(values[0]))) return this.send(res, req, 400, { error: key });
          page[key] = Number(values[0]);
        }
        if (page.beforeIdx <= page.runStartIdx) return this.send(res, req, 400, { error: "beforeIdx" });
      }
      return this.send(res, req, 200, { progress: this.deps.data.progress(id, "desktop", page) });
    }
    // 步骤内 MCP 调用详情（只读，仅桌面桥）：会读取会话库的步骤正文列，必须先由用户开启 clientMcpDetail；IDE 桥没有该接口
    if (req.method === "GET" && url.pathname === "/v1/mcp-calls") {
      if (this.host !== "desktop" || typeof this.deps.data?.mcpCalls !== "function") return this.send(res, req, 404, { error: "mcp-calls" });
      // 开关默认开启；只有用户在设置里显式关闭（false）时才拒绝
      if (cfg.clientMcpDetail === false) return this.send(res, req, 403, { error: "disabled" });
      const id = String(url.searchParams.get("id") || "");
      if (!SESSION_ID_RE.test(id)) return this.send(res, req, 400, { error: "id" });
      return this.send(res, req, 200, { mcpCalls: this.deps.data.mcpCalls(id, "desktop") });
    }
    // 会话 Token 统计（只读；桌面桥与 IDE 桥都提供）：主体只读 gen_metadata、步骤元数据与步骤类型个数；其中「技能读取次数」要查询步骤正文列，受 clientMcpDetail 控制，关闭时该项为未知、其余统计照常返回；IDE 桥没有该开关，恒不读正文列
    if (req.method === "GET" && url.pathname === "/v1/token-breakdown") {
      if (typeof this.deps.data?.tokenBreakdown !== "function") return this.send(res, req, 404, { error: "token-breakdown" });
      const id = String(url.searchParams.get("id") || "");
      if (!SESSION_ID_RE.test(id)) return this.send(res, req, 400, { error: "id" });
      // 桌面桥固定按 desktop 根读取；IDE 桥不传范围（取各根里最新的一份，与 /v1/session 同口径：IDE 会话常落在桌面根）。IDE 没有「MCP 调用详情」开关，所以 IDE 恒不读步骤正文（技能读取次数为未知）
      const desktop = this.host === "desktop";
      const readBodies = desktop && cfg.clientMcpDetail !== false && !url.searchParams.getAll("metadataOnly").includes("1");
      return this.send(res, req, 200, { tokenBreakdown: this.deps.data.tokenBreakdown(id, desktop ? "desktop" : undefined, { readBodies }) });
    }
    if (req.method === "GET" && url.pathname === "/v1/today") {
      return this.send(res, req, 200, { today: this.deps.data.today(cfg.prices) });
    }
    // 区间用量（今天 / 近 3 / 7 / 30 天）：与 /v1/today 并存，旧接口保持不变
    if (req.method === "GET" && url.pathname === "/v1/periods") {
      return this.send(res, req, 200, { periods: this.deps.data.periods(cfg.prices) });
    }
    // 当前宿主的用量视图，不承担跨端配置读取。
    if (req.method === "GET" && url.pathname === "/v1/usage") {
      return this.send(res, req, 200, { usage: this.deps.getUsage ? this.deps.getUsage() : { available: false } });
    }
    if (req.method === "POST" && url.pathname === "/v1/config") {
      if (!String(req.headers["content-type"] || "").startsWith("application/json")) return this.send(res, req, 415, { error: "type" });
      const body = /** @type {any} */ (await this.readJson(req));
      const allowed = this.host === "ide" ? ["titleFields", "usageFields"] : ["clientTitleFields", "clientUsageFields", "clientPlacement", "clientTitlePlacement", "clientUsagePlacement", "clientTitleFloat", "clientUsageFloat", "clientAutoSide", "clientRailPinned", "clientMcpDetail", "priceSync", "clientUiLang"];
      // 混入越界字段时拒绝整次提交，不能部分写入另一组或伪报保存成功。
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => ![...allowed, "enabled", "style", "unit", "prices"].includes(k))) return this.send(res, req, 400, { error: "scope" });
      /** @type {any} */
      const patch = {};
      if (typeof body.style === "string") patch.style = body.style;
      if (typeof body.unit === "string") patch.unit = body.unit;
      if (Array.isArray(body.titleFields)) patch.titleFields = body.titleFields.filter((x) => typeof x === "string").slice(0, 16);
      if (Array.isArray(body.usageFields)) patch.usageFields = body.usageFields.filter((x) => typeof x === "string").slice(0, 16);
      // 桌面客户端的放置位置与字段（取值由 updateConfig 再按注册表校验）
      if (typeof body.clientPlacement === "string") patch.clientPlacement = body.clientPlacement;
      // 会话概览与额度与用量各自的放置位置（取值由桌面设置层再按注册表校验）
      if (typeof body.clientTitlePlacement === "string") patch.clientTitlePlacement = body.clientTitlePlacement;
      if (typeof body.clientUsagePlacement === "string") patch.clientUsagePlacement = body.clientUsagePlacement;
      // 桌面客户端面板语言（auto / zh / en / ru）：持久保存，取值由桌面设置层校验
      if (typeof body.clientUiLang === "string") patch.clientUiLang = body.clientUiLang;
      // 桌面客户端的悬浮与自动展开右侧栏开关（布尔，非布尔值由桌面设置层整笔拒绝）
      for (const k of ["clientTitleFloat", "clientUsageFloat", "clientAutoSide", "clientRailPinned", "clientMcpDetail", "priceSync"]) if (k in body) patch[k] = body[k];
      if (Array.isArray(body.clientTitleFields)) patch.clientTitleFields = body.clientTitleFields.filter((x) => typeof x === "string").slice(0, 16);
      if (Array.isArray(body.clientUsageFields)) patch.clientUsageFields = body.clientUsageFields.filter((x) => typeof x === "string").slice(0, 16);
      // 摘要位总开关与用户价目（桌面监控页的设置 / 价格页写入）；取值与条目数由 updateConfig 再校验（sanitizeUserPrices）
      if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
      if (body.prices && typeof body.prices === "object" && !Array.isArray(body.prices)) patch.prices = body.prices;
      await this.deps.updateConfig(patch);
      return this.send(res, req, 200, { config: this.deps.getConfig() });
    }
    if (req.method === "POST" && url.pathname === "/v1/action") {
      if (this.host !== "ide") return this.send(res, req, 404, { error: "action" });
      if (!String(req.headers["content-type"] || "").startsWith("application/json")) return this.send(res, req, 415, { error: "type" });
      const body = /** @type {any} */ (await this.readJson(req));
      const type = String(body.type || "");
      // openProxy：联网自检浮窗「打开代理设置」（IDE 配置面板）
      if (!["openMonitor", "openPrices", "openSettings", "openProxy"].includes(type)) return this.send(res, req, 400, { error: "action" });
      const id = typeof body.id === "string" && SESSION_ID_RE.test(body.id) ? body.id : undefined;
      // 老客户端也不得借 IDE 打开页面。
      if (body.client === true) return this.send(res, req, 403, { error: "scope" });
      const r = await this.deps.onAction({ type, id });
      // handled=false 表示本窗口没有焦点、未执行（由获得焦点的窗口执行）
      return this.send(res, req, 200, { ok: true, handled: !(r && r.handled === false) });
    }
    return this.send(res, req, 404, { error: "not found" });
  }
}

module.exports = { SummaryBridge, defaultRegistryDir, isPidAlive };
