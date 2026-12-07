#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include "UpdateChecker.hpp"

#include <windows.h>
#include <winhttp.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cstdint>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "../core/Config.hpp"
#include "../core/Logger.hpp"
#include "ReleaseSums.hpp"

namespace {
    constexpr const char* kLatestReleaseApiUrl = "https://api.github.com/repos/yuaotian/antigravity-proxy/releases/latest";
    constexpr const char* kDefaultReleasePage = "https://github.com/yuaotian/antigravity-proxy/releases/latest";
    // API 不可用时的兜底：最新 Release 的校验清单（Release 下载路径，GitHub 302 跳到资产地址，WinHTTP 自动跟随）
    constexpr const char* kLatestSumsUrl = "https://github.com/yuaotian/antigravity-proxy/releases/latest/download/SHA256SUMS.txt";
    constexpr const char* kReleaseTagPagePrefix = "https://github.com/yuaotian/antigravity-proxy/releases/tag/";
    constexpr DWORD kMaxResponseBytes = 1024 * 1024;

    std::atomic<bool> g_started{false};

    struct LatestReleaseInfo {
        std::string tagName;
        std::string name;
        std::string htmlUrl;
        std::string body;
    };

    static std::wstring Utf8ToWide(const std::string& input) {
        if (input.empty()) return L"";
        int len = MultiByteToWideChar(CP_UTF8, 0, input.c_str(), -1, nullptr, 0);
        if (len <= 0) return L"";
        std::wstring result((size_t)len, L'\0');
        MultiByteToWideChar(CP_UTF8, 0, input.c_str(), -1, &result[0], len);
        if (!result.empty() && result.back() == L'\0') result.pop_back();
        return result;
    }

    static std::string TrimAscii(std::string s) {
        auto isWs = [](unsigned char c) { return std::isspace(c) != 0; };
        size_t begin = 0;
        while (begin < s.size() && isWs((unsigned char)s[begin])) begin++;
        size_t end = s.size();
        while (end > begin && isWs((unsigned char)s[end - 1])) end--;
        return s.substr(begin, end - begin);
    }

    static std::string NormalizeVersionText(std::string version) {
        version = TrimAscii(version);
        if (!version.empty() && (version[0] == 'v' || version[0] == 'V')) {
            version.erase(version.begin());
        }
        return version;
    }

    static std::vector<int> ParseVersionParts(std::string version) {
        version = NormalizeVersionText(version);
        std::vector<int> parts;
        size_t i = 0;
        while (i < version.size()) {
            while (i < version.size() && !std::isdigit((unsigned char)version[i])) i++;
            if (i >= version.size()) break;
            int value = 0;
            bool any = false;
            while (i < version.size() && std::isdigit((unsigned char)version[i])) {
                any = true;
                value = value * 10 + (version[i] - '0');
                i++;
            }
            if (any) parts.push_back(value);
            if (parts.size() >= 4) break;
        }
        return parts;
    }

    static int CompareVersions(const std::string& current, const std::string& latest) {
        const auto a = ParseVersionParts(current);
        const auto b = ParseVersionParts(latest);
        if (a.empty() || b.empty()) return 0;
        const size_t n = (std::max)(a.size(), b.size());
        for (size_t i = 0; i < n; ++i) {
            const int av = i < a.size() ? a[i] : 0;
            const int bv = i < b.size() ? b[i] : 0;
            if (av < bv) return -1;
            if (av > bv) return 1;
        }
        return 0;
    }

    static std::string TruncateForDialog(std::string text, size_t maxLen) {
        text = TrimAscii(text);
        if (text.size() <= maxLen) return text;
        return text.substr(0, maxLen) + "\n...";
    }

    static std::string JoinMirrorUrl(std::string mirror, const std::string& targetUrl) {
        mirror = TrimAscii(mirror);
        if (mirror.empty()) return "";
        if (mirror.back() != '/') mirror.push_back('/');
        return mirror + targetUrl;
    }

