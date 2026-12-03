// @ts-check
"use strict";

/** 桌面 MCP 插件安装：官方 CLI 优先；目录回退仅补缺，不覆盖、不清理用户文件、不启用插件。 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const PLUGIN_NAME = "antigravity-proxy-monitor";
const ESSENTIAL = ["plugin.json", "mcp_config.json", "server.js", "ui-builder.js", "desktop-bridge.js", "assets/logo.svg", "shared/monitor-core.js", "media/monitor.js"];
/** @typedef {{root:string, files:Map<string,string>, version:string}} Inventory */
/** @typedef {{home?:string, env?:NodeJS.ProcessEnv, agyPath?:string, runAgy?:typeof defaultRunAgy, srcDir?:string, platform?:string}} Options */
/** @typedef {{installed:boolean, via:"dir"|"agy"|"", status:"installed"|"missing"|"partial"|"disabled"|"unconfirmed"|"conflict"|"noSource"|"listUnknownMissing"|"listUnknownPartial", error?:string, enabled?:boolean|null, version?:string, versionMismatch?:{installed:string, packaged:string, outdated:boolean}}} State */
/** @typedef {"already"|"agy"|"copy"} Method */
/** @typedef {{ok:true,method:Method,copied:string[]}|{ok:false,reason:string,error?:string,copied?:string[]}} InstallResult */
const pluginsDir = (home = os.homedir()) => path.join(home, ".gemini", "config", "plugins");
const stageDir = (home = os.homedir()) => path.join(home, ".gemini", "antigravity-proxy", "desktop-plugin-src");
const destDir = (home) => path.join(pluginsDir(home), PLUGIN_NAME);
const digest = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const conflict = (file) => Object.assign(new Error(file), { code: "CONFLICT" });
/** 冲突修复备份保留份数（JS 与 doctor 两种命名各自计数） */
const KEEP_BACKUPS = 3;
/** 暂存目录里其它 key 的最短保留时间：另一个窗口 / 版本可能正在用它做 validate + install */
const STAGE_IDLE_MS = 3600000;

/**
 * 清理本工具自己生成的子目录：只处理名称匹配 re 的条目（其它一律不碰），按名称排序后保留最后 keep 份，
 * skip 指定的名称与 minAgeMs 内改动过的条目不删；任何失败都静默跳过，下次再清。
 * @param {string} root @param {RegExp} re @param {{keep?:number, skip?:string, minAgeMs?:number}} [o]
 */
function pruneDirs(root, re, o = {}) {
  let names;
  try { names = fs.readdirSync(root).filter((n) => re.test(n) && n !== o.skip).sort(); } catch { return; }
  const now = Date.now();
  for (const n of names.slice(0, Math.max(0, names.length - (o.keep || 0)))) {
    const p = path.join(root, n);
    try {
      if (o.minAgeMs && now - fs.statSync(p).mtimeMs < o.minAgeMs) continue;
      fs.rmSync(p, { recursive: true, force: true });
    } catch { /* 被占用：下次再清 */ }
  }
}
/** 点分版本号比较：a 是否严格早于 b（只比数字段，缺段按 0）。 */
const isOlder = (a, b) => {
  const seg = (v) => String(v).split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
  const [x, y] = [seg(a), seg(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d !== 0) return d < 0;
  }
  return false;
};

/** @param {{ env?: NodeJS.ProcessEnv, home?: string }} [opts] */
function findAgy(opts = {}) {
  const local = (opts.env || process.env).LOCALAPPDATA || path.join(opts.home || os.homedir(), "AppData", "Local");
  return [path.join(local, "agy", "bin", "agy.exe"), path.join(local, "Programs", "Antigravity CLI", "agy.exe")]
    .find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || "";
}

// 每一层都用 lstat：不得把目录联接、符号链接或同名非普通文件当作安装位置。
function checked(target, directory, mkdir = false) {
  const absolute = path.resolve(target);
  const root = path.parse(absolute).root;
  let current = root;
  const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    const wantDir = i < parts.length - 1 || directory;
    let st;
    try { st = fs.lstatSync(current); } catch (e) {
      if (e.code !== "ENOENT") throw e;
      if (!mkdir || !wantDir) return false;
      try { fs.mkdirSync(current); } catch (err) { if (err.code !== "EEXIST") throw err; }
      st = fs.lstatSync(current);
    }
    if (st.isSymbolicLink() || !(wantDir ? st.isDirectory() : st.isFile())) throw conflict(current);
  }
  return true;
}

function manifest(root) {
  const file = path.join(root, "plugin.json");
  let data;
  try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw conflict(file); }
  if (data?.name !== PLUGIN_NAME || typeof data.version !== "string" || !data.version.trim()) throw conflict(file);
  return data;
}

