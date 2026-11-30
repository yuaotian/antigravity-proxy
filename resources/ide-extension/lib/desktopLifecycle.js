// @ts-check
"use strict";

// Electron 的 fs 会把 app.asar 当虚拟目录；只核对物理文件，不切换扩展宿主全局 noAsar。
const fs = /** @type {typeof import("fs")} */ ((() => {
  try { return require("original-fs"); } catch { return require("fs"); }
})());
const path = require("path");
const { createHash } = require("crypto");
const { execFile } = require("child_process");

/** 重新核对调用方选择的实际桌面发行目录；拒绝链接、IDE 发行布局与相对路径。 */
function desktopExecutable(/** @type {string} */ dir) {
  if (!dir || !path.isAbsolute(dir) || (process.platform === "win32" && !/^[A-Za-z]:/.test(dir))) return "";
  const same = (/** @type {string} */ a, /** @type {string} */ b) => process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase() : a === b;
  try {
    const root = path.resolve(dir);
    const exe = path.join(root, "Antigravity.exe");
    const archive = path.join(root, "resources", "app.asar");
    if (same(path.resolve(process.execPath), exe) || !same(fs.realpathSync.native(root), root)) return "";
    for (const file of [exe, archive]) {
      if (!fs.lstatSync(file).isFile() || !same(fs.realpathSync.native(file), file)) return "";
    }
    try {
      fs.lstatSync(path.join(root, "resources", "app", "product.json"));
      return "";
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== "ENOENT") return "";
    }
    return exe;
  } catch { return ""; }
}

// 固定脚本：路径与操作名只通过环境传值，不插入 PowerShell 源码。仅操作同一登录会话中映像路径精确匹配的进程。
const WINDOWS_ACTION = String.raw`
$ErrorActionPreference = 'Stop'
$exe = $env:AGP_LIFECYCLE_EXE
$mode = $env:AGP_LIFECYCLE_MODE
$expected = $env:AGP_LIFECYCLE_INSTANCE
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
function Reply($state, $action, $reason = '', $key = '') {
  @{ state = $state; action = $action; reason = $reason; instanceKey = $key } | ConvertTo-Json -Compress
}
function Find-Target($pin = $false) {
  foreach ($p in [Diagnostics.Process]::GetProcessesByName('Antigravity')) {
    try {
      if ($p.HasExited -or $p.SessionId -ne $session) { continue }
      # 关闭路径先固定进程句柄再核对映像，防止原进程退出、PID 被不同进程复用。
      if ($pin) { $null = $p.Handle }
      $image = $p.MainModule.FileName
      if (!$image) { throw 'unknownImage' }
      if ([String]::Equals($image, $exe, [StringComparison]::OrdinalIgnoreCase)) { $p }
    } catch {
      if (!$p.HasExited) { throw }
    }
  }
}
function Window-Key($windows) {
  return (@($windows | Sort-Object Id | ForEach-Object { '{0}:{1}' -f $_.Id, $_.StartTime.ToUniversalTime().Ticks }) -join ',')
}
$gate = $null
$locked = $false
try {
  if ($mode -eq 'open') {
    $gate = [Threading.Mutex]::new($false, $env:AGP_LIFECYCLE_GATE)
    try { $locked = $gate.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { Reply unknown failed busy; return }
  }
  $targets = @(Find-Target ($mode -eq 'close'))
  if ($mode -eq 'inspect') {
    if (!$targets.Count) { Reply stopped inspected; return }
    $windows = @($targets | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })
    Reply running inspected '' (Window-Key $windows); return
  }
  if ($mode -eq 'open') {
    if ($targets.Count) { Reply running alreadyRunning; return }
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $exe
    $info.WorkingDirectory = [IO.Path]::GetDirectoryName($exe)
    $info.UseShellExecute = $true
    $info.WindowStyle = 'Normal'
    try {
      $started = [Diagnostics.Process]::Start($info)
      if (!$started) { throw 'notStarted' }
      $started.Dispose(); Reply running opened
    } catch { Reply unknown failed startFailed }
    return
  }
  if ($mode -ne 'close') { throw 'invalidMode' }
  if (!$targets.Count) { Reply stopped closed; return }
  $windows = @($targets | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })
  if (!$windows.Count) { Reply running failed noWindow; return }
  if (!$expected -or (Window-Key $windows) -ne $expected) { Reply running failed instanceChanged; return }
  foreach ($p in $windows) {
    if ($p.HasExited) { continue }
    if (!$p.CloseMainWindow()) { Reply running failed closeRejected; return }
  }
  $timer = [Diagnostics.Stopwatch]::StartNew()
  do {
    Start-Sleep -Milliseconds 300
    if (@(Find-Target).Count -eq 0) { Reply stopped closed; return }
  } while ($timer.ElapsedMilliseconds -lt 10000)
  Reply running failed closeTimeout
} catch { Reply unknown failed probeFailed }
finally {
  if ($locked) { $gate.ReleaseMutex() }
  if ($gate) { $gate.Dispose() }
}
`;

/** @typedef {'running'|'stopped'|'unknown'} State */
/** @typedef {{state:State,instanceKey?:string,reason?:string}} Inspection */
/** @typedef {{ok:boolean,state:State,action:'opened'|'reopened'|'alreadyRunning'|'failed',reason?:string}} OpenResult */
/** @typedef {(exe:string,mode:'inspect'|'open'|'close',key?:string)=>Promise<Inspection & {action:string}>} Runner */

