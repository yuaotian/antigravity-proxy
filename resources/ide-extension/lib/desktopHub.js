// @ts-check
"use strict";

// 入口只编排普通桌面客户端和官方监控插件；原生代理补丁、翻译启动各走原入口。
const { findClientDirs } = require("./clientPatch");
const fs = require("fs");
const path = require("path");
const { detectDesktopPlugin, installDesktopPlugin, repairDesktopPlugin, isOlder } = require("./desktopPluginDeploy");
const { isDesktopClientDir, inspectDesktop, reopenDesktop, closeDesktop } = require("./desktopLifecycle");
const defaults = { findClientDirs, detectDesktopPlugin, installDesktopPlugin, repairDesktopPlugin, isDesktopClientDir, inspectDesktop, reopenDesktop, closeDesktop };
const DIR_KEY = "antigravityProxy.client.desktopDir";
const NEVER_KEY = "antigravityProxy.client.pluginNeverAsk";
// 升级提示的「不再提醒」独立记录（值为被忽略的安装包版本）：与缺插件提示的 NEVER_KEY 分开，选过一次「不再提醒」也不会永远看不到升级；安装包版本变化后会重新提示
const UPGRADE_IGNORE_KEY = "antigravityProxy.client.upgradeIgnoredVersion";
// 冲突自动修复失败时引导用户到这里提交，并附上已复制的日志
const ISSUE_URL = "https://github.com/yuaotian/antigravity-proxy/issues/new";