function checkMcpEntry(file) {
  let entry;
  // 服务键：新版为 agp（缩短后工具全名才不超过宿主的 64 字符上限）；旧版已部署的副本仍是 antigravity_proxy_monitor，两者都认作本插件，便于平滑升级
  try { const servers = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers; entry = servers.agp || servers.antigravity_proxy_monitor; } catch { throw conflict(file); }
  if (entry?.command !== "node" || !Array.isArray(entry.args) || !entry.args.includes("${PLUGIN_ROOT}/server.js")) throw conflict(file);
}

/**
 * 唯一允许的原生 DLL：补丁守护（patch-guard.js）在客户端更新清掉补丁后用它恢复客户端目录的 version.dll。
 * 它只被复制、从不在插件进程里加载；其它任何位置或名字的 DLL 仍一律拒绝（区分大小写）。
 */
const ALLOWED_DLL = "payload/version.dll";

/** VSIX 源包按全部文件生成校验清单；遇到链接或原生 DLL（ALLOWED_DLL 除外）直接停止，不复制到桌面插件目录。 @param {string} root @returns {Inventory} */
function inventory(root) {
  if (!root || !checked(root, true)) throw new Error(root || "payload/desktop-plugin");
  const files = new Map();
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, e.name);
      const rel = path.relative(root, file).split(path.sep).join("/");
      if (e.isSymbolicLink() || (!e.isDirectory() && !e.isFile()) || (/\.dll$/i.test(e.name) && rel !== ALLOWED_DLL)) throw conflict(file);
      if (e.isDirectory()) walk(file);
      else files.set(rel, digest(file));
    }
  }
  walk(root);
  for (const rel of ESSENTIAL) {
    const p = path.join(root, rel);
    if (!files.has(rel) || !fs.statSync(p).size) throw conflict(p);
  }
  checkMcpEntry(path.join(root, "mcp_config.json"));
  return { root, files, version: manifest(root).version };
}

/** 全量预检先于任何写入；同版本按内容核对。其他已装版本保留，不把两个版本拼成一个包。 @param {string} root @param {Inventory} [src] */
function inspect(root, src) {
  if (!checked(root, true)) return "missing";
  const hasManifest = checked(path.join(root, "plugin.json"), false);
  const version = hasManifest ? manifest(root).version : "";
  // 版本不一致仍按冲突处理；同时带上两个版本号与新旧方向，让上层区分「仅版本落后、可升级」与「版本更新或内容被改动」
  if (src && version && src.version !== version) throw Object.assign(conflict(path.join(root, "plugin.json")), { versionMismatch: { installed: version, packaged: src.version, outdated: isOlder(version, src.version) } });
  const required = src ? src.files.keys() : ESSENTIAL;
  let complete = true;
  for (const rel of required) {
    const p = path.join(root, rel);
    if (!checked(p, false)) { complete = false; continue; }
    if (src ? digest(p) !== src.files.get(rel) : !fs.statSync(p).size) throw conflict(p);
  }
  const mcpFile = path.join(root, "mcp_config.json");
  if (!src && checked(mcpFile, false)) checkMcpEntry(mcpFile);
  return complete ? "complete" : "partial";
}

/** 发布用排他硬链接而非 rename 覆盖目标；并发胜者必须内容相同。manifest 最后出现。 @param {string} root @param {Inventory} src @param {string[]} copied */
function fillMissing(root, src, copied) {
  inspect(root, src);
  const entries = [...src.files.keys()].filter((rel) => rel !== "plugin.json").concat("plugin.json");
  for (const rel of entries) {
    const to = path.join(root, rel);
    checked(path.dirname(to), true, true);
    if (!checked(to, false)) {
      const tmp = path.join(path.dirname(to), ".agp-" + crypto.randomBytes(12).toString("hex") + ".tmp");
      fs.copyFileSync(path.join(src.root, rel), tmp, fs.constants.COPYFILE_EXCL);
      try {
        if (digest(tmp) !== src.files.get(rel)) throw conflict(tmp);
        checked(path.dirname(to), true);
        try { fs.linkSync(tmp, to); copied.push(rel); } catch (e) { if (e.code !== "EEXIST") throw e; }
      } finally { fs.unlinkSync(tmp); }
    }
    if (!checked(to, false) || digest(to) !== src.files.get(rel)) throw conflict(to);
  }
  if (inspect(root, src) !== "complete") throw conflict(root);
}

