// 会话摘要位：在 IDE 主进程启动最早期（DllMain）把 Electron 入口指向“钩子 + 原入口”。
//
// 为什么在 DLL 里做：宿主没有给插件开放聊天框标题行 / 输入框旁的扩展位，只能在宿主页面里插入元素；
// 由 IDE 主进程在 Agent 聊天页加载后执行注入脚本是唯一能做到“原位置显示”的办法。
// package.json 与 out/ 下新增的两个文件都不在 product.json 的完整性校验清单里，不会触发“安装已损坏”提示。
//
// 安全与回退：
// - 先写钩子与入口并回读校验，最后才改 package.json；任一步失败都保持原入口；
// - 改写前把原 package.json 备份为 package.json.agp-backup；入口文件里记录原入口，关闭功能时据此还原；
// - 已改写但入口文件丢失时，用标记 / 备份 / 默认 ./out/main.js 依次找回原入口重新生成，避免 IDE 起不来；
// - IDE 升级会覆盖 package.json，下次启动自动重新改写。

#include "ide/ConversationSummaryPatch.hpp"

#include <windows.h>

#include <string>
#include <vector>

#include "core/Config.hpp"
#include "core/Logger.hpp"
#include "ide/ConversationSummaryLogic.hpp"
#include "ide/IdeExtensionLogic.hpp"

