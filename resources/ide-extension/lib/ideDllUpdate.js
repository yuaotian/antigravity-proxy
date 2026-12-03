// @ts-check
"use strict";

/**
 * IDE 自身 version.dll 的比对与更新（单一职责：比对 → 提示 → 用户点击后更新 → 引导重启 IDE）。
 *
 * 背景：补丁守护（patchGuard.restore）只恢复缺失的 DLL、从不覆盖已有文件，插件升级后 IDE 目录里仍是旧 DLL；
 * 旧 DLL 的主进程钩子不认识新版本加入的页面脚本（例如 2.6.14 的提示词优化页面），新功能就不会出现。
 * 这里在插件启动与每 10 分钟复检时比对 IDE 目录的 DLL 与插件内置 DLL，不同就提示更新。
 *
 * 约定：
 * - 只在用户点击「更新并重启」后替换：哈希不同不等于 IDE 里的更旧（也可能是用户自己换的），提示文案保持中性；
 * - 替换复用 client-patch-core 的 updateClientDll（校验架构 → 旧 DLL 改名保留 → 新文件换入，失败回滚）；
 * - DLL 只在进程启动时加载，所以更新后引导重启 IDE（重载窗口不够）；
 * - 多个 IDE 窗口共用 globalState：同一份内置 DLL 在 SNOOZE_MS 内只提示一次（点「稍后」即进入这个间隔），手动触发不受限。
 */

const PROMPTED_KEY = "antigravityProxy.ideDll.prompted";
/** 「稍后」之后多久再提醒（12 小时）：既不每 10 分钟打扰，也不会让新功能长期缺失 */
const SNOOZE_MS = 12 * 60 * 60 * 1000;

/**
 * @param {{
 *   installDir: string,
 *   exeName: string,
 *   payloadDll: string,
 *   compare: (dir: string, payloadDll: string) => { status: string, payloadSha?: string },
 *   update: (dir: string, payloadDll: string, t: any, exeName: string) => { ok: boolean, changed?: boolean, backupPath?: string, reason?: string, error?: string },
 *   state: { get: (key: string) => any, update: (key: string, value: any) => Thenable<void> | Promise<void> },
 *   ui: { showWarningMessage: (msg: string, ...items: string[]) => Thenable<string | undefined>, showInformationMessage: (msg: string, ...items: string[]) => Thenable<string | undefined>, showErrorMessage: (msg: string, ...items: string[]) => Thenable<string | undefined> },
 *   t: (key: string, params?: Record<string, any>) => string,
 *   log: (level: "debug" | "info" | "warn" | "error", text: string) => void,
 *   onUpdated: () => Promise<void> | void,
 *   restart: () => Promise<any> | any,
 *   now?: () => number,
 * }} deps
 */
function createIdeDllCheck(deps) {
  const now = deps.now || Date.now;
  let busy = false;

  /**
   * @param {boolean} [manual] 命令触发时总是提示并反馈结果
   * @returns {Promise<"same" | "missing" | "noPayload" | "snoozed" | "later" | "updated" | "failed" | "busy">}
   */
  async function check(manual = false) {
    if (busy) return "busy";
    busy = true;
    try {
      const cmp = deps.compare(deps.installDir, deps.payloadDll);
      // 缺失由补丁守护负责恢复；插件没带 DLL（开发版）时无从比对
      if (cmp.status !== "different") {
        if (manual && cmp.status === "same") void deps.ui.showInformationMessage(deps.t("ide.dllUpToDate"));
        return /** @type {any} */ (cmp.status);
      }
      const sha = String(cmp.payloadSha || "");
      const seen = deps.state.get(PROMPTED_KEY);
      if (!manual && seen && seen.sha === sha && now() - Number(seen.at || 0) < SNOOZE_MS) return "snoozed";
      // 先记下再弹：多个窗口几乎同时检测时，后到的窗口读到记录就不再重复提示
      await deps.state.update(PROMPTED_KEY, { sha, at: now() });
      deps.log("info", `IDE 的 version.dll 与插件内置版本不同：${deps.installDir}`);
      const updateLabel = deps.t("ide.updateDllRestart");
      const pick = await deps.ui.showWarningMessage(deps.t("ide.dllDiffers"), updateLabel, deps.t("common.later"));
      if (pick !== updateLabel) return "later";
      const r = deps.update(deps.installDir, deps.payloadDll, deps.t, deps.exeName);
      if (!r.ok) {
        deps.log("warn", `IDE DLL 更新失败：${r.reason}${r.error ? `（${r.error}）` : ""}`);
        void deps.ui.showErrorMessage(deps.t(r.reason === "archMismatch" ? "ide.dllArchMismatch" : "ide.dllUpdateFailed", { error: r.error || r.reason || "" }));
        return "failed";
      }
      deps.log("info", `IDE DLL 已更新：${deps.installDir}${r.backupPath ? `（旧文件：${r.backupPath}）` : ""}`);
      await deps.onUpdated();
      // DLL 已换好：按用户刚才点的「更新并重启」直接重启（restartIde 用 workbench.action.quit 退出，未保存的编辑器由 IDE 自己询问；重启器拉不起来时不退出）
      await deps.restart();
      return "updated";
    } catch (e) {
      deps.log("warn", `IDE DLL 比对失败：${/** @type {Error} */ (e).message || String(e)}`);
      return "failed";
    } finally {
      busy = false;
    }
  }

  return { check };
}

module.exports = { createIdeDllCheck, PROMPTED_KEY, SNOOZE_MS };
