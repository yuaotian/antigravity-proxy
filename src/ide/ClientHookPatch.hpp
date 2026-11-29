#pragma once

namespace ClientHook {
    // 仅在桌面客户端 Antigravity.exe 主进程、DllMain 阶段同步调用（必须早于 Electron 查找 resources/app）：
    // - 客户端目录 config.json 的 ui.client_hook=true（默认）：生成 resources/app/（package.json 照抄 app.asar 原文件，只换 main），
    //   让主进程先加载钩子（界面翻译 + 会话摘要），再加载 app.asar 里的原入口；每次启动按 app.asar 重新同步版本号；
    // - 为 false，或 app.asar 读不出 / 格式不符：删除本工具生成的 resources/app/，客户端回到只从 app.asar 启动。
    // resources/app/ 已存在且不是本工具生成时一律不碰。任何失败只记日志，不影响客户端启动与代理 Hook。
    void ApplyAtStartup();
}
