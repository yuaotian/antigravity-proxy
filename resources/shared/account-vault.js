// @ts-check
"use strict";

/**
 * 多账号切换保险库（仅 Windows 桌面客户端）。
 *
 * 宿主登录资料（Antigravity 2.38.0 language_server 原生静态核验；cockpit-tools 同法已在生产使用）：
 * - Windows 凭据管理器通用凭据 gemini:antigravity（用户名 antigravity，内容是 StoredToken JSON 的 UTF-8 字节）；
 * - 回退文件 ~/.gemini/jetski-standalone-oauth-token（同一 JSON）；keyring 里有令牌时以 keyring 为准。
 * - StoredToken.writer_id 标记「谁负责写回刷新后的令牌」，带着旧进程的 writer_id 写回会让新进程跳过刷新落盘，
 *   所以本库保存与应用的副本都去掉 writer_id；切换前的原样备份另存，仅用于回滚。
 *
 * 流程：
 * - 保存当前登录：读取当前资料 → 绑定账号短 ID（与账号档案同算法：sha256(小写邮箱) 前 16 位）→
 *   DPAPI（当前 Windows 用户）加密写入 account-vault/<ID>.dat。明文只在本进程内存与 PowerShell 管道里短暂存在，不落盘。
 * - 切换：先自动保存当前账号（保证能切回），再把写入步骤交给脱离进程树的重启器：
 *   客户端完全退出后才备份当前两处资料并写入目标，然后重新打开客户端；用户取消关闭时不改任何资料。
 *   不在客户端运行时写：运行中的语言服务器会在读状态时吸收外部变更，或把旧账号的刷新令牌写回。
 * - 核验：重启后首次读到账号即比对短 ID；不一致时保留备份，可「恢复切换前登录」。
 * - IDE（2.9 起由 ~/.gemini/bin/agy.exe --hub 当后台，与客户端用同一套凭据库）：
 *   写入同样两处资料后结束本会话里带 --hub 的 agy 后台（终端里的 agy 命令行不动），由 IDE 刷新窗口重新拉起；
 *   客户端在运行时不从 IDE 切换（客户端会把旧账号写回），提示到客户端里切。
 *   客户端切换时也顺带结束 agy 后台，防止 IDE 后台刷新令牌时把旧账号写回。
 * 状态与备份说明文件只存短 ID、阶段和时间，不含任何令牌。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { accountId } = require("./account-archive.js");

const CRED_TARGET = "gemini:antigravity";
const CRED_USER = "antigravity";
const FALLBACK_FILE = "jetski-standalone-oauth-token";
/** Windows 通用凭据内容上限（CRED_MAX_CREDENTIAL_BLOB_SIZE = 5 * 512） */
const MAX_BLOB = 2560;
/** 已核验存储格式的客户端版本（主.次）；新版本核验后再加入，未核验版本不提供切换 */
const VERIFIED_VERSIONS = ["2.38"];
/** 已核验的 agy 后台版本（IDE 宿主按它判断；与客户端 2.38 同一套凭据库） */
const VERIFIED_AGY_VERSIONS = ["1.5"];
/** 切换进行中（等待客户端退出）的保护期：期间拒绝再次切换 */
const BUSY_MS = 90 * 1000;
/** 切换结果在界面上提示的时长；核验只认这段时间内的切换 */
const RESULT_MS = 15 * 60 * 1000;
const ID_RE = /^[a-f0-9]{16}$/;