/** @param {{vscode:typeof import('vscode'), context:import('vscode').ExtensionContext, ideInstallDir:string, srcDir:string, t:Function, log:Function, publish:Function, ops?:typeof defaults}} deps */
function createDesktopHub({ vscode, context, ideInstallDir, srcDir, t, log, publish, ops = defaults }) {
  const ui = vscode.window;
  const defaultDir = () => ops.findClientDirs({ ideInstallDir }).find(ops.isDesktopClientDir) || "";
  const preferredDir = () => {
    const chosen = context.globalState.get(DIR_KEY, "");
    return chosen && ops.isDesktopClientDir(chosen) ? chosen : defaultDir();
  };
  let dir = preferredDir();
  let revision = 0;
  let state = dir ? "unknown" : "noClient";
  let detail = "";
  let busy = false;
  let lastPrompt = "";
  // 已安装版本早于安装包时记下两个版本号（仅「版本落后」的冲突才有值，用于启动自检的升级提示）
  let outdated = /** @type {{installed:string, packaged:string, outdated:boolean} | null} */ (null);
  let facts;
  const settings = () => ({ desktopMonitorState: state, desktopMonitorRevision: revision, desktopClientInstalled: Boolean(dir), ...(facts ? { desktopPluginFacts: facts } : {}) });
  const setState = (/** @type {string} */ value) => { state = value; publish(settings()); };

  async function detect(statusOnly = false) {
    const candidate = preferredDir();
    if (dir !== candidate) { dir = candidate; revision++; }
    detail = "";
    facts = undefined;
    if (!dir) { setState("noClient"); return; }
    setState("checking");
    // 安装包的一致性校验仅用于维护；正常互检允许两端各自更新版本。
    const result = await ops.detectDesktopPlugin(statusOnly ? {} : { srcDir });
    if (result.enabled !== undefined || result.version) facts = { enabled: result.enabled ?? null, version: result.version || "" };
    detail = result.error || "";
    // 只有「已安装版本早于安装包」的冲突记为可升级；版本更新或内容被改动的冲突不在此列，仍走原有冲突提示
    outdated = result.status === "conflict" && result.versionMismatch?.outdated === true ? result.versionMismatch : null;
    switch (result.status) {
      case "installed": setState("ready"); break;
      case "missing": setState("missing"); break;
      case "listUnknownMissing": setState("missingUnverified"); break;
      case "listUnknownPartial": setState("partialUnverified"); break;
      case "partial": setState("incomplete"); break;
      case "conflict": setState("conflict"); break;
      case "noSource": setState("noSource"); break;
      case "disabled": setState("disabled"); break;
      default: setState(result.via === "dir" ? "copied" : "unknown");
    }
  }

  /** 防止侧栏、命令和启动定时器重复安装。通知等待用户时不占用安装锁。 */
  async function exclusive(/** @type {()=>Promise<void>} */ fn) {
    if (busy) return false;
    busy = true;
    try { await fn(); return true; }
    catch (e) {
      detail = String(/** @type {Error} */ (e).message || e);
      setState("unknown");
      log("warn", `桌面监控操作失败：${detail}`);
      void ui.showErrorMessage(t("client.pluginFailed", { error: detail }));
      return false;
    } finally { busy = false; }
  }

  /**
   * 安装并重开后的自动复检：重新读取插件状态与客户端进程。能确认的只有「文件齐全、CLI 列出且已启用、客户端进程已启动」；
   * 客户端内部各组件是否加载无异常没有可读的状态来源，这里不假装确认，失败时把具体状态告诉用户。
   */
  async function verifyAfterInstall(/** @type {string} */ target) {
    await detect();
    const proc = await ops.inspectDesktop(target);
    const ok = state === "ready" && proc.state === "running";
    log(ok ? "info" : "warn", "桌面监控插件安装后复检：插件状态=" + state + "，客户端进程=" + proc.state);
    if (ok) void ui.showInformationMessage(t("client.hubVerified"));
    else void ui.showWarningMessage(t("client.hubVerifyFailed", { plugin: state, proc: proc.state }));
  }

  /** 只在客户端没运行时打开它；已在运行就只提示，从不关闭进程（关闭只发生在安装 / 修复前、用户确认之后）。 */
  async function open(/** @type {string} */ target) {
    const before = await ops.inspectDesktop(target);
    if (before.state === "unknown") { void ui.showWarningMessage(t("client.hubManualRestart")); return; }
    const running = before.state === "running";
    if (running) { void ui.showInformationMessage(t("client.hubAlreadyOpen")); return; }
    const r = await ops.reopenDesktop(target, { allowClose: false });
    if (!r.ok) { log("warn", `桌面客户端未重开：${r.reason || r.action}`); void ui.showWarningMessage(t("client.hubManualRestart")); }
    else if (r.action === "alreadyRunning") void ui.showInformationMessage(t("client.hubAlreadyOpen"));
  }

  async function inspectResult() {
    if (state === "copied" || state === "disabled") {
      const button = t("client.hubOpen");
      const choice = await ui.showInformationMessage(t(state === "disabled" ? "client.hubDisabled" : "client.hubCopied"), button);
      if (choice === button) await open(dir);
    } else if (["conflict", "noSource", "unknown", "missingUnverified", "partialUnverified"].includes(state)) {
      const key = state === "noSource" ? "client.hubNoSource" : state === "conflict" ? "client.hubConflict" : state === "missingUnverified" ? "client.hubListUnavailable" : state === "partialUnverified" ? "client.hubPartialUnverified" : "client.hubUnknown";
      void ui.showWarningMessage([t(key), detail].filter(Boolean).join("\n"));
    }
  }

  /**
   * 冲突自动修复：repairDesktopPlugin 先完整备份目录再用安装包覆盖；成功只告知结果并刷新状态，
   * 只有失败才给出可复制的日志与 Issue 入口（日志含失败步骤、错误码与备份位置，便于开发者定位）。
   */
  async function repairConflict() {
    setState("checking");
    const r = await ops.repairDesktopPlugin({ srcDir });
    await detect();
    if (r.ok) {
      log("info", "桌面监控插件冲突已自动修复：覆盖 " + r.replaced.length + " 个、补写 " + r.created.length + " 个，备份在 " + r.backupDir);
      void ui.showInformationMessage(t("client.hubConflictFixed", { dir: r.backupDir }));
      return true;
    }
    log("warn", "桌面监控插件冲突自动修复失败：" + r.error.replace(/\n/g, " | "));
    const copy = t("client.hubCopyLog"), issue = t("client.hubIssue");
    const choice = await ui.showErrorMessage([t("client.hubConflictFailed"), r.error].join("\n"), copy, issue);
    if (choice === copy || choice === issue) {
      await vscode.env.clipboard.writeText(r.error);
      void ui.showInformationMessage(t("client.hubLogCopied"));
    }
    if (choice === issue) await vscode.env.openExternal(vscode.Uri.parse(ISSUE_URL));
    return false;
  }

  /**
   * 安装 / 修复之前的关闭步骤：客户端在运行时先弹一次模态确认，确认后正常关闭（不强杀，最多等 10 秒）。
   * ok=false 表示用户取消、没有窗口身份或关闭失败，调用方必须停止、不改任何文件；wasRunning 供事后恢复运行状态。
   * 探测不出进程状态（unknown）时不阻塞安装，事后重开会再给出手动重启提示。
   */
  async function closeBeforeChange(/** @type {string} */ target) {
    const before = await ops.inspectDesktop(target);
    if (before.state !== "running") return { ok: true, wasRunning: false };
    // 没有可确认的窗口身份时不代用户关闭客户端
    if (!before.instanceKey) { void ui.showWarningMessage(t("client.hubManualRestart")); return { ok: false, wasRunning: true }; }
    const button = t("client.hubCloseAndInstall");
    const choice = await ui.showInformationMessage(t("client.hubConfirmCloseFirst", { dir: target }), { modal: true }, button);
    if (choice !== button) return { ok: false, wasRunning: true };
    const closed = await ops.closeDesktop(target, { instanceKey: before.instanceKey });
    if (!closed.ok) {
      log("warn", "桌面客户端未能正常关闭：" + (closed.reason || closed.action));
      void ui.showWarningMessage(t("client.hubManualRestart"));
      return { ok: false, wasRunning: true };
    }
    return { ok: true, wasRunning: true };
  }

  /**
   * 安装 / 修复结束后的收尾：先前在运行就重新打开（不论成败，不把用户的客户端留在关闭状态）；
   * 先前没运行但安装 / 修复成功也打开（点按钮即同意）。只有成功才自动复检；既没运行又没成功则什么都不做。
   */
  async function reopenAfterChange(/** @type {string} */ target, /** @type {boolean} */ wasRunning, /** @type {boolean} */ done) {
    if (!wasRunning && !done) return;
    const r = await ops.reopenDesktop(target, { allowClose: false });
    if (!r.ok) { log("warn", "桌面客户端未重开：" + (r.reason || r.action)); void ui.showWarningMessage(t("client.hubManualRestart")); return; }
    if (done) await verifyAfterInstall(target);
  }

  /** 安装入口：客户端在运行 -> 先确认并关闭 -> 安装 -> 重开 -> 复检。 */
  async function install(/** @type {string} */ target) {
    if (target !== preferredDir() || !target) { await detect(); return; }
    const gate = await closeBeforeChange(target);
    if (!gate.ok) return;
    let done = false;
    try { done = await installCore(target); }
    finally { await reopenAfterChange(target, gate.wasRunning, done); }
  }

  /** 冲突自动修复入口：流程与安装一致（先确认并关闭，修复后重开并复检）。 */
  async function repairWithRestart(/** @type {string} */ target) {
    const gate = await closeBeforeChange(target);
    if (!gate.ok) return;
    let done = false;
    try { done = await repairConflict(); }
    finally { await reopenAfterChange(target, gate.wasRunning, done); }
  }

  /** 只做安装本身，返回是否确认装好；重开与复检由 install 统一收尾。 */
  async function installCore(/** @type {string} */ target) {
    setState("checking");
    const r = await ops.installDesktopPlugin({ srcDir });
    await detect();
    if (!r.ok) {
      lastPrompt = "";
      // 安装时发现同名文件不一致：用户点了安装就是要装上，先完整备份再覆盖（安装函数本身遇冲突仍不动文件）
      if (r.reason === "conflict") return await repairConflict();
      const message = r.reason === "noSource" ? t("client.pluginNoSource") : r.reason === "unconfirmed" && state === "copied" ? t("client.hubCopied") : r.reason === "disabled" ? t("client.hubDisabled") : t("client.pluginFailed", { error: r.error || r.reason });
      log("warn", `桌面监控插件安装待处理：${r.reason} ${r.error || ""}`);
      const retry = t("client.hubRetry");
      // 不自动结束进程、不重复阻塞提示。点击后由同一入口重新读取磁盘和 CLI 状态。
      if (r.reason === "io" || r.reason === "agyInstallFailed") void ui.showErrorMessage(message + "\n" + t("client.hubRetryHint"), retry).then(choice => {
        if (choice === retry) void exclusive(() => install(target));
      });
      else if (state === "copied" || state === "disabled") void ui.showWarningMessage([message, r.error].filter(Boolean).join("\n"));
      else void ui.showErrorMessage(message);
      return false;
    }
    if (state !== "ready") { await inspectResult(); return false; }
    lastPrompt = "";
    if (r.method === "already") { void ui.showInformationMessage(t("client.pluginInstalled")); return false; }
    log("info", `桌面监控插件已由安装器确认：${r.method}`);
    return true;
  }

  /**
   * 版本落后且客户端确定没在运行（stopped）时直接升级：repairDesktopPlugin 先完整备份再覆盖，不弹确认、不打开客户端，只发一条非模态通知。
   * 客户端在运行或探测不出状态（unknown）时不动，交给调用方的提示流程；用户对该安装包版本选过「不再提醒」时也不动。
   * 调用前 state / outdated 必须来自带安装包的完整检测（detect()）。返回是否已升级。
   */
  async function upgradeIfStopped() {
    if (!(state === "conflict" && outdated) || !dir) return false;
    const target = dir, from = outdated.installed, to = outdated.packaged;
    if (context.globalState.get(UPGRADE_IGNORE_KEY, "") === to) return false;
    const proc = await ops.inspectDesktop(target);
    if (proc.state !== "stopped") return false;
    let ok = false;
    await exclusive(async () => {
      setState("checking");
      const r = await ops.repairDesktopPlugin({ srcDir });
      await detect();
      ok = r.ok;
      if (r.ok) {
        log("info", `桌面监控插件已自动升级 ${from} → ${to}（客户端未运行），备份在 ${r.backupDir}`);
        void ui.showInformationMessage(t("client.hubAutoUpgraded", { from, to }));
      } else {
        // 失败时不弹窗：调用方会落回原有的「升级」提示，点了走带日志与 Issue 入口的修复流程
        log("warn", "桌面监控插件自动升级失败：" + String(r.error || "").replace(/\n/g, " | "));
      }
    });
    return ok;
  }

  /**
   * 定时复检用（不弹任何提示）：先用上次状态检测读到的已装版本与安装包 plugin.json 做廉价比较，
   * 只有确实落后时才做完整检测并尝试静默升级，避免每 10 分钟全量哈希插件目录。
   */
  async function autoUpgrade() {
    if (!vscode.workspace.getConfiguration("antigravityProxy").get("client.detectOnStartup", true)) return false;
    const installed = facts && facts.version;
    let packaged = "";
    try { packaged = String(JSON.parse(fs.readFileSync(path.join(srcDir, "plugin.json"), "utf8")).version || ""); } catch { return false; }
    if (!installed || !packaged || !isOlder(installed, packaged)) return false;
    if (!await exclusive(detect)) return false;
    return upgradeIfStopped();
  }

  /**
   * @param {boolean} [manual] 启动查询尊重勿扰；点侧栏时不受自动提醒偏好限制。
   * @param {boolean} [upgradeOnly] 启动自检专用：只提示「已安装版本落后于安装包」的升级；缺失 / 不完整等其它状态不在此提示（沿用原有的静默状态刷新）。
   */
  async function check(manual = false, upgradeOnly = false) {
    if (!manual && !vscode.workspace.getConfiguration("antigravityProxy").get("client.detectOnStartup", true)) return;
    // 缺插件 / 不完整提示的「不再提醒」只屏蔽这类提示；升级提示用自己的忽略记录（见 UPGRADE_IGNORE_KEY），启动自检的升级检测不受它影响
    if (!manual && !upgradeOnly && context.globalState.get(NEVER_KEY)) return;
    if (!await exclusive(detect)) return;
    const target = dir;
    // 仅版本落后（已安装版本早于安装包）：给出升级提示，点按钮才执行；升级复用冲突修复流程（客户端在运行时先模态确认再关闭，备份后覆盖，重开并复检）
    if (state === "conflict" && outdated) {
      const packaged = outdated.packaged; // 弹窗等待期间 outdated 可能被后台复检改写，先取出再用
      // 用户对这个安装包版本选过「不再提醒」：启动 / 定时自检不再弹；手动检测不受限；安装包版本变了会重新提示
      if (!manual && context.globalState.get(UPGRADE_IGNORE_KEY, "") === packaged) return;
      // 客户端没在运行：直接静默升级，不打扰；运行中 / 状态不明 / 静默升级失败才弹下面的提示
      if (!manual && await upgradeIfStopped()) return;
      const key = target + ":outdated:" + packaged;
      if (!manual && key === lastPrompt) return;
      lastPrompt = key;
      const upgrade = t("client.hubUpgrade"), never = t("client.neverAsk");
      const choice = await ui.showWarningMessage(t("client.hubUpgradeAvailable", { from: outdated.installed, to: outdated.packaged }), upgrade, t("common.later"), never);
      if (choice === never) await context.globalState.update(UPGRADE_IGNORE_KEY, packaged);
      if (choice === upgrade) await exclusive(() => repairWithRestart(target));
      return;
    }
    // 启动自检只关心升级提示：缺失、不完整、冲突但非版本落后等状态在这里不弹窗
    if (upgradeOnly) return;
    if (state !== "missing" && state !== "incomplete") {
      lastPrompt = "";
      if (manual) {
        if (!dir || state === "ready") void ui.showInformationMessage(t(dir ? "client.pluginInstalled" : "client.notFound"));
        else await inspectResult();
      }
      return;
    }
    const key = target + ":" + state;
    if (!manual && key === lastPrompt) return;
    lastPrompt = key;
    const button = t("client.installPlugin"), never = t("client.neverAsk");
    const choice = await ui.showWarningMessage(t(state === "missing" ? "client.pluginMissing" : "client.hubIncomplete"), button, t("common.later"), never);
    if (choice === never) await context.globalState.update(NEVER_KEY, true);
    if (choice === button) await exclusive(() => install(target));
  }

  /** @param {string} [shown] @param {number} [targetRevision] */
  async function action(shown, targetRevision) {
    await exclusive(async () => {
      await detect();
      if (shown !== state || targetRevision !== revision) return;
      if (!dir) {
        const selected = await ui.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, title: t("client.hubPickDir") });
        if (!selected?.length) return;
        const candidate = selected[0].fsPath;
        if (!ops.isDesktopClientDir(candidate)) { void ui.showWarningMessage(t("client.notFound")); return; }
        await context.globalState.update(DIR_KEY, candidate);
        await detect();
        return;
      }
      // 只执行按钮已经向用户明示的操作，防止状态刚变化时把“检测”变成安装或关闭。
      if (["missing", "missingUnverified", "incomplete", "partialUnverified"].includes(state)) await install(dir);
      else if (state === "ready") await open(dir);
      else if (state === "conflict") await repairWithRestart(dir);
      else await inspectResult();
    });
  }

  /**
   * 配置面板「客户端」页签：DLL 或配置改动后重启桌面客户端（先模态确认，只请求正常关闭主窗口，不强杀进程）。
   * 返回 true 表示客户端已被重开或原本没运行而被打开；用户取消、窗口身份不确定或失败返回 false。
   */
  async function restart() {
    const target = preferredDir();
    if (!target) return false;
    const before = await ops.inspectDesktop(target);
    if (before.state === "unknown") { void ui.showWarningMessage(t("client.hubManualRestart")); return false; }
    const running = before.state === "running";
    // 没有可确认的窗口身份时不代用户关闭客户端
    if (running && !before.instanceKey) { void ui.showWarningMessage(t("client.hubManualRestart")); return false; }
    const button = t(running ? "client.hubRestart" : "client.hubOpen");
    const choice = await ui.showInformationMessage(t(running ? "client.cfgConfirmRestart" : "client.cfgConfirmOpen", { dir: target }), { modal: true }, button);
    if (choice !== button) return false;
    const r = await ops.reopenDesktop(target, { allowClose: running, instanceKey: before.instanceKey });
    if (!r.ok) { log("warn", `桌面客户端未重开：${r.reason || r.action}`); void ui.showWarningMessage(t("client.hubManualRestart")); return false; }
    return r.action !== "alreadyRunning";
  }

  // clientDir / restart：配置面板「客户端」页签用。不改 settings() 的返回形状：现有测试对它做全等断言
  // autoUpgrade：定时复检里的静默升级（客户端未运行时）
  return { settings, action, check, refresh: () => exclusive(() => detect(true)), clientDir: preferredDir, restart, autoUpgrade };
}

module.exports = { createDesktopHub };
