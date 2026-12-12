// IDE 配套插件检测纯逻辑回归测试（Release 下也必须执行断言）。
#ifdef NDEBUG
#undef NDEBUG
#endif
#include <cassert>
#include <string>

#include "ide/IdeExtensionLogic.hpp"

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

    // 脚本地址按顺序尝试：直连 GitHub 必须在镜像之前；镜像内 gh-proxy 先于 wget.la
    const auto urls = OnlineScriptUrls();
    assert(urls.size() == 3);
    const std::wstring direct = urls[0];
    assert(direct.find(L"https://raw.githubusercontent.com/") == 0);
    assert(direct.find(L"gh-proxy.com") == std::wstring::npos);
    assert(direct.find(L"wget.la") == std::wstring::npos);
    assert(urls[1].find(L"https://gh-proxy.com/") == 0);
    assert(urls[2].find(L"https://wget.la/") == 0);
    // 命令里三者的出现位置必须严格递增（foreach 顺序 = 尝试顺序）
    const size_t posDirect = basic.find(QuotePsSingle(urls[0]));
    const size_t posGhProxy = basic.find(QuotePsSingle(urls[1]));
    const size_t posWget = basic.find(QuotePsSingle(urls[2]));
    assert(posDirect != std::wstring::npos);
    assert(posGhProxy != std::wstring::npos);
    assert(posWget != std::wstring::npos);
    assert(posDirect < posGhProxy && posGhProxy < posWget);
    // 任一地址失败都不应中断整体流程：需要逐个 try/catch 与最后的取脚本判定
    assert(basic.find(L"foreach ($u in @(") != std::wstring::npos);
    assert(basic.find(L"if (-not $ps1)") != std::wstring::npos);
    // 短超时避免国内直连 raw.githubusercontent.com 挂起近百秒
    assert(basic.find(L"Timeout=8000") != std::wstring::npos);
    // 变量名不能是 $script（PowerShell 保留自动变量，赋值无效会导致命令报错）
    assert(basic.find(L"$script=") == std::wstring::npos);
    // 校验尾部标志并将 Create 放在 try 内：避免截断响应或 HTML 错误页导致中断而不换源
    const size_t posMarker = basic.find(L"$t.Contains('exit $script:ExitCode')");
    const size_t posCreate = basic.find(L"[scriptblock]::Create($t)");
    const size_t posBreak = basic.find(L"break");
    assert(posMarker != std::wstring::npos);
    assert(posCreate != std::wstring::npos);
    assert(posBreak != std::wstring::npos);
    assert(posMarker < posCreate && posCreate < posBreak);
    // 命中后打印实际使用的脚本来源
    assert(basic.find(L"Write-Host $u") != std::wstring::npos);

    const std::wstring custom = BuildOnlineInstallCommand(L"D:\\IDE", L"D:\\ext dir", L"D:\\ud", L"socks5://127.0.0.1:7890", L"x");
    assert(custom.find(L" -ExtensionsDir 'D:\\ext dir' -UserDataDir 'D:\\ud' -InjectedProxy 'socks5://127.0.0.1:7890' ") !=
           std::wstring::npos);

    // 代理地址展示：IPv6 加方括号，已带方括号不重复
    assert(FormatProxyAddress(L"socks5", L"127.0.0.1", 7890) == L"socks5://127.0.0.1:7890");
    assert(FormatProxyAddress(L"http", L"::1", 8080) == L"http://[::1]:8080");
    assert(FormatProxyAddress(L"http", L"[::1]", 8080) == L"http://[::1]:8080");
    return 0;
}
