#pragma once

// 桌面客户端主进程钩子 · 方案 B（默认）的纯逻辑：等长改写 app.asar 内 package.json 的 main（不依赖 Win32，单测直接覆盖）。
//
// 做法：Electron 本来就从 app.asar 启动，把其中 package.json 的 main 改成 ../agp-m.cjs（相对 app.asar 解析为 resources/agp-m.cjs），
// 入口就能先加载主进程钩子、再加载 asar 里的原入口。文件总长与各文件偏移都不变，所以不需要重建归档。
// 原 main 比新值长时在闭引号后补空格（JSON 允许）；比新值短时无法等长改写，放弃并提示改用方案 A（overlay）。
// 还原只靠 main 原文：BuildAsarPatch 与 RestoreAsarMain 互逆，原文同时记在入口脚本标记行与备份记录里。

#include <nlohmann/json.hpp>

#include <cstddef>
#include <string>

#include "ide/ClientHookLogic.hpp"
#include "ide/ConversationSummaryLogic.hpp"

namespace ClientHook {

inline const char* AsarEntryFileName() { return "agp-m.cjs"; }
// 写进 package.json 的新 main：12 个字符
inline const char* AsarEntryMain() { return "../agp-m.cjs"; }
inline const char* AsarBackupFileName() { return "agp-m.backup.json"; }

// 去掉 main 开头的 ./（Electron 按 path.join 解析，二者等价）
inline std::string NormalizeMain(const std::string& raw) {
    return raw.rfind("./", 0) == 0 ? raw.substr(2) : raw;
}

// main 原文能否用于方案 B：规范化后必须通过 IsSafeMain，且不短于新值（否则无法等长改写）
inline bool IsPatchableMain(const std::string& raw) {
    return raw.size() >= std::string(AsarEntryMain()).size() && IsSafeMain(NormalizeMain(raw));
}

// package.json 的 main 是否已被改写为方案 B 的入口
inline bool IsAsarPatched(const std::string& pkgJson) {
    return ConversationSummary::TopLevelString(pkgJson, "main") == AsarEntryMain();
}

// 生成等长改写后的 package.json 文本，rawMainOut 返回 main 原文。
// 失败返回 false：没有字符串 main、已经改写过、原入口不安全、原值比新值短。
inline bool BuildAsarPatch(const std::string& pkgJson, std::string* patched, std::string* rawMainOut) {
    size_t b = 0, e = 0;
    if (!ConversationSummary::FindTopLevelString(pkgJson, "main", &b, &e)) return false;
    const std::string raw = pkgJson.substr(b, e - b);
    if (raw == AsarEntryMain() || !IsPatchableMain(raw)) return false;
    const std::string next = AsarEntryMain();
    // 替换区间为“原值 + 闭引号”：新值后接闭引号，多出来的长度以空格补在闭引号之后，总长不变
    *patched = pkgJson.substr(0, b) + next + "\"" + std::string(raw.size() - next.size(), ' ') + pkgJson.substr(e + 1);
    *rawMainOut = raw;
    return true;
}

// 把已改写的 package.json 还原成原文：main 换回原值并吃掉当初补的空格；与 BuildAsarPatch 互逆。
// 当前 main 不是方案 B 的入口、原值不合法或补的空格对不上时返回 false（说明文件已被别人改过，不能乱写）。
inline bool RestoreAsarMain(const std::string& patchedJson, const std::string& rawMain, std::string* out) {
    size_t b = 0, e = 0;
    if (!ConversationSummary::FindTopLevelString(patchedJson, "main", &b, &e)) return false;
    if (patchedJson.substr(b, e - b) != AsarEntryMain() || !IsPatchableMain(rawMain)) return false;
    const size_t pad = rawMain.size() - std::string(AsarEntryMain()).size();
    if (e + 1 + pad > patchedJson.size() || patchedJson.find_first_not_of(' ', e + 1) < e + 1 + pad) return false;
    *out = patchedJson.substr(0, b) + rawMain + "\"" + patchedJson.substr(e + 1 + pad);
    return true;
}

// 备份记录（resources/agp-m.backup.json）：只记 main 原文；带 agpClientHook 标记，别人的同名文件不会被当成本工具的
inline std::string BuildAsarBackup(const std::string& rawMain) {
    nlohmann::json j;
    j["v"] = 1;
    j["main"] = rawMain;
    j[MarkerKey()] = 1;
    return j.dump(2) + "\n";
}

// 解析备份记录，返回 main 原文；记录损坏、没有标记或原文不合法时返回空串
inline std::string ParseAsarBackup(const std::string& text) {
    const auto j = nlohmann::json::parse(text, nullptr, false);
    if (j.is_discarded() || !j.is_object() || !j.contains(MarkerKey()) || !j.contains("main") || !j["main"].is_string()) return "";
    const std::string raw = j["main"].get<std::string>();
    return IsPatchableMain(raw) ? raw : "";
}

// 方案 B 入口脚本：{{RAW}} 换成 main 原文（还原用），{{MAIN}} 换成规范化后的相对路径（已由 IsPatchableMain 校验，可直接放进 JS 字符串）
inline std::string BuildAsarEntryScript(const std::string& rawMain) {
    std::string s = AsarEntryTemplate();
    auto replaceAll = [&s](const std::string& key, const std::string& val) {
        for (size_t p = s.find(key); p != std::string::npos; p = s.find(key, p + val.size())) s.replace(p, key.size(), val);
    };
    replaceAll("{{RAW}}", rawMain);
    replaceAll("{{MAIN}}", NormalizeMain(rawMain));
    return s;
}

// 从入口脚本的标记行读出 main 原文；读不到或不合法返回空串
inline std::string RawMainFromAsarEntry(const std::string& entry) {
    const std::string marker = "// agp-original-main: ";
    const size_t p = entry.find(marker);
    if (p == std::string::npos) return "";
    size_t e = entry.find_first_of("\r\n", p);
    if (e == std::string::npos) e = entry.size();
    const std::string raw = entry.substr(p + marker.size(), e - p - marker.size());
    return IsPatchableMain(raw) ? raw : "";
}

}  // namespace ClientHook