/** @type {Runner} */
async function windowsAction(exe, mode, key = '') {
  if (process.platform !== "win32" || !process.env.SystemRoot) return { state: "unknown", action: "failed", reason: "unsupported" };
  const ps = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = { ...process.env };
  // 桌面进程不应继承扩展宿主的 Electron/VS Code 启动模式。
  for (const k of Object.keys(env)) if (/^(?:ELECTRON_|VSCODE_)/i.test(k)) delete env[k];
  // 同一路径的多个 IDE 窗口共享「最终检查 + 启动」互斥锁，不接管客户端自身的实例管理。
  const gate = "Local\\AntigravityProxyDesktop-" + createHash("sha256").update(exe.toLowerCase()).digest("hex");
  Object.assign(env, { AGP_LIFECYCLE_EXE: exe, AGP_LIFECYCLE_MODE: mode, AGP_LIFECYCLE_INSTANCE: key, AGP_LIFECYCLE_GATE: gate });
  return new Promise((resolve) => {
    execFile(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WINDOWS_ACTION, "utf16le").toString("base64")],
      { env, windowsHide: true, timeout: 17000, maxBuffer: 8192 }, (err, stdout) => {
        if (!err) {
          try {
            const res = JSON.parse(stdout);
            if (["running", "stopped", "unknown"].includes(res.state) && typeof res.action === "string") { resolve(res); return; }
          } catch { /* 查询异常不按已退出处理。 */ }
        }
        resolve({ state: "unknown", action: "failed", reason: "probeFailed" });
      });
  });
}

/** 仅检查布局，不枚举或启动进程。 */
function isDesktopClientDir(/** @type {string} */ dir) { return !!desktopExecutable(dir); }

/** 执行器可替换为假进程；扩展侧只使用下方的默认实例。 */
function createDesktopLifecycle(/** @type {Runner} */ run) {
  /** @param {string} dir @returns {Promise<Inspection>} */
  async function inspectDesktop(dir) {
    const exe = desktopExecutable(dir);
    if (!exe) return { state: "unknown", reason: "invalidClient" };
    const { state, instanceKey, reason } = await run(exe, "inspect");
    return { state, ...(instanceKey ? { instanceKey } : {}), ...(reason ? { reason } : {}) };
  }

  /** 仅 allowClose 明确为 true 时才请求关闭；启动前再次探查路径和进程，应对确认期间状态变化。
   * @param {string} dir @param {{allowClose?:boolean,instanceKey?:string}} [opts] @returns {Promise<OpenResult>} */
  async function reopenDesktop(dir, opts = {}) {
    const failure = (/** @type {State} */ state, /** @type {string} */ reason) => ({ ok: false, state, action: /** @type {const} */ ("failed"), reason });
    const exe = desktopExecutable(dir);
    if (!exe) return failure("unknown", "invalidClient");
    const probe = await run(exe, "inspect");
    if (probe.state === "unknown" || probe.action !== "inspected") return failure("unknown", probe.reason || "probeFailed");
    const restarting = probe.state === "running";
    if (restarting) {
      if (opts.allowClose !== true) return { ok: true, state: "running", action: "alreadyRunning" };
      if (!probe.instanceKey) return failure("running", "noWindow");
      if (opts.instanceKey !== undefined && opts.instanceKey !== probe.instanceKey) return failure("running", "instanceChanged");
      const close = await run(exe, "close", probe.instanceKey);
      if (close.state !== "stopped" || close.action !== "closed") return failure(close.state, close.reason || "closeRejected");
    }
    if (desktopExecutable(dir) !== exe) return failure("unknown", "invalidClient");
    const open = await run(exe, "open");
    if (open.action === "alreadyRunning") return { ok: true, state: "running", action: "alreadyRunning" };
    if (open.action !== "opened" || open.state !== "running") return failure(open.state, open.reason || "startFailed");
    return { ok: true, state: "running", action: restarting ? "reopened" : "opened" };
  }
  /**
   * 只关闭、不重开：安装 / 修复插件文件前用。没在运行时直接成功；运行中必须有窗口身份且与调用方确认时一致，
   * 只请求正常关闭主窗口（最多等 10 秒），不强杀进程。
   * @param {string} dir @param {{instanceKey?:string}} [opts] @returns {Promise<{ok:boolean,state:State,action:string,reason?:string}>}
   */
  async function closeDesktop(dir, opts = {}) {
    const failure = (/** @type {State} */ state, /** @type {string} */ reason) => ({ ok: false, state, action: "failed", reason });
    const exe = desktopExecutable(dir);
    if (!exe) return failure("unknown", "invalidClient");
    const probe = await run(exe, "inspect");
    if (probe.state === "unknown" || probe.action !== "inspected") return failure("unknown", probe.reason || "probeFailed");
    if (probe.state === "stopped") return { ok: true, state: /** @type {State} */ ("stopped"), action: "alreadyStopped" };
    if (!probe.instanceKey) return failure("running", "noWindow");
    if (opts.instanceKey !== undefined && opts.instanceKey !== probe.instanceKey) return failure("running", "instanceChanged");
    const close = await run(exe, "close", probe.instanceKey);
    if (close.state !== "stopped" || close.action !== "closed") return failure(close.state, close.reason || "closeRejected");
    return { ok: true, state: /** @type {State} */ ("stopped"), action: "closed" };
  }
  return { inspectDesktop, reopenDesktop, closeDesktop, startDesktop: (/** @type {string} */ dir) => reopenDesktop(dir) };
}

module.exports = { ...createDesktopLifecycle(windowsAction), isDesktopClientDir, createDesktopLifecycle };
