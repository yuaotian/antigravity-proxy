// 客户端更新守护（DLL 侧）：桌面客户端自动更新时，NSIS 安装器（--updated）会重建安装目录，清掉 version.dll 与 config.json，
// 更新后客户端第一次启动就没有代理。这里在客户端主进程的 CreateProcessW/A Hook 里识别出安装器：
// 1. 安装器创建前：把当前 DLL 与 config.json 暂存到 %LOCALAPPDATA%\antigravity-proxy\client-guard\，写出恢复器脚本；
// 2. 安装器创建后：用原始 CreateProcessW 无窗口启动恢复器，与安装器并行：新版本文件落地后立即放回暂存副本、安装期间持续补回，
//    安装器退出后再兜底一次；安装器带 --force-run 而客户端没被拉起时代为启动。
// 不改安装器参数、不拦截安装；任何失败只记日志，安装照常进行（桌面插件的 patch-guard 会在下次客户端会话兜底恢复并提示重启）。

#include "ide/ClientUpdateGuard.hpp"

#include <string>
#include <vector>

#include "core/Config.hpp"
#include "core/Logger.hpp"
#include "ide/ClientUpdateGuardLogic.hpp"
#include "ide/ClientUpdateRestorePs.hpp"
#include "ide/IdeExtensionLogic.hpp"
#include "ide/PatchFileUtil.hpp"
#include "injection/ProcessInjector.hpp"

