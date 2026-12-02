#pragma once

// 桌面客户端主进程钩子：纯逻辑部分（不依赖 Win32，单测直接覆盖）。
//
// 做法：Electron 启动时按 resources/app → resources/app.asar → default_app.asar 的顺序找应用；
// 本客户端的 Fuse「OnlyLoadAppFromAsar」与 asar 完整性校验均为关闭（已实测），所以在 resources/app/ 放一份
// package.json（字段全部照抄 app.asar 里的原文件，只把 main 换成本工具的入口）即可让主进程先加载钩子、再加载 asar 里的原入口。
// 原安装文件一个字节都不改；删掉 resources/app/ 即完全还原。

#include <nlohmann/json.hpp>

#include <cstdint>
#include <string>

#include "ide/ClientHookJs.hpp"

namespace ClientHook {

inline const char* EntryFileName() { return "agp-client-entry.cjs"; }
inline const char* HookFileName() { return "agp-client-hook.cjs"; }
// 写进 resources/app/package.json 的标记字段：只有带标记的目录才会被本工具更新或删除，别人放的覆盖目录一律不碰
inline const char* MarkerKey() { return "agpClientHook"; }

// asar 文件前 16 字节：u32=4、u32=头部 pickle 大小 N、u32=pickle 载荷大小、u32=头部 JSON 长度 L（均为小端）；
// JSON 从第 16 字节开始，文件数据区从第 8+N 字节开始
struct AsarPrefix {
    uint32_t jsonLen = 0;
    uint64_t dataStart = 0;
};

inline bool ParseAsarPrefix(const std::string& first16, AsarPrefix* out) {
    if (first16.size() < 16) return false;
    auto u32 = [&](size_t o) {
        return static_cast<uint32_t>(static_cast<uint8_t>(first16[o])) |
               (static_cast<uint32_t>(static_cast<uint8_t>(first16[o + 1])) << 8) |
               (static_cast<uint32_t>(static_cast<uint8_t>(first16[o + 2])) << 16) |
               (static_cast<uint32_t>(static_cast<uint8_t>(first16[o + 3])) << 24);
    };
    const uint32_t sizeField = u32(0);
    const uint32_t pickle = u32(4);
    const uint32_t payload = u32(8);
    const uint32_t len = u32(12);
    // 头部上限 32 MB：正常客户端约 300 KB，超限视为格式异常
    if (sizeField != 4 || len == 0 || len > (32u << 20)) return false;
    if (static_cast<uint64_t>(payload) < static_cast<uint64_t>(len) + 4 || static_cast<uint64_t>(pickle) < static_cast<uint64_t>(payload) + 4) return false;
    out->jsonLen = len;
    out->dataStart = 8ull + pickle;
    return true;
}

// 在 asar 头部 JSON 里找顶层文件（如 package.json）的偏移与大小；unpacked 文件与超过 1 MB 的文件不支持
inline bool FindAsarFile(const std::string& headerJson, const std::string& name, uint64_t* offset, uint32_t* size) {
    const auto j = nlohmann::json::parse(headerJson, nullptr, false);
    if (j.is_discarded() || !j.is_object()) return false;
    const auto files = j.find("files");
    if (files == j.end() || !files->is_object()) return false;
    const auto f = files->find(name);
    if (f == files->end() || !f->is_object()) return false;
    const auto unpacked = f->find("unpacked");
    if (unpacked != f->end() && unpacked->is_boolean() && unpacked->get<bool>()) return false;
    const auto off = f->find("offset");
    const auto sz = f->find("size");
    if (off == f->end() || !off->is_string() || sz == f->end() || !sz->is_number_unsigned()) return false;
    const std::string digits = off->get<std::string>();
    if (digits.empty() || digits.size() > 15) return false;
    uint64_t v = 0;
    for (char c : digits) {
        if (c < '0' || c > '9') return false;
        v = v * 10 + static_cast<uint64_t>(c - '0');
    }
    const uint64_t n = sz->get<uint64_t>();
    if (n == 0 || n > (1u << 20)) return false;
    *offset = v;
    *size = static_cast<uint32_t>(n);
    return true;
}

// 原入口必须是 asar 内的普通相对路径：只允许字母数字与 . _ - /，不得以 / 开头、不得含 ..，扩展名为 .js / .cjs / .mjs
inline bool IsSafeMain(const std::string& main) {
    if (main.empty() || main.size() > 200 || main[0] == '/' || main.find("..") != std::string::npos) return false;
    for (char c : main) {
        const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-' || c == '/';
        if (!ok) return false;
    }
    auto endsWith = [&](const char* s) {
        const std::string e(s);
        return main.size() > e.size() && main.compare(main.size() - e.size(), e.size(), e) == 0;
    };
    return endsWith(".js") || endsWith(".cjs") || endsWith(".mjs");
}

// 生成 resources/app/package.json：保留原文件全部字段（name / productName / version 决定 userData 目录与更新检查），
// 只把 main 换成本工具入口并加上标记；原入口（去掉开头的 ./）经 mainOut 返回。格式不符时返回空串。
inline std::string BuildOverridePackageJson(const std::string& asarPkg, std::string* mainOut) {
    auto j = nlohmann::json::parse(asarPkg, nullptr, false);
    if (j.is_discarded() || !j.is_object()) return "";
    if (!j.contains("version") || !j["version"].is_string()) return "";
    // Electron 在 package.json 没写 main 时默认 index.js
    std::string main = "index.js";
    if (j.contains("main")) {
        if (!j["main"].is_string()) return "";
        main = j["main"].get<std::string>();
    }
    if (main.rfind("./", 0) == 0) main = main.substr(2);
    if (!IsSafeMain(main)) return "";
    j["main"] = EntryFileName();
    j[MarkerKey()] = 1;
    *mainOut = main;
    return j.dump(2) + "\n";
}

// resources/app/package.json 是否为本工具生成（带标记字段）；解析失败视为“不是”
inline bool IsOurOverride(const std::string& pkgJson) {
    const auto j = nlohmann::json::parse(pkgJson, nullptr, false);
    return !j.is_discarded() && j.is_object() && j.contains(MarkerKey());
}

// 入口脚本：{{MAIN}} 换成 asar 内原入口的相对路径（已由 IsSafeMain 校验，可直接放进 JS 字符串）
inline std::string BuildEntryScript(const std::string& asarMain) {
    std::string s = EntryTemplate();
    const std::string key = "{{MAIN}}";
    for (size_t p = s.find(key); p != std::string::npos; p = s.find(key, p + asarMain.size())) s.replace(p, key.size(), asarMain);
    return s;
}

}  // namespace ClientHook
