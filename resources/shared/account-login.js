// @ts-check
"use strict";

/**
 * 浏览器登录新增账号（不碰宿主当前登录）：
 * - 复用宿主同一个 OAuth 桌面应用客户端与相同 scope（客户端 2.38 language_server.exe 与 IDE out/main.js 静态核验），
 *   这样保存下来的刷新令牌切换后能被宿主直接续期；
 * - client secret 不写进仓库：运行时从本机已安装的 IDE main.js（与 client_id 相邻）或客户端 language_server.exe 读取候选，
 *   换令牌时按 invalid_client 逐个排除（发布市场与 GitHub 会扫描并拦截 GOCSPX- 形式的密钥）；
 * - 系统浏览器打开谷歌授权页（prompt=select_account consent，可另选账号），回调到 localhost 随机端口；state + PKCE(S256) 防伪造；
 * - 授权码换令牌 → 读 userinfo（邮箱、名字、头像）→ 组装成宿主 StoredToken 形状交给调用方加密保存。
 * 令牌只在本进程内存里出现，不写日志、不回传页面；状态里只有阶段、脱敏邮箱与原因枚举。
 */

const fs = require("fs");
const http = require("http");
const crypto = require("crypto");
const path = require("path");
// 脱敏规则与账号档案一致（保留前两位与域名）
const { maskEmail } = require("./account-core.js");

const CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
/** 与宿主一致的 scope（aicode 缺失时新版宿主可能把账号登出） */
const SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/aicode",
];
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const NET_TIMEOUT_MS = 15000;
// Google 的 client secret 长度固定：GOCSPX- + 28 = 35 字符。
// 必须定长匹配：language_server.exe（Go 二进制）里相邻字符串字面量首尾直接相连、没有分隔符，
// 贪婪的 {20,48} 会把后面的 "https" / "cloudcode-pa" / "field" 一起吞进来，换令牌时逐个 invalid_client。
const SECRET_RE = /GOCSPX-[A-Za-z0-9_-]{28}/g;

const b64url = (/** @type {Buffer} */ b) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/**
 * 从本机宿主文件里找 client secret 候选（去重，按可信度排序）：
 * IDE main.js 里 secret 紧跟在同一 client_id 之后，最可信；客户端 language_server.exe 里有多个 GOCSPX 串，只能作为候选。
 * @param {{ ideMain?: string[], lsExe?: string[] }} sources
 */
function discoverSecrets(sources) {
  /** @type {string[]} */
  const out = [];
  const add = (/** @type {string} */ s) => { if (s && !out.includes(s)) out.push(s); };
  for (const f of sources.ideMain || []) {
    try {
      const text = fs.readFileSync(f, "latin1");
      const at = text.indexOf(CLIENT_ID);
      if (at >= 0) add((text.slice(at, at + 400).match(SECRET_RE) || [])[0] || "");
    } catch { /* 未安装 IDE */ }
  }
  for (const f of sources.lsExe || []) {
    let fd;
    try {
      // 二进制约 200MB：分块扫描，块间重叠 64 字节避免截断
      fd = fs.openSync(f, "r");
      const buf = Buffer.alloc(8 * 1024 * 1024);
      let pos = 0, tail = "";
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, pos);
        if (n <= 0) break;
        pos += n;
        const chunk = tail + buf.toString("latin1", 0, n);
        for (const m of chunk.matchAll(SECRET_RE)) add(m[0]);
        tail = chunk.slice(-64);
      }
    } catch { /* 未安装客户端 */ } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* 忽略 */ } }
  }
  return out;
}

/** 授权页地址 @param {{ redirect: string, state: string, challenge: string }} o */
function buildAuthUrl(o) {
  const u = new URL(AUTH_URL);
  const q = { client_id: CLIENT_ID, redirect_uri: o.redirect, response_type: "code", scope: SCOPES.join(" "), access_type: "offline",
    prompt: "select_account consent", include_granted_scopes: "true", state: o.state, code_challenge: o.challenge, code_challenge_method: "S256" };
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  return u.toString();
}

/**
 * 组装宿主 StoredToken（结构标签见 2.38 language_server：token 必填，其余 omitempty；不带 writer_id / user_tier，由宿主自己补）。
 * @param {{ access_token: string, refresh_token: string, expires_in?: number }} tok @param {string} email @param {number} nowMs
 */
