#pragma once

// Release 校验清单（SHA256SUMS.txt）的纯逻辑（无网络 / 文件 IO，便于单元测试）。
// 由 UpdateChecker.cpp 使用：GitHub Release API 匿名限流（60 次/小时/IP，返回 403）或代理站不转发 API 时，
// 改读 releases/latest/download/SHA256SUMS.txt（Release 下载路径，不占 API 配额），从资产文件名解析最新版本 tag。
// 清单由 .github/workflows/release.yml 的 sha256sum 生成：每行「<64 位十六进制>  <文件名>」（二进制模式为 *文件名），
// 资产统一命名为 antigravity-proxy-<tag>-<变体>-win-<架构>.zip / .vsix（scripts/package-release.ps1）。

#include <cctype>
#include <string>

namespace ReleaseSums {

// 从清单文本中取第一条合格行的版本 tag（如 "v2.6.21"）；找不到返回空串。
// 版本号要求至少两段数字（v2.7 / v2.6.21），且后面紧跟 '-'，避免把错误页或其它项目的文件误认成版本
inline std::string ParseLatestTag(const std::string& text) {
    static const std::string kPrefix = "antigravity-proxy-v";
    size_t pos = 0;
    while (pos < text.size()) {
        size_t end = text.find('\n', pos);
        if (end == std::string::npos) end = text.size();
        const std::string line = text.substr(pos, end - pos);
        pos = end + 1;

        // 64 位十六进制哈希，后面至少一个空白（第 65 个字符仍是十六进制说明哈希长度不对）
        if (line.size() <= 64) continue;
        bool hex = true;
        for (size_t k = 0; k < 64; ++k) {
            if (!std::isxdigit(static_cast<unsigned char>(line[k]))) { hex = false; break; }
        }
        if (!hex || !std::isspace(static_cast<unsigned char>(line[64]))) continue;

        size_t i = 64;
        while (i < line.size() && std::isspace(static_cast<unsigned char>(line[i]))) ++i;
        if (i < line.size() && line[i] == '*') ++i;
        if (line.compare(i, kPrefix.size(), kPrefix) != 0) continue;
        i += kPrefix.size();

        // 版本号：数字段以 '.' 分隔
        const size_t start = i;
        int segments = 0;
        while (i < line.size() && std::isdigit(static_cast<unsigned char>(line[i]))) {
            while (i < line.size() && std::isdigit(static_cast<unsigned char>(line[i]))) ++i;
            ++segments;
            if (i + 1 < line.size() && line[i] == '.' && std::isdigit(static_cast<unsigned char>(line[i + 1]))) ++i;
            else break;
        }
        if (segments >= 2 && i < line.size() && line[i] == '-') return "v" + line.substr(start, i - start);
    }
    return "";
}

}  // namespace ReleaseSums
