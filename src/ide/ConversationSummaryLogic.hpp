#pragma once

// 会话摘要位：IDE 入口改写的纯逻辑（无 Win32 / 文件 IO，便于单元测试）。
// 做法：把 resources/app/package.json 的 "main" 从原入口（如 ./out/main.js）改为 ./out/agp-summary-entry.mjs，
//       入口里先导入主进程钩子、再导入原入口。只改 main 字段的字符串值，文件其余字节保持原样。

#include <cctype>
#include <string>

#include "ide/ConversationSummaryHookJs.hpp"

namespace ConversationSummary {

inline const char* EntryMain() { return "./out/agp-summary-entry.mjs"; }
inline const char* EntryFileName() { return "agp-summary-entry.mjs"; }
inline const char* HookFileName() { return "agp-summary-hook.cjs"; }

// 在 JSON 文本里定位顶层（深度 1）某个键的字符串值，返回值内容（不含引号）的起止下标。
// 只做结构扫描：正确跳过字符串与转义，不解析数字等其它值；找不到或值不是字符串时返回 false。
inline bool FindTopLevelString(const std::string& json, const std::string& key, size_t* begin, size_t* end) {
    int depth = 0;
    size_t i = 0;
    const size_t n = json.size();
    // 读取从 i（指向开引号）开始的字符串，返回闭引号下标；格式错误返回 npos
    auto readString = [&](size_t start) -> size_t {
        for (size_t k = start + 1; k < n; ++k) {
            if (json[k] == '\\') { ++k; continue; }
            if (json[k] == '"') return k;
        }
        return std::string::npos;
    };
    bool expectKey = false;
    while (i < n) {
        const char c = json[i];
        if (c == '"') {
            const size_t close = readString(i);
            if (close == std::string::npos) return false;
            if (depth == 1 && expectKey) {
                const std::string name = json.substr(i + 1, close - i - 1);
                size_t j = close + 1;
                while (j < n && std::isspace(static_cast<unsigned char>(json[j]))) ++j;
                if (j >= n || json[j] != ':') return false;
                ++j;
                while (j < n && std::isspace(static_cast<unsigned char>(json[j]))) ++j;
                if (name == key) {
                    if (j >= n || json[j] != '"') return false;
                    const size_t vclose = readString(j);
                    if (vclose == std::string::npos) return false;
                    *begin = j + 1;
                    *end = vclose;
                    return true;
                }
                expectKey = false;
                i = j;
                continue;
            }
            i = close + 1;
            continue;
        }
        if (c == '{' || c == '[') {
            ++depth;
            expectKey = (c == '{' && depth == 1);
        } else if (c == '}' || c == ']') {
            --depth;
            if (depth < 0) return false;
        } else if (c == ',' && depth == 1) {
            expectKey = true;
        }
        ++i;
    }
    return false;
}

inline std::string TopLevelString(const std::string& json, const std::string& key) {
    size_t b = 0, e = 0;
    return FindTopLevelString(json, key, &b, &e) ? json.substr(b, e - b) : std::string();
}

// 把顶层 key 的字符串值替换为 value（value 由调用方保证不含需要转义的字符）
inline bool ReplaceTopLevelString(const std::string& json, const std::string& key, const std::string& value, std::string* out) {
    size_t b = 0, e = 0;
    if (!FindTopLevelString(json, key, &b, &e)) return false;
    *out = json.substr(0, b) + value + json.substr(e);
    return true;
}

// 原入口必须是 ./out/<文件名>.js|.mjs|.cjs（不含子目录、.. 与转义字符），返回文件名；不合规返回空串
inline std::string OriginalMainFileName(const std::string& main) {
    const std::string prefix = "./out/";
    if (main.size() <= prefix.size() || main.compare(0, prefix.size(), prefix) != 0) return "";
    const std::string name = main.substr(prefix.size());
    if (name.size() > 64 || name == HookFileName() || name == EntryFileName()) return "";
    for (char c : name) {
        const bool ok = std::isalnum(static_cast<unsigned char>(c)) || c == '_' || c == '-' || c == '.';
        if (!ok) return "";
    }
    if (name.find("..") != std::string::npos || name.front() == '.') return "";
    auto endsWith = [&](const char* ext) {
        const std::string s(ext);
        return name.size() > s.size() && name.compare(name.size() - s.size(), s.size(), s) == 0;
    };
    return endsWith(".js") || endsWith(".mjs") || endsWith(".cjs") ? name : "";
}

inline std::string BuildEntryScript(const std::string& originalFileName) {
    std::string s = EntryTemplate();
    const std::string token = "{{ORIGINAL}}";
    for (size_t p = s.find(token); p != std::string::npos; p = s.find(token, p + originalFileName.size())) {
        s.replace(p, token.size(), originalFileName);
    }
    return s;
}

// 从入口脚本的标记行读出原入口（./out/<文件名>），用于还原；读不到返回空串
inline std::string OriginalMainFromEntry(const std::string& entry) {
    const std::string marker = "// agp-original-main: ";
    const size_t p = entry.find(marker);
    if (p == std::string::npos) return "";
    size_t e = entry.find_first_of("\r\n", p);
    if (e == std::string::npos) e = entry.size();
    const std::string main = entry.substr(p + marker.size(), e - p - marker.size());
    return OriginalMainFileName(main).empty() ? "" : main;
}

}  // namespace ConversationSummary
