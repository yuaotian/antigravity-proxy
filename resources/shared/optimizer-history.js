"use strict";

/**
 * 提示词优化的流程历史（「历史优化」页）。
 *
 * 位置：DLL 日志目录（安装目录\logs，写不进时 %TEMP%\antigravity-proxy-logs）下的 prompt-optimizer\，
 *   IDE 与客户端各写各自安装目录；读取时合并两端（找得到对方目录才合并）。
 * 文件：YYYYMMDD_NN.json，内容是标准 JSON 数组（可直接 JSON.parse），每次优化一个元素、每个元素占一行；
 *   追加时原地改写结尾的 “]”，并用 .lock 文件串行化（同一安装目录可能有多个 IDE 窗口同时写）；
 *   单文件达到 50 MB 新开下一个序号；按文件名日期只保留最近 N 天（默认 7）。
 * 读取：按日期列文件；分页时从最新的文件开始，单页累计不超过 50 MB（至少一个文件），不会一次读多个大文件；
 *   列表只返回摘要，并记下每条在文件里的字节位置，打开详情时只读那一行。
 * 记录里有输入原文、检索到的代码片段、完整提示词与模型原始回复（只在本机）；不含 API Key。
 */

const fs = require("fs");
const path = require("path");

const SUBDIR = "prompt-optimizer";
const FILE_RE = /^(\d{8})_(\d{2})\.json$/;
const REF_RE = /^(ide|client)(\d):(\d{8}_\d{2}\.json)$/;
const ID_RE = /^[0-9a-f]{16}$/;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const PAGE_BYTES = 50 * 1024 * 1024;
const LOCK_STALE_MS = 15000;
const LOCK_WAIT_MS = 3000;
const SOURCES = ["ide", "client"];

const pad2 = (/** @type {number} */ n) => String(n).padStart(2, "0");
/** 本地时区日期 YYYYMMDD @param {number} ms */
function dateKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
}
/** 同步等待（锁重试用，不占 CPU） @param {number} ms */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 优化历史目录：DLL 日志目录下的 prompt-optimizer @param {string} logsDir */
function historyDir(logsDir) {
  return path.join(logsDir, SUBDIR);
}

/**
 * 在 JSON 数组文件末尾追加一条（文件不存在则新建）。格式固定为 “[\n{…},\n{…}\n]\n”，每条一行。
 * @param {string} file @param {string} line 单条记录的 JSON（不含换行）
 */
