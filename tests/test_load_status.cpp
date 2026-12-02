// 加载状态文件（load-status.json）生成逻辑回归测试（Release 下也必须执行断言）。
#ifdef NDEBUG
#undef NDEBUG
#endif
#include <cassert>
#include <cstdint>
#include <string>

#include "core/LoadStatus.hpp"

int main() {
    using namespace Core;

    assert(std::string(LoadStatusFileName()) == "load-status.json");

    // 成功：字段齐全，类型正确
    const std::string ok = BuildLoadStatusJson("C:\\x\\version.dll|size=0:1|mtime=2:3", true, 42, "Antigravity.exe", 1764428000000LL);
    const auto j = nlohmann::json::parse(ok);
    assert(j["v"].get<int>() == 1);
    assert(j["identity"].get<std::string>() == "C:\\x\\version.dll|size=0:1|mtime=2:3");
    assert(j["success"].get<bool>());
    assert(j["pid"].get<unsigned long>() == 42);
    assert(j["process"].get<std::string>() == "Antigravity.exe");
    assert(j["time"].get<int64_t>() == 1764428000000LL);
    assert(!ok.empty() && ok.back() == '\n');

    // 失败：success=false
    const auto jf = nlohmann::json::parse(BuildLoadStatusJson("id", false, 1, "a.exe", 0));
    assert(!jf["success"].get<bool>());

    // 中文系统上 ANSI 路径不是合法 UTF-8（GBK 的“你”）：不能抛异常，结果仍是可解析的 JSON，且同一输入输出恒定
    const std::string gbk = std::string("C:\\Users\\") + "\xC4\xE3" + "\\version.dll";
    const std::string t1 = BuildLoadStatusJson(gbk, false, 1, "a.exe", 0);
    const std::string t2 = BuildLoadStatusJson(gbk, false, 1, "a.exe", 0);
    assert(t1 == t2);
    const auto jg = nlohmann::json::parse(t1, nullptr, false);
    assert(!jg.is_discarded() && jg.is_object());
    assert(jg["identity"].is_string());

    // 成功状态去重：同一版本且同为成功才算相同；版本不同、失败状态、损坏内容都要重写；GBK 路径经替换后仍能与自身比对相同
    const std::string st = BuildLoadStatusJson("id-a", true, 1, "a.exe", 5);
    assert(IsSameSuccessStatus(st, "id-a"));
    assert(!IsSameSuccessStatus(st, "id-b"));
    assert(!IsSameSuccessStatus(BuildLoadStatusJson("id-a", false, 1, "a.exe", 5), "id-a"));
    assert(!IsSameSuccessStatus("garbage", "id-a"));
    assert(!IsSameSuccessStatus("", "id-a"));
    assert(!IsSameSuccessStatus("{\"v\":2,\"success\":true,\"identity\":\"id-a\"}", "id-a"));
    assert(IsSameSuccessStatus(BuildLoadStatusJson(gbk, true, 1, "a.exe", 0), gbk));
    return 0;
}