    static std::string GetUpdateNotifyMarkerPath() {
        const std::string logDir = Core::Logger::GetLogDirectoryPath();
        if (logDir.empty()) return "";
        return logDir + "\\update-notify.marker";
    }

    static bool HasNotifiedRelease(const std::string& tagName) {
        const auto& config = Core::Config::Instance();
        if (!config.updates.notify_once) return false;
        const std::string markerPath = GetUpdateNotifyMarkerPath();
        if (markerPath.empty()) return false;
        std::ifstream f(markerPath);
        if (!f.is_open()) return false;
        std::string saved;
        std::getline(f, saved);
        return TrimAscii(saved) == TrimAscii(tagName);
    }

    static void MarkReleaseNotified(const std::string& tagName) {
        const auto& config = Core::Config::Instance();
        if (!config.updates.notify_once) return;
        const std::string markerPath = GetUpdateNotifyMarkerPath();
        if (markerPath.empty()) return;
        std::ofstream f(markerPath, std::ios::out | std::ios::trunc);
        if (f.is_open()) {
            f << TrimAscii(tagName) << "\n";
        }
    }

    static bool ReadWinHttpResponse(HINTERNET request, std::string* out) {
        if (!out) return false;
        out->clear();
        for (;;) {
            DWORD available = 0;
            if (!WinHttpQueryDataAvailable(request, &available)) {
                Core::Logger::Warn("[更新] 查询响应数据失败, err=" + std::to_string(GetLastError()));
                return false;
            }
            if (available == 0) break;
            if (out->size() + available > kMaxResponseBytes) {
                Core::Logger::Warn("[更新] GitHub Release 响应过大，已放弃解析");
                return false;
            }
            std::string chunk(available, '\0');
            DWORD read = 0;
            if (!WinHttpReadData(request, &chunk[0], available, &read)) {
                Core::Logger::Warn("[更新] 读取响应数据失败, err=" + std::to_string(GetLastError()));
                return false;
            }
            chunk.resize(read);
            out->append(chunk);
        }
        return true;
    }

