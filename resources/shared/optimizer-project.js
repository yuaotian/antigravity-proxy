// @ts-check
"use strict";

/**
 * 提示词优化 · 项目层（单一职责：回答“项目在哪、有哪些源码文件、关键字出现在哪”，不调用模型）。
 *
 * - 项目路径：① 语言服务器按会话 ID 查 GetConversationMetadata（工作区绝对路径）→ ② 页面输入框选中的项目（新对话还没有会话记录时）
 *   → ③ 会话库 workspace_uris → ④ 宿主兜底（IDE 窗口工作区）。每个来源都要求是存在的绝对路径目录。
 * - 文件清单：有 git 时用 `git ls-files -co --exclude-standard`（遵守嵌套 .gitignore、.git/info/exclude、全局排除）；
 *   否则遍历目录并用简化的 .gitignore 规则；两条路线都再过一遍内置排除清单（依赖目录 / 编译产物 / 缓存 / 锁文件 / 二进制）。
 * - 结构树：超出预算时把深层目录折叠成 “dir/ (N files)”。
 * - 关键字检索：大小写与分隔符无关的模糊匹配（userName ≈ user_name ≈ user-name），路径与内容都匹配。
 */

const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { fileURLToPath } = require("url");

// ============================================================
// 内置排除清单（全部按小写比较）
// ============================================================

/** 依赖目录、编译产物、缓存、IDE 与版本库目录 */
const EXCLUDED_DIRS = new Set([
  // 依赖
  "node_modules", "bower_components", "jspm_packages", "vendor", "pods", "carthage", ".pnpm-store", ".yarn", ".venv", "venv",
  "__pypackages__", "site-packages", ".tox", ".nox", ".gradle", ".m2", ".dart_tool", ".pub-cache", "elm-stuff", "deps", ".bundle",
  ".stack-work", "dist-newstyle",
  // 编译产物
  "dist", "build", "out", "target", "bin", "obj", ".next", ".nuxt", ".output", ".svelte-kit", ".angular", ".turbo", ".parcel-cache",
  ".vite", ".cache", "coverage", ".nyc_output", "storybook-static", "cmakefiles", "deriveddata", ".build", "_build", "debug", "release",
  "x64", "x86", "ipch",
  // 缓存 / IDE / 版本库
  "__pycache__", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".git", ".svn", ".hg", ".idea", ".vs", ".vscode", "logs",
]);
const EXCLUDED_DIR_PREFIXES = ["cmake-build-"];
/** 锁文件 */
const EXCLUDED_FILES = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "cargo.lock", "poetry.lock", "pipfile.lock",
  "composer.lock", "gemfile.lock", "go.sum", "packages.lock.json", "flake.lock", "podfile.lock", "pubspec.lock", "mix.lock", "uv.lock",
]);
/** 二进制 / 媒体 / 压缩包 / 字体 / 办公文档等非代码文件扩展名 */
const EXCLUDED_EXTS = new Set([
  ".map", ".lock",
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".icns", ".webp", ".tif", ".tiff", ".psd", ".avif",
  ".mp3", ".mp4", ".wav", ".avi", ".mov", ".mkv", ".flac", ".ogg", ".webm", ".m4a",
  ".ttf", ".otf", ".woff", ".woff2", ".eot",
  ".zip", ".7z", ".rar", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".zst",
  ".exe", ".dll", ".so", ".dylib", ".pdb", ".lib", ".a", ".o", ".obj", ".class", ".jar", ".war", ".pyc", ".pyo", ".wasm", ".bin",
  ".dat", ".db", ".sqlite", ".node", ".pak", ".asar", ".iso", ".dmg", ".msi", ".apk", ".ipa", ".nupkg",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
]);

/** @param {string} name */
function isExcludedDir(name) {
  const n = name.toLowerCase();
  return EXCLUDED_DIRS.has(n) || EXCLUDED_DIR_PREFIXES.some((p) => n.startsWith(p));
}

/** @param {string} name */
function isExcludedFile(name) {
  const n = name.toLowerCase();
  if (EXCLUDED_FILES.has(n) || n.endsWith(".min.js") || n.endsWith(".min.css")) return true;
  return EXCLUDED_EXTS.has(path.extname(n));
}

/** 相对路径（正斜杠）是否落在排除清单里：任一上级目录被排除或文件本身被排除 @param {string} rel */
function isExcludedPath(rel) {
  const parts = rel.split("/").filter(Boolean);
  if (!parts.length) return true;
  for (let i = 0; i < parts.length - 1; i++) if (isExcludedDir(parts[i])) return true;
  return isExcludedFile(parts[parts.length - 1]);
}