/** @param {string} agy @param {string[]} args @returns {Promise<{ok:boolean, output:string, stdout?:string}>} */
function defaultRunAgy(agy, args) {
  return new Promise((resolve) => {
    execFile(agy, args, { timeout: 60000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout, output: [stdout, stderr].filter(Boolean).join("\n") || (err ? err.message : "") });
    });
  });
}

/** 只认列表成员自身的精确 name；未知格式/状态返回 unknown，不把 CLI 提示当作安装记录。 */
function listed(r) {
  if (!r.ok) return "unknown";
  let data;
  try { data = JSON.parse(r.stdout ?? r.output); } catch { return "unknown"; }
  const rows = Array.isArray(data) ? data : data?.plugins;
  if (!Array.isArray(rows)) return "unknown";
  const matches = rows.filter((x) => x?.name === PLUGIN_NAME);
  if (!matches.length) return rows.some((x) => typeof x?.name !== "string") ? "unknown" : "absent";
  if (matches.length !== 1) return "recordUnknown";
  const row = matches[0];
  const status = String(row.status ?? row.state ?? "").toLowerCase();
  if (row.enabled === false || row.isEnabled === false || row.disabled === true || status === "disabled") return "disabled";
  if (!["", "enabled", "active", "installed"].includes(status) || [row.enabled, row.isEnabled, row.disabled].some((x) => x !== undefined && typeof x !== "boolean")) return "recordUnknown";
  return row.enabled === true || row.isEnabled === true || status === "enabled" || status === "active" ? "enabled" : "present";
}

/** @param {Options} opts @param {Inventory} [src] @returns {Promise<State>} */
async function detect(opts, src) {
  const home = opts.home || os.homedir();
  let disk;
  try {
    // 缺目录时先返回磁盘事实，无需为每次界面状态检测读取整个 VSIX 载荷。
    const dest = destDir(home);
    let want = src;
    // 目标目录已存在却读不到安装包源目录（payload/desktop-plugin 缺失）：单独成 noSource 状态，不再笼统归为「未确认」
    if (!want && opts.srcDir && checked(dest, true)) {
      try { want = inventory(opts.srcDir); } catch (err) {
        if (/** @type {any} */ (err).code === "CONFLICT") throw err;
        return { installed: false, via: "", status: fs.existsSync(opts.srcDir) ? "unconfirmed" : "noSource", error: /** @type {Error} */ (err).message };
      }
    }
    disk = checked(dest, true) ? inspect(dest, want) : "missing";
  } catch (e) {
    return { installed: false, via: "", status: e.code === "CONFLICT" ? "conflict" : "unconfirmed", error: e.message, ...(e.versionMismatch ? { versionMismatch: e.versionMismatch } : {}) };
  }
  const agy = opts.agyPath ?? findAgy(opts);
  let r;
  if (agy) {
    try { r = await (opts.runAgy || defaultRunAgy)(agy, ["plugin", "list", "--json"]); }
    catch (e) { r = { ok: false, output: e.message || String(e) }; }
  }
  const record = r ? listed(r) : "absent";
  const entry = record === "enabled" ? "present" : record;
  // CLI 中只有名字时证实已登记，不能因此推断开关；版本取本地同名清单。
  if (entry === "disabled") return { installed: false, via: "agy", status: "disabled", enabled: false };
  if (entry === "present" && disk === "complete") return { installed: true, via: "agy", status: "installed", enabled: record === "enabled" ? true : null, version: manifest(destDir(home)).version };
  if (disk === "partial" && ["absent", "present"].includes(entry)) return { installed: false, via: "dir", status: "partial" };
  if (disk === "missing" && entry === "absent") return { installed: false, via: "", status: "missing" };
  // 已确认内容无冲突而文件尚未齐全时，列表查询失败仍保留手动安装入口；同名记录状态不明时不动。
  if (entry === "unknown" && disk !== "complete") {
    return { installed: false, via: "", status: disk === "partial" ? "listUnknownPartial" : "listUnknownMissing", ...(r?.output ? { error: r.output } : {}) };
  }
  return { installed: false, via: disk === "complete" ? "dir" : "", status: "unconfirmed", ...(r?.output && ["unknown", "recordUnknown"].includes(entry) ? { error: r.output } : {}) };
}

/** @param {Options} [opts] @returns {Promise<State>} */
async function detectDesktopPlugin(opts = {}) {
  try { return await detect(opts); } catch (e) {
    return { installed: false, via: "", status: "unconfirmed", error: e.message };
  }
}