    static bool QueryHttpsJson(const std::string& url, bool allowInsecureCertificate, const std::string& sourceName, std::string* responseBody) {
        const auto& config = Core::Config::Instance();
        const std::wstring wideUrl = Utf8ToWide(url);
        if (wideUrl.empty()) return false;

        URL_COMPONENTS parts{};
        parts.dwStructSize = sizeof(parts);
        parts.dwSchemeLength = (DWORD)-1;
        parts.dwHostNameLength = (DWORD)-1;
        parts.dwUrlPathLength = (DWORD)-1;
        parts.dwExtraInfoLength = (DWORD)-1;
        if (!WinHttpCrackUrl(wideUrl.c_str(), 0, 0, &parts) ||
            parts.nScheme != INTERNET_SCHEME_HTTPS ||
            parts.dwHostNameLength == 0) {
            Core::Logger::Warn("[更新] URL 解析失败或非 HTTPS: " + sourceName);
            return false;
        }

        const std::wstring host(parts.lpszHostName, parts.dwHostNameLength);
        std::wstring path(parts.lpszUrlPath ? std::wstring(parts.lpszUrlPath, parts.dwUrlPathLength) : L"/");
        if (parts.lpszExtraInfo && parts.dwExtraInfoLength > 0) {
            path.append(parts.lpszExtraInfo, parts.dwExtraInfoLength);
        }
        if (path.empty()) path = L"/";

        HINTERNET session = WinHttpOpen(
            L"antigravity-proxy-update-check/1.0",
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            WINHTTP_NO_PROXY_NAME,
            WINHTTP_NO_PROXY_BYPASS,
            0
        );
        if (!session) {
            Core::Logger::Warn("[更新] WinHttpOpen 失败, err=" + std::to_string(GetLastError()));
            return false;
        }

        WinHttpSetTimeouts(
            session,
            config.updates.timeout_ms,
            config.updates.timeout_ms,
            config.updates.timeout_ms,
            config.updates.timeout_ms
        );

        HINTERNET connect = WinHttpConnect(session, host.c_str(), parts.nPort, 0);
        if (!connect) {
            Core::Logger::Warn("[更新] WinHttpConnect 失败, source=" + sourceName + ", err=" + std::to_string(GetLastError()));
            WinHttpCloseHandle(session);
            return false;
        }

        HINTERNET request = WinHttpOpenRequest(
            connect,
            L"GET",
            path.c_str(),
            nullptr,
            WINHTTP_NO_REFERER,
            WINHTTP_DEFAULT_ACCEPT_TYPES,
            WINHTTP_FLAG_SECURE
        );
        if (!request) {
            Core::Logger::Warn("[更新] WinHttpOpenRequest 失败, err=" + std::to_string(GetLastError()));
            WinHttpCloseHandle(connect);
            WinHttpCloseHandle(session);
            return false;
        }

        if (allowInsecureCertificate) {
            // 仅用于用户显式配置的 GitHub 代理站，容忍代理站证书链异常；直连 GitHub 不使用该放宽策略。
            DWORD flags =
                SECURITY_FLAG_IGNORE_UNKNOWN_CA |
                SECURITY_FLAG_IGNORE_CERT_CN_INVALID |
                SECURITY_FLAG_IGNORE_CERT_DATE_INVALID |
                SECURITY_FLAG_IGNORE_CERT_WRONG_USAGE;
            WinHttpSetOption(request, WINHTTP_OPTION_SECURITY_FLAGS, &flags, sizeof(flags));
        }

        const wchar_t* headers =
            L"Accept: application/vnd.github+json\r\n"
            L"X-GitHub-Api-Version: 2022-11-28\r\n"
            L"User-Agent: antigravity-proxy-update-check\r\n";

        bool ok = WinHttpSendRequest(
            request,
            headers,
            (DWORD)-1L,
            WINHTTP_NO_REQUEST_DATA,
            0,
            0,
            0
        ) != FALSE;
        if (ok) {
            ok = WinHttpReceiveResponse(request, nullptr) != FALSE;
        }
        if (!ok) {
            Core::Logger::Warn("[更新] 请求失败, source=" + sourceName + ", err=" + std::to_string(GetLastError()));
            WinHttpCloseHandle(request);
            WinHttpCloseHandle(connect);
            WinHttpCloseHandle(session);
            return false;
        }

        DWORD status = 0;
        DWORD statusSize = sizeof(status);
        if (!WinHttpQueryHeaders(
                request,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                WINHTTP_HEADER_NAME_BY_INDEX,
                &status,
                &statusSize,
                WINHTTP_NO_HEADER_INDEX) ||
            status != 200) {
            // 同一函数也用于读取校验清单，日志带上来源便于区分（API 匿名限流时这里是 403）
            Core::Logger::Warn("[更新] 状态码异常: " + std::to_string(status) + ", source=" + sourceName);
            WinHttpCloseHandle(request);
            WinHttpCloseHandle(connect);
            WinHttpCloseHandle(session);
            return false;
        }

        ok = ReadWinHttpResponse(request, responseBody);
        WinHttpCloseHandle(request);
        WinHttpCloseHandle(connect);
        WinHttpCloseHandle(session);
        return ok;
    }

    static bool ParseLatestRelease(const std::string& body, LatestReleaseInfo* out) {
        if (!out) return false;
        auto json = nlohmann::json::parse(body, nullptr, false);
        if (json.is_discarded() || !json.is_object()) {
            Core::Logger::Warn("[更新] GitHub Release JSON 解析失败");
            return false;
        }
        out->tagName = json.value("tag_name", "");
        out->name = json.value("name", "");
        out->htmlUrl = json.value("html_url", "");
        out->body = json.value("body", "");
        if (out->tagName.empty()) {
            Core::Logger::Warn("[更新] GitHub Release JSON 缺少 tag_name");
            return false;
        }
        if (out->htmlUrl.empty()) {
            out->htmlUrl = kDefaultReleasePage;
        }
        return true;
    }