/** PowerShell 单引号字面量 @param {string} s */
const psLit = (s) => "'" + String(s).replace(/'/g, "''") + "'";

/** 读写 Windows 通用凭据：读不到（ERROR_NOT_FOUND）返回 null；删除不存在的条目视为成功 */
const CRED_CS = [
  "using System; using System.Runtime.InteropServices;",
  "public static class AgpCred {",
  "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
  "  public struct CREDENTIAL { public uint Flags; public uint Type; public string TargetName; public string Comment;",
  "    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten; public uint CredentialBlobSize; public IntPtr CredentialBlob;",
  "    public uint Persist; public uint AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }",
  "  [DllImport(\"advapi32.dll\", EntryPoint = \"CredReadW\", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredRead(string t, uint type, uint flags, out IntPtr c);",
  "  [DllImport(\"advapi32.dll\", EntryPoint = \"CredWriteW\", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredWrite(ref CREDENTIAL c, uint flags);",
  "  [DllImport(\"advapi32.dll\", EntryPoint = \"CredDeleteW\", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredDelete(string t, uint type, uint flags);",
  "  [DllImport(\"advapi32.dll\")] static extern void CredFree(IntPtr p);",
  "  public static byte[] Read(string t) { IntPtr p; if (!CredRead(t, 1, 0, out p)) { int e = Marshal.GetLastWin32Error(); if (e == 1168) return null; throw new System.ComponentModel.Win32Exception(e); }",
  "    try { CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL)); byte[] b = new byte[c.CredentialBlobSize]; if (b.Length > 0) Marshal.Copy(c.CredentialBlob, b, 0, b.Length); return b; } finally { CredFree(p); } }",
  "  public static void Write(string t, string u, byte[] b) { CREDENTIAL c = new CREDENTIAL(); c.Type = 1; c.TargetName = t; c.UserName = u; c.Persist = 2; c.CredentialBlobSize = (uint)b.Length;",
  "    c.CredentialBlob = Marshal.AllocHGlobal(Math.Max(1, b.Length)); try { if (b.Length > 0) Marshal.Copy(b, 0, c.CredentialBlob, b.Length); if (!CredWrite(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); } finally { Marshal.FreeHGlobal(c.CredentialBlob); } }",
  "  public static void Delete(string t) { if (!CredDelete(t, 1, 0)) { int e = Marshal.GetLastWin32Error(); if (e != 1168) throw new System.ComponentModel.Win32Exception(e); } }",
  "}",
].join("\n");

/** 所有脚本共用的前导：出错即停、不输出进度噪声、加载 DPAPI 所在程序集 */
const PS_BASE = ["$ErrorActionPreference='Stop'", "$ProgressPreference='SilentlyContinue'", "Add-Type -AssemblyName System.Security"].join("\n");
/** 需要读写凭据的脚本再编译凭据类型（约 1–2 秒，DPAPI 加解密不需要） */
const PS_HEAD = PS_BASE + "\nif (-not ('AgpCred' -as [type])) { Add-Type -TypeDefinition " + psLit(CRED_CS) + " }";
/** DPAPI（当前 Windows 用户）加解密表达式；直接调用静态方法，避免脚本块输出把字节数组展开成 object[] */
const PROTECT = (/** @type {string} */ bytes) => `[Security.Cryptography.ProtectedData]::Protect(${bytes}, $null, 'CurrentUser')`;
const UNPROTECT = (/** @type {string} */ bytes) => `[Security.Cryptography.ProtectedData]::Unprotect(${bytes}, $null, 'CurrentUser')`;

/**
 * 解析 StoredToken：只认 consumer 登录且带刷新令牌的记录；身份取 id_token_email（宿主自己存的邮箱）。
 * @param {string | null | undefined} text
 */
function parseStoredToken(text) {
  if (typeof text !== "string" || !text.trim()) return { ok: false, reason: "empty" };
  let j;
  try { j = JSON.parse(text); } catch { return { ok: false, reason: "badJson" }; }
  if (!j || typeof j !== "object" || Array.isArray(j) || !j.token || typeof j.token !== "object") return { ok: false, reason: "noToken" };
  const refresh = typeof j.token.refresh_token === "string" ? j.token.refresh_token.trim() : "";
  if (!refresh) return { ok: false, reason: "noRefresh" };
  const method = typeof j.auth_method === "string" ? j.auth_method : "";
  // 企业 / WIF 等登录方式的合并规则不同，第一版只支持普通个人登录
  if (method && method !== "consumer") return { ok: false, reason: "authMethod" };
  const email = typeof j.id_token_email === "string" ? j.id_token_email.trim().toLowerCase() : "";
  return { ok: true, email, json: j };
}

/** 去掉 writer_id 后重新序列化（其余字段原样保留，不按白名单重建登录资料） @param {any} json */
function withoutWriter(json) {
  const copy = { ...json };
  delete copy.writer_id;
  return JSON.stringify(copy);
}

/** 宿主读取顺序：keyring 里有可用令牌就用 keyring，否则用回退文件 @param {{ keyring: string | null, file: string | null }} c */
function pickCurrent(c) {
  const k = parseStoredToken(c.keyring);
  if (k.ok) return { ...k, source: "keyring" };
  const f = parseStoredToken(c.file);
  if (f.ok) return { ...f, source: "file" };
  // 两处都没有令牌：视为未登录；有内容但格式不认识时给出原因，不冒然覆盖
  return { ok: false, reason: c.keyring === null && c.file === null ? "signedOut" : (k.reason === "empty" ? f.reason : k.reason) };
}

/** 只接受完整的数字版本，避免把异常后缀或预览版当成已核验的正式版。@param {string} v */
const majorMinor = (v) => /^(\d+\.\d+)(?:\.\d+){0,2}$/.exec(String(v || "").trim())?.[1] || "";

/**
 * 重启器在客户端退出后执行的脚本（不含任何令牌，只含路径与短 ID）。
 * mode=cancel：客户端没能在限时内关闭（例如用户在关闭确认框里取消），只记录「已取消」。
 * agyExe 非空时，写完资料再结束本会话里该路径、命令行带 --hub 的 agy 后台（失败不影响切换结果）。
 * @param {{ dir: string, kind: "switch"|"restore", targetId: string, fromId: string, keyringSrc: string, fileSrc: string, backup: boolean, target: string, user: string, fallbackFile: string, agyExe?: string }} o
 */
function applyScript(o) {
  return [
    "param($mode)",
    PS_HEAD,
    `$dir=${psLit(o.dir)}; $kind=${psLit(o.kind)}; $target=${psLit(o.targetId)}; $from=${psLit(o.fromId)}`,
    `$tgt=${psLit(o.target)}; $user=${psLit(o.user)}; $file=${psLit(o.fallbackFile)}`,
    "$state=Join-Path $dir 'switch-state.json'",
    "function Save-State($phase, $step) { $now=[DateTimeOffset]::Now.ToUnixTimeMilliseconds(); [IO.File]::WriteAllText($state, ('{\"v\":1,\"kind\":\"' + $kind + '\",\"phase\":\"' + $phase + '\",\"step\":\"' + $step + '\",\"targetId\":\"' + $target + '\",\"fromId\":\"' + $from + '\",\"at\":' + $now + '}')) }",
    "if ($mode -eq 'cancel') { Save-State 'cancelled' ''; return }",
    "$step='init'",
    "try {",
    // 切换：先原样备份当前两处资料（含「不存在」），回滚时据此逐项还原
    o.backup ? [
      "  $step='backup'",
      "  $k=[AgpCred]::Read($tgt)",
      "  $f=$null; if (Test-Path -LiteralPath $file) { $f=[IO.File]::ReadAllBytes($file) }",
      "  Remove-Item -LiteralPath (Join-Path $dir 'backup-keyring.dat'),(Join-Path $dir 'backup-file.dat') -Force -ErrorAction SilentlyContinue",
      "  $hk=[bool]($null -ne $k -and $k.Length -gt 0); $hf=[bool]($null -ne $f -and $f.Length -gt 0)",
      `  if ($hk) { [IO.File]::WriteAllBytes((Join-Path $dir 'backup-keyring.dat'), ${PROTECT("$k")}) }`,
      `  if ($hf) { [IO.File]::WriteAllBytes((Join-Path $dir 'backup-file.dat'), ${PROTECT("$f")}) }`,
      "  [IO.File]::WriteAllText((Join-Path $dir 'backup.json'), ('{\"v\":1,\"fromId\":\"' + $from + '\",\"keyring\":' + $hk.ToString().ToLower() + ',\"file\":' + $hf.ToString().ToLower() + ',\"at\":' + [DateTimeOffset]::Now.ToUnixTimeMilliseconds() + '}'))",
    ].join("\n") : "",
    `  $kSrc=${psLit(o.keyringSrc)}; $fSrc=${psLit(o.fileSrc)}`,
    // 来源为空表示原本就不存在：还原时删除，保持与切换前一致
    "  $step='keyring'",
    `  if ($kSrc) { [AgpCred]::Write($tgt, $user, ${UNPROTECT("[IO.File]::ReadAllBytes($kSrc)")}) } else { [AgpCred]::Delete($tgt) }`,
    "  $step='file'",
    // 回退文件先写临时文件再替换，宿主不会读到半截内容
    `  if ($fSrc) { [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file)); $tmp=$file + '.agp-' + [Guid]::NewGuid().ToString('N') + '.tmp'; [IO.File]::WriteAllBytes($tmp, ${UNPROTECT("[IO.File]::ReadAllBytes($fSrc)")}); Move-Item -LiteralPath $tmp -Destination $file -Force }`,
    "  else { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }",
    // IDE 的 agy 后台与客户端共用登录：结束它，让 IDE 用新资料重新拉起（只认同一会话、同一路径、带 --hub 的进程）
    o.agyExe ? [
      "  $step='agy'",
      `  try { $sid=(Get-Process -Id $PID).SessionId; Get-CimInstance Win32_Process -Filter "Name='agy.exe'" | Where-Object { $_.ExecutablePath -eq ${psLit(o.agyExe)} -and $_.CommandLine -match '--hub' -and $_.SessionId -eq $sid } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } } catch { }`,
    ].join("\n") : "",
    "  Save-State 'applied' ''",
    "} catch { Save-State 'failed' $step }",
    "finally { Get-ChildItem -LiteralPath $dir -Filter 'restore-*.dat' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue }",
  ].filter(Boolean).join("\n");
}

/**
 * 默认的 PowerShell 执行器：脚本经 -EncodedCommand 传入，敏感数据只走标准输入 / 输出，不出现在命令行里。
 * @param {string} script @param {string} [input]
 * @returns {Promise<{ ok: boolean, out: string }>}
 */
function runPowerShell(script, input) {
  if (process.platform !== "win32" || !process.env.SystemRoot) return Promise.resolve({ ok: false, out: "" });
  const ps = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve) => {
    const child = require("child_process").execFile(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024, encoding: "utf8" }, (err, out) => resolve({ ok: !err, out: String(out || "").trim() }));
    child.stdin?.on("error", () => { /* 进程提前退出时忽略写入错误 */ });
    child.stdin?.end(input === undefined ? "" : input);
  });
}