// ============================================================
// 项目路径
// ============================================================

/** file:// URI → 本地绝对路径；不是 file URI 时返回空串 @param {string} uri */
function uriToPath(uri) {
  const s = String(uri || "").trim();
  if (!/^file:/i.test(s)) return "";
  try { return fileURLToPath(s); } catch { return ""; }
}

/** @param {string} p */
function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/**
 * 从会话库 conversation_summaries.db 读取会话的 workspace_uris（各产品根依次查找）。
 * @param {string} sessionId
 * @param {string} [home] 用户主目录（测试时指向临时目录，避免读取真实会话库）
 * @returns {string[]}
 */
function lookupWorkspaceUrisFromDb(sessionId, home) {
  /** @type {any} */
  let reader;
  try { reader = require("./session-reader"); } catch { return []; }
  const roots = reader.defaultProductRoots(home);
  // 各根都没有会话库时不加载 node:sqlite
  if (!roots.some((r) => fs.existsSync(path.join(r.dir, "conversation_summaries.db")))) return [];
  const DatabaseSync = reader.getDatabaseSync();
  if (!DatabaseSync) return [];
  for (const root of roots) {
    const file = path.join(root.dir, "conversation_summaries.db");
    if (!fs.existsSync(file)) continue;
    let db = null;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const row = db.prepare("SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ?").get(sessionId);
      const raw = String((row && row.workspace_uris) || "").trim();
      if (!raw) continue;
      try {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) return arr.map(String);
      } catch { /* 非 JSON：按分隔符切分 */ }
      return raw.split(/[\r\n,;]+/).filter(Boolean);
    } catch { /* 库被占用或结构不同：查下一个根 */ } finally {
      try { if (db) db.close(); } catch { /* ignore */ }
    }
  }
  return [];
}

/**
 * 解析对话所属项目的绝对路径。多工作区时取第一个存在的目录。
 * @param {{
 *   sessionId?: string,
 *   hub?: any,
 *   lsCall?: (hub: any, method: string, body: any, opts?: any) => Promise<any>,
 *   pageRoots?: string[],
 *   lookupDbUris?: (sessionId: string) => string[],
 *   fallbackRoots?: string[],
 *   signal?: AbortSignal,
 * }} opts
 * @returns {Promise<{ root: string, source: "ls" | "page" | "db" | "host" } | null>}
 */
async function resolveProjectRoot(opts) {
  const sid = String(opts.sessionId || "");
  const firstDir = (/** @type {string[]} */ list) => list.map((x) => (/^file:/i.test(x) ? uriToPath(x) : x)).find((p) => p && path.isAbsolute(p) && isDir(p)) || "";
  if (sid && opts.hub && opts.lsCall) {
    try {
      const j = await opts.lsCall(opts.hub, "GetConversationMetadata", { conversationId: sid }, { timeoutMs: 8000, signal: opts.signal });
      const m = (j && j.metadata) || {};
      const ws = Array.isArray(m.workspaces) ? m.workspaces.map((w) => String((w && w.workspaceFolderAbsoluteUri) || "")) : [];
      const uris = Array.isArray(m.workspaceUris) ? m.workspaceUris.map(String) : [];
      const root = firstDir([...ws, ...uris]);
      if (root) return { root: path.normalize(root), source: "ls" };
    } catch (e) {
      if (/** @type {any} */ (e).code === "cancelled") throw e;
    }
  }
  // 新对话：宿主给空会话也分配会话 ID，但语言服务器里还没有元数据；此时以输入框上方项目选择器选中的项目为准
  if (opts.pageRoots && opts.pageRoots.length) {
    const root = firstDir(opts.pageRoots.filter((x) => typeof x === "string" && x.length <= 2048).slice(0, 8));
    if (root) return { root: path.normalize(root), source: "page" };
  }
  if (sid && opts.lookupDbUris) {
    const root = firstDir(opts.lookupDbUris(sid));
    if (root) return { root: path.normalize(root), source: "db" };
  }
  const root = firstDir(opts.fallbackRoots || []);
  return root ? { root: path.normalize(root), source: "host" } : null;
}

// ============================================================
// 文件清单：git 优先，回退目录遍历 + 简化 .gitignore
// ============================================================

