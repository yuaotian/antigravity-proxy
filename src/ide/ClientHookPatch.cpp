// 桌面客户端主进程钩子：在客户端主进程启动最早期（DllMain）让主进程先加载钩子、再加载原入口（方案 B 等长改写 app.asar 的 main，方案 A 生成 resources/app/ 覆盖目录）。
//
// 为什么在 DLL 里做：客户端主界面原本只能经调试端口（CDP）注入翻译，必须带 --remote-debugging-port 启动；
// 由主进程自己在页面加载后执行脚本，任何方式打开客户端都能自动生效，且不需要开放调试端口。
//
// 两种方式（客户端目录 config.json 的 ui.client_hook_mode）：
// - asar（方案 B，默认）：等长改写 app.asar 内 package.json 的 main，指向 resources/agp-m.cjs；
//   先写入口、钩子与备份记录并回读校验，最后才改 app.asar，改写失败自动回滚；关闭或切换方式时据备份记录还原；
//   客户端升级覆盖 app.asar 后下次启动自动重新改写；原 main 比新值短（无法等长改写）时放弃并提示改用 overlay；
// - overlay（方案 A；实测 Antigravity 2.36.0 / Electron 44.9.1 启动时不会加载 resources/app，该方式在当前客户端不生效）：只在 resources/app/ 下写三个文件，app.asar 一个字节都不改，删除该目录即完全还原；
//   先写钩子与入口并回读校验，最后才写 package.json（Electron 以它是否存在决定是否走覆盖目录）；
//   每次启动从 app.asar 读取原 package.json 重新生成；resources/app/ 已存在但不带本工具标记时一律不碰。
// 两种方式互斥：切换时先还原 asar、再处理覆盖目录；多个客户端进程同时启动时用命名互斥体串行处理。

#include "ide/ClientHookPatch.hpp"

#include <windows.h>

#include <string>

#include "core/Config.hpp"
#include "core/Logger.hpp"
#include "ide/ClientHookAsarLogic.hpp"
#include "ide/ClientHookLogic.hpp"
#include "ide/IdeExtensionLogic.hpp"
#include "ide/PatchFileUtil.hpp"

