// IDE 配套插件检测纯逻辑回归测试（Release 下也必须执行断言）。
#ifdef NDEBUG
#undef NDEBUG
#endif
#include <cassert>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

#include <windows.h>

#include "ide/IdeExtensionLogic.hpp"

namespace {

std::wstring Base64EncodeUtf16Le(const std::wstring& s) {
    static const wchar_t kTable[] = L"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::vector<unsigned char> bytes;
    bytes.reserve(s.size() * 2);
    for (wchar_t ch : s) {
        bytes.push_back(static_cast<unsigned char>(ch & 0xFF));
        bytes.push_back(static_cast<unsigned char>((ch >> 8) & 0xFF));
    }
    std::wstring out;
    for (size_t i = 0; i < bytes.size(); i += 3) {
        const unsigned int b0 = bytes[i];
        const unsigned int b1 = (i + 1 < bytes.size()) ? bytes[i + 1] : 0;
        const unsigned int b2 = (i + 2 < bytes.size()) ? bytes[i + 2] : 0;
        const unsigned int n = (b0 << 16) | (b1 << 8) | b2;
        out.push_back(kTable[(n >> 18) & 0x3F]);
        out.push_back(kTable[(n >> 12) & 0x3F]);
        out.push_back((i + 1 < bytes.size()) ? kTable[(n >> 6) & 0x3F] : L'=');
        out.push_back((i + 2 < bytes.size()) ? kTable[n & 0x3F] : L'=');
    }
    return out;
}

DWORD RunPowerShellEncoded(const std::wstring& script) {
    wchar_t sys[MAX_PATH] = {0};
    const UINT n = GetSystemDirectoryW(sys, MAX_PATH);
    assert(n > 0 && n < MAX_PATH);
    const std::wstring exe = std::wstring(sys, n) + L"\\WindowsPowerShell\\v1.0\\powershell.exe";
    const std::wstring cmdLine = L"\"" + exe + L"\" -NoProfile -NonInteractive -EncodedCommand " + Base64EncodeUtf16Le(script);
    std::vector<wchar_t> buf(cmdLine.begin(), cmdLine.end());
    buf.push_back(L'\0');

    STARTUPINFOW si{};
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi{};
    const BOOL ok = CreateProcessW(exe.c_str(), buf.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi);
    assert(ok);
    const DWORD wait = WaitForSingleObject(pi.hProcess, 15000);
    DWORD code = 1;
    if (wait == WAIT_OBJECT_0) GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    assert(wait == WAIT_OBJECT_0);
    return code;
}

}  // namespace

