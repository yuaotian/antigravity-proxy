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
#include "ide/PatchFileUtil.hpp"

namespace ConversationSummary {
namespace {

// Win32 文件小工具已抽到 ide/PatchFileUtil.hpp（与桌面客户端钩子共用），行为不变
using PatchFile::ToUtf8;
using PatchFile::ToWide;
using PatchFile::ExePath;
using PatchFile::DirOf;
using PatchFile::BaseOf;
using PatchFile::IsFile;
using PatchFile::RunAsNode;
using PatchFile::ReadAll;
using PatchFile::WriteAtomic;
using PatchFile::EnsureContent;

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
