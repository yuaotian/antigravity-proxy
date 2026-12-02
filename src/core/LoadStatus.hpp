#pragma once

// 加载状态：DLL 加载结果写成日志目录里的 load-status.json，由 IDE 插件与桌面客户端钩子读取后用内置提示告知用户，
// 取代原来的 Windows 原生弹窗（MessageBoxW 会一直阻塞到用户点按钮）。纯逻辑，不依赖 Win32，单测直接覆盖。

#include <nlohmann/json.hpp>

#include <cstdint>
#include <string>

namespace Core {

inline const char* LoadStatusFileName() { return "load-status.json"; }

// 生成状态文件内容。identity 为 GetDllIdentity() 的结果（同一版本 DLL 恒定不变，读取方据此判断“是否已提示过”）；
// timeMs 为 Unix 毫秒时间。路径来自 ANSI API，中文系统上可能不是合法 UTF-8，所以序列化时替换非法字节而不是抛异常，
// DllMain 里不能因为这个崩溃。
inline std::string BuildLoadStatusJson(const std::string& identity, bool success, unsigned long pid,
                                       const std::string& process, int64_t timeMs) {
    nlohmann::json j;
    j["v"] = 1;
    j["identity"] = identity;
    j["success"] = success;
    j["pid"] = pid;
    j["process"] = process;
    j["time"] = timeMs;
    return j.dump(2, ' ', false, nlohmann::json::error_handler_t::replace) + "\n";
}

// 已有状态文件是否已是“同一 DLL 版本的成功状态”：是则不必重写，保持首次成功加载的时间戳，
// 避免每个被注入的进程都改写一次文件。identity 与写入时一样经过非法字节替换后再比较。
inline bool IsSameSuccessStatus(const std::string& existing, const std::string& identity) {
    const auto j = nlohmann::json::parse(existing, nullptr, false);
    if (j.is_discarded() || !j.is_object()) return false;
    const auto v = j.find("v");
    const auto s = j.find("success");
    const auto id = j.find("identity");
    if (v == j.end() || !v->is_number_integer() || v->get<int>() != 1) return false;
    if (s == j.end() || !s->is_boolean() || !s->get<bool>()) return false;
    if (id == j.end() || !id->is_string()) return false;
    const auto mine = nlohmann::json::parse(BuildLoadStatusJson(identity, true, 0, "", 0));
    return id->get<std::string>() == mine["identity"].get<std::string>();
}

}  // namespace Core