/**
 * @param {{
 *   home?: string,
 *   now?: () => number,
 *   host?: "desktop" | "ide",
 *   getClientExe?: () => string,
 *   runPs?: (script: string, input?: string) => Promise<{ ok: boolean, out: string }>,
 *   relaunch?: (exe: string, hooks: { apply: string, cancel: string }) => Promise<{ ok: boolean, reason?: string }>,
 *   platform?: string,
 *   target?: string, user?: string, fallbackFile?: string,
 *   agyExe?: string,
 * }} [opts]
 * host=desktop：getClientExe / relaunch 由桌面插件注入（两跳重启器）；
 * host=ide：getClientExe 只用来判断客户端是否在运行，切换在本进程直接写入并结束 agy 后台，调用方随后刷新 IDE 窗口。
 */
function createAccountVault(opts = {}) {
  const home = opts.home || os.homedir();
  const now = opts.now || Date.now;
  const host = opts.host || "desktop";
  const platform = opts.platform || process.platform;
  const runPs = opts.runPs || runPowerShell;
  const target = opts.target || CRED_TARGET;
  const user = opts.user || CRED_USER;
  const fallbackFile = opts.fallbackFile || path.join(home, ".gemini", FALLBACK_FILE);
  const dir = path.join(home, ".gemini", "antigravity-proxy", "account-vault");
  const stateFile = path.join(dir, "switch-state.json");
  const backupFile = path.join(dir, "backup.json");
  const scriptFile = path.join(dir, "switch.ps1");
  const entry = (/** @type {string} */ id) => path.join(dir, id + ".dat");
  // IDE 2.9 起的 agy 后台（与客户端共用登录）；不存在时两端都跳过结束后台这一步
  const agyExe = opts.agyExe || path.join(home, ".gemini", "bin", "agy.exe");
  const agyIfPresent = () => (fs.existsSync(agyExe) ? agyExe : "");
  /** @type {{ key: string, version: string } | null} */
  let versionCache = null;

  const readJson = (/** @type {string} */ file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
  /** 写小文件：先写私有临时文件再改名，读者不会读到半截 */
  const writeAtomic = (/** @type {string} */ file, /** @type {string | Buffer} */ data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = file + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
    try { fs.writeFileSync(tmp, data, { mode: 0o600 }); fs.renameSync(tmp, file); }
    finally { try { fs.unlinkSync(tmp); } catch { /* 已改名 */ } }
  };

  // 明文与密文都经标准输入 / 输出传递（base64），不出现在命令行
  const STDIN = "[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())";
  async function protect(/** @type {Buffer} */ buf) {
    const r = await runPs(PS_BASE + `\n[Console]::Out.Write([Convert]::ToBase64String(${PROTECT(STDIN)}))`, buf.toString("base64"));
    if (!r.ok || !r.out) throw new Error("protect");
    return Buffer.from(r.out, "base64");
  }
  async function unprotect(/** @type {Buffer} */ buf) {
    const r = await runPs(PS_BASE + `\n[Console]::Out.Write([Convert]::ToBase64String(${UNPROTECT(STDIN)}))`, buf.toString("base64"));
    if (!r.ok) throw new Error("unprotect");
    return Buffer.from(r.out, "base64");
  }
  /** 当前两处资料（只读）：keyring 经 PowerShell 读取，回退文件直接读 */
  async function readCurrent() {
    const r = await runPs(PS_HEAD + `\n$b=[AgpCred]::Read(${psLit(target)}); if ($null -ne $b) { if (!$b.Length) { throw 'empty' }; [Console]::Out.Write([Convert]::ToBase64String($b)) }`);
    if (!r.ok) throw new Error("readKeyring");
    let file = null;
    // #210：仅“确实不存在”才可作为已退出依据，权限、占用等读取失败不能放行切换。
    try { file = fs.readFileSync(fallbackFile, "utf8"); } catch (e) { if (/** @type {any} */ (e).code !== "ENOENT") throw e; }
    return { keyring: r.out ? Buffer.from(r.out, "base64").toString("utf8") : null, file };
  }
  // #214：桌面更新可在插件存活期间替换程序；读失败或读取期间文件变化时不复用旧结论。
  function clientKey(/** @type {string} */ exe) {
    try {
      const st = fs.statSync(exe);
      return st.isFile() ? [exe, st.ino, st.size, st.mtimeMs, st.ctimeMs].join("|") : "";
    } catch { return ""; }
  }

  async function clientVersion(/** @type {string} */ exe) {
    const key = clientKey(exe);
    if (!key) return "";
    if (versionCache?.key === key) return versionCache.version;
    const r = await runPs(`$ProgressPreference='SilentlyContinue'; [Console]::Out.Write((Get-Item -LiteralPath ${psLit(exe)}).VersionInfo.ProductVersion)`);
    if (!r.ok || clientKey(exe) !== key || !majorMinor(r.out)) return "";
    versionCache = { key, version: r.out };
    return r.out;
  }

  /** agy 后台版本（agy 自己维护的 agy.version.json）；读不到为空串 */
  function agyVersion() {
    const j = readJson(path.join(path.dirname(agyExe), "agy.version.json"));
    return j && typeof j.version === "string" ? j.version.slice(0, 40) : "";
  }

  /** 界面版本与门禁必须来自同一次读取；IDE 按 agy 版本核验而非 IDE 版本。 */
  async function compatibility() {
    if (platform !== "win32") return { reason: "platform", version: "" };
    const ide = host === "ide";
    const exe = ide ? agyExe : opts.getClientExe?.();
    if (!exe || (ide && !fs.existsSync(exe))) return { reason: ide ? "noAgy" : "noClient", version: "" };
    const version = ide ? agyVersion() : await clientVersion(exe);
    const v = majorMinor(version);
    if (!v) return { reason: "noVersion", version: "" };
    const verified = ide ? VERIFIED_AGY_VERSIONS : VERIFIED_VERSIONS;
    return { reason: verified.includes(v) ? "" : "unverifiedVersion", version };
  }

  /** 客户端主程序是否在本会话运行（IDE 宿主用：运行中时改去客户端切换） */
  async function clientRunning() {
    const exe = opts.getClientExe ? opts.getClientExe() : "";
    if (!exe) return false;
    const r = await runPs(`$ProgressPreference='SilentlyContinue'; $sid=(Get-Process -Id $PID).SessionId; [Console]::Out.Write(@(Get-Process -Name ${psLit(path.basename(exe, ".exe"))} -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq ${psLit(exe)} -and $_.SessionId -eq $sid }).Count)`);
    return r.ok && Number(r.out) > 0;
  }

  function savedList() {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { /* 尚未保存过 */ }
    return names.map((n) => /^([a-f0-9]{16})\.dat$/.exec(n)?.[1]).filter(Boolean).map((id) => {
      let savedAt = 0;
      try { savedAt = fs.statSync(entry(/** @type {string} */ (id))).mtimeMs; } catch { /* 并发删除 */ }
      return { id: /** @type {string} */ (id), savedAt };
    });
  }

  /** 切换状态：超过提示时长的结果不再展示；进行中超时视为未完成（重启器没能执行） */
  function lastState() {
    const s = readJson(stateFile);
    if (!s || s.v !== 1 || !ID_RE.test(String(s.targetId)) || !Number.isFinite(s.at)) return null;
    if (now() - s.at > RESULT_MS) return null;
    return { kind: s.kind === "restore" ? "restore" : "switch", phase: String(s.phase || ""), step: String(s.step || ""), targetId: s.targetId,
      fromId: ID_RE.test(String(s.fromId)) ? s.fromId : "", at: s.at };
  }
  const writeState = (/** @type {any} */ s) => writeAtomic(stateFile, JSON.stringify({ v: 1, ...s, at: now() }));

  /**
   * 保存当前登录。currentEmail 为宿主采样到的当前账号邮箱（可为空）；两边都有时必须一致，否则拒绝。
   * @param {string} [currentEmail]
   * @param {string} [expectedId] 切换前复核的短 ID；空串表示已确认退出，省略用于主动保存。
   * @returns {Promise<{ ok: boolean, id?: string, reason?: string }>}
   */
  async function saveCurrent(currentEmail = "", expectedId) {
    const { reason } = await compatibility();
    if (reason) return { ok: false, reason };
    let cur;
    try { cur = pickCurrent(await readCurrent()); } catch { return { ok: false, reason: "readFailed" }; }
    if (!cur.ok) return { ok: false, reason: cur.reason === "signedOut" && (expectedId || currentEmail) ? "identityMismatch" : cur.reason };
    const live = String(currentEmail || "").trim().toLowerCase();
    if (cur.email && live && cur.email !== live) return { ok: false, reason: "identityMismatch" };
    const email = cur.email || live;
    if (!email) return { ok: false, reason: "noIdentity" };
    const payload = Buffer.from(withoutWriter(cur.json), "utf8");
    if (payload.length > MAX_BLOB) return { ok: false, reason: "tooLarge" };
    const id = accountId(email);
    if (expectedId !== undefined && id !== expectedId) return { ok: false, reason: "identityMismatch" };
    try { writeAtomic(entry(id), await protect(payload)); } catch { return { ok: false, reason: "protectFailed" }; }
    return { ok: true, id };
  }

  /** 生成重启器钩子：写入执行脚本文件，返回在重启器里执行它的两段语句；两端切换都顺带结束 agy 后台（存在时） @param {any} o */
  function hooks(o) {
    writeAtomic(scriptFile, "\uFEFF" + applyScript({ ...o, dir, target, user, fallbackFile, agyExe: agyIfPresent() }));
    const run = `& ([ScriptBlock]::Create([IO.File]::ReadAllText(${psLit(scriptFile)})))`;
    return { apply: run + " 'apply'", cancel: run + " 'cancel'" };
  }

  async function launch(/** @type {any} */ o) {
    if (host === "ide") {
      // 客户端运行中：它的语言服务器会把旧账号写回，必须由客户端那边带重启地切换
      if (await clientRunning()) return { ok: false, reason: "clientRunning" };
      writeState({ kind: o.kind, phase: "pending", step: "", targetId: o.targetId, fromId: o.fromId });
      const r = await runPs(hooks(o).apply);
      const s = lastState();
      if (!r.ok || !s || s.phase !== "applied") {
        if (!s || s.phase === "pending") writeState({ kind: o.kind, phase: "failed", step: "run", targetId: o.targetId, fromId: o.fromId });
        return { ok: false, reason: "applyFailed" };
      }
      // 资料已写入、agy 后台已结束：由调用方刷新 IDE 窗口，agy 扩展用新资料重新拉起后台
      return { ok: true, reload: true };
    }
    const exe = opts.getClientExe ? opts.getClientExe() : "";
    if (!exe || !opts.relaunch) return { ok: false, reason: "noClient" };
    writeState({ kind: o.kind, phase: "pending", step: "", targetId: o.targetId, fromId: o.fromId });
    const r = await opts.relaunch(exe, hooks(o));
    if (!r.ok) { writeState({ kind: o.kind, phase: "failed", step: "launch", targetId: o.targetId, fromId: o.fromId }); return { ok: false, reason: r.reason || "launchFailed" }; }
    return { ok: true };
  }

  const busy = () => { const s = lastState(); return Boolean(s && s.phase === "pending" && now() - s.at < BUSY_MS); };

  return {
    dir,
    /**
     * 界面所需状态（不含任何令牌）。
     * @param {string} [currentEmail]
     */
    async status(currentEmail = "") {
      const { reason, version } = await compatibility();
      const email = String(currentEmail || "").trim().toLowerCase();
      const currentId = email ? accountId(email) : "";
      const backup = readJson(backupFile);
      return {
        // 版本：桌面端是客户端主程序版本，IDE 端是 agy 后台版本（界面在「未核验版本」时显示）
        supported: !reason, reason, version,
        saved: savedList(), currentId, identityState: currentId ? "identified" : "unknown", busy: busy(), last: lastState(),
        backup: backup && backup.v === 1 && Number.isFinite(backup.at) ? { fromId: ID_RE.test(String(backup.fromId)) ? backup.fromId : "", at: backup.at } : null,
      };
    },
    saveCurrent,
    /**
     * 保存浏览器登录得到的资料（新增账号，不碰宿主当前登录）：与「保存当前登录」同样加密落盘，切换时再写入宿主。
     * 只校验格式与大小，不受客户端版本门禁限制（切换时才需要）。
     * @param {any} json StoredToken 形状
     */
    async saveStored(json) {
      if (platform !== "win32") return { ok: false, reason: "platform" };
      const parsed = parseStoredToken(JSON.stringify(json || null));
      if (!parsed.ok) return { ok: false, reason: parsed.reason };
      if (!parsed.email) return { ok: false, reason: "noIdentity" };
      const payload = Buffer.from(withoutWriter(parsed.json), "utf8");
      if (payload.length > MAX_BLOB) return { ok: false, reason: "tooLarge" };
      const id = accountId(parsed.email);
      try { writeAtomic(entry(id), await protect(payload)); } catch { return { ok: false, reason: "protectFailed" }; }
      return { ok: true, id };
    },
    /**
     * 切换到已保存的账号并重启客户端。
     * @param {string} id @param {string} [currentEmail] @param {string} [expectedId]
     */
    async switchTo(id, currentEmail = "", expectedId) {
      if (!ID_RE.test(String(id))) return { ok: false, reason: "badId" };
      const { reason } = await compatibility();
      if (reason) return { ok: false, reason };
      if (busy()) return { ok: false, reason: "busy" };
      if (!fs.existsSync(entry(id))) return { ok: false, reason: "notSaved" };
      // 先保存当前账号，保证切过去以后还能切回来；当前未登录时没有可保存的内容，直接切换
      if (!currentEmail && expectedId === undefined) return { ok: false, reason: "noIdentity" };
      const saved = await saveCurrent(currentEmail, expectedId);
      if (!saved.ok && saved.reason === "identityMismatch") return saved;
      if (!saved.ok && saved.reason !== "signedOut") return { ok: false, reason: "saveCurrent:" + saved.reason };
      if (saved.id === id) return { ok: false, reason: "alreadyCurrent" };
      return launch({ kind: "switch", targetId: id, fromId: saved.id || "", keyringSrc: entry(id), fileSrc: entry(id), backup: true });
    },
    /** 恢复切换前的登录资料（去掉 writer_id，其余字段原样）并重启客户端 */
    async restore() {
      const { reason } = await compatibility();
      if (reason) return { ok: false, reason };
      if (busy()) return { ok: false, reason: "busy" };
      const b = readJson(backupFile);
      if (!b || b.v !== 1) return { ok: false, reason: "noBackup" };
      /** @param {string} name @param {string} out */
      const stage = async (name, out) => {
        const raw = (await unprotect(fs.readFileSync(path.join(dir, name)))).toString("utf8");
        const parsed = parseStoredToken(raw);
        // 备份内容无法解析时原样还原（不擅自改写）；能解析时去掉旧进程的 writer_id
        const text = parsed.ok ? withoutWriter(parsed.json) : raw;
        writeAtomic(path.join(dir, out), await protect(Buffer.from(text, "utf8")));
        return path.join(dir, out);
      };
      let keyringSrc = "", fileSrc = "";
      try {
        if (b.keyring === true) keyringSrc = await stage("backup-keyring.dat", "restore-keyring.dat");
        if (b.file === true) fileSrc = await stage("backup-file.dat", "restore-file.dat");
      } catch { return { ok: false, reason: "backupUnreadable" }; }
      return launch({ kind: "restore", targetId: ID_RE.test(String(b.fromId)) ? b.fromId : "0".repeat(16), fromId: "", keyringSrc, fileSrc, backup: false });
    },
    /**
     * 临时使用某个已保存账号的登录资料（后台查询额度 / 头像用）：解密后只交给 fn，在内存里用完即弃；
     * 本函数不返回、不记录、不落盘任何令牌，fn 的返回值原样透传（调用方保证其中不含令牌）。
     * @template T @param {string} id @param {(stored: any) => Promise<T>} fn
     * @returns {Promise<T | { ok: false, reason: string }>}
     */
    async useStored(id, fn) {
      if (platform !== "win32") return { ok: false, reason: "platform" };
      if (!ID_RE.test(String(id))) return { ok: false, reason: "badId" };
      let raw;
      try { raw = fs.readFileSync(entry(id)); } catch { return { ok: false, reason: "notSaved" }; }
      let parsed;
      try { parsed = parseStoredToken((await unprotect(raw)).toString("utf8")); } catch { return { ok: false, reason: "unprotect" }; }
      if (!parsed.ok) return { ok: false, reason: parsed.reason };
      return fn(parsed.json);
    },
    /** 删除某个账号的已保存登录资料（不影响宿主当前登录） @param {string} id */
    remove(id) {
      if (!ID_RE.test(String(id))) return { ok: false, reason: "badId" };
      try { fs.unlinkSync(entry(id)); } catch (e) { if (/** @type {any} */ (e).code !== "ENOENT") return { ok: false, reason: "io" }; }
      return { ok: true };
    },
    /**
     * 重启后核验：读到当前账号即与切换目标比对，结果写回状态文件（只处理一次）。
     * @param {string} [currentEmail]
     */
    verify(currentEmail = "") {
      const s = lastState();
      if (!s || s.phase !== "applied" || !currentEmail) return s;
      const ok = accountId(String(currentEmail).trim().toLowerCase()) === s.targetId;
      const next = { kind: s.kind, phase: ok ? "verified" : "mismatch", step: "", targetId: s.targetId, fromId: s.fromId };
      try { writeState(next); } catch { /* 写不进时下次再核验 */ }
      return { ...next, at: now() };
    },
  };
}

module.exports = { createAccountVault, parseStoredToken, pickCurrent, withoutWriter, applyScript, majorMinor, CRED_TARGET, CRED_USER, FALLBACK_FILE, VERIFIED_VERSIONS, VERIFIED_AGY_VERSIONS, MAX_BLOB, CRED_CS, PS_HEAD };
