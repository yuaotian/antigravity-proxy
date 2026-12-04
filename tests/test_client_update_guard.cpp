// 客户端更新守护纯逻辑回归测试（Release 下也必须执行断言）。
#ifdef NDEBUG
#undef NDEBUG
#endif
#include <cassert>
#include <cstring>
#include <string>

#include "ide/ClientUpdateGuardLogic.hpp"
#include "ide/ClientUpdateRestorePs.hpp"

int main() {
    using namespace ClientUpdateGuard;
    const std::wstring updater = L"C:\\Users\\u\\AppData\\Local\\antigravity-updater";
    const std::wstring installer = L"C:\\Users\\u\\AppData\\Local\\antigravity-updater\\pending\\Antigravity-x64.exe";

    // 独立参数匹配：不区分大小写、允许引号包裹，不误配前缀相同的参数
    assert(HasArgToken(L"a.exe --updated --force-run", L"--updated"));
    assert(HasArgToken(L"a.exe --force-run --UPDATED", L"--updated"));
    assert(HasArgToken(L"a.exe \"--updated\"", L"--updated"));
    assert(!HasArgToken(L"a.exe --updated-foo", L"--updated"));
    assert(!HasArgToken(L"a.exe x--updated", L"--updated"));
    assert(!HasArgToken(L"a.exe", L""));

    // 实际证据：electron-updater 直接执行更新缓存目录里的安装器，参数 --updated --force-run
    assert(IsUpdaterInstall(L"", L"\"" + installer + L"\" --updated --force-run", updater));
    assert(IsUpdaterInstall(installer, L"\"" + installer + L"\" --updated", updater));
    assert(InstallerImageName(installer, L"", updater) == L"Antigravity-x64");
    // 目录大小写、正斜杠、末尾分隔符都不影响
    assert(IsUpdaterInstall(L"", L"c:/users/u/appdata/local/ANTIGRAVITY-UPDATER/pending/Antigravity-x64.exe --updated", updater + L"\\"));
    // 缓存目录根下的 installer.exe 也算
    assert(InstallerImageName(L"", L"\"" + updater + L"\\installer.exe\" --updated", updater) == L"installer");

    // 经 elevate.exe 代启：映像是安装目录的 elevate.exe，安装器路径在命令行里
    const std::wstring elevate = L"C:\\Users\\u\\AppData\\Local\\Programs\\antigravity\\resources\\elevate.exe";
    assert(IsUpdaterInstall(elevate, L"\"" + elevate + L"\" \"" + installer + L"\" --updated --force-run", updater));
    assert(InstallerImageName(elevate, L"\"" + elevate + L"\" \"" + installer + L"\" --updated", updater) == L"Antigravity-x64");

    // 不是更新：缺 --updated（首次安装 / 手动运行安装包）、安装器不在更新缓存目录、目录名相似但不同
    assert(!IsUpdaterInstall(L"", L"\"" + installer + L"\" --force-run", updater));
    assert(!IsUpdaterInstall(L"", L"\"C:\\Downloads\\Antigravity-x64.exe\" --updated", updater));
    assert(!IsUpdaterInstall(L"", L"\"C:\\Users\\u\\AppData\\Local\\antigravity-updater2\\pending\\a.exe\" --updated", updater));
    // 客户端普通子进程（语言服务器、渲染进程）
    assert(!IsUpdaterInstall(L"", L"\"C:\\x\\resources\\bin\\language_server.exe\" --port 1", updater));
    assert(!IsUpdaterInstall(L"", L"\"C:\\x\\Antigravity.exe\" --type=renderer --updated", updater));
    // 更新缓存目录出现在别的参数里但后面没有 .exe，或 .exe 属于引号之后的其它参数
    assert(!IsUpdaterInstall(L"", L"tool.exe --dir \"" + updater + L"\\pending\" --updated", updater));
    assert(!IsUpdaterInstall(L"", L"tool.exe \"" + updater + L"\\pending\" other.exe --updated", updater));
    // 更新缓存目录为空时一律不认
    assert(!IsUpdaterInstall(L"", L"\"" + installer + L"\" --updated", L""));

    // 恢复器命令行：路径加引号、去掉末尾反斜杠，按需带 -ForceRun
    const std::wstring cmd = BuildRestorerCommandLine(L"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
                                                      L"C:\\g\\restore-after-update.ps1", 4242, L"Antigravity-x64",
                                                      L"C:\\g dir\\", L"C:\\Program Files\\Antigravity", L"C:\\Program Files\\Antigravity\\Antigravity.exe", true);
    assert(cmd == L"\"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -NoProfile -NonInteractive -ExecutionPolicy Bypass"
                  L" -File \"C:\\g\\restore-after-update.ps1\" -InstallerPid 4242 -InstallerName \"Antigravity-x64\""
                  L" -GuardDir \"C:\\g dir\" -InstallDir \"C:\\Program Files\\Antigravity\""
                  L" -Exe \"C:\\Program Files\\Antigravity\\Antigravity.exe\" -ForceRun");
    assert(BuildRestorerCommandLine(L"p", L"s", 1, L"n", L"g", L"i", L"e", false).find(L"-ForceRun") == std::wstring::npos);

    // 廉价预判：只要命令行里没有 --updated 子串就必须排除；允许多放行（交给 HasArgToken 精确判断），但不允许漏放行
    assert(CmdLineMayHaveUpdated(L"x.exe --updated --force-run"));
    assert(CmdLineMayHaveUpdated(L"x.exe --UPDATED"));
    assert(CmdLineMayHaveUpdated(L"x.exe \"--updated\""));
    assert(CmdLineMayHaveUpdated(L"--u--updated"));
    assert(CmdLineMayHaveUpdated(L"x.exe --updated-foo"));
    assert(!CmdLineMayHaveUpdated(nullptr));
    assert(!CmdLineMayHaveUpdated(L""));
    assert(!CmdLineMayHaveUpdated(L"x.exe --update"));
    assert(!CmdLineMayHaveUpdated(L"x.exe --upda"));
    assert(!CmdLineMayHaveUpdated(L"x.exe --type=renderer --lang=zh-CN"));
    assert(CmdLineMayHaveUpdatedA("x.exe --updated --force-run"));
    assert(CmdLineMayHaveUpdatedA("x.exe --UPDATED"));
    assert(!CmdLineMayHaveUpdatedA(nullptr));
    assert(!CmdLineMayHaveUpdatedA(""));
    assert(!CmdLineMayHaveUpdatedA("--updat"));

    // 恢复器脚本：非空、以注释开头，且低于 MSVC 单个字符串字面量约 16 KB 的上限
    const char* script = RestoreScript();
    assert(std::strlen(script) > 1000 && std::strlen(script) < 16000);
    assert(std::strncmp(script, "# Antigravity Proxy", 19) == 0);
    return 0;
}
