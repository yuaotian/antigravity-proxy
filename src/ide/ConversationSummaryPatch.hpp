#pragma once

namespace ConversationSummary {
    // 仅在 Antigravity IDE 主进程、DllMain 阶段同步调用（必须早于 Electron 读取 package.json）：
    // - config.json 的 ui.conversation_summary=true（默认）：写入主进程钩子与入口脚本，并把 package.json 的 main 指向入口；
    // - 为 false：若之前改写过则还原 main 并删除两段脚本。
    // 只做少量小文件读写，不加载其它 DLL；任何失败只记日志，不影响 IDE 启动与代理 Hook。
    void ApplyAtStartup();
}