function appendLine(file, line) {
  let fd;
  try {
    fd = fs.openSync(file, "r+");
  } catch (e) {
    if (/** @type {any} */ (e).code !== "ENOENT") throw e;
    fs.writeFileSync(file, `[\n${line}\n]\n`);
    return;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const tailLen = Math.min(size, 256);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    const close = tail.lastIndexOf("]");
    let data;
    let pos;
    if (close < 0) {
      // 结尾损坏（如写入中断）：从末尾补一条并重新闭合，读取端按行容错
      pos = size;
      data = `,\n${line}\n]\n`;
    } else {
      pos = size - tailLen + close;
      let k = close - 1;
      while (k >= 0 && /\s/.test(String.fromCharCode(tail[k]))) k--;
      const emptyArray = k >= 0 && tail[k] === 0x5b; // “[”：空数组不加逗号
      data = `${emptyArray ? "" : ","}\n${line}\n]\n`;
      // 去掉 “]” 前的换行，保持每条一行
      if (!emptyArray) pos = size - tailLen + k + 1;
    }
    const buf = Buffer.from(data, "utf8");
    fs.writeSync(fd, buf, 0, buf.length, pos);
    fs.ftruncateSync(fd, pos + buf.length);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 按行读取历史文件：容错解析（坏行跳过），返回每条的摘要与字节位置。
 * @param {string} file
 * @returns {{ at: string, offset: number, length: number, rec: any }[]}
 */
function scanFile(file) {
  const buf = fs.readFileSync(file);
  /** @type {{ at: string, offset: number, length: number, rec: any }[]} */
  const out = [];
  let start = 0;
  while (start < buf.length) {
    let end = buf.indexOf(10, start);
    if (end < 0) end = buf.length;
    let a = start;
    let b = end;
    while (a < b && (buf[a] === 0x20 || buf[a] === 0x09 || buf[a] === 0x0d)) a++;
    while (b > a && (buf[b - 1] === 0x20 || buf[b - 1] === 0x09 || buf[b - 1] === 0x0d || buf[b - 1] === 0x2c)) b--;
    if (b > a && buf[a] === 0x7b) {
      try {
        const rec = JSON.parse(buf.toString("utf8", a, b));
        if (rec && typeof rec === "object" && ID_RE.test(String(rec.id))) out.push({ at: String(rec.at || ""), offset: a, length: b - a, rec });
      } catch { /* 坏行跳过 */ }
    }
    start = end + 1;
  }
  return out;
}

/** 列表用的摘要（不含提示词、回复、检索片段等大字段） @param {any} r @param {string} ref */
function summarize(r, ref) {
  const u = r.usage && typeof r.usage === "object" ? r.usage : {};
  const num = (/** @type {any} */ v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
  return {
    ref, id: String(r.id), at: String(r.at || ""), source: SOURCES.includes(r.source) ? r.source : "", mode: r.mode === "deep" ? "deep" : "normal",
    provider: r.provider === "custom" ? "custom" : "builtin", model: String(r.model || "").slice(0, 120),
    result: ["ok", "cancelled"].includes(r.result) ? r.result : "error", code: String(r.code || "").slice(0, 40),
    ms: num(r.ms), rounds: num(r.rounds), hits: num(r.hits), sessionId: String(r.sessionId || "").slice(0, 80),
    usage: { calls: num(u.calls), input: num(u.input), output: num(u.output), cache: num(u.cache), estimated: u.estimated === true },
    input: String(r.input || "").slice(0, 200),
  };
}

/**
 * @param {{
 *   source: "ide" | "client",
 *   ownDirs: () => string[],
 *   peerDirs?: () => string[],
 *   keepDays?: () => number,
 *   enabled?: () => boolean,
 *   now?: () => number,
 *   log?: (level: string, text: string) => void,
 *   maxFileBytes?: number,
 *   pageBytes?: number,
 * }} opts 单文件上限与单页上限只供测试缩小（默认都是 50 MB）
 */
function createHistory(opts) {
  const own = opts.source === "client" ? "client" : "ide";
  const peer = own === "ide" ? "client" : "ide";
  const now = opts.now || Date.now;
  const log = opts.log || (() => {});
  const maxFile = opts.maxFileBytes || MAX_FILE_BYTES;
  const pageMax = opts.pageBytes || PAGE_BYTES;
  const keepDays = () => Math.min(30, Math.max(1, Math.round(Number(opts.keepDays ? opts.keepDays() : 7)) || 7));
  /** 文件摘要缓存：大小与修改时间不变就复用 */
  /** @type {Map<string, { key: string, items: any[] }>} */
  const cache = new Map();

  /** 两端的目录（去重：两端都退到同一个临时目录时只算本端） */
  const dirMap = () => {
    /** @type {Record<string, string[]>} */
    const m = { [own]: [], [peer]: [] };
    const seen = new Set();
    const add = (/** @type {string} */ src, /** @type {any} */ list) => {
      for (const d of Array.isArray(list) ? list : []) {
        if (typeof d !== "string" || !d) continue;
        const key = path.resolve(d).toLowerCase();
        if (seen.has(key) || m[src].length >= 10) continue;
        seen.add(key);
        m[src].push(path.resolve(d));
      }
    };
    add(own, opts.ownDirs());
    try { add(peer, opts.peerDirs ? opts.peerDirs() : []); } catch { /* 找不到对端目录：只显示本端 */ }
    return m;
  };

  /** @param {string} ref @returns {string | null} */
  const refPath = (ref) => {
    const m = REF_RE.exec(String(ref || ""));
    if (!m) return null;
    const dir = dirMap()[m[1]][Number(m[2])];
    return dir ? path.join(dir, m[3]) : null;
  };

  /** 删除超出保留天数的文件（按文件名日期；今天算第 1 天） @param {string} dir */
  const prune = (dir) => {
    const oldest = dateKey(now() - (keepDays() - 1) * 86400000);
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      const m = FILE_RE.exec(n);
      if (m && m[1] < oldest) { try { fs.unlinkSync(path.join(dir, n)); } catch { /* 被占用时下次再删 */ } }
    }
  };

  /** 获取目录锁（同步，最多等 3 秒；超过 15 秒没释放的锁视为残留） @param {string} dir */
  const lock = (dir) => {
    const file = path.join(dir, ".lock");
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        fs.closeSync(fs.openSync(file, "wx"));
        return () => { try { fs.unlinkSync(file); } catch { /* ignore */ } };
      } catch (e) {
        if (/** @type {any} */ (e).code !== "EEXIST") throw e;
        try { if (Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(file); continue; } } catch { continue; }
        if (Date.now() > deadline) throw Object.assign(new Error("history locked"), { code: "locked" });
        sleepSync(25);
      }
    }
  };

  return {
    /** 本端写入目录（第一个可写的） */
    writeDir() {
      for (const d of dirMap()[own]) {
        try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); return d; } catch { /* 换下一个 */ }
      }
      return "";
    },
    /**
     * 写一条完整记录（关闭记录时不写）。返回写入的文件名，失败返回空串（只记日志，不影响优化）。
     * @param {any} rec
     */
    record(rec) {
      if (opts.enabled && !opts.enabled()) return "";
      if (!rec || !ID_RE.test(String(rec.id))) return "";
      const dir = this.writeDir();
      if (!dir) { log("warn", "提示词优化历史：没有可写的日志目录"); return ""; }
      const line = JSON.stringify(rec);
      const bytes = Buffer.byteLength(line, "utf8") + 4;
      let release = null;
      try {
        release = lock(dir);
        prune(dir);
        const day = dateKey(now());
        let part = 0;
        let size = 0;
        for (const n of fs.readdirSync(dir)) {
          const m = FILE_RE.exec(n);
          if (!m || m[1] !== day || Number(m[2]) < part) continue;
          part = Number(m[2]);
          size = fs.statSync(path.join(dir, n)).size;
        }
        if (part === 0) part = 1;
        else if (size + bytes > maxFile && size > 0) part += 1;
        if (part > 99) { log("warn", "提示词优化历史：今天的文件已到 99 个，不再写入"); return ""; }
        const name = `${day}_${pad2(part)}.json`;
        appendLine(path.join(dir, name), line);
        return name;
      } catch (e) {
        log("warn", `提示词优化历史写入失败：${String(/** @type {any} */ (e).message || e)}`);
        return "";
      } finally {
        if (release) release();
      }
    },
    /** 有记录的日期（新到旧），每个日期列出两端的文件 */
    days() {
      const m = dirMap();
      /** @type {Map<string, { date: string, bytes: number, files: any[] }>} */
      const byDate = new Map();
      for (const src of [own, peer]) {
        m[src].forEach((dir, k) => {
          let names = [];
          try { names = fs.readdirSync(dir); } catch { return; }
          for (const n of names) {
            const mm = FILE_RE.exec(n);
            if (!mm) continue;
            let size = 0;
            try { size = fs.statSync(path.join(dir, n)).size; } catch { continue; }
            const d = byDate.get(mm[1]) || { date: mm[1], bytes: 0, files: [] };
            d.files.push({ ref: `${src}${k}:${n}`, source: src, part: Number(mm[2]), size });
            d.bytes += size;
            byDate.set(mm[1], d);
          }
        });
      }
      const list = [...byDate.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
      // 同一天的文件：新序号在前，同序号本端在前
      for (const d of list) d.files.sort((a, b) => b.part - a.part || (a.source === own ? -1 : 1));
      return { days: list, own, dirs: { [own]: m[own], [peer]: m[peer] }, writeDir: this.writeDir(), keepDays: keepDays() };
    },
    /**
     * 某天的一页：从第 cursor 个文件开始读，累计不超过 50 MB（至少一个文件），合并后按时间倒序。
     * @param {string} date @param {number} [cursor]
     */
    page(date, cursor = 0) {
      if (!/^\d{8}$/.test(String(date))) return { items: [], files: [], next: null, total: 0 };
      const day = this.days().days.find((d) => d.date === date);
      if (!day) return { items: [], files: [], next: null, total: 0 };
      const start = Math.max(0, Math.min(day.files.length, Math.floor(Number(cursor) || 0)));
      const taken = [];
      let bytes = 0;
      for (let i = start; i < day.files.length; i++) {
        if (taken.length && bytes + day.files[i].size > pageMax) break;
        taken.push(day.files[i]);
        bytes += day.files[i].size;
      }
      const items = [];
      for (const f of taken) {
        const file = refPath(f.ref);
        if (!file) continue;
        let st;
        try { st = fs.statSync(file); } catch { continue; }
        const key = `${st.size}:${st.mtimeMs}`;
        let c = cache.get(f.ref);
        if (!c || c.key !== key) {
          try {
            c = { key, items: scanFile(file).map((x) => ({ ...summarize(x.rec, f.ref), offset: x.offset, length: x.length })) };
          } catch { continue; }
          cache.set(f.ref, c);
          // 只缓存最近 6 个文件的摘要
          while (cache.size > 6) cache.delete(cache.keys().next().value);
        }
        items.push(...c.items);
      }
      items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
      const next = start + taken.length < day.files.length ? start + taken.length : null;
      return { items: items.map(({ offset, length, ...x }) => x), files: taken, next, total: day.files.length };
    },
    /**
     * 取一条完整记录：先用摘要缓存里的字节位置只读那一行，缓存失效再整文件扫描。
     * @param {string} ref @param {string} id
     */
    item(ref, id) {
      const file = refPath(ref);
      if (!file || !ID_RE.test(String(id))) return null;
      const c = cache.get(ref);
      const hit = c && c.items.find((x) => x.id === id);
      if (hit) {
        try {
          const st = fs.statSync(file);
          if (c && c.key === `${st.size}:${st.mtimeMs}`) {
            const fd = fs.openSync(file, "r");
            try {
              const buf = Buffer.alloc(hit.length);
              fs.readSync(fd, buf, 0, hit.length, hit.offset);
              const rec = JSON.parse(buf.toString("utf8"));
              if (rec && rec.id === id) return rec;
            } finally { fs.closeSync(fd); }
          }
        } catch { /* 退回整文件扫描 */ }
      }
      try {
        const found = scanFile(file).find((x) => x.rec.id === id);
        return found ? found.rec : null;
      } catch { return null; }
    },
    /** @param {string} [ref] 指定文件所在目录；不传为本端写入目录 */
    dirOf(ref) {
      if (ref) { const f = refPath(ref); return f ? path.dirname(f) : ""; }
      return this.writeDir();
    },
  };
}

module.exports = { SUBDIR, MAX_FILE_BYTES, PAGE_BYTES, FILE_RE, historyDir, dateKey, appendLine, scanFile, summarize, createHistory };
