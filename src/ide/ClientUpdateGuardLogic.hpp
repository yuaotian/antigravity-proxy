#pragma once

// 客户端更新守护的纯逻辑（不依赖 Win32，便于单测）：识别桌面客户端的更新安装器、拼恢复器命令行。
//
// 证据（客户端主进程日志 main.log）：自动更新时 electron-updater 执行
//   %LOCALAPPDATA%\antigravity-updater\pending\Antigravity-x64.exe --updated --force-run
// 安装器会重建安装目录，version.dll 与 config.json 随之被清掉。
// 需要管理员权限时 electron-updater 改由安装目录 resources\elevate.exe 代启，安装器路径出现在命令行里。

#include <cwctype>
#include <string>

namespace ClientUpdateGuard {

inline std::wstring Lower(std::wstring s) {
    for (auto& c : s) c = static_cast<wchar_t>(std::towlower(c));
    return s;
}

// 命令行里是否有独立参数（前后是空白、引号或首尾，不区分大小写），避免 --updated 误配 --updated-xxx
inline bool HasArgToken(const std::wstring& cmd, const std::wstring& token) {
    if (token.empty()) return false;
    const std::wstring lc = Lower(cmd);
    const std::wstring lt = Lower(token);
    const auto edge = [](wchar_t c) { return std::iswspace(c) != 0 || c == L'"'; };
    for (size_t pos = lc.find(lt); pos != std::wstring::npos; pos = lc.find(lt, pos + 1)) {
        const size_t end = pos + lt.size();
        if ((pos == 0 || edge(lc[pos - 1])) && (end == lc.size() || edge(lc[end]))) return true;
    }
    return false;
}

// 廉价预判：命令行里是否含有 "--updated" 子串（ASCII 不区分大小写，不分配内存）。
// 宿主每次 CreateProcess 都要经过更新守护，绝大多数子进程没有该参数，必须先于任何初始化、字符串拷贝与文件访问把它们排除（#197）；
// 只允许多放行（例如 --updated-foo），不允许漏放行，精确判断仍由 HasArgToken 负责。
inline bool CmdLineMayHaveUpdated(const wchar_t* cmd) {
    if (!cmd) return false;
    const wchar_t kToken[] = L"--updated";
    const size_t kLen = sizeof(kToken) / sizeof(kToken[0]) - 1;
    for (const wchar_t* p = cmd; *p; ++p) {
        size_t i = 0;
        while (i < kLen && p[i]) {
            wchar_t c = p[i];
            if (c >= L'A' && c <= L'Z') c = static_cast<wchar_t>(c + 32);
            if (c != kToken[i]) break;
            ++i;
        }
        if (i == kLen) return true;
        if (!p[i]) return false;
    }
    return false;
}

// ANSI 版本：供 CreateProcessA Hook 使用，避免每次调用都先转码
inline bool CmdLineMayHaveUpdatedA(const char* cmd) {
    if (!cmd) return false;
    const char kToken[] = "--updated";
    const size_t kLen = sizeof(kToken) - 1;
    for (const char* p = cmd; *p; ++p) {
        size_t i = 0;
        while (i < kLen && p[i]) {
            char c = p[i];
            if (c >= 'A' && c <= 'Z') c = static_cast<char>(c + 32);
            if (c != kToken[i]) break;
            ++i;
        }
        if (i == kLen) return true;
        if (!p[i]) return false;
    }
    return false;
}

// 统一成反斜杠、小写并去掉末尾分隔符，便于做包含比较
inline std::wstring NormDir(std::wstring d) {
    for (auto& c : d) if (c == L'/') c = L'\\';
    while (!d.empty() && d.back() == L'\\') d.pop_back();
    return Lower(d);
}

// 安装器映像名（不含扩展名）：在可执行文件路径或命令行里找更新缓存目录，取其后第一个 .exe 的文件名。
// 例：C:\Users\u\AppData\Local\antigravity-updater\pending\Antigravity-x64.exe → Antigravity-x64；找不到返回空。
inline std::wstring InstallerImageName(const std::wstring& appName, const std::wstring& cmdLine, const std::wstring& updaterDir) {
    const std::wstring dir = NormDir(updaterDir);
    if (dir.empty()) return L"";
    const std::wstring needle = dir + L"\\";
    for (const std::wstring* src : {&appName, &cmdLine}) {
        std::wstring norm = *src;
        for (auto& c : norm) if (c == L'/') c = L'\\';
        const std::wstring lc = Lower(norm);
        const size_t at = lc.find(needle);
        if (at == std::wstring::npos) continue;
        const size_t exe = lc.find(L".exe", at + needle.size());
        if (exe == std::wstring::npos) continue;
        // 路径中间出现引号说明 .exe 属于后面的其它参数，不算
        if (lc.find(L'"', at) < exe) continue;
        const size_t slash = lc.find_last_of(L'\\', exe);
        const std::wstring name = norm.substr(slash + 1, exe - slash - 1);
        if (!name.empty()) return name;
    }
    return L"";
}

// 是否为客户端更新安装器：参数含 --updated，且安装器位于更新缓存目录（直接启动，或经 elevate.exe 代启时出现在命令行里）
inline bool IsUpdaterInstall(const std::wstring& appName, const std::wstring& cmdLine, const std::wstring& updaterDir) {
    return HasArgToken(cmdLine, L"--updated") && !InstallerImageName(appName, cmdLine, updaterDir).empty();
}

// 命令行引用：Windows 规则下 "\ 会把引号转义，路径末尾的反斜杠一律去掉（这里只传文件与非根目录）
inline std::wstring QuoteArg(std::wstring s) {
    while (!s.empty() && s.back() == L'\\') s.pop_back();
    return L"\"" + s + L"\"";
}

// 恢复器命令行：Windows PowerShell 5.1 执行暂存目录里的脚本，参数见脚本 param 段
inline std::wstring BuildRestorerCommandLine(const std::wstring& psExe, const std::wstring& script, unsigned long installerPid,
                                             const std::wstring& installerName, const std::wstring& guardDir,
                                             const std::wstring& installDir, const std::wstring& clientExe, bool forceRun) {
    std::wstring c = QuoteArg(psExe) + L" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " + QuoteArg(script) +
                     L" -InstallerPid " + std::to_wstring(installerPid) + L" -InstallerName " + QuoteArg(installerName) +
                     L" -GuardDir " + QuoteArg(guardDir) + L" -InstallDir " + QuoteArg(installDir) + L" -Exe " + QuoteArg(clientExe);
    if (forceRun) c += L" -ForceRun";
    return c;
}

}  // namespace ClientUpdateGuard