// 限定 Go 错误中的暂存源、发布目的和拒绝原因，不把权限、校验或其他插件错误泛化成复制回退。
function isCommitDenied(error, home, platform) {
  if (platform !== "win32") return false;
  const escape = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const base = escape(path.resolve(pluginsDir(home)).replace(/\\/g, "/"));
  const rx = new RegExp("(?:^|[\\s:])rename\\s+" + base + "/\\.install-[0-9]+/plugin\\s+" + base + "/" + PLUGIN_NAME + ":\\s*(?:Access is denied[.]?|拒绝访问[。.]?)\\s*(?:$|\\n)", "i");
  return rx.test(String(error).replace(/\\/g, "/"));
}

/** @param {Options & {srcDir:string}} opts @returns {Promise<InstallResult>} */
async function installDesktopPlugin(opts) {
  const home = opts.home || os.homedir();
  const dest = destDir(home);
  let src;
  try { src = inventory(opts.srcDir); }
  catch (e) { return { ok: false, reason: "noSource", error: e.message }; }
  /** @type {string[]} */
  const copied = [];
  let original = "";
  let listError = "";
  // 回退失败时仍保留 CLI 原始报错及完整路径；已落盘与客户端确认注册分别反馈。
  /** @param {string} reason @param {string} [extra] @returns {InstallResult} */
  const fail = (reason, extra = "") => ({ ok: false, reason, error: [...new Set([original, extra, listError].filter(Boolean))].join("\n"), copied });
  /** @param {Method} method @returns {Promise<InstallResult>} */
  const verify = async (method) => {
    const state = await detect(opts, src);
    return state.installed ? { ok: true, method, copied } : fail(["conflict", "disabled"].includes(state.status) ? state.status : "unconfirmed", state.error || dest);
  };
  try {
    const before = await detect(opts, src);
    if (before.installed) return { ok: true, method: "already", copied };
    if (["conflict", "disabled", "unconfirmed"].includes(before.status)) return fail(before.status, before.error || dest);
    if (before.status === "listUnknownMissing" || before.status === "listUnknownPartial") listError = before.error || "";
    const agy = opts.agyPath ?? findAgy(opts);
    if (agy) {
      const run = opts.runAgy || defaultRunAgy;
      // 按载荷清单隔离稳定源目录，另一个窗口/版本不会在 validate 与 install 之间覆写文件。
      const key = crypto.createHash("sha256").update(JSON.stringify([...src.files].sort())).digest("hex");
      const stage = path.join(stageDir(home), key);
      fillMissing(stage, src, []);
      // 刷新当前 key 的时间戳（标记「正在使用」），再清掉闲置超过 1 小时的旧 key（每个版本一份，只增不删）
      try { const at = new Date(); fs.utimesSync(stage, at, at); } catch { /* 忽略 */ }
      pruneDirs(stageDir(home), /^[0-9a-f]{64}$/, { skip: key, minAgeMs: STAGE_IDLE_MS });
      // CLI 会复制整棵目录：不可把不属于当前 VSIX 的陈旧/额外文件带入目标。
      if (inventory(stage).files.size !== src.files.size) throw conflict(stage);
      const v = await run(agy, ["plugin", "validate", stage, "--strict"]);
      if (!v.ok) return fail("validateFailed", v.output);
      const r = await run(agy, ["plugin", "install", stage]);
      if (r.ok) return await verify("agy");
      original = r.output;
      if (!isCommitDenied(original, home, opts.platform || process.platform)) return fail("agyInstallFailed");
      const race = await detect(opts, src);
      if (race.installed) return { ok: true, method: "already", copied };
      if (["disabled", "conflict"].includes(race.status)) return fail(race.status, race.error || dest);
      if (race.status === "unconfirmed") return fail("unconfirmed", race.error || dest);
    }
    fillMissing(dest, src, copied);
    return await verify("copy");
  } catch (e) { return fail(e.code === "CONFLICT" ? "conflict" : "io", e.message); }
}

/** 冲突自动修复的备份根目录：放在 ~/.gemini/antigravity-proxy/plugin-backup 下而不是插件目录里，避免官方 CLI 把备份当成插件扫描 */
const backupRoot = (home = os.homedir()) => path.join(home, ".gemini", "antigravity-proxy", "plugin-backup");

/** 目录树里不允许出现符号链接 / 目录联接：遇到就停，沿用 checked 的原则，不跟随链接写到别处。 @param {string} root */
function assertNoLinks(root) {
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, e.name);
    if (e.isSymbolicLink()) throw conflict(file);
    if (e.isDirectory()) assertNoLinks(file);
  }
}

