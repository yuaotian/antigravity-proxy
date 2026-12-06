// @ts-check
"use strict";

/**
 * 监控共享模块加载器（沿用 lib/core.js 模式）。
 * - 打包后 VSIX 内：从 ../media/monitor-core.js 与 ./shared/*.js 加载；
 * - 仓库内开发与单测：直接加载 ../../shared/*.js（唯一源文件，避免漂移）。
 */

function loadModule(packagedPath, devPath) {
  try {
    // eslint-disable-next-line global-require
    return require(packagedPath);
  } catch {
    // eslint-disable-next-line global-require
    return require(devPath);
  }
}

const MonitorCore = loadModule("../media/monitor-core.js", "../../shared/monitor-core.js");
const SessionReaderMod = loadModule("./shared/session-reader.js", "../../shared/session-reader.js");
// 会话摘要位：数据层（只读数值）与纯逻辑核心（页面注入脚本也使用同一份 summary-core.js）
const SummaryDataMod = loadModule("./shared/summary-data.js", "../../shared/summary-data.js");
const SummaryCore = loadModule("../media/summary-core.js", "../../shared/summary-core.js");
const SessionActivity = loadModule("./shared/session-activity.js", "../../shared/session-activity.js");
// 多账号档案：按脱敏邮箱归档观测到的账号与额度快照（IDE 与客户端共用同一份本地文件）
const AccountArchive = loadModule("./shared/account-archive.js", "../../shared/account-archive.js");
// 多账号切换：保险库（共用登录资料的加密副本）与账号服务（档案 + 头像 + 浏览器添加账号，与桌面端同一份编排）
const AccountVault = loadModule("./shared/account-vault.js", "../../shared/account-vault.js");
const AccountService = loadModule("./shared/account-service.js", "../../shared/account-service.js");
// 语言服务器会话内容：聊天页走 Connect 流式接口拿用户输入与助手最终回复（本地库没有助手正文）
const AgentState = loadModule("./shared/agent-state.js", "../../shared/agent-state.js");

// 模型价目同步：从 models.dev 取官方价目并精简缓存（纯逻辑，联网由调用方注入 fetcher）
const PriceSync = loadModule("./shared/price-sync.js", "../../shared/price-sync.js");

// 提示词优化：流程核心（模型层 optimizer-llm.js、项目层 optimizer-project.js 、用量账本 optimizer-usage.js 与优化历史 optimizer-history.js 由它按同目录引用）
const PromptOptimizerCore = loadModule("./shared/prompt-optimizer-core.js", "../../shared/prompt-optimizer-core.js");

module.exports = {
  MonitorCore,
  SessionReaderMod,
  SummaryDataMod,
  SummaryCore,
  SessionActivity,
  AccountArchive,
  AccountVault,
  AccountService,
  AgentState,
  PriceSync,
  PromptOptimizerCore,
};