function storedToken(tok, email, nowMs) {
  const sec = Number.isFinite(Number(tok.expires_in)) ? Number(tok.expires_in) : 3599;
  return { token: { access_token: tok.access_token, token_type: "Bearer", refresh_token: tok.refresh_token, expiry: new Date(nowMs + sec * 1000).toISOString() },
    auth_method: "consumer", id_token_email: email };
}

/** 回调页：只显示结果文字，不含令牌 @param {boolean} ok @param {string} text */
function page(ok, text) {
  const esc = (/** @type {string} */ s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Antigravity Proxy</title>`
    + `<body style="font:15px/1.6 system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;background:#f6f7f9;color:#1f2328">`
    + `<div style="padding:28px 32px;border-radius:14px;background:#fff;box-shadow:0 8px 30px rgba(0,0,0,.08);text-align:center;max-width:420px">`
    + `<div style="font-size:30px">${ok ? "✅" : "⚠️"}</div><p>${esc(text)}</p><p style="color:#667085;font-size:13px">${ok ? "可以关闭此页，回到 Antigravity。You can close this tab." : "请回到 Antigravity 重试。Please retry in Antigravity."}</p></div></body></html>`;
}

/** 响应体按 JSON 解析，失败为 null @param {{ body: Buffer }} r */
const json = (r) => { try { return JSON.parse(Buffer.from(r.body || "").toString("utf8")); } catch { return null; } };

/**
 * 先走配置的代理，失败再直连（与价目同步、头像下载同一做法）。
 * @param {{ request: (url: string, opts: any) => Promise<any>, getProxy?: () => any }} net @param {string} url @param {any} o
 */
async function sendVia(net, url, o) {
  const proxy = net.getProxy ? net.getProxy() : null;
  const once = (/** @type {any} */ p) => net.request(url, { ...o, proxy: p, timeoutMs: NET_TIMEOUT_MS, maxBytes: 256 * 1024 });
  if (!(proxy && proxy.port > 0)) return once(null);
  try { return await once(proxy); } catch { return once(null); }
}

/**
 * 已确认可用的 client secret（本进程内存，换令牌成功后记住，避免每次扫描宿主文件）。
 * 按 secretSources 函数区分：同一个账号服务里的登录与刷新共用，互不相关的调用方（含单测）互不影响。
 * @type {WeakMap<object, string>}
 */
const workingSecrets = new WeakMap();
const NO_SOURCES = {};

/**
 * 令牌端点（授权码换令牌 / 刷新令牌共用）：secret 候选按 invalid_client 逐个排除。
 * 失败时抛出带 reason 的错误：noSecret（一个候选都没扫到）/ secretRejected（扫到了但全被 Google 拒绝）
 * / invalidGrant（刷新令牌失效或授权码过期）/ tokenFailed / network。
 * @param {{ request: (url: string, opts: any) => Promise<any>, getProxy?: () => any, secretSources?: () => { ideMain?: string[], lsExe?: string[] } }} net
 * @param {Record<string, string>} form
 * @param {boolean} [retried] 内部用：缓存失效后是否已经重扫过（保证最多重扫一次）
 */
async function postToken(net, form, retried = false) {
  const key = net.secretSources || NO_SOURCES;
  const known = workingSecrets.get(key) || "";
  const secrets = known ? [known] : discoverSecrets(net.secretSources ? net.secretSources() : {});
  if (!secrets.length) throw Object.assign(new Error("noSecret"), { reason: "noSecret" });
  for (const secret of secrets) {
    const body = new URLSearchParams({ client_id: CLIENT_ID, client_secret: secret, ...form }).toString();
    let r;
    try { r = await sendVia(net, TOKEN_URL, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" } }); }
    catch { throw Object.assign(new Error("network"), { reason: "network" }); }
    const j = json(r);
    if (r.status === 200 && j && j.access_token) { workingSecrets.set(key, secret); return j; }
    // 记住的 secret 失效（宿主升级换了凭据）：清掉缓存
    if (j && j.error === "invalid_client") { if (secret === known) workingSecrets.delete(key); continue; }
    throw Object.assign(new Error("token"), { reason: j && j.error === "invalid_grant" ? "invalidGrant" : "tokenFailed" });
  }
  // 缓存的 secret 被拒绝：缓存已清空，同一调用内重新扫描宿主文件再试一轮（重入时 known 为空且 retried=true，最多重扫一次）
  if (!retried && known && !workingSecrets.get(key)) return postToken(net, form, true);
  // 扫到了候选但全部被 Google 拒绝：和「一个候选都没有」是两种不同的失败，分别上报，
  // 否则界面会把「密钥不被接受」显示成「本机没有安装客户端」，把排查引向重装客户端。
  throw Object.assign(new Error("secretRejected"), { reason: "secretRejected" });
}

/**
 * 用保存的刷新令牌换一个临时访问令牌（只在内存里使用，不落盘、不回传页面）。
 * @param {Parameters<typeof postToken>[0]} net @param {string} refreshToken
 * @returns {Promise<string>}
 */
async function refreshAccessToken(net, refreshToken) {
  const j = await postToken(net, { refresh_token: refreshToken, grant_type: "refresh_token" });
  return String(j.access_token);
}

/**
 * @param {{
 *   request: (url: string, opts: any) => Promise<{ status: number, body: Buffer }>,
 *   getProxy?: () => any,
 *   openUrl?: (url: string) => void,
 *   secretSources?: () => { ideMain?: string[], lsExe?: string[] },
 *   onToken: (r: { stored: any, email: string, name: string, picture: string }) => Promise<{ ok: boolean, id?: string, reason?: string }>,
 *   now?: () => number, timeoutMs?: number,
 * }} opts
 */
function createAccountLogin(opts) {
  const now = opts.now || Date.now;
  /** @type {{ phase: "idle"|"waiting"|"exchanging"|"done"|"failed"|"cancelled", at: number, email: string, id: string, reason: string }} */
  let st = { phase: "idle", at: 0, email: "", id: "", reason: "" };
  /** @type {{ servers: http.Server[], timer: any, url: string } | null} */
  let run = null;

  const set = (/** @type {Partial<typeof st>} */ p) => { st = { ...st, ...p, at: now() }; };
  function stop() {
    if (!run) return;
    clearTimeout(run.timer);
    for (const s of run.servers) { try { s.close(); } catch { /* 已关闭 */ } }
    run = null;
  }

  const send = (/** @type {string} */ url, /** @type {any} */ o) => sendVia(opts, url, o);

  /** 授权码换令牌（PKCE） @param {string} code @param {string} redirect @param {string} verifier */
  const exchange = (code, redirect, verifier) => postToken(opts, { code, redirect_uri: redirect, grant_type: "authorization_code", code_verifier: verifier });

  /** @param {string} code @param {string} redirect @param {string} verifier */
  async function finish(code, redirect, verifier) {
    const tok = await exchange(code, redirect, verifier);
    if (!tok.refresh_token) throw Object.assign(new Error("noRefresh"), { reason: "noRefresh" });
    // 用户在授权页取消勾选了某些权限时，宿主拿到后可能用不了：缺任一必需 scope 就不保存
    const granted = new Set(String(tok.scope || "").split(/\s+/).filter(Boolean));
    if (granted.size && SCOPES.some((s) => s !== "openid" && !granted.has(s))) throw Object.assign(new Error("scope"), { reason: "scopeMissing" });
    const u = json(await send(USERINFO_URL, { headers: { authorization: "Bearer " + tok.access_token, accept: "application/json" } }));
    const email = typeof u?.email === "string" ? u.email.trim().toLowerCase() : "";
    if (!email) throw Object.assign(new Error("noEmail"), { reason: "noEmail" });
    const saved = await opts.onToken({ stored: storedToken(tok, email, now()), email, name: typeof u.name === "string" ? u.name.slice(0, 80) : "", picture: typeof u.picture === "string" ? u.picture : "" });
    if (!saved.ok) throw Object.assign(new Error("save"), { reason: saved.reason || "saveFailed" });
    return { email, id: saved.id || "" };
  }

  /** 监听 localhost：IPv4 必须成功，IPv6 尽力（浏览器可能先解析到 ::1） */
  function listen(/** @type {http.RequestListener} */ handler) {
    return new Promise((resolve, reject) => {
      const v4 = http.createServer(handler);
      v4.once("error", reject);
      v4.listen(0, "127.0.0.1", () => {
        const port = /** @type {any} */ (v4.address()).port;
        const v6 = http.createServer(handler);
        v6.once("error", () => resolve({ port, servers: [v4] }));
        v6.listen(port, "::1", () => resolve({ port, servers: [v4, v6] }));
      });
    });
  }

  return {
    /** 当前登录流程状态（不含令牌） */
    status: () => ({ phase: st.phase, at: st.at, email: st.email, id: st.id, reason: st.reason }),
    /** 开始登录：打开系统浏览器；进行中再次调用只重新打开同一授权页 */
    async start() {
      if (run && (st.phase === "waiting" || st.phase === "exchanging")) {
        if (st.phase === "waiting" && opts.openUrl) opts.openUrl(run.url);
        return { ok: true };
      }
      const state = b64url(crypto.randomBytes(24));
      const verifier = b64url(crypto.randomBytes(32));
      const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
      let handled = false;
      /** @type {{ port: number, servers: http.Server[] }} */
      let bound;
      const redirectOf = (/** @type {number} */ port) => `http://localhost:${port}/oauth-callback`;
      try {
        bound = /** @type {any} */ (await listen((req, res) => {
          const u = new URL(req.url || "/", "http://localhost");
          // 只处理本次 state 的回调；favicon 等其他请求一律 404，重复回调不再处理
          if (req.method !== "GET" || u.pathname !== "/oauth-callback" || u.searchParams.get("state") !== state || handled) {
            res.writeHead(404, { "content-type": "text/plain" }).end("not found");
            return;
          }
          handled = true;
          const reply = (/** @type {boolean} */ ok, /** @type {string} */ text) => {
            res.writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(page(ok, text));
            stop();
          };
          const code = u.searchParams.get("code") || "";
          if (!code) { set({ phase: "failed", reason: u.searchParams.get("error") === "access_denied" ? "denied" : "noCode" }); reply(false, "未完成授权。"); return; }
          set({ phase: "exchanging", reason: "" });
          finish(code, redirectOf(bound.port), verifier).then((r) => {
            set({ phase: "done", email: maskEmail(r.email), id: r.id, reason: "" });
            reply(true, `已添加账号 ${maskEmail(r.email)}。`);
          }, (e) => {
            set({ phase: "failed", reason: String(e && e.reason ? e.reason : "network") });
            reply(false, "添加账号失败：" + String(e && e.reason ? e.reason : "network"));
          });
        }));
      } catch { set({ phase: "failed", reason: "listen" }); return { ok: false, reason: "listen" }; }
      const url = buildAuthUrl({ redirect: redirectOf(bound.port), state, challenge });
      run = { servers: bound.servers, url, timer: setTimeout(() => { if (st.phase === "waiting") set({ phase: "failed", reason: "timeout" }); stop(); }, opts.timeoutMs || LOGIN_TIMEOUT_MS) };
      if (run.timer && typeof run.timer.unref === "function") run.timer.unref();
      set({ phase: "waiting", email: "", id: "", reason: "" });
      try { if (opts.openUrl) opts.openUrl(url); } catch { /* 打不开时用户可在状态里看到超时 */ }
      return { ok: true };
    },
    /** 取消进行中的登录 */
    cancel() {
      if (st.phase === "waiting") set({ phase: "cancelled", reason: "" });
      stop();
      return { ok: true };
    },
    dispose: stop,
  };
}

