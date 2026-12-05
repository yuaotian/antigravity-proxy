// @ts-check
"use strict";

/**
 * 数据桥 · 提示词优化路由（/v1/optimizer/*）。
 *
 * 由 SummaryBridge 在 Host / Origin / 令牌三项校验通过后委托调用（IDE 桥与桌面桥共用；桌面插件打包时与 summaryBridge.js 同放 shared/）。
 * 约定：
 * - 只有 GET /v1/optimizer/config 可读；其余都是写操作或会触发外部请求，只接受带 Origin 的页面 POST JSON；
 * - 请求体上限 256 KB（输入正文可能较长），其余数据桥接口仍是 16 KB；
 * - 业务失败返回 422 { ok:false, error:{ code, detail } }，code 为稳定标识，由页面翻译；
 * - /v1/optimizer/run 以 NDJSON 逐行推送步骤事件，页面断开即视为取消（中止后续模型调用）；
 * - API Key 与语言服务器令牌只留在宿主进程，返回给页面的配置一律打码。
 */

const MAX_OPT_BODY = 256 * 1024;
/** 同时进行的优化上限：防止页面重复点击把模型请求叠起来 */
const MAX_CONCURRENT_RUNS = 2;
let runningCount = 0;

/**
 * @typedef {{
 *   getConfig: () => any,
 *   saveConfig: (patch: any) => any,
 *   listModels: (o: any) => Promise<any>,
 *   probe: (o: any) => Promise<any>,
 *   test: (o: any) => Promise<any>,
 *   testProxy: (o: any) => Promise<any>,
 *   run: (req: any, emit: (ev: any) => void, signal?: AbortSignal) => Promise<any>,
 *   usageSummary: (q: { sessionId?: string, prices?: any }) => any,
 *   applied?: (runId: string, rep: any) => any,
 *   promo?: (o?: { refresh?: boolean }) => Promise<any>,
 *   promoImage?: (i: number) => Promise<{ image: string }>,
 *   promoOpen?: (o?: { i?: number }) => Promise<any>,
 *   modelInfo?: (o: { model?: string, refresh?: boolean }) => Promise<any>,
 *   linkUsage: (ids: string[], sessionId: string, o?: { hubPort?: number }) => Promise<number>,
 *   historyDays: () => any,
 *   historyPage: (date: string, cursor: number) => any,
 *   historyItem: (ref: string, id: string) => any,
 *   historyOpen: (ref: string) => Promise<any>,
 *   requestLogDays?: () => any,
 *   requestLogList?: (date: string, opts: any) => any[],
 *   requestLogItem?: (date: string, id: string) => any,
 * }} OptimizerService
 * @typedef {{
 *   send: (res: import("http").ServerResponse, req: import("http").IncomingMessage, status: number, body: any) => void,
 *   readJson: (req: import("http").IncomingMessage, max?: number) => Promise<any>,
 *   corsHeaders: (req: import("http").IncomingMessage) => Record<string, string>,
 *   deps: { log: (level: "debug" | "info" | "warn" | "error", text: string) => void, getConfig?: () => any },
 * }} BridgeLike
 */

/** 错误 → 页面可翻译的结构 @param {any} e */
function errorBody(e) {
  const code = typeof (e && e.code) === "string" && /^[a-zA-Z_]{2,40}$/.test(e.code) ? e.code : "internal";
  return { ok: false, error: { code, detail: String((e && e.detail) || "").slice(0, 300) } };
}

/** 页面断开（ServerResponse 在写完前关闭）即中止 @param {import("http").ServerResponse} res */
function abortOnClose(res) {
  const ac = new AbortController();
  res.on("close", () => { if (!res.writableFinished) ac.abort(); });
  return ac;
}

/**
 * @param {BridgeLike} bridge
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {URL} url
 * @param {OptimizerService} service
 */