/** 把一条 gitignore 通配模式转成正则主体（不含锚点） @param {string} glob */
function globToRegexBody(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // “**/” 匹配零或多层目录；结尾的 “**” 匹配其下全部
        if (glob[i + 2] === "/") { out += "(?:.*/)?"; i += 2; } else { out += ".*"; i += 1; }
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end > i) { out += `[${glob.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`; i = end; } else out += "\\[";
    } else if (c === "\\" && i + 1 < glob.length) { out += glob[i + 1].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"); i += 1; }
    else out += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  return out;
}

/**
 * 编译一个 .gitignore 文件的规则（简化版：支持 * ** ? [] ! 开头 / 结尾 /，不支持行尾转义空格）。
 * @param {string} text
 * @returns {{ re: RegExp, negate: boolean, dirOnly: boolean }[]}
 */
function compileGitignore(text) {
  const rules = [];
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    let line = rawLine.replace(/\s+$/, "");
    if (!line || line.startsWith("#")) continue;
    let negate = false;
    if (line.startsWith("!")) { negate = true; line = line.slice(1); }
    else if (line.startsWith("\\!") || line.startsWith("\\#")) line = line.slice(1);
    let dirOnly = false;
    if (line.endsWith("/")) { dirOnly = true; line = line.replace(/\/+$/, ""); }
    if (!line) continue;
    // 含中间斜杠（或以斜杠开头）的模式相对 .gitignore 所在目录锚定，否则匹配任意层级的同名项
    const anchored = line.includes("/");
    line = line.replace(/^\/+/, "");
    const body = globToRegexBody(line);
    rules.push({ re: new RegExp(anchored ? `^${body}$` : `(?:^|/)${body}$`), negate, dirOnly });
  }
  return rules;
}

/**
 * 依次套用从根到当前目录的规则集（后出现的规则优先，与 git 一致）。
 * @param {{ base: string, rules: ReturnType<typeof compileGitignore> }[]} stack
 * @param {string} rel 相对项目根（正斜杠）
 * @param {boolean} dir
 */
function isIgnored(stack, rel, dir) {
  let ignored = false;
  for (const set of stack) {
    if (set.base && !rel.startsWith(`${set.base}/`)) continue;
    const sub = set.base ? rel.slice(set.base.length + 1) : rel;
    for (const r of set.rules) {
      if (r.dirOnly && !dir) continue;
      if (r.re.test(sub)) ignored = !r.negate;
    }
  }
  return ignored;
}

/**
 * 无 git 时的目录遍历：跳过符号链接、被 .gitignore 或内置清单排除的目录（被排除目录下的文件不能再被 ! 规则找回，与 git 一致）。
 * @param {string} root @param {{ maxFiles?: number, maxDepth?: number }} [opts]
 */
function walkFiles(root, opts = {}) {
  const maxFiles = opts.maxFiles || 5000;
  const maxDepth = opts.maxDepth || 20;
  /** @type {string[]} */
  const files = [];
  let truncated = false;
  /** @param {string} rel @param {{ base: string, rules: any[] }[]} stack @param {number} depth */
  const visit = (rel, stack, depth) => {
    if (truncated || depth > maxDepth) return;
    const abs = rel ? path.join(root, ...rel.split("/")) : root;
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    let next = stack;
    const gi = entries.find((e) => e.isFile() && e.name === ".gitignore");
    if (gi) {
      try { next = [...stack, { base: rel, rules: compileGitignore(fs.readFileSync(path.join(abs, ".gitignore"), "utf8")) }]; } catch { /* 读不了就忽略 */ }
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (isExcludedDir(e.name) || isIgnored(next, childRel, true)) continue;
        visit(childRel, next, depth + 1);
      } else if (e.isFile()) {
        if (isExcludedFile(e.name) || isIgnored(next, childRel, false)) continue;
        if (files.length >= maxFiles) { truncated = true; return; }
        files.push(childRel);
      }
      if (truncated) return;
    }
  };
  visit("", [], 0);
  return { files, truncated };
}

/** @param {string} root @param {number} timeoutMs @returns {Promise<string[] | null>} */
function gitListFiles(root, timeoutMs) {
  return new Promise((resolve) => {
    execFile("git", ["-C", root, "-c", "core.quotepath=off", "ls-files", "-co", "--exclude-standard", "-z"],
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: "buffer" }, (err, stdout) => {
        if (err || !stdout) return resolve(null);
        resolve(stdout.toString("utf8").split("\0").filter(Boolean));
      });
  });
}