namespace ClientUpdateGuard {
namespace {

using namespace PatchFile;

std::wstring EnvVar(const wchar_t* name) {
    wchar_t buf[MAX_PATH * 2];
    const DWORD n = GetEnvironmentVariableW(name, buf, static_cast<DWORD>(sizeof(buf) / sizeof(buf[0])));
    return (n > 0 && n < sizeof(buf) / sizeof(buf[0])) ? std::wstring(buf, n) : L"";
}

// 本进程是否为桌面客户端主进程（结果不变，只算一次）
bool IsClientMain() {
    static const bool value = [] {
        const std::wstring exe = ExePath();
        const wchar_t* cmd = GetCommandLineW();
        return !exe.empty() && IdeExtension::IsClientMainProcess(BaseOf(exe), cmd ? cmd : L"", RunAsNode());
    }();
    return value;
}

// 复制到同目录临时文件再原子替换（源文件是已加载的 DLL 也能读）
bool CopyAtomic(const std::wstring& src, const std::wstring& dst) {
    const std::wstring tmp = dst + L".agp-tmp";
    if (!CopyFileW(src.c_str(), tmp.c_str(), FALSE)) return false;
    if (MoveFileExW(tmp.c_str(), dst.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) return true;
    DeleteFileW(tmp.c_str());
    return false;
}

std::wstring AnsiToWide(LPCSTR s) {
    if (!s || !*s) return L"";
    const int len = MultiByteToWideChar(CP_ACP, 0, s, -1, nullptr, 0);
    if (len <= 1) return L"";
    std::wstring out(static_cast<size_t>(len), L'\0');
    MultiByteToWideChar(CP_ACP, 0, s, -1, &out[0], len);
    out.resize(static_cast<size_t>(len - 1));
    return out;
}

bool PrepareImpl(const std::wstring& app, const std::wstring& cmd, Job* job) {
    if (!job || !IsClientMain()) return false;
    // 便宜的判断放前面：绝大多数子进程没有 --updated
    if (!HasArgToken(cmd, L"--updated")) return false;
    const std::wstring local = EnvVar(L"LOCALAPPDATA");
    if (local.empty()) return false;
    const std::wstring name = InstallerImageName(app, cmd, local + L"\\antigravity-updater");
    if (name.empty()) return false;

    // 只处理以 version.dll 侧载在安装目录的情况；启动器注入等其它方式的 DLL 不在安装目录，不受更新影响
    const std::wstring exe = ExePath();
    const std::wstring installDir = DirOf(exe);
    const std::wstring dll = Injection::ProcessInjector::GetCurrentDllPath();
    if (dll.empty() || Lower(dll) != Lower(installDir + L"\\version.dll")) {
        Core::Logger::Info("客户端更新守护：识别到更新安装器，但 DLL 不是以 version.dll 侧载在安装目录，跳过");
        return false;
    }

    job->installerName = name;
    job->installDir = installDir;
    job->clientExe = exe;
    job->forceRun = HasArgToken(cmd, L"--force-run");
    const std::wstring root = local + L"\\antigravity-proxy";
    job->guardDir = root + L"\\client-guard";
    job->script = job->guardDir + L"\\restore-after-update.ps1";
    CreateDirectoryW(root.c_str(), nullptr);
    CreateDirectoryW(job->guardDir.c_str(), nullptr);

    const bool dllOk = CopyAtomic(dll, job->guardDir + L"\\version.dll");
    const std::wstring cfg = installDir + L"\\config.json";
    const bool cfgOk = IsFile(cfg) && CopyAtomic(cfg, job->guardDir + L"\\config.json");
    bool changed = false;
    // UTF-8 BOM：Windows PowerShell 5.1 没有 BOM 时按 ANSI 读脚本，中文日志会乱码
    const bool scriptOk = EnsureContent(job->script, std::string("\xEF\xBB\xBF") + RestoreScript(), &changed);
    Core::Logger::Info("客户端更新守护：识别到更新安装器 " + ToUtf8(name) + "，暂存 version.dll " + (dllOk ? "成功" : "失败") +
                       "，config.json " + (cfgOk ? "成功" : "未暂存") + "，恢复器脚本 " + (scriptOk ? "就绪" : "写入失败"));
    // DLL 暂存失败时不启动恢复器，避免放回旧的暂存副本
    return dllOk && scriptOk;
}

}  // namespace

// 更新守护挂在宿主每一次 CreateProcess 上，绝不能拖垮宿主进程（#197）。三层防线：
// 1) 廉价预判：命令行里没有 "--updated" 就立即返回，不做任何初始化、字符串拷贝或文件访问；
// 2) 配置开关：config.json 的 ui.client_update_guard=false 时整体关闭；
// 3) 异常兜底：C++ 异常用 try/catch，访问违例等结构化异常用 SEH（MSVC 下 __try 所在函数不能有需要析构的对象，所以拆成单独的小函数）。
namespace {

bool PrepareCoreW(LPCWSTR appName, LPCWSTR cmdLine, Job* job) {
    try {
        return PrepareImpl(appName ? appName : L"", cmdLine ? cmdLine : L"", job);
    } catch (...) {
        return false;
    }
}

bool PrepareCoreA(LPCSTR appName, LPCSTR cmdLine, Job* job) {
    try {
        return PrepareImpl(AnsiToWide(appName), AnsiToWide(cmdLine), job);
    } catch (...) {
        return false;
    }
}

#if defined(_MSC_VER)
bool PrepareSafeW(LPCWSTR appName, LPCWSTR cmdLine, Job* job, bool* faulted) {
    __try {
        return PrepareCoreW(appName, cmdLine, job);
    } __except (EXCEPTION_EXECUTE_HANDLER) {
        *faulted = true;
        return false;
    }
}

bool PrepareSafeA(LPCSTR appName, LPCSTR cmdLine, Job* job, bool* faulted) {
    __try {
        return PrepareCoreA(appName, cmdLine, job);
    } __except (EXCEPTION_EXECUTE_HANDLER) {
        *faulted = true;
        return false;
    }
}
#else
bool PrepareSafeW(LPCWSTR appName, LPCWSTR cmdLine, Job* job, bool* faulted) {
    (void)faulted;
    return PrepareCoreW(appName, cmdLine, job);
}

bool PrepareSafeA(LPCSTR appName, LPCSTR cmdLine, Job* job, bool* faulted) {
    (void)faulted;
    return PrepareCoreA(appName, cmdLine, job);
}
#endif

}  // namespace

bool Prepare(LPCWSTR appName, LPCWSTR cmdLine, Job* job) {
    if (!CmdLineMayHaveUpdated(cmdLine)) return false;
    if (!Core::Config::Instance().uiClientUpdateGuard) return false;
    const DWORD savedErr = GetLastError();
    bool faulted = false;
    const bool ok = PrepareSafeW(appName, cmdLine, job, &faulted);
    if (faulted) Core::Logger::Warn("客户端更新守护：处理更新安装器时发生结构化异常，已跳过（安装器照常运行）");
    SetLastError(savedErr);
    return ok;
}

bool PrepareA(LPCSTR appName, LPCSTR cmdLine, Job* job) {
    if (!CmdLineMayHaveUpdatedA(cmdLine)) return false;
    if (!Core::Config::Instance().uiClientUpdateGuard) return false;
    const DWORD savedErr = GetLastError();
    bool faulted = false;
    const bool ok = PrepareSafeA(appName, cmdLine, job, &faulted);
    if (faulted) Core::Logger::Warn("客户端更新守护：处理更新安装器时发生结构化异常，已跳过（安装器照常运行）");
    SetLastError(savedErr);
    return ok;
}

void LaunchRestorer(const Job& job, DWORD installerPid, CreateProcessWFn create) {
    const DWORD savedErr = GetLastError();
    try {
        if (!create) return;
        std::wstring sysRoot = EnvVar(L"SystemRoot");
        if (sysRoot.empty()) sysRoot = L"C:\\Windows";
        const std::wstring ps = sysRoot + L"\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
        const std::wstring cmd = BuildRestorerCommandLine(ps, job.script, installerPid, job.installerName, job.guardDir,
                                                          job.installDir, job.clientExe, job.forceRun);
        // 工作目录设在暂存目录：不能留在安装目录，否则占用目录会让安装器移不走旧文件
        const DWORD base = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP;
        BOOL ok = FALSE;
        DWORD err = 0;
        for (const DWORD flags : {base | CREATE_BREAKAWAY_FROM_JOB, base}) {
            // CreateProcessW 可能改写命令行缓冲区，每次重新构造
            std::vector<wchar_t> buf(cmd.begin(), cmd.end());
            buf.push_back(L'\0');
            STARTUPINFOW si{};
            si.cb = sizeof(si);
            PROCESS_INFORMATION pi{};
            ok = create(ps.c_str(), buf.data(), nullptr, nullptr, FALSE, flags, nullptr, job.guardDir.c_str(), &si, &pi);
            if (ok) {
                Core::Logger::Info("客户端更新守护：已启动恢复器 PID " + std::to_string(pi.dwProcessId) + "（安装器 PID " +
                                   std::to_string(installerPid) + (flags & CREATE_BREAKAWAY_FROM_JOB ? "，已脱离作业" : "") +
                                   "），日志见 %LOCALAPPDATA%\\antigravity-proxy\\logs\\client-update-restore.log");
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
                break;
            }
            // 所在作业不允许脱离时返回拒绝访问，去掉脱离标志重试
            err = GetLastError();
        }
        if (!ok) Core::Logger::Warn("客户端更新守护：启动恢复器失败，GetLastError=" + std::to_string(err));
    } catch (...) {
        // 忽略：不影响安装器
    }
    SetLastError(savedErr);
}

}  // namespace ClientUpdateGuard
