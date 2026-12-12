#pragma once

// IDE 配套插件检测的纯逻辑（无 Win32 UI / 文件 IO，便于单元测试）。
// 由 IdeExtensionPrompt.cpp 组合使用：判断是否 IDE 主进程、解析命令行参数、定位扩展目录、判断插件是否已安装。

#include <algorithm>
#include <cctype>
#include <cwctype>
#include <string>
#include <vector>

namespace IdeExtension {

// 插件标识（publisher.name），与 resources/ide-extension/package.json 一致
inline const char* ExtensionId() { return "yuaotian.antigravity-proxy"; }

inline bool EqualsIgnoreCase(const std::wstring& a, const std::wstring& b) {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) {
        if (std::towlower(a[i]) != std::towlower(b[i])) return false;
    }
    return true;
}

// 按 Windows 命令行规则做简化切分：空白分隔、双引号包裹的部分保留空白，结果中去掉引号。
// 只用于读取 --extensions-dir / --user-data-dir 这类路径参数，不追求覆盖全部转义细节。
inline std::vector<std::wstring> SplitCommandLine(const std::wstring& cmd) {
    std::vector<std::wstring> out;
    std::wstring cur;
    bool inQuotes = false;
    bool hasToken = false;
    for (wchar_t ch : cmd) {
        if (ch == L'"') {
            inQuotes = !inQuotes;
            hasToken = true;
            continue;
        }
        if (!inQuotes && (ch == L' ' || ch == L'\t')) {
            if (hasToken) {
                out.push_back(cur);
                cur.clear();
                hasToken = false;
            }
            continue;
        }
        cur.push_back(ch);
        hasToken = true;
    }
    if (hasToken) out.push_back(cur);
    return out;
}

// 读取形如 --name=value 或 --name value 的参数值；不存在返回空串
inline std::wstring GetArgValue(const std::wstring& cmd, const std::wstring& name) {
    const std::vector<std::wstring> args = SplitCommandLine(cmd);
    const std::wstring prefix = name + L"=";
    for (size_t i = 0; i < args.size(); ++i) {
        if (args[i].size() > prefix.size() && EqualsIgnoreCase(args[i].substr(0, prefix.size()), prefix)) {
            return args[i].substr(prefix.size());
        }
        if (EqualsIgnoreCase(args[i], name) && i + 1 < args.size()) {
            return args[i + 1];
        }
    }
    return L"";
}

// 是否为 Antigravity IDE 的主（浏览器）进程：
// - 进程名必须是 Antigravity IDE.exe（桌面版 Antigravity.exe 与 CLI 不加载 VS Code 插件）
// - Electron 子进程（渲染/GPU/网络/扩展宿主等）命令行都带 --type=，主进程没有
// - ELECTRON_RUN_AS_NODE=1 表示以 Node 模式运行（IDE 命令行工具 antigravity-ide.cmd），不是界面进程
inline bool IsIdeMainProcess(const std::wstring& exeBaseName, const std::wstring& cmdLine, bool runAsNode) {
    if (runAsNode) return false;
    if (!EqualsIgnoreCase(exeBaseName, L"Antigravity IDE.exe")) return false;
    return cmdLine.find(L"--type=") == std::wstring::npos;
}

// 是否为桌面客户端 Antigravity.exe 的主（浏览器）进程：判定方式与 IDE 相同。
// 客户端的 Sidecar 以 ELECTRON_RUN_AS_NODE=1 + --import=… 运行同一个 exe，命令行里没有 --type=，
// 靠 runAsNode 排除；为防环境变量被清理，再排除带 Node 专用参数 --import= 的命令行。
inline bool IsClientMainProcess(const std::wstring& exeBaseName, const std::wstring& cmdLine, bool runAsNode) {
    if (runAsNode) return false;
    if (!EqualsIgnoreCase(exeBaseName, L"Antigravity.exe")) return false;
    if (cmdLine.find(L"--import=") != std::wstring::npos) return false;
    return cmdLine.find(L"--type=") == std::wstring::npos;
}

// 从 product.json 文本中读取 dataFolderName（用户数据目录名，如 ".antigravity-ide"）；读取失败返回默认值
inline std::string ParseDataFolderName(const std::string& productJson) {
    const std::string key = "\"dataFolderName\"";
    const size_t k = productJson.find(key);
    if (k != std::string::npos) {
        const size_t colon = productJson.find(':', k + key.size());
        const size_t q1 = colon == std::string::npos ? std::string::npos : productJson.find('"', colon + 1);
        const size_t q2 = q1 == std::string::npos ? std::string::npos : productJson.find('"', q1 + 1);
        if (q2 != std::string::npos && q2 > q1 + 1) {
            const std::string value = productJson.substr(q1 + 1, q2 - q1 - 1);
            // 只接受普通目录名，防止异常内容拼出越界路径
            if (value.find_first_of("\\/:*?<>|") == std::string::npos && value != "." && value != "..") return value;
        }
    }
    return ".antigravity-ide";
}

// extensions.json（VS Code 扩展清单）中是否登记了指定插件（大小写不敏感）
inline bool ExtensionsJsonHasId(std::string json, std::string id) {
    auto lower = [](std::string s) {
        std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
        return s;
    };
    return lower(json).find("\"" + lower(id) + "\"") != std::string::npos;
}