/**
 * 冲突自动修复（只在用户点击「自动修复」后调用；installDesktopPlugin 遇冲突仍一律不动用户文件）：
 * 1) 先把整个目标目录完整备份到 plugin-backup/<时间戳>，备份失败立刻停止，不改任何文件；
 * 2) 用安装包内容补写缺失或不一致的文件（同目录临时文件 + rename，plugin.json 最后写）；用户额外放进去的文件不删；
 * 3) 复核内容与清单一致后才算成功。
 * 失败时返回可直接贴进 GitHub Issue 的日志（家目录已替换成 ~）。
 * @param {{home?:string, srcDir:string}} opts
 * @returns {Promise<{ok:true, backupDir:string, replaced:string[], created:string[]}|{ok:false, reason:string, error:string, backupDir:string, replaced:string[]}>}
 */
async function repairDesktopPlugin(opts) {
  const home = opts.home || os.homedir();
  const dest = destDir(home);
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14) + "-" + crypto.randomBytes(2).toString("hex");
  const backupDir = path.join(backupRoot(home), stamp);
  /** @type {string[]} */
  const replaced = [];
  /** @type {string[]} */
  const created = [];
  let src;
  let step = "读取安装包";
  /** @param {string} reason @param {any} e */
  const fail = (reason, e) => ({
    ok: /** @type {false} */ (false), reason, backupDir, replaced,
    error: [
      "[antigravity-proxy] desktop plugin conflict repair failed",
      `step: ${step}`, `reason: ${reason}`,
      `error: ${e && e.code ? e.code + " " : ""}${String((e && e.message) || e)}`,
      `dest: ${dest}`, `backup: ${backupDir}`,
      `package version: ${src ? src.version : "?"}`,
      `replaced before failure: ${replaced.join(", ") || "-"}`,
      `node: ${process.version} ${process.platform} ${process.arch}`,
    ].join("\n").split(home).join("~"),
  });
  try { src = inventory(opts.srcDir); } catch (e) { return fail("noSource", e); }
  try {
    step = "检查父目录";
    checked(path.dirname(dest), true, true);
    step = "检查目标";
    let st = null;
    try { st = fs.lstatSync(dest); } catch (e) { if (/** @type {any} */ (e).code !== "ENOENT") throw e; }
    if (st && st.isSymbolicLink()) throw conflict(dest);
    if (st && st.isDirectory()) assertNoLinks(dest);
    step = "备份";
    fs.mkdirSync(backupDir, { recursive: true });
    if (st) fs.cpSync(dest, path.join(backupDir, PLUGIN_NAME), { recursive: true, errorOnExist: true, force: false });
    // 备份完成后只保留最近几份（本次的备份已在其中）；doctor 的 doctor-<时间> 备份单独计数
    pruneDirs(backupRoot(home), /^\d{14}-[0-9a-f]{4}$/, { keep: KEEP_BACKUPS });
    pruneDirs(backupRoot(home), /^doctor-\d{8}-\d{6}$/, { keep: KEEP_BACKUPS });
    step = "准备目录";
    if (st && !st.isDirectory()) fs.rmSync(dest, { force: true });
    fs.mkdirSync(dest, { recursive: true });
    const rels = [...src.files.keys()].filter((r) => r !== "plugin.json").concat("plugin.json");
    for (const rel of rels) {
      const to = path.join(dest, rel);
      const want = src.files.get(rel);
      step = "写入 " + rel;
      let cur = null;
      try { cur = fs.lstatSync(to); } catch (e) { if (/** @type {any} */ (e).code !== "ENOENT") throw e; }
      if (cur && cur.isFile() && digest(to) === want) continue;
      // 路径上同名的目录挡路时，内容已在备份里，直接清掉
      if (cur && !cur.isFile()) fs.rmSync(to, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(to), { recursive: true });
      const tmp = path.join(path.dirname(to), ".agp-" + crypto.randomBytes(8).toString("hex") + ".tmp");
      fs.copyFileSync(path.join(src.root, rel), tmp, fs.constants.COPYFILE_EXCL);
      try {
        if (digest(tmp) !== want) throw conflict(tmp);
        fs.renameSync(tmp, to);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* 临时文件已不存在 */ }
        throw e;
      }
      (cur ? replaced : created).push(rel);
    }
    step = "复核";
    if (inspect(dest, src) !== "complete") throw conflict(dest);
    return { ok: true, backupDir, replaced, created };
  } catch (e) {
    return fail(/** @type {any} */ (e) && /** @type {any} */ (e).code === "CONFLICT" ? "conflict" : "io", e);
  }
}

// isOlder 供桌面入口的定时复检做廉价的版本比较（只读两份 plugin.json，不做全量哈希）
module.exports = { PLUGIN_NAME, pluginsDir, stageDir, findAgy, detectDesktopPlugin, installDesktopPlugin, repairDesktopPlugin, isOlder };