async function handleOptimizerRoute(bridge, req, res, url, service) {
  const p = url.pathname;
  const origin = String(req.headers.origin || "");
  if (req.method === "GET" && p === "/v1/optimizer/config") return bridge.send(res, req, 200, { ok: true, config: service.getConfig() });
  // 礼物活动内容（只读；宿主校验过的字段，链接只给 https）
  if (req.method === "GET" && p === "/v1/optimizer/promo") {
    if (!service.promo) return bridge.send(res, req, 404, { error: "not found" });
    // ?refresh=1：面板上的手动刷新（跳过 5 分钟缓存）
    try { return bridge.send(res, req, 200, { ok: true, promo: await service.promo({ refresh: url.searchParams.get("refresh") === "1" }) }); } catch (e) { return bridge.send(res, req, 422, errorBody(e)); }
  }
  // 第 i 个礼物的图片：宿主下载并校验后以 data URL 返回（页面不直连图床）
  if (req.method === "GET" && p === "/v1/optimizer/promo/image") {
    if (!service.promoImage) return bridge.send(res, req, 404, { error: "not found" });
    const i = Number(url.searchParams.get("i"));
    if (!Number.isInteger(i) || i < 0 || i > 50) return bridge.send(res, req, 400, { error: "index" });
    try { return bridge.send(res, req, 200, { ok: true, ...(await service.promoImage(i)) }); } catch (e) { return bridge.send(res, req, 422, errorBody(e)); }
  }
  // 用量汇总（只读，供会话概览）：本会话 + 今天；费用沿用会话摘要的价目（用户价目 > 同步价目 > 内置默认）
  if (req.method === "GET" && p === "/v1/optimizer/usage") {
    const id = String(url.searchParams.get("id") || "");
    let prices = null;
    try { prices = bridge.deps.getConfig ? bridge.deps.getConfig().prices || null : null; } catch { prices = null; }
    try {
      return bridge.send(res, req, 200, { ok: true, usage: service.usageSummary({ sessionId: id, prices }) });
    } catch (e) {
      return bridge.send(res, req, 422, errorBody(e));
    }
  }
  // 优化历史（只读）：日期与文件列表 / 某天的一页摘要（单页 ≤ 50 MB）/ 一条完整记录。文件只按 “来源+序号:YYYYMMDD_NN.json” 引用，不接受路径
  if (req.method === "GET" && p.startsWith("/v1/optimizer/history/")) {
    try {
      const q = url.searchParams;
      if (p === "/v1/optimizer/history/days") return bridge.send(res, req, 200, { ok: true, ...service.historyDays() });
      if (p === "/v1/optimizer/history/page") return bridge.send(res, req, 200, { ok: true, ...service.historyPage(String(q.get("date") || ""), Number(q.get("cursor") || 0)) });
      if (p === "/v1/optimizer/history/item") {
        const item = service.historyItem(String(q.get("ref") || ""), String(q.get("id") || ""));
        return item ? bridge.send(res, req, 200, { ok: true, item }) : bridge.send(res, req, 422, errorBody({ code: "notFound" }));
      }
      return bridge.send(res, req, 404, { error: "not found" });
    } catch (e) {
      return bridge.send(res, req, 422, errorBody(e));
    }
  }
  // 请求事件（只读，供「请求事件」页回溯排错）：日期 / id / 关键字 / 条数严格校验，不接受路径
  if (req.method === "GET" && p.startsWith("/v1/request-log/")) return requestLogRoute(bridge, req, res, url, service);
  if (req.method !== "POST" || !origin) return bridge.send(res, req, 403, { error: "origin" });
  if (!String(req.headers["content-type"] || "").startsWith("application/json")) return bridge.send(res, req, 415, { error: "type" });
  /** @type {any} */
  let body;
  try {
    body = await bridge.readJson(req, MAX_OPT_BODY);
  } catch {
    return bridge.send(res, req, 400, { error: "body" });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return bridge.send(res, req, 400, { error: "body" });
  const hubPort = Number.isInteger(body.hubPort) && body.hubPort > 0 && body.hubPort < 65536 ? body.hubPort : 0;
  const composerModelLabel = typeof body.composerModelLabel === "string" ? body.composerModelLabel.slice(0, 120) : "";

  if (p === "/v1/optimizer/run") return runStream(bridge, req, res, service, { ...body, hubPort, composerModelLabel });

  const ac = abortOnClose(res);
  try {
    /** @type {any} */
    let out;
    switch (p) {
      case "/v1/optimizer/config": out = { config: service.saveConfig(body.patch) }; break;
      case "/v1/optimizer/models": out = await service.listModels({ hubPort, source: body.source, signal: ac.signal }); break;
      case "/v1/optimizer/probe": out = await service.probe({ signal: ac.signal }); break;
      case "/v1/optimizer/test": out = await service.test({ hubPort, composerModelLabel, signal: ac.signal }); break;
      case "/v1/optimizer/proxy-test": out = await service.testProxy({ url: typeof body.url === "string" ? body.url.slice(0, 300) : "" }); break;
      // 新对话先优化后发送：页面拿到会话 ID 后把之前的运行归到该会话（只补会话 ID 为空的记录）
      // 在资源管理器里打开历史目录（宿主只打开自己登记的两个目录之一）
      case "/v1/optimizer/history/open": out = await service.historyOpen(typeof body.ref === "string" ? body.ref.slice(0, 80) : ""); break;
      case "/v1/optimizer/link": out = { linked: await service.linkUsage(Array.isArray(body.ids) ? body.ids.filter((x) => typeof x === "string").slice(0, 20) : [], typeof body.sessionId === "string" ? body.sessionId : "", { hubPort }) }; break;
      // 页面回报“写入输入框”的结果，并入该次优化的历史（排查“无法写入输入框”用；旧宿主没有该方法时返回 404）
      case "/v1/optimizer/applied":
        if (!service.applied) return bridge.send(res, req, 404, { error: "not found" });
        out = service.applied(typeof body.runId === "string" ? body.runId : "", body);
        break;
      // 打开礼物活动的领取链接（只打开宿主校验过的当前活动链接，不接受页面传入地址）
      case "/v1/optimizer/promo/open":
        if (!service.promoOpen) return bridge.send(res, req, 404, { error: "not found" });
        out = await service.promoOpen(Number.isInteger(body.i) && body.i >= 0 && body.i <= 50 ? { i: body.i } : {});
        break;
      // 第三方模型在 models.dev 里的能力（思考档位 / 能否关闭 / 上下文），设置面板据此显示思考等级
      case "/v1/optimizer/model-info":
        if (!service.modelInfo) return bridge.send(res, req, 404, { error: "not found" });
        out = { info: await service.modelInfo({ model: typeof body.model === "string" ? body.model.slice(0, 200) : undefined, refresh: body.refresh === true }) };
        break;
      default: return bridge.send(res, req, 404, { error: "not found" });
    }
    return bridge.send(res, req, 200, { ok: true, ...out });
  } catch (e) {
    if (!res.writableEnded) bridge.send(res, req, 422, errorBody(e));
  }
}

/** 请求事件查询参数的格式与上限（与 shared/request-log.js 的字段约定一致） */
const LOG_DATE_RE = /^\d{8}$/;
const LOG_ID_RE = /^[0-9a-f]{16}$/;
const LOG_QUERY_MAX = 200;
const LOG_LIMIT_MAX = 500;

/**
 * 请求事件（只读）：日期 YYYYMMDD、id 16 位 hex、关键字 ≤200 字、limit ≤500。
 * 参数不合法返回 400（沿用 errorBody 的稳定错误码），记录找不到返回 422 notFound；不接受任何路径参数。
 * @param {BridgeLike} bridge
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {URL} url
 * @param {OptimizerService} service
 */
function requestLogRoute(bridge, req, res, url, service) {
  if (!service.requestLogDays) return bridge.send(res, req, 404, { error: "not found" });
  const q = url.searchParams;
  /** @param {string} code */
  const bad = (code) => bridge.send(res, req, 400, errorBody({ code }));
  try {
    if (url.pathname === "/v1/request-log/days") return bridge.send(res, req, 200, { ok: true, days: service.requestLogDays() });
    const date = String(q.get("date") || "");
    if (!LOG_DATE_RE.test(date)) return bad("badDate");
    if (url.pathname === "/v1/request-log/list") {
      const kw = String(q.get("q") || "");
      if (kw.length > LOG_QUERY_MAX) return bad("badQuery");
      const sid = String(q.get("sid") || "");
      if (sid.length > 80) return bad("badSid");
      const kind = String(q.get("kind") || "");
      if (kind && kind !== "optimizer") return bad("badKind");
      /** @type {boolean | null} */
      let ok = null;
      const raw = String(q.get("ok") || "");
      if (raw === "1" || raw === "true") ok = true;
      else if (raw === "0" || raw === "false") ok = false;
      else if (raw) return bad("badOk");
      const limitRaw = String(q.get("limit") || "");
      const limit = limitRaw ? Number(limitRaw) : 200;
      if (!Number.isInteger(limit) || limit < 1 || limit > LOG_LIMIT_MAX) return bad("badLimit");
      const rows = service.requestLogList ? service.requestLogList(date, { q: kw.trim(), sid, kind, ok, limit }) : [];
      return bridge.send(res, req, 200, { ok: true, date, rows: Array.isArray(rows) ? rows : [] });
    }
    if (url.pathname === "/v1/request-log/item") {
      const id = String(q.get("id") || "");
      if (!LOG_ID_RE.test(id)) return bad("badId");
      const item = service.requestLogItem ? service.requestLogItem(date, id) : null;
      return item ? bridge.send(res, req, 200, { ok: true, item }) : bridge.send(res, req, 422, errorBody({ code: "notFound" }));
    }
    return bridge.send(res, req, 404, { error: "not found" });
  } catch (e) {
    return bridge.send(res, req, 422, errorBody(e));
  }
}

/**
 * NDJSON 流式执行一次优化：每个步骤一行，最后一行是 done 或 error。
 * @param {BridgeLike} bridge
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {OptimizerService} service
 * @param {any} body
 */
async function runStream(bridge, req, res, service, body) {
  if (runningCount >= MAX_CONCURRENT_RUNS) return bridge.send(res, req, 429, errorBody({ code: "busy" }));
  runningCount++;
  const ac = abortOnClose(res);
  res.writeHead(200, { ...bridge.corsHeaders(req), "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  // 先推一行，让页面立刻确认连接已建立
  const write = (/** @type {any} */ ev) => { if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(ev)}\n`); };
  write({ type: "accepted" });
  try {
    await service.run({
      mode: body.mode,
      input: typeof body.input === "string" ? body.input : "",
      sessionId: typeof body.sessionId === "string" ? body.sessionId : "",
      hubPort: body.hubPort,
      composerModelLabel: body.composerModelLabel,
      // 新对话时输入框选中项目的 file:// URI（宿主会再校验是否为存在的目录）
      pageRoots: Array.isArray(body.pageRoots) ? body.pageRoots.filter((x) => typeof x === "string" && x.length <= 2048).slice(0, 8) : [],
      // 页面会回报写入结果：宿主等回报到达后再把历史落盘
      applyReport: body.applyReport === true,
    }, write, ac.signal);
  } catch (e) {
    const err = errorBody(e).error;
    if (err.code !== "cancelled") bridge.deps.log("warn", `提示词优化失败：${err.code}${err.detail ? `（${err.detail}）` : ""}`);
    // 失败 / 取消也可能已消耗 Token：带上运行 ID，新对话里页面同样可以把它归到会话
    const runId = e && typeof (/** @type {any} */ (e).runId) === "string" && /^[0-9a-f]{16}$/.test(/** @type {any} */ (e).runId) ? /** @type {any} */ (e).runId : undefined;
    write({ type: "error", ...err, ...(runId ? { runId } : {}) });
  } finally {
    runningCount--;
    if (!res.writableEnded) res.end();
  }
}

module.exports = { handleOptimizerRoute, MAX_OPT_BODY, MAX_CONCURRENT_RUNS };