// 在线安装脚本地址，按顺序尝试：直连 GitHub 优先（8 秒超时，避免国内网络挂起百秒），失败再依次退镜像。
// 直连可用时用户完全绕开第三方镜像（镜像方能拿到脚本即可执行任意代码）。
// 镜像排序：gh-proxy.com 排在 wget.la 之前；wget.la 会改写脚本内的下载地址（尽管脚本入口会剥除注入前缀，
// 仍作为最后兜底）。
inline std::vector<std::wstring> OnlineScriptUrls() {
    return {
        L"https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1",
        L"https://gh-proxy.com/https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1",
        L"https://wget.la/https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1",
    };
}

// PowerShell 单引号字符串：内部的单引号写两次。PowerShell 把 ‘ ’ ‚ ‛（U+2018~U+201B）也当单引号，一并转义。
// 单引号内 $ 与反引号都不展开，路径原样传入
inline std::wstring QuotePsSingle(const std::wstring& s) {
    std::wstring out = L"'";
    for (wchar_t c : s) {
        out.push_back(c);
        if (c == L'\'' || (c >= 0x2018 && c <= 0x201B)) out.push_back(c);
    }
    out.push_back(L'\'');
    return out;
}

// 只装插件的在线安装命令（PowerShell 5.1 起可用，在可见终端中执行）：
// 依次尝试每个脚本地址（直连 GitHub 优先，8 秒超时后依次回退镜像），校验尾部标志并解析成功后打印实际来源并调用 -ExtensionOnly；
// extensionsDir / userDataDir 非空时透传，装到当前 IDE 实例实际使用的位置；
// injectedProxy 非空表示窗口进程已注入代理补丁（DLL 已确认 config.json 中的代理可连），脚本据此把“经该代理直连 GitHub”排在最前。
// 全程只用单引号，外层可直接放进 -Command "..."；try/catch 保证出错时窗口仍停留在 closePrompt，便于用户看到原因
inline std::wstring BuildOnlineInstallCommand(const std::wstring& installDir, const std::wstring& extensionsDir,
                                              const std::wstring& userDataDir, const std::wstring& injectedProxy,
                                              const std::wstring& closePrompt) {
    std::wstring callArgs = L" -ExtensionOnly -InstallDir " + QuotePsSingle(installDir);
    if (!extensionsDir.empty()) callArgs += L" -ExtensionsDir " + QuotePsSingle(extensionsDir);
    if (!userDataDir.empty()) callArgs += L" -UserDataDir " + QuotePsSingle(userDataDir);
    if (!injectedProxy.empty()) callArgs += L" -InjectedProxy " + QuotePsSingle(injectedProxy);

    // 逐个地址尝试：变量名不能叫 $script（PowerShell 保留自动变量，赋值无效）。
    // 使用 WebRequest 并设置 8000 ms 超时，避免国内直连 raw.githubusercontent.com 挂起近 100 秒（WebClient 默认超时）。
    // 先校验脚本尾部标志（exit $script:ExitCode 仅出现于脚本末尾，避免 .DESCRIPTION 里的示例误匹配截断响应），
    // 再在 try 内调用 Create 解析，确保 HTML 错误页或截断脚本会继续回退下一源；确认命中后打印实际来源 URL。
    std::wstring cmd = L"try { [Net.ServicePointManager]::SecurityProtocol=3072; $ps1=$null; foreach ($u in @(";
    const auto urls = OnlineScriptUrls();
    for (size_t i = 0; i < urls.size(); ++i) {
        if (i > 0) cmd += L",";
        cmd += QuotePsSingle(urls[i]);
    }
    cmd += L")) { try { $r=[Net.WebRequest]::Create($u); $r.Timeout=8000; $r.ReadWriteTimeout=8000; "
           L"$p=$r.GetResponse(); try { $t=(New-Object IO.StreamReader($p.GetResponseStream(),[Text.Encoding]::UTF8)).ReadToEnd() } "
           L"finally { $p.Dispose() }; "
           L"if ($t -and $t.Contains('exit $script:ExitCode')) { $ps1=[scriptblock]::Create($t); Write-Host $u -ForegroundColor DarkGray; break } } catch { } }; "
           L"if (-not $ps1) { throw " + QuotePsSingle(L"无法下载在线安装脚本（直连与镜像均失败，或返回内容不是完整安装脚本）") + L" }; "
           L"& $ps1" + callArgs +
           L" } catch { Write-Host $_ -ForegroundColor Red }; Read-Host " + QuotePsSingle(closePrompt);
    return cmd;
}

// 代理地址的展示形式（日志、确认框、脚本参数）：type://host:port，IPv6 地址加方括号
inline std::wstring FormatProxyAddress(const std::wstring& type, const std::wstring& host, int port) {
    const bool ipv6 = host.find(L':') != std::wstring::npos && !host.empty() && host.front() != L'[';
    return type + L"://" + (ipv6 ? L"[" + host + L"]" : host) + L":" + std::to_wstring(port);
}

}  // namespace IdeExtension
