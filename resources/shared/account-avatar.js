// @ts-check
"use strict";

/**
 * 账号头像缓存（本机文件，IDE 与桌面客户端共用）：
 * - 来源只认谷歌头像 CDN（https://*.googleusercontent.com）：宿主 GetUserStatus 的 profilePictureUrl，或浏览器登录拿到的 userinfo.picture；
 * - 由插件后台下载一次（取 96px 小图），页面只拿 data: 图片，不直接访问外部域名（IDE Webview 与 MCP App 的 CSP 都不放开外链）；
 * - 文件：<home>/.gemini/antigravity-proxy/avatars/<账号短 ID>.json（{ v, url, type, at, data }），图片 ≤ 64KB，只接受 JPEG/PNG/WebP/GIF 魔数；
 * - 头像地址变化或超过 7 天才重下；失败静默并冷却 30 分钟，界面退回首字母头像。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const MAX_BYTES = 64 * 1024;
const TTL_MS = 7 * 24 * 3600 * 1000;
const RETRY_MS = 30 * 60 * 1000;
const TIMEOUT_MS = 8000;
const ID_RE = /^[a-f0-9]{16}$/;
const DATA_RE = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;

// 头像地址白名单与页面侧共用一份（谷歌头像 CDN 的 https 地址），避免两处规则漂移
const { avatarUrl } = require("./account-core.js");

/** 谷歌头像的尺寸后缀（…=s96-c）：已有后缀时替换，没有时补上；带图片扩展名的旧式地址原样使用 @param {string} url */
function sizedUrl(url, px = 96) {
  const u = new URL(url);
  if (/=[a-z0-9-]+$/i.test(u.pathname)) u.pathname = u.pathname.replace(/=[a-z0-9-]+$/i, `=s${px}-c`);
  else if (!/\.(jpe?g|png|gif|webp)$/i.test(u.pathname)) u.pathname += `=s${px}-c`;
  return u.toString();
}

/** 按文件头识别图片类型（不信任响应头，杜绝 SVG / HTML） @param {Buffer} b */
function sniffType(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length > 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return "";
}

/** 页面侧也可复用的校验：只认 base64 编码的位图 data: 地址 @param {unknown} s */
const isAvatarData = (s) => typeof s === "string" && s.length < MAX_BYTES * 2 && DATA_RE.test(s);

/**
 * @param {{
 *   home?: string, dir?: string, now?: () => number,
 *   request?: (url: string, opts: any) => Promise<{ status: number, body: Buffer, headers?: any }>,
 *   getProxy?: () => any,
 * }} [opts]
 */
function createAvatarStore(opts = {}) {
  const dir = opts.dir || path.join(opts.home || os.homedir(), ".gemini", "antigravity-proxy", "avatars");
  const now = opts.now || Date.now;
  /** @type {Map<string, Promise<boolean>>} */
  const inflight = new Map();
  /** @type {Map<string, number>} 下载失败时间，冷却期内不重试 */
  const failedAt = new Map();
  /** @type {Map<string, string>} 最近一次下载失败的原因码（实机排查用，只有 HTTP 状态 / 错误码，不含地址） */
  const lastError = new Map();
  /** @type {Map<string, { mtime: number, data: string }>} 内存缓存：文件没变就不重读 */
  const memo = new Map();
  const file = (/** @type {string} */ id) => path.join(dir, id + ".json");

  /** @param {string} id */
  function read(id) {
    if (!ID_RE.test(String(id))) return null;
    try {
      const j = JSON.parse(fs.readFileSync(file(id), "utf8"));
      if (!j || j.v !== 1 || typeof j.data !== "string" || !Number.isFinite(j.at)) return null;
      return { url: typeof j.url === "string" ? j.url : "", type: String(j.type || ""), at: j.at, data: j.data };
    } catch { return null; }
  }

  /** 已缓存头像的 data: 地址；没有时为空串 @param {string} id */
  function dataUrl(id) {
    if (!ID_RE.test(String(id))) return "";
    let mtime = 0;
    try { mtime = fs.statSync(file(id)).mtimeMs; } catch { memo.delete(id); return ""; }
    const hit = memo.get(id);
    if (hit && hit.mtime === mtime) return hit.data;
    const r = read(id);
    const data = r ? `data:${r.type};base64,${r.data}` : "";
    const ok = isAvatarData(data) ? data : "";
    memo.set(id, { mtime, data: ok });
    return ok;
  }

  /** 先走配置的代理，失败再直连（与价目同步、公共请求的做法一致） @param {string} url */
  async function fetchImage(url) {
    if (!opts.request) throw new Error("noRequest");
    const proxy = opts.getProxy ? opts.getProxy() : null;
    const once = (/** @type {any} */ p) => /** @type {NonNullable<typeof opts.request>} */ (opts.request)(url, { proxy: p, timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES, headers: { accept: "image/*" } });
    let res;
    try { res = await once(proxy && proxy.port > 0 ? proxy : null); } catch (e) {
      if (!(proxy && proxy.port > 0)) throw e;
      res = await once(null);
    }
    if (res.status !== 200) throw new Error("http" + res.status);
    return Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body || "");
  }

  /**
   * 确保某账号有最新头像（后台调用，不抛错）。返回是否写入了新头像。
   * @param {string} id @param {unknown} rawUrl
   */
  function ensure(id, rawUrl) {
    const url = avatarUrl(rawUrl);
    if (!ID_RE.test(String(id)) || !url) return Promise.resolve(false);
    const cur = read(id);
    if (cur && cur.url === url && now() - cur.at < TTL_MS) return Promise.resolve(false);
    const failed = failedAt.get(id);
    if (failed !== undefined && now() - failed < RETRY_MS) return Promise.resolve(false);
    const running = inflight.get(id);
    if (running) return running;
    const job = (async () => {
      try {
        const body = await fetchImage(sizedUrl(url));
        const type = sniffType(body);
        if (!type || body.length > MAX_BYTES) throw new Error("notImage");
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const tmp = file(id) + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
        try {
          fs.writeFileSync(tmp, JSON.stringify({ v: 1, url, type, at: now(), data: body.toString("base64") }), { mode: 0o600 });
          fs.renameSync(tmp, file(id));
        } finally { try { fs.unlinkSync(tmp); } catch { /* 已改名 */ } }
        failedAt.delete(id);
        lastError.delete(id);
        return true;
      } catch (e) {
        failedAt.set(id, now());
        lastError.set(id, String((e && (/** @type {any} */ (e).code || /** @type {any} */ (e).message)) || "error").slice(0, 40));
        return false;
      } finally { inflight.delete(id); }
    })();
    inflight.set(id, job);
    return job;
  }

  /** 移除账号时一并删除头像 @param {string} id */
  function remove(id) {
    if (!ID_RE.test(String(id))) return;
    memo.delete(id);
    try { fs.unlinkSync(file(id)); } catch { /* 不存在 */ }
  }

  /** 给账号列表挂上 avatar 字段（data: 地址或空串） @template {{ id: string }} T @param {T[]} list */
  const attach = (list) => (Array.isArray(list) ? list : []).map((a) => ({ ...a, avatar: dataUrl(a && a.id) }));

  /** 最近一次下载失败原因（没有失败为空串） @param {string} id */
  const error = (id) => lastError.get(id) || "";

  return { dir, ensure, dataUrl, attach, remove, error };
}

module.exports = { createAvatarStore, avatarUrl, sizedUrl, sniffType, isAvatarData, MAX_BYTES };