int main() {
    using namespace IdeExtension;

    // 主进程判定：只认 Antigravity IDE.exe 且命令行无 --type=，Node 模式（命令行工具）排除
    assert(IsIdeMainProcess(L"Antigravity IDE.exe", L"\"C:\\x\\Antigravity IDE.exe\" --new-window", false));
    assert(IsIdeMainProcess(L"antigravity ide.EXE", L"\"C:\\x\\Antigravity IDE.exe\"", false));
    assert(!IsIdeMainProcess(L"Antigravity IDE.exe", L"\"C:\\x\\Antigravity IDE.exe\" --type=renderer", false));
    assert(!IsIdeMainProcess(L"Antigravity IDE.exe", L"\"C:\\x\\Antigravity IDE.exe\" cli.js --install-extension a.vsix", true));
    assert(!IsIdeMainProcess(L"Antigravity.exe", L"\"C:\\x\\Antigravity.exe\"", false));
    assert(!IsIdeMainProcess(L"agy.exe", L"agy.exe --hub", false));

    // 参数读取：= 形式、空格分隔形式、带引号含空格路径
    const std::wstring cmd =
        L"\"C:\\Program Files\\Antigravity IDE\\Antigravity IDE.exe\" --user-data-dir=\"C:\\a b\\ud\" "
        L"--extensions-dir \"D:\\ext dir\" --new-window";
    assert(GetArgValue(cmd, L"--user-data-dir") == L"C:\\a b\\ud");
    assert(GetArgValue(cmd, L"--extensions-dir") == L"D:\\ext dir");
    assert(GetArgValue(cmd, L"--locale").empty());
    // 参数名前缀相同但不是同一参数时不误匹配
    assert(GetArgValue(L"x.exe --extensions-dir-other=1", L"--extensions-dir").empty());

    // product.json 解析：正常值、缺失回退、非法目录名回退
    assert(ParseDataFolderName("{\"nameShort\":\"Antigravity IDE\",\"dataFolderName\": \".antigravity-ide\"}") == ".antigravity-ide");
    assert(ParseDataFolderName("{}") == ".antigravity-ide");
    assert(ParseDataFolderName("{\"dataFolderName\":\"..\\\\evil\"}") == ".antigravity-ide");

    // extensions.json：按带引号的完整标识匹配，大小写不敏感，不被前缀相同的其它插件误判
    assert(ExtensionsJsonHasId("[{\"identifier\":{\"id\":\"Yuaotian.Antigravity-Proxy\"}}]", ExtensionId()));
    assert(!ExtensionsJsonHasId("[{\"identifier\":{\"id\":\"yuaotian.antigravity-proxy-lite\"}}]", ExtensionId()));
    assert(!ExtensionsJsonHasId("[]", ExtensionId()));

    // PowerShell 单引号转义：普通单引号与 PowerShell 视为单引号的弯引号都要写两次，$ 原样保留
    assert(QuotePsSingle(L"C:\\a b\\x") == L"'C:\\a b\\x'");
    assert(QuotePsSingle(L"C:\\it's\\$env") == L"'C:\\it''s\\$env'");
    assert(QuotePsSingle(L"a\x2019" L"b") == L"'a\x2019\x2019" L"b'");

    // 在线安装命令：只含单引号（可放进 -Command "..."），可选参数为空时不出现
    const std::wstring basic = BuildOnlineInstallCommand(L"C:\\Program Files\\Antigravity IDE", L"", L"", L"", L"Press Enter");
    assert(basic.find(L'"') == std::wstring::npos);
    assert(basic.find(L"-ExtensionOnly -InstallDir 'C:\\Program Files\\Antigravity IDE'") != std::wstring::npos);
    assert(basic.find(L"-ExtensionsDir") == std::wstring::npos);
    assert(basic.find(L"-UserDataDir") == std::wstring::npos);
    assert(basic.find(L"-InjectedProxy") == std::wstring::npos);
    assert(basic.size() > 13 && basic.substr(basic.size() - 13) == L"'Press Enter'");

    // 脚本地址默认直连 GitHub，不自动走第三方镜像
    const std::wstring direct = OnlineScriptUrl();
    assert(direct.find(L"https://raw.githubusercontent.com/") == 0);
    assert(direct.find(L"gh-proxy.com") == std::wstring::npos);
    assert(direct.find(L"wget.la") == std::wstring::npos);
    assert(basic.find(QuotePsSingle(direct)) != std::wstring::npos);
    // 默认英/俄/中错误提示可按语言传入，默认版不含硬编码中文
    assert(basic.find(L"Install script download is incomplete or unexpected") != std::wstring::npos);
    assert(basic.find(L"无法下载") == std::wstring::npos);
    const std::wstring zhCmd = BuildOnlineInstallCommand(L"D:\\IDE", L"", L"", L"", L"Enter", L"下载不完整");
    const std::wstring ruCmd = BuildOnlineInstallCommand(L"D:\\IDE", L"", L"", L"", L"Enter", L"Неполон");
    assert(zhCmd.find(L"下载不完整") != std::wstring::npos);
    assert(ruCmd.find(L"Неполон") != std::wstring::npos);
    assert(zhCmd.find(L'"') == std::wstring::npos);
    assert(ruCmd.find(L'"') == std::wstring::npos);
    // 短超时避免国内直连 raw.githubusercontent.com 挂起近百秒
    assert(basic.find(L"Timeout=8000") != std::wstring::npos);
    // 变量名不能是 $script（PowerShell 保留自动变量，赋值无效会导致命令报错）
    assert(basic.find(L"$script=") == std::wstring::npos);
    // 校验实际脚本结尾 (# agp-eof) 后再 Create 解析，并打印实际来源 URL
    const size_t posMarker = basic.find(L"TrimEnd().EndsWith('# agp-eof')");
    const size_t posCreate = basic.find(L"[scriptblock]::Create($t)");
    const size_t posPrint = basic.find(L"Write-Host $u");
    assert(posMarker != std::wstring::npos);
    assert(posCreate != std::wstring::npos);
    assert(posPrint != std::wstring::npos);
    assert(posMarker < posCreate && posCreate < posPrint);

    const std::wstring custom = BuildOnlineInstallCommand(L"D:\\IDE", L"D:\\ext dir", L"D:\\ud", L"socks5://127.0.0.1:7890", L"x");
    assert(custom.find(L" -ExtensionsDir 'D:\\ext dir' -UserDataDir 'D:\\ud' -InjectedProxy 'socks5://127.0.0.1:7890' ") !=
           std::wstring::npos);

    // 离线验证 PS 5.1 截断校验：语法有效但内容截断（纯注释头、半截函数）必须被拒绝，完整结尾才放行。
    // 注：末尾 # agp-eof 标记只防下载截断，不认证脚本来源。
    std::wstring realCommentHeader;
    bool foundCommentEnd = false;
    const std::filesystem::path scriptPath = std::filesystem::path(__FILE__).parent_path().parent_path() / "scripts" / "install-online.ps1";
    assert(std::filesystem::exists(scriptPath));
    {
        std::ifstream ifs(scriptPath, std::ios::binary);
        assert(ifs.is_open());
        std::string line;
        bool firstLine = true;
        while (std::getline(ifs, line)) {
            if (firstLine && line.size() >= 3 && static_cast<unsigned char>(line[0]) == 0xEF &&
                static_cast<unsigned char>(line[1]) == 0xBB && static_cast<unsigned char>(line[2]) == 0xBF) {
                line = line.substr(3);
            }
            firstLine = false;
            if (!line.empty() && line.back() == '\r') {
                line.pop_back();
            }
            const int wlen = MultiByteToWideChar(CP_UTF8, 0, line.c_str(), static_cast<int>(line.size()), nullptr, 0);
            if (wlen > 0) {
                std::wstring wline(static_cast<size_t>(wlen), L'\0');
                MultiByteToWideChar(CP_UTF8, 0, line.c_str(), static_cast<int>(line.size()), wline.data(), wlen);
                realCommentHeader += wline;
            }
            realCommentHeader += L"\n";

            const size_t firstNonWs = line.find_first_not_of(" \t");
            const size_t lastNonWs = line.find_last_not_of(" \t");
            if (firstNonWs != std::string::npos && line.substr(firstNonWs, lastNonWs - firstNonWs + 1) == "#>") {
                foundCommentEnd = true;
                break;
            }
        }
    }
    assert(foundCommentEnd && !realCommentHeader.empty());
    const std::wstring psTest =
        L"$ErrorActionPreference = 'Stop'\n"
        L"function Test-ScriptComplete([string]$t) {\n"
        L"  if (-not $t -or -not $t.TrimEnd().EndsWith('# agp-eof')) { return $false }\n"
        L"  [void][scriptblock]::Create($t); return $true\n"
        L"}\n"
        L"$commentOnly = \"<#`n  EndsWith('# agp-eof')`n#>\"\n"
        L"$errs = $null; [void][System.Management.Automation.Language.Parser]::ParseInput($commentOnly, [ref]$null, [ref]$errs)\n"
        L"if ($errs.Count -ne 0) { exit 10 }\n"
        L"if (Test-ScriptComplete $commentOnly) { exit 11 }\n"
        L"$truncFn = \"function Stub { 'ok' }\"\n"
        L"$errs2 = $null; [void][System.Management.Automation.Language.Parser]::ParseInput($truncFn, [ref]$null, [ref]$errs2)\n"
        L"if ($errs2.Count -ne 0) { exit 12 }\n"
        L"if (Test-ScriptComplete $truncFn) { exit 13 }\n"
        L"$complete = \"param([string]`$v) `'ok:' + `$v`n# agp-eof\"\n"
        L"if (-not (Test-ScriptComplete $complete)) { exit 14 }\n"
        L"$commentHeader = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('" + Base64EncodeUtf16Le(realCommentHeader) + L"'))\n"
        L"$errs3 = $null; [void][System.Management.Automation.Language.Parser]::ParseInput($commentHeader, [ref]$null, [ref]$errs3)\n"
        L"if ($errs3.Count -ne 0) { exit 15 }\n"
        L"if (Test-ScriptComplete $commentHeader) { exit 16 }\n"
        L"exit 0\n";
    assert(RunPowerShellEncoded(psTest) == 0);

    // 代理地址展示：IPv6 加方括号，已带方括号不重复
    assert(FormatProxyAddress(L"socks5", L"127.0.0.1", 7890) == L"socks5://127.0.0.1:7890");
    assert(FormatProxyAddress(L"http", L"::1", 8080) == L"http://[::1]:8080");
    assert(FormatProxyAddress(L"http", L"[::1]", 8080) == L"http://[::1]:8080");
    return 0;
}