namespace ConversationSummary {
namespace {

std::string ToUtf8(const std::wstring& w) {
    if (w.empty()) return "";
    const int len = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
    if (len <= 0) return "";
    std::string out(static_cast<size_t>(len), '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), static_cast<int>(w.size()), &out[0], len, nullptr, nullptr);
    return out;
}

std::wstring ToWide(const std::string& s) {
    if (s.empty()) return L"";
    const int len = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
    if (len <= 0) return L"";
    std::wstring out(static_cast<size_t>(len), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), &out[0], len);
    return out;
}

std::wstring ExePath() {
    std::vector<wchar_t> buf(MAX_PATH);
    for (;;) {
        const DWORD n = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
        if (n == 0) return L"";
        if (n < buf.size()) return std::wstring(buf.data(), n);
        if (buf.size() >= 32768) return L"";
        buf.resize(buf.size() * 2);
    }
}

std::wstring DirOf(const std::wstring& p) {
    const size_t i = p.find_last_of(L"\\/");
    return i == std::wstring::npos ? L"" : p.substr(0, i);
}

std::wstring BaseOf(const std::wstring& p) {
    const size_t i = p.find_last_of(L"\\/");
    return i == std::wstring::npos ? p : p.substr(i + 1);
}

bool IsFile(const std::wstring& p) {
    const DWORD a = GetFileAttributesW(p.c_str());
    return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

bool RunAsNode() {
    return GetEnvironmentVariableW(L"ELECTRON_RUN_AS_NODE", nullptr, 0) > 0;
}

// 读取小文件；文件不存在或超过上限时 ok=false
std::string ReadAll(const std::wstring& path, DWORD maxBytes, bool* ok) {
    *ok = false;
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return "";
    std::string out;
    char buf[8192];
    DWORD got = 0;
    bool failed = false;
    for (;;) {
        if (!ReadFile(h, buf, sizeof(buf), &got, nullptr)) { failed = true; break; }
        if (got == 0) break;
        out.append(buf, got);
        if (out.size() > maxBytes) { failed = true; break; }
    }
    CloseHandle(h);
    *ok = !failed;
    return failed ? "" : out;
}

// 先写同目录临时文件再原子替换，避免写到一半时 IDE 读到残缺文件
bool WriteAtomic(const std::wstring& path, const std::string& data) {
    const std::wstring tmp = path + L".agp-tmp";
    HANDLE h = CreateFileW(tmp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    size_t off = 0;
    bool ok = true;
    while (off < data.size()) {
        DWORD wrote = 0;
        // windows.h 的 min 宏会干扰 std::min，这里手写分块上限
        const size_t left = data.size() - off;
        const DWORD chunk = static_cast<DWORD>(left > (1u << 20) ? (1u << 20) : left);
        if (!WriteFile(h, data.data() + off, chunk, &wrote, nullptr) || wrote == 0) { ok = false; break; }
        off += wrote;
    }
    if (ok) FlushFileBuffers(h);
    CloseHandle(h);
    if (ok) ok = MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) != 0;
    if (!ok) DeleteFileW(tmp.c_str());
    return ok;
}

// 内容不同才写；写后回读确认
bool EnsureContent(const std::wstring& path, const std::string& content, bool* changed) {
    bool ok = false;
    const std::string cur = ReadAll(path, 4u << 20, &ok);
    if (ok && cur == content) { *changed = false; return true; }
    *changed = true;
    if (!WriteAtomic(path, content)) return false;
    const std::string back = ReadAll(path, 4u << 20, &ok);
    return ok && back == content;
}

// 已改写状态下找回原入口文件名：入口标记 → 备份里的 main → 默认 main.js
std::string RecoverOriginalName(const std::wstring& appDir, const std::wstring& outDir, const std::wstring& entryPath) {
    bool ok = false;
    std::string name = OriginalMainFileName(OriginalMainFromEntry(ReadAll(entryPath, 64u * 1024, &ok)));
    if (name.empty()) {
        const std::string backup = ReadAll(appDir + L"\\package.json.agp-backup", 1u << 20, &ok);
        if (ok) name = OriginalMainFileName(TopLevelString(backup, "main"));
    }
    if (name.empty()) name = "main.js";
    return IsFile(outDir + L"\\" + ToWide(name)) ? name : "";
}

void Apply() {
    const std::wstring exe = ExePath();
    const wchar_t* cmd = GetCommandLineW();
    if (exe.empty() || !IdeExtension::IsIdeMainProcess(BaseOf(exe), cmd ? cmd : L"", RunAsNode())) return;

    const std::wstring appDir = DirOf(exe) + L"\\resources\\app";
    const std::wstring outDir = appDir + L"\\out";
    const std::wstring pkgPath = appDir + L"\\package.json";
    const std::wstring entryPath = outDir + L"\\" + ToWide(EntryFileName());
    const std::wstring hookPath = outDir + L"\\" + ToWide(HookFileName());

    bool ok = false;
    const std::string pkg = ReadAll(pkgPath, 1u << 20, &ok);
    if (!ok || pkg.empty()) {
        Core::Logger::Warn("会话摘要位：读取 IDE 的 package.json 失败，跳过：" + ToUtf8(pkgPath));
        return;
    }
    const std::string main = TopLevelString(pkg, "main");
    const bool patched = main == EntryMain();

    if (!Core::Config::Instance().uiConversationSummary) {
        if (patched) {
            const std::string name = RecoverOriginalName(appDir, outDir, entryPath);
            std::string restored;
            if (name.empty() || !ReplaceTopLevelString(pkg, "main", "./out/" + name, &restored) || !WriteAtomic(pkgPath, restored)) {
                Core::Logger::Warn("会话摘要位：已关闭，但还原 IDE 入口失败（保留现状，钩子仍可正常加载原入口）");
                return;
            }
            Core::Logger::Info("会话摘要位：已关闭，IDE 入口已还原为 ./out/" + name);
        }
        DeleteFileW(entryPath.c_str());
        DeleteFileW(hookPath.c_str());
        return;
    }

    std::string originalName;
    if (patched) {
        originalName = RecoverOriginalName(appDir, outDir, entryPath);
        if (originalName.empty()) {
            Core::Logger::Warn("会话摘要位：IDE 入口已改写但找不到原入口文件，跳过（请检查 resources/app/out）");
            return;
        }
    } else {
        originalName = OriginalMainFileName(main);
        if (originalName.empty() || !IsFile(outDir + L"\\" + ToWide(originalName))) {
            Core::Logger::Warn("会话摘要位：IDE 入口不是预期格式（main=" + main + "），为安全起见不改写");
            return;
        }
    }

    // 先写两段脚本（回读校验），全部成功后才改 package.json
    bool hookChanged = false, entryChanged = false;
    if (!EnsureContent(hookPath, HookScript(), &hookChanged) ||
        !EnsureContent(entryPath, BuildEntryScript(originalName), &entryChanged)) {
        Core::Logger::Warn("会话摘要位：写入主进程钩子失败（安装目录可能只读），保持 IDE 原入口：" + ToUtf8(outDir));
        return;
    }
    if (patched) {
        if (hookChanged || entryChanged) Core::Logger::Info("会话摘要位：主进程钩子已更新到当前 DLL 版本");
        return;
    }

    std::string next;
    if (!ReplaceTopLevelString(pkg, "main", EntryMain(), &next)) return;
    if (!WriteAtomic(appDir + L"\\package.json.agp-backup", pkg)) {
        Core::Logger::Warn("会话摘要位：备份 package.json 失败，保持 IDE 原入口");
        return;
    }
    if (!WriteAtomic(pkgPath, next)) {
        Core::Logger::Warn("会话摘要位：改写 package.json 失败，保持 IDE 原入口");
        return;
    }
    Core::Logger::Info("会话摘要位：IDE 入口已指向 " + std::string(EntryMain()) + "（原入口 ./out/" + originalName +
                       "，关闭方法：config.json 设置 ui.conversation_summary=false 后重启 IDE）");
}

}  // namespace

void ApplyAtStartup() {
    try {
        Apply();
    } catch (...) {
        Core::Logger::Warn("会话摘要位：处理 IDE 入口时发生异常，已跳过");
    }
}

}  // namespace ConversationSummary