    // 内容校验：代理站出错时可能返回 200 + 错误页，校验不过就换下一个源
    static bool IsReleaseJson(const std::string& body) {
        LatestReleaseInfo tmp;
        return ParseLatestRelease(body, &tmp);
    }

    static bool HasSumsTag(const std::string& body) {
        return !ReleaseSums::ParseLatestTag(body).empty();
    }

    // 依次尝试 GitHub 直连与各代理站（顺序同 updates.mirrors），返回第一个内容合格的响应；what 仅用于日志
    static bool QueryViaRoutes(const std::string& url, const std::string& what, bool (*isValid)(const std::string&), std::string* responseBody) {
        if (QueryHttpsJson(url, false, "github " + what, responseBody)) {
            if (isValid(*responseBody)) {
                Core::Logger::Info("[更新] 已通过 GitHub 直连获取" + what);
                return true;
            }
            Core::Logger::Warn("[更新] GitHub 直连返回的" + what + "无效，换下一个源");
        }

        const auto& config = Core::Config::Instance();
        for (const auto& mirror : config.updates.mirrors) {
            const std::string mirrorUrl = JoinMirrorUrl(mirror, url);
            if (mirrorUrl.empty()) continue;
            if (!QueryHttpsJson(mirrorUrl, config.updates.allow_insecure_mirrors, "mirror=" + mirror + " " + what, responseBody)) continue;
            if (isValid(*responseBody)) {
                Core::Logger::Info("[更新] 已通过 GitHub 代理站获取" + what + ": " + mirror);
                return true;
            }
            Core::Logger::Warn("[更新] 代理站返回的" + what + "无效，换下一个源: " + mirror);
        }
        return false;
    }

    // 获取最新版本：优先 Release API（带发布说明，弹窗里展示）；API 全部失败（匿名限流 403、代理站不转发 API）时，
    // 改读最新 Release 的 SHA256SUMS.txt，从资产文件名解析 tag（Release 下载路径不占 API 配额，只能下载 Release 的代理站也可用）。
    // 兜底时拿不到发布说明，弹窗只显示版本号，「打开页面」跳到该版本的 Release 页
    static bool QueryLatestRelease(LatestReleaseInfo* out) {
        std::string body;
        if (QueryViaRoutes(kLatestReleaseApiUrl, "Release 信息", IsReleaseJson, &body)) {
            return ParseLatestRelease(body, out);
        }

        Core::Logger::Info("[更新] Release API 不可用，改读发布校验清单获取最新版本");
        if (!QueryViaRoutes(kLatestSumsUrl, "发布校验清单", HasSumsTag, &body)) return false;
        const std::string tag = ReleaseSums::ParseLatestTag(body);
        out->tagName = tag;
        out->name = tag;
        out->htmlUrl = std::string(kReleaseTagPagePrefix) + tag;
        out->body.clear();
        return true;
    }