/**
 * 采集项目源码文件清单（相对路径，正斜杠，已排序）。
 * @param {string} root
 * @param {{ maxFiles?: number, timeoutMs?: number, useGit?: boolean }} [opts]
 * @returns {Promise<{ files: string[], source: "git" | "walk", truncated: boolean, total: number }>}
 */
async function listProjectFiles(root, opts = {}) {
  const maxFiles = opts.maxFiles || 5000;
  const git = opts.useGit === false ? null : await gitListFiles(root, opts.timeoutMs || 5000);
  if (git) {
    const all = git.map((f) => f.replace(/\\/g, "/")).filter((f) => !isExcludedPath(f)).sort();
    return { files: all.slice(0, maxFiles), source: "git", truncated: all.length > maxFiles, total: all.length };
  }
  const w = walkFiles(root, { maxFiles });
  return { files: w.files.sort(), source: "walk", truncated: w.truncated, total: w.files.length };
}

// ============================================================
// 结构树渲染
// ============================================================

/**
 * 把文件清单渲染成缩进目录树；超过字符预算时从最深层开始把目录折叠成 “name/ (N files)”。
 * @param {string[]} files
 * @param {{ maxChars?: number, maxPerDir?: number }} [opts]
 */
function renderTree(files, opts = {}) {
  const maxChars = opts.maxChars || 16000;
  const maxPerDir = opts.maxPerDir || 40;
  /** @typedef {{ dirs: Map<string, any>, files: string[], count: number }} Node */
  /** @type {Node} */
  const top = { dirs: new Map(), files: [], count: 0 };
  let maxDepth = 0;
  for (const f of files) {
    const parts = f.split("/").filter(Boolean);
    let n = top;
    n.count++;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!n.dirs.has(parts[i])) n.dirs.set(parts[i], { dirs: new Map(), files: [], count: 0 });
      n = n.dirs.get(parts[i]);
      n.count++;
    }
    n.files.push(parts[parts.length - 1]);
    maxDepth = Math.max(maxDepth, parts.length);
  }
  /** @param {number} limit 允许展开的目录层数 */
  const render = (limit) => {
    /** @type {string[]} */
    const lines = [];
    /** @param {Node} n @param {number} depth @param {string} indent */
    const walk = (n, depth, indent) => {
      for (const name of [...n.dirs.keys()].sort((a, b) => a.localeCompare(b))) {
        const child = n.dirs.get(name);
        if (depth + 1 >= limit) lines.push(`${indent}${name}/ (${child.count} files)`);
        else { lines.push(`${indent}${name}/`); walk(child, depth + 1, `${indent}  `); }
      }
      const fs2 = n.files.slice().sort((a, b) => a.localeCompare(b));
      for (const f of fs2.slice(0, maxPerDir)) lines.push(`${indent}${f}`);
      if (fs2.length > maxPerDir) lines.push(`${indent}… (+${fs2.length - maxPerDir} files)`);
    };
    walk(top, 0, "");
    return lines.join("\n");
  };
  let text = render(Infinity);
  for (let limit = maxDepth; text.length > maxChars && limit >= 1; limit--) text = render(limit);
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…`;
  return { text, total: files.length };
}

// ============================================================
// 模糊关键字检索
// ============================================================

/** 归一化：转小写并去掉空白、- _ . / \，用于大小写与分隔符无关的模糊匹配 @param {string} s */
function normalizeKey(s) {
  return String(s || "").toLowerCase().replace(/[\s\-_./\\]+/g, "");
}

/**
 * 文件内容缓存（同一次优化的多轮检索复用，总量受限）。
 * @param {string} root
 * @param {{ maxFileBytes?: number, maxTotalBytes?: number }} [opts]
 */
function createFileCache(root, opts = {}) {
  const maxFileBytes = opts.maxFileBytes || 512 * 1024;
  const maxTotal = opts.maxTotalBytes || 48 * 1024 * 1024;
  /** @type {Map<string, { lines: string[], norm: string[] } | null>} */
  const map = new Map();
  let total = 0;
  return {
    /** @param {string} rel */
    get(rel) {
      if (map.has(rel)) return map.get(rel) || null;
      /** @type {{ lines: string[], norm: string[] } | null} */
      let entry = null;
      try {
        const abs = path.join(root, ...rel.split("/"));
        const st = fs.lstatSync(abs);
        if (st.isFile() && st.size <= maxFileBytes) {
          const buf = fs.readFileSync(abs);
          // 前 8 KB 含 NUL 视为二进制
          if (!buf.subarray(0, 8192).includes(0)) {
            const lines = buf.toString("utf8").split(/\r?\n/);
            entry = { lines, norm: lines.map(normalizeKey) };
            total += st.size;
          }
        }
      } catch { /* 读失败（已删除等）跳过 */ }
      if (total <= maxTotal || !entry) map.set(rel, entry);
      return entry;
    },
  };
}

/**
 * 多关键字模糊检索：路径命中优先，其次内容命中；每个关键字最多 perKeyword 处、同一文件最多 perFile 处，
 * 已在前几轮返回过的位置（seen）不再重复。返回可直接放进提示词的文本（受 maxChars 限制）。
 * @param {string[]} files
 * @param {string[]} keywords
 * @param {{ cache: ReturnType<typeof createFileCache>, seen?: Set<string>, perKeyword?: number, perFile?: number, context?: number, maxChars?: number, budgetMs?: number }} opts
 */
function searchKeywords(files, keywords, opts) {
  const perKeyword = opts.perKeyword || 6;
  const perFile = opts.perFile || 2;
  const context = opts.context ?? 3;
  const maxChars = opts.maxChars || 12000;
  const deadline = Date.now() + (opts.budgetMs || 6000);
  const seen = opts.seen || new Set();
  /** @type {{ keyword: string, file: string, line: number, snippet: string }[]} */
  const hits = [];
  const sections = [];
  let chars = 0;
  let partial = false;
  /** 真正检索完的关键字（被字数预算或时间上限截掉的不算，调用方据此只把它们记为「已用」，没搜的留到下一轮） */
  const searched = [];
  for (const kw of keywords) {
    const key = normalizeKey(kw);
    if (key.length < 2) { searched.push(kw); continue; }
    /** @type {{ file: string, line: number, snippet: string }[]} */
    const found = [];
    /** @type {Map<string, number>} */
    const perFileCount = new Map();
    let cut = false;
    // 命中位置先只记在本关键字里，这一段真正采用后才写入 seen（被预算挡掉的命中下一轮还能再取）
    const take = (/** @type {string} */ file, /** @type {number} */ line, /** @type {string} */ snippet) => {
      const id = `${file}:${line}`;
      if (seen.has(id) || (perFileCount.get(file) || 0) >= perFile) return;
      perFileCount.set(file, (perFileCount.get(file) || 0) + 1);
      found.push({ file, line, snippet });
    };
    // 1) 路径命中（最多占一半名额）
    for (const f of files) {
      if (found.length >= Math.ceil(perKeyword / 2)) break;
      if (normalizeKey(f).includes(key)) take(f, 0, "");
    }
    // 2) 内容命中
    for (const f of files) {
      if (found.length >= perKeyword) break;
      if (Date.now() > deadline) { partial = true; cut = true; break; }
      const c = opts.cache.get(f);
      if (!c) continue;
      for (let i = 0; i < c.norm.length && found.length < perKeyword; i++) {
        if (!c.norm[i].includes(key)) continue;
        const from = Math.max(0, i - context);
        const to = Math.min(c.lines.length - 1, i + context);
        const snippet = c.lines.slice(from, to + 1).map((l, k) => `${String(from + k + 1).padStart(5)}| ${l.length > 240 ? `${l.slice(0, 240)}…` : l}`).join("\n");
        take(f, i + 1, snippet);
        if ((perFileCount.get(f) || 0) >= perFile) break;
      }
    }
    if (!found.length) { if (!cut) searched.push(kw); continue; }
    const parts = [`### ${kw}`];
    for (const h of found) parts.push(h.line ? `- ${h.file}:${h.line}\n\`\`\`\n${h.snippet}\n\`\`\`` : `- ${h.file}（路径命中）`);
    const sec = parts.join("\n");
    if (chars + sec.length > maxChars) { partial = true; break; }
    chars += sec.length;
    sections.push(sec);
    for (const h of found) { seen.add(`${h.file}:${h.line}`); hits.push({ keyword: kw, ...h }); }
    if (!cut) searched.push(kw);
  }
  return { hits, count: hits.length, text: sections.join("\n\n"), partial, searched };
}

module.exports = {
  EXCLUDED_DIRS,
  EXCLUDED_FILES,
  EXCLUDED_EXTS,
  isExcludedDir,
  isExcludedFile,
  isExcludedPath,
  uriToPath,
  lookupWorkspaceUrisFromDb,
  resolveProjectRoot,
  compileGitignore,
  isIgnored,
  walkFiles,
  listProjectFiles,
  renderTree,
  normalizeKey,
  createFileCache,
  searchKeywords,
};
