#pragma once

#include <windows.h>

#include <string>

namespace ClientUpdateGuard {

// 与 CreateProcessW 同签名：启动恢复器必须用 Hook 前的原始函数，避免恢复器被注入 DLL（会占用安装目录里的 version.dll，导致安装器移不走旧文件）
using CreateProcessWFn = BOOL(WINAPI*)(LPCWSTR, LPWSTR, LPSECURITY_ATTRIBUTES, LPSECURITY_ATTRIBUTES, BOOL, DWORD, LPVOID,
                                       LPCWSTR, LPSTARTUPINFOW, LPPROCESS_INFORMATION);

// 一次更新的恢复任务（Prepare 填写，LaunchRestorer 使用）
struct Job {
    std::wstring installerName;  // 安装器映像名（不含 .exe），恢复器据此兜底判断提权后的安装器是否还在
    std::wstring guardDir;       // 暂存目录 %LOCALAPPDATA%\antigravity-proxy\client-guard
    std::wstring installDir;     // 客户端安装目录
    std::wstring clientExe;      // 客户端主程序
    std::wstring script;         // 恢复器脚本路径
    bool forceRun = false;       // 安装器带 --force-run：安装后应拉起客户端
};

// 在 CreateProcessW 调用前执行：仅在桌面客户端主进程、目标是更新安装器（--updated）、DLL 以 version.dll 侧载在安装目录时，
// 暂存 DLL 与 config.json 并写出恢复器脚本，返回 true；其它情况立即返回 false。不改变 GetLastError。
bool Prepare(LPCWSTR appName, LPCWSTR cmdLine, Job* job);
// CreateProcessA 版本：按系统 ANSI 代码页转成宽字符后同上
bool PrepareA(LPCSTR appName, LPCSTR cmdLine, Job* job);

// 安装器创建成功后执行：用原始 CreateProcessW 无窗口、尽量脱离进程树启动恢复器（传入安装器 PID）。失败只记日志，不改变 GetLastError。
void LaunchRestorer(const Job& job, DWORD installerPid, CreateProcessWFn create);

}  // namespace ClientUpdateGuard
