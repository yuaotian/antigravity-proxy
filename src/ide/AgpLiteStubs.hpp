#pragma once

// AGP_LITE 精简构建的空实现（空对象模式）：
// 精简版不编译 src/ide 下四个宿主改写 / 提示模块（会话摘要、桌面客户端钩子、客户端更新守护、IDE 插件安装提示），
// 内嵌的 JS 钩子脚本也就不会编进 DLL。调用点（main.cpp 的 DllMain、Hooks.cpp 的 CreateProcess Hook）保持原样，
// 由这里的内联空函数承接，避免在调用点散落 #ifdef。
// 签名必须与完整版头文件保持一致：ConversationSummaryPatch.hpp / ClientHookPatch.hpp /
// IdeExtensionPrompt.hpp / ClientUpdateGuard.hpp；改完整版签名时要同步改这里。

#include <windows.h>

namespace ConversationSummary {
    inline void ApplyAtStartup() {}
}

namespace ClientHook {
    inline void ApplyAtStartup() {}
}

namespace IdeExtension {
    inline void MaybePromptInstallAsync(bool /*protocolLaunch*/) {}
}

namespace ClientUpdateGuard {
    using CreateProcessWFn = BOOL(WINAPI*)(LPCWSTR, LPWSTR, LPSECURITY_ATTRIBUTES, LPSECURITY_ATTRIBUTES, BOOL, DWORD, LPVOID,
                                           LPCWSTR, LPSTARTUPINFOW, LPPROCESS_INFORMATION);

    struct Job {};

    inline bool Prepare(LPCWSTR, LPCWSTR, Job*) { return false; }
    inline bool PrepareA(LPCSTR, LPCSTR, Job*) { return false; }
    inline void LaunchRestorer(const Job&, DWORD, CreateProcessWFn) {}
}