namespace ClientHook {
namespace {

using namespace PatchFile;

// 读取 app.asar 顶层 package.json 原文；absOffset 非空时返回它在文件里的绝对偏移（方案 B 原地改写用）
bool ReadAsarPackageJson(const std::wstring& asarPath, std::string* out, uint64_t* absOffset = nullptr) {
    std::string head;
    if (!ReadAt(asarPath, 0, 16, &head)) return false;
    AsarPrefix prefix;
    if (!ParseAsarPrefix(head, &prefix)) return false;
    std::string header;
    if (!ReadAt(asarPath, 16, prefix.jsonLen, &header)) return false;
    uint64_t offset = 0;
    uint32_t size = 0;
    if (!FindAsarFile(header, "package.json", &offset, &size)) return false;
    if (absOffset) *absOffset = prefix.dataStart + offset;
    return ReadAt(asarPath, prefix.dataStart + offset, size, out);
}

// resources/app 已存在且不是本工具生成：Electron 会优先加载它，app.asar 方式在这种情况下不起作用，也不应去碰它
bool HasForeignApp(const std::wstring& appDir) {
    if (!IsDir(appDir)) return false;
    bool hasPkg = false;
    const std::string cur = ReadAll(appDir + L"\\package.json", 1u << 20, &hasPkg);
    return !(hasPkg ? IsOurOverride(cur) : IsFile(appDir + L"\\" + ToWide(EntryFileName())));
}

// 多个客户端进程可能同时启动：用命名互斥体串行处理，避免同时改写 app.asar（最多等 3 秒，等不到就放弃本次处理）
class StartupLock {
public:
    StartupLock() {
        h_ = CreateMutexW(nullptr, FALSE, L"Local\\AntigravityProxyClientHookApply");
        if (h_) {
            const DWORD r = WaitForSingleObject(h_, 3000);
            held_ = (r == WAIT_OBJECT_0 || r == WAIT_ABANDONED);
        }
    }
    ~StartupLock() {
        if (!h_) return;
        if (held_) ReleaseMutex(h_);
        CloseHandle(h_);
    }
    StartupLock(const StartupLock&) = delete;
    StartupLock& operator=(const StartupLock&) = delete;
    bool held() const { return held_; }

private:
    HANDLE h_ = nullptr;
    bool held_ = false;
};

// 把数据原位写回 app.asar 的指定偏移并回读确认（长度必须与原内容相同，文件总长与头部偏移都不变）
bool PatchAsarAt(const std::wstring& asarPath, uint64_t abs, const std::string& data) {
    if (!WriteAt(asarPath, abs, data)) return false;
    std::string back;
    return ReadAt(asarPath, abs, static_cast<DWORD>(data.size()), &back) && back == data;
}

// 删除方案 B 的三个产物（入口、钩子、备份记录）；调用方保证 app.asar 里的 main 已不指向入口
void RemoveAsarFiles(const std::wstring& resDir) {
    DeleteFileW((resDir + L"\\" + ToWide(AsarEntryFileName())).c_str());
    DeleteFileW((resDir + L"\\" + ToWide(HookFileName())).c_str());
    DeleteFileW((resDir + L"\\" + ToWide(AsarBackupFileName())).c_str());
}

// 删除本工具生成的覆盖目录：先删 package.json（之后 Electron 立即回到 app.asar），再删两段脚本，最后删空目录
void RemoveOverride(const std::wstring& appDir) {
    DeleteFileW((appDir + L"\\package.json").c_str());
    DeleteFileW((appDir + L"\\" + ToWide(EntryFileName())).c_str());
    DeleteFileW((appDir + L"\\" + ToWide(HookFileName())).c_str());
    RemoveDirectoryW(appDir.c_str());  // 目录里还有别的文件时删除失败，保持原样
}

// 方案 B（asar）：want=true 时让 app.asar 内 package.json 的 main 指向 resources/agp-m.cjs；want=false 时还原并清理产物。
// 返回 true 表示 app.asar 里的 main 目前仍指向本工具入口（改写生效，或想还原却没成功），调用方据此避免同时生成覆盖目录。
bool ApplyAsar(const std::wstring& resDir, const std::wstring& asarPath, bool want) {
    const std::wstring appDir = resDir + L"\\app";
    const std::wstring entryPath = resDir + L"\\" + ToWide(AsarEntryFileName());
    const std::wstring hookPath = resDir + L"\\" + ToWide(HookFileName());
    const std::wstring backupPath = resDir + L"\\" + ToWide(AsarBackupFileName());

    std::string pkg;
    uint64_t abs = 0;
    if (!ReadAsarPackageJson(asarPath, &pkg, &abs)) {
        if (want) Core::Logger::Warn("客户端钩子：读取 app.asar 中的 package.json 失败或格式不符，asar 方式已跳过：" + ToUtf8(asarPath));
        return false;
    }
    const bool patched = IsAsarPatched(pkg);

    // 已改写时找回 main 原文：备份记录优先，其次入口脚本的标记行
    std::string raw;
    if (patched) {
        bool ok = false;
        raw = ParseAsarBackup(ReadAll(backupPath, 64u * 1024, &ok));
        if (raw.empty()) raw = RawMainFromAsarEntry(ReadAll(entryPath, 64u * 1024, &ok));
    }

    if (!want) {
        if (patched) {
            std::string restored;
            if (raw.empty() || !RestoreAsarMain(pkg, raw, &restored)) {
                Core::Logger::Warn("客户端钩子：需要还原 app.asar 的入口，但找不到原入口记录或文件已被改动，保持现状（入口脚本仍会正常加载原入口）");
                return true;
            }
            if (!PatchAsarAt(asarPath, abs, restored)) {
                PatchAsarAt(asarPath, abs, pkg);  // 写到一半失败时尽力写回改写后的内容，保持文件可解析
                Core::Logger::Warn("客户端钩子：还原 app.asar 的入口失败（文件可能被占用或只读），保持现状（入口脚本仍会正常加载原入口）");
                return true;
            }
            RemoveAsarFiles(resDir);
            Core::Logger::Info("客户端钩子：app.asar 的入口已还原为 " + raw + "，已删除 resources\\agp-m.cjs 等产物");
            return false;
        }
        // app.asar 已是原样（例如客户端升级覆盖过）：清掉残留的入口、钩子与备份记录
        if (IsFile(entryPath) || IsFile(backupPath)) {
            RemoveAsarFiles(resDir);
            Core::Logger::Info("客户端钩子：app.asar 已是原样，已清理 resources 下残留的入口与备份记录");
        }
        return false;
    }

    // resources\\app 被别人占着时 Electron 会优先加载它，asar 方式不会生效，也不应去碰它
    if (HasForeignApp(appDir)) {
        Core::Logger::Warn("客户端钩子：resources\\app 已存在且不是本工具生成，Electron 会优先加载它，asar 方式不会生效，已跳过：" + ToUtf8(appDir));
        return patched;
    }

    bool hookChanged = false, entryChanged = false, backupChanged = false;
    if (!patched) {
        std::string next;
        if (!BuildAsarPatch(pkg, &next, &raw)) {
            Core::Logger::Warn("客户端钩子：app.asar 内 package.json 的 main 无法等长改写（缺少字符串 main、不是预期格式，或比 " + std::string(AsarEntryMain()) +
                               " 还短），已跳过；可在 config.json 设置 ui.client_hook_mode=overlay 改用覆盖目录方式");
            return false;
        }
        // 先写入口、钩子与备份记录（回读校验），全部成功后才改 app.asar
        if (!EnsureContent(hookPath, HookScript(), &hookChanged) || !EnsureContent(entryPath, BuildAsarEntryScript(raw), &entryChanged) ||
            !EnsureContent(backupPath, BuildAsarBackup(raw), &backupChanged)) {
            RemoveAsarFiles(resDir);
            Core::Logger::Warn("客户端钩子：写入 resources 下的入口脚本失败（安装目录可能只读），app.asar 保持原样：" + ToUtf8(resDir));
            return false;
        }
        if (!PatchAsarAt(asarPath, abs, next)) {
            // 改写失败：先把原内容写回；写回也失败时保留入口文件（main 可能已指向它），避免客户端起不来
            const bool rolledBack = PatchAsarAt(asarPath, abs, pkg);
            if (rolledBack) RemoveAsarFiles(resDir);
            Core::Logger::Warn(std::string("客户端钩子：改写 app.asar 失败（文件可能被占用或只读），") +
                               (rolledBack ? "已回滚，客户端从原入口启动" : "回滚也失败，已保留入口脚本以保证可启动"));
            return !rolledBack;
        }
        Core::Logger::Info("客户端钩子：app.asar 的 main 已等长改写为 " + std::string(AsarEntryMain()) + "（原入口 " + raw +
                           "；关闭方法：客户端目录 config.json 设置 ui.client_hook=false 后重启客户端）");
        return true;
    }

    // 已改写：入口、钩子与备份记录与当前 DLL 版本保持一致（入口丢失时据备份记录重新生成）
    if (raw.empty()) {
        Core::Logger::Warn("客户端钩子：app.asar 的入口已改写，但入口脚本与备份记录都找不到原入口，无法自动修复；客户端可能无法启动，请重装客户端或手动还原 app.asar 内 package.json 的 main");
        return true;
    }
    if (!EnsureContent(hookPath, HookScript(), &hookChanged) || !EnsureContent(entryPath, BuildAsarEntryScript(raw), &entryChanged) ||
        !EnsureContent(backupPath, BuildAsarBackup(raw), &backupChanged)) {
        Core::Logger::Warn("客户端钩子：更新 resources 下的入口脚本失败，保留现有文件");
        return true;
    }
    if (hookChanged || entryChanged || backupChanged) Core::Logger::Info("客户端钩子：asar 方式的入口脚本已更新到当前 DLL 版本");
    return true;
}

// 方案 A（overlay）：want=true 时生成 resources/app 覆盖目录；want=false 时删除本工具生成的覆盖目录
void ApplyOverlay(const std::wstring& resDir, bool want) {
    const std::wstring asarPath = resDir + L"\\app.asar";
    const std::wstring appDir = resDir + L"\\app";
    const std::wstring pkgPath = appDir + L"\\package.json";

    bool hasPkg = false;
    const std::string current = ReadAll(pkgPath, 1u << 20, &hasPkg);
    // 是否为本工具生成：有 package.json 看标记；没有时看是否留着本工具的入口（上次写到一半的残留）
    const bool ours = hasPkg ? IsOurOverride(current) : IsFile(appDir + L"\\" + ToWide(EntryFileName()));
    if (IsDir(appDir) && !ours) {
        // 别人放的覆盖目录：不碰，避免破坏用户自己的改动；只有确实需要覆盖目录时才提示
        if (want) Core::Logger::Warn("客户端钩子：resources\\app 已存在且不是本工具生成，跳过：" + ToUtf8(appDir));
        return;
    }

    if (!want) {
        if (ours) {
            RemoveOverride(appDir);
            Core::Logger::Info("客户端钩子：覆盖目录已不需要（已关闭或改用 asar 方式），已删除 resources\\app 覆盖目录，客户端从 app.asar 启动");
        }
        return;
    }

    std::string asarPkg;
    std::string asarMain;
    const std::string next = ReadAsarPackageJson(asarPath, &asarPkg) ? BuildOverridePackageJson(asarPkg, &asarMain) : "";
    if (next.empty()) {
        if (ours) RemoveOverride(appDir);
        Core::Logger::Warn("客户端钩子：读取 app.asar 中的 package.json 失败或格式不符，" +
                           std::string(ours ? "已删除覆盖目录，" : "") + "客户端从 app.asar 启动：" + ToUtf8(asarPath));
        return;
    }

    if (!IsDir(appDir) && !CreateDirectoryW(appDir.c_str(), nullptr)) {
        Core::Logger::Warn("客户端钩子：创建 resources\\app 失败（安装目录可能只读），跳过：" + ToUtf8(appDir));
        return;
    }

    // 先写钩子与入口（回读校验），全部成功后才写 package.json
    bool hookChanged = false, entryChanged = false, pkgChanged = false;
    if (!EnsureContent(appDir + L"\\" + ToWide(HookFileName()), HookScript(), &hookChanged) ||
        !EnsureContent(appDir + L"\\" + ToWide(EntryFileName()), BuildEntryScript(asarMain), &entryChanged)) {
        // 脚本写不进去时不能留下指向它们的 package.json
        RemoveOverride(appDir);
        Core::Logger::Warn("客户端钩子：写入钩子脚本失败，已撤销覆盖目录：" + ToUtf8(appDir));
        return;
    }
    if (!EnsureContent(pkgPath, next, &pkgChanged)) {
        RemoveOverride(appDir);
        Core::Logger::Warn("客户端钩子：写入 resources\\app\\package.json 失败，已撤销覆盖目录");
        return;
    }
    if (pkgChanged || hookChanged || entryChanged) {
        Core::Logger::Warn("客户端钩子：注意：Antigravity 2.36.0 实测 Electron 不会加载 resources\\app，overlay 方式下钩子可能不生效；建议改用 ui.client_hook_mode=asar");
        Core::Logger::Info("客户端钩子：resources\\app 已" + std::string(ours ? "更新" : "生成") + "（原入口 app.asar/" + asarMain +
                           "；关闭方法：客户端目录 config.json 设置 ui.client_hook=false 后重启客户端）");
    }
}

// 入口：按 ui.client_hook / ui.client_hook_mode 分派。两种方式互斥：先处理 asar（切到 overlay 或关闭时先还原 main），再处理覆盖目录
void Apply() {
    const std::wstring exe = ExePath();
    const wchar_t* cmd = GetCommandLineW();
    if (exe.empty() || !IdeExtension::IsClientMainProcess(BaseOf(exe), cmd ? cmd : L"", RunAsNode())) return;

    const std::wstring resDir = DirOf(exe) + L"\\resources";
    const std::wstring asarPath = resDir + L"\\app.asar";

    // 多个客户端进程同时启动时串行处理；等不到锁就放弃本次，下次启动再处理
    StartupLock lock;
    if (!lock.held()) {
        Core::Logger::Warn("客户端钩子：等待启动锁超时，本次跳过");
        return;
    }
    const auto& cfg = Core::Config::Instance();
    const bool useAsar = cfg.uiClientHookMode != "overlay";
    const bool wantAsar = cfg.uiClientHook && useAsar;
    const bool wantOverlay = cfg.uiClientHook && !useAsar;

    const bool asarPatched = ApplyAsar(resDir, asarPath, wantAsar);
    if (wantOverlay && asarPatched) {
        Core::Logger::Warn("客户端钩子：app.asar 的入口还没还原，覆盖目录方式本次跳过（原因见上一条日志）");
        return;
    }
    ApplyOverlay(resDir, wantOverlay);
}

}  // namespace

void ApplyAtStartup() {
    try {
        Apply();
    } catch (...) {
        Core::Logger::Warn("客户端钩子：处理 resources\\app 时发生异常，已跳过");
    }
}

}  // namespace ClientHook
