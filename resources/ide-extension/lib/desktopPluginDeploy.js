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
/** @typedef {{installed:boolean, via:"dir"|"agy"|"", status:"installed"|"missing"|"partial"|"disabled"|"unconfirmed"|"conflict"|"listUnknownMissing"|"listUnknownPartial", error?:string}} State */
/** @typedef {"already"|"agy"|"copy"} Method */
/** @typedef {{ok:true,method:Method,copied:string[]}|{ok:false,reason:string,error?:string,copied?:string[]}} InstallResult */
const pluginsDir = (home = os.homedir()) => path.join(home, ".gemini", "config", "plugins");
const stageDir = (home = os.homedir()) => path.join(home, ".gemini", "antigravity-proxy", "desktop-plugin-src");
const destDir = (home) => path.join(pluginsDir(home), PLUGIN_NAME);
const digest = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const conflict = (file) => Object.assign(new Error(file), { code: "CONFLICT" });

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
  try { entry = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.antigravity_proxy_monitor; } catch { throw conflict(file); }
  if (entry?.command !== "node" || !Array.isArray(entry.args) || !entry.args.includes("${PLUGIN_ROOT}/server.js")) throw conflict(file);
}

/** VSIX 源包按全部文件生成校验清单；遇到链接或原生 DLL 直接停止，不复制到桌面插件目录。 @param {string} root @returns {Inventory} */
function inventory(root) {
  if (!root || !checked(root, true)) throw new Error(root || "payload/desktop-plugin");
  const files = new Map();
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, e.name);
      if (e.isSymbolicLink() || (!e.isDirectory() && !e.isFile()) || /\.dll$/i.test(e.name)) throw conflict(file);
      if (e.isDirectory()) walk(file);
      else files.set(path.relative(root, file).split(path.sep).join("/"), digest(file));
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
  if (src && version && src.version !== version) throw conflict(path.join(root, "plugin.json"));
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
  return "present";
}

/** @param {Options} opts @param {Inventory} [src] @returns {Promise<State>} */
async function detect(opts, src) {
  const home = opts.home || os.homedir();
  let disk;
  try {
    // 缺目录时先返回磁盘事实，无需为每次界面状态检测读取整个 VSIX 载荷。
    const dest = destDir(home);
    disk = checked(dest, true) ? inspect(dest, src || (opts.srcDir ? inventory(opts.srcDir) : undefined)) : "missing";
  } catch (e) {
    return { installed: false, via: "", status: e.code === "CONFLICT" ? "conflict" : "unconfirmed", error: e.message };
  }
  const agy = opts.agyPath ?? findAgy(opts);
  let r;
  if (agy) {
    try { r = await (opts.runAgy || defaultRunAgy)(agy, ["plugin", "list", "--json"]); }
    catch (e) { r = { ok: false, output: e.message || String(e) }; }
  }
  const entry = r ? listed(r) : "absent";
  if (entry === "disabled") return { installed: false, via: "agy", status: "disabled" };
  if (entry === "present" && disk === "complete") return { installed: true, via: "agy", status: "installed" };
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

module.exports = { PLUGIN_NAME, pluginsDir, stageDir, findAgy, detectDesktopPlugin, installDesktopPlugin };
