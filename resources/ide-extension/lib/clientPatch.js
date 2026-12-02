// @ts-check
"use strict";

/**
 * 桌面客户端（Antigravity.exe）补丁检测与部署：IDE 侧薄封装。
 *
 * 实现已抽到 resources/shared/client-patch-core.js（唯一源文件），IDE 插件与桌面 MCP 插件共用，避免两份拷贝漂移：
 * - 打包后 VSIX 内：从 ./shared/client-patch-core.js 加载（由 build.ps1 复制）；
 * - 仓库内开发与单测：直接加载 ../../shared/client-patch-core.js。
 * 原有导出保持不变，另新增 compareClientDll / updateClientDll（配置面板「客户端」页签用）。
 */

function loadCore() {
  try {
    // eslint-disable-next-line global-require
    return require("./shared/client-patch-core.js");
  } catch {
    // eslint-disable-next-line global-require
    return require("../../shared/client-patch-core.js");
  }
}

const core = loadCore();

module.exports = {
  CLIENT_EXE_NAME: core.CLIENT_EXE_NAME,
  findClientDirs: core.findClientDirs,
  checkClientPatch: core.checkClientPatch,
  deployClientPatch: core.deployClientPatch,
  readPeMachine: core.readPeMachine,
  compareClientDll: core.compareClientDll,
  updateClientDll: core.updateClientDll,
};