/**
 * 默认的浏览器打开方式：经 ShellExecute（UseShellExecute=true）交给系统默认浏览器。
 * 不用 `explorer.exe <地址>`：explorer 按自己的规则解析参数（逗号、开关等），参数很长的授权地址在部分 Windows 版本上
 * 会被误解析成别的动作（实测 Windows 11 预览版打开了任务管理器）。地址经标准输入传入，不经任何命令行解析，且只接受 https。
 * @param {string} url
 */
function openInBrowser(url) {
  if (process.platform !== "win32" || !/^https:\/\//i.test(String(url || ""))) return;
  const ps = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = "$u=[Console]::In.ReadToEnd().Trim(); if ($u -match '^https://') { $i=New-Object Diagnostics.ProcessStartInfo; $i.FileName=$u; $i.UseShellExecute=$true; [void][Diagnostics.Process]::Start($i) }";
  const child = require("child_process").execFile(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { windowsHide: true, timeout: 20000 }, () => { /* 打不开时用户可在状态里看到等待超时 */ });
  child.stdin?.on("error", () => { /* 进程提前退出时忽略 */ });
  child.stdin?.end(String(url));
}

module.exports = { createAccountLogin, discoverSecrets, buildAuthUrl, storedToken, openInBrowser, sendVia, postToken, refreshAccessToken, json, CLIENT_ID, SCOPES, TOKEN_URL, USERINFO_URL };