    static void OpenReleasePage(const std::string& url) {
        const std::wstring wideUrl = Utf8ToWide(url.empty() ? kDefaultReleasePage : url);
        if (wideUrl.empty()) return;
        HMODULE shell32 = LoadLibraryW(L"shell32.dll");
        if (!shell32) return;
        using ShellExecuteWFn = HINSTANCE (WINAPI*)(HWND, LPCWSTR, LPCWSTR, LPCWSTR, LPCWSTR, INT);
        auto shellExecuteW = reinterpret_cast<ShellExecuteWFn>(GetProcAddress(shell32, "ShellExecuteW"));
        if (shellExecuteW) {
            shellExecuteW(nullptr, L"open", wideUrl.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
        }
        FreeLibrary(shell32);
    }

    static void ShowUpdateDialog(const LatestReleaseInfo& release, const std::string& currentVersion) {
        HMODULE user32 = LoadLibraryW(L"user32.dll");
        if (!user32) return;
        using MessageBoxWFn = int (WINAPI*)(HWND, LPCWSTR, LPCWSTR, UINT);
        auto messageBoxW = reinterpret_cast<MessageBoxWFn>(GetProcAddress(user32, "MessageBoxW"));
        if (!messageBoxW) {
            FreeLibrary(user32);
            return;
        }

        std::ostringstream oss;
        oss << "检测到 Antigravity-Proxy 新版本。\n\n"
            << "当前版本: " << currentVersion << "\n"
            << "最新版本: " << release.tagName << "\n";
        if (!release.name.empty() && release.name != release.tagName) {
            oss << "发布名称: " << release.name << "\n";
        }
        if (!release.body.empty()) {
            oss << "\n发布说明:\n" << TruncateForDialog(release.body, 900) << "\n";
        }
        oss << "\n是否打开 GitHub Release 页面下载？";

        const std::wstring message = Utf8ToWide(oss.str());
        const int result = messageBoxW(
            nullptr,
            message.c_str(),
            L"Antigravity-Proxy 更新提示",
            MB_YESNO | MB_ICONINFORMATION | MB_TOPMOST | MB_SETFOREGROUND
        );
        FreeLibrary(user32);

        if (result == IDYES) {
            OpenReleasePage(release.htmlUrl.empty() ? kDefaultReleasePage : release.htmlUrl);
        }
    }

    static DWORD WINAPI UpdateCheckThreadProc(LPVOID) {
        const auto& config = Core::Config::Instance();
        const int delayMs = config.updates.check_delay_ms > 0 ? config.updates.check_delay_ms : 15000;
        Sleep((DWORD)delayMs);

        Core::Logger::Info("[更新] 后台 GitHub Release 检查已启动");
        // API 与校验清单兜底都失败才静默跳过（内容已在 QueryViaRoutes 里逐源校验）
        LatestReleaseInfo release;
        if (!QueryLatestRelease(&release)) {
            Core::Logger::Info("[更新] 未能获取最新版本信息（Release API 与发布校验清单均失败），本次静默跳过");
            return 0;
        }

        const std::string currentVersion = NormalizeVersionText(config.buildVersion.empty() ? "0" : config.buildVersion);
        const int cmp = CompareVersions(currentVersion, release.tagName);
        Core::Logger::Info("[更新] 当前版本=" + currentVersion + ", 最新版本=" + release.tagName);
        if (cmp >= 0) {
            return 0;
        }
        if (HasNotifiedRelease(release.tagName)) {
            Core::Logger::Info("[更新] 新版本 " + release.tagName + " 已提醒过，本次不重复弹窗");
            return 0;
        }

        ShowUpdateDialog(release, currentVersion);
        MarkReleaseNotified(release.tagName);
        return 0;
    }
}

namespace UpdateChecker {
    void StartAsync() {
        const auto& config = Core::Config::Instance();
        if (!config.updates.enabled) {
            if (Core::Logger::IsEnabled(Core::LogLevel::Debug)) {
                Core::Logger::Debug("[更新] 自动更新检查未启用。如需开启，请设置 updates.enabled=true。");
            }
            return;
        }
        bool expected = false;
        if (!g_started.compare_exchange_strong(expected, true)) {
            return;
        }

        HANDLE hThread = CreateThread(nullptr, 0, UpdateCheckThreadProc, nullptr, 0, nullptr);
        if (hThread) {
            CloseHandle(hThread);
        } else {
            g_started.store(false);
            Core::Logger::Warn("[更新] 启动后台更新检查线程失败, err=" + std::to_string(GetLastError()));
        }
    }
}
