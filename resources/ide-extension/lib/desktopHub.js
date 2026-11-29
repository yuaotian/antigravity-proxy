// @ts-check
"use strict";

// 入口只编排普通桌面客户端和官方监控插件；原生代理补丁、翻译启动各走原入口。
const { findClientDirs } = require("./clientPatch");
const { detectDesktopPlugin, installDesktopPlugin } = require("./desktopPluginDeploy");
const { isDesktopClientDir, inspectDesktop, reopenDesktop } = require("./desktopLifecycle");
const defaults = { findClientDirs, detectDesktopPlugin, installDesktopPlugin, isDesktopClientDir, inspectDesktop, reopenDesktop };
const DIR_KEY = "antigravityProxy.client.desktopDir";
const NEVER_KEY = "antigravityProxy.client.pluginNeverAsk";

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
  const settings = () => ({ desktopMonitorState: state, desktopMonitorRevision: revision, desktopClientInstalled: Boolean(dir) });
  const setState = (/** @type {string} */ value) => { state = value; publish(settings()); };

  async function detect() {
    const candidate = preferredDir();
    if (dir !== candidate) { dir = candidate; revision++; }
    detail = "";
    if (!dir) { setState("noClient"); return; }
    setState("checking");
    const result = await ops.detectDesktopPlugin({ srcDir });
    detail = result.error || "";
    switch (result.status) {
      case "installed": setState("ready"); break;
      case "missing": setState("missing"); break;
      case "listUnknownMissing": setState("missingUnverified"); break;
      case "listUnknownPartial": setState("partialUnverified"); break;
      case "partial": setState("incomplete"); break;
      case "conflict": setState("conflict"); break;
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

  /** 仅在安装后并经用户确认才请求关闭原来运行的实例，普通打开从不关闭进程。 */
  async function open(/** @type {string} */ target, afterInstall = false) {
    const before = await ops.inspectDesktop(target);
    if (before.state === "unknown") { void ui.showWarningMessage(t("client.hubManualRestart")); return; }
    const running = before.state === "running";
    if (running && !afterInstall) { void ui.showInformationMessage(t("client.hubAlreadyOpen")); return; }
    // 没有可确认的窗口身份时，即使稍后出现新的主窗口也不代用户关闭它。
    if (running && !before.instanceKey) { void ui.showWarningMessage(t("client.hubManualRestart")); return; }
    if (afterInstall) {
      const button = t(running ? "client.hubRestart" : "client.hubOpen");
      const choice = await ui.showInformationMessage(t(running ? "client.hubConfirmRestart" : "client.hubConfirmOpen", { dir: target }), { modal: true }, button);
      if (choice !== button) return;
    }
    const r = await ops.reopenDesktop(target, { allowClose: afterInstall && running, instanceKey: before.instanceKey });
    if (!r.ok) { log("warn", `桌面客户端未重开：${r.reason || r.action}`); void ui.showWarningMessage(t("client.hubManualRestart")); }
    else if (r.action === "alreadyRunning") void ui.showInformationMessage(t("client.hubAlreadyOpen"));
  }

  async function inspectResult() {
    if (state === "copied" || state === "disabled") {
      const button = t("client.hubOpen");
      const choice = await ui.showInformationMessage(t(state === "disabled" ? "client.hubDisabled" : "client.hubCopied"), button);
      if (choice === button) await open(dir);
    } else if (["conflict", "unknown", "missingUnverified", "partialUnverified"].includes(state)) {
      const key = state === "conflict" ? "client.hubConflict" : state === "missingUnverified" ? "client.hubListUnavailable" : state === "partialUnverified" ? "client.hubPartialUnverified" : "client.hubUnknown";
      void ui.showWarningMessage([t(key), detail].filter(Boolean).join("\n"));
    }
  }

  async function install(/** @type {string} */ target) {
    if (target !== preferredDir() || !target) { await detect(); return; }
    setState("checking");
    const r = await ops.installDesktopPlugin({ srcDir });
    await detect();
    if (!r.ok) {
      lastPrompt = "";
      const message = r.reason === "noSource" ? t("client.pluginNoSource") : r.reason === "unconfirmed" && state === "copied" ? t("client.hubCopied") : r.reason === "disabled" ? t("client.hubDisabled") : t("client.pluginFailed", { error: r.error || r.reason });
      log("warn", `桌面监控插件安装待处理：${r.reason} ${r.error || ""}`);
      const retry = t("client.hubRetry");
      // 不自动结束进程、不重复阻塞提示。点击后由同一入口重新读取磁盘和 CLI 状态。
      if (r.reason === "io" || r.reason === "agyInstallFailed") void ui.showErrorMessage(message + "\n" + t("client.hubRetryHint"), retry).then(choice => {
        if (choice === retry) void exclusive(() => install(target));
      });
      else if (state === "copied" || state === "disabled") void ui.showWarningMessage([message, r.error].filter(Boolean).join("\n"));
      else void ui.showErrorMessage(message);
      return;
    }
    if (state !== "ready") { await inspectResult(); return; }
    lastPrompt = "";
    if (r.method === "already") { void ui.showInformationMessage(t("client.pluginInstalled")); return; }
    log("info", `桌面监控插件已由安装器确认：${r.method}`);
    await open(target, true);
  }

  /** @param {boolean} [manual] 启动查询尊重勿扰；点侧栏时不受自动提醒偏好限制。 */
  async function check(manual = false) {
    if (!manual && (!vscode.workspace.getConfiguration("antigravityProxy").get("client.detectOnStartup", true) || context.globalState.get(NEVER_KEY))) return;
    if (!await exclusive(detect)) return;
    const target = dir;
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
  return { settings, action, check, refresh: () => exclusive(detect), clientDir: preferredDir, restart };
}

module.exports = { createDesktopHub };
