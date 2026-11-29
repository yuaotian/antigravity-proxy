// 桌面客户端主进程钩子纯逻辑回归测试（Release 下也必须执行断言）。
#ifdef NDEBUG
#undef NDEBUG
#endif
#include <cassert>
#include <cstdint>
#include <string>

#include "ide/ClientHookAsarLogic.hpp"
#include "ide/ClientHookLogic.hpp"
#include "ide/IdeExtensionLogic.hpp"

namespace {

// 按 asar 格式拼一个最小归档：16 字节前缀 + 头部 JSON（按 4 字节对齐补零）+ 文件数据
std::string MakeAsar(const std::string& headerJson, const std::string& data) {
    auto u32 = [](uint32_t v) {
        std::string s(4, '\0');
        for (int i = 0; i < 4; ++i) s[i] = static_cast<char>((v >> (8 * i)) & 0xff);
        return s;
    };
    const uint32_t len = static_cast<uint32_t>(headerJson.size());
    const uint32_t padded = (len + 3) & ~3u;
    const uint32_t payload = 4 + padded;
    const uint32_t pickle = 4 + payload;
    std::string out = u32(4) + u32(pickle) + u32(payload) + u32(len) + headerJson + std::string(padded - len, '\0');
    return out + data;
}

}  // namespace

int main() {
    using namespace ClientHook;

    // 主进程判定：只认 Antigravity.exe 且不是 Electron 子进程、不是 Node 模式（Sidecar）
    assert(IdeExtension::IsClientMainProcess(L"Antigravity.exe", L"\"C:\\x\\Antigravity.exe\"", false));
    assert(IdeExtension::IsClientMainProcess(L"antigravity.EXE", L"\"C:\\x\\Antigravity.exe\" --remote-debugging-port=0", false));
    assert(!IdeExtension::IsClientMainProcess(L"Antigravity.exe", L"\"C:\\x\\Antigravity.exe\" --type=renderer", false));
    assert(!IdeExtension::IsClientMainProcess(L"Antigravity.exe", L"\"C:\\x\\Antigravity.exe\"", true));
    assert(!IdeExtension::IsClientMainProcess(L"Antigravity.exe", L"\"C:\\x\\Antigravity.exe\"  --import=file:///C:/sidecar/register.mjs", false));
    assert(!IdeExtension::IsClientMainProcess(L"Antigravity IDE.exe", L"\"C:\\x\\Antigravity IDE.exe\"", false));
    // IDE 判定不受影响
    assert(IdeExtension::IsIdeMainProcess(L"Antigravity IDE.exe", L"\"C:\\x\\Antigravity IDE.exe\"", false));
    assert(!IdeExtension::IsIdeMainProcess(L"Antigravity.exe", L"\"C:\\x\\Antigravity.exe\"", false));

    // asar 前缀与头部：取顶层 package.json 的偏移与大小，忽略嵌套目录里的同名文件
    const std::string pkg = "{\"name\":\"antigravity\",\"productName\":\"Antigravity\",\"version\":\"2.36.0\",\"main\":\"dist/main.js\",\"author\":{\"name\":\"G\"}}";
    const std::string nested = "{\"name\":\"dep\"}";
    const std::string header = std::string("{\"files\":{\"node_modules\":{\"files\":{\"dep\":{\"files\":{\"package.json\":{\"size\":") +
                               std::to_string(nested.size()) + ",\"offset\":\"0\"}}}}},\"package.json\":{\"size\":" + std::to_string(pkg.size()) +
                               ",\"offset\":\"" + std::to_string(nested.size()) + "\",\"integrity\":{\"algorithm\":\"SHA256\"}}}}";
    const std::string asar = MakeAsar(header, nested + pkg);
    AsarPrefix prefix;
    assert(ParseAsarPrefix(asar.substr(0, 16), &prefix));
    assert(prefix.jsonLen == header.size());
    assert(asar.substr(16, prefix.jsonLen) == header);
    uint64_t off = 0;
    uint32_t size = 0;
    assert(FindAsarFile(header, "package.json", &off, &size));
    assert(asar.substr(static_cast<size_t>(prefix.dataStart + off), size) == pkg);
    assert(!FindAsarFile(header, "missing.json", &off, &size));
    // 前缀不合法：首字段不是 4、长度为 0、载荷比 JSON 还短
    assert(!ParseAsarPrefix(std::string(16, '\0'), &prefix));
    assert(!ParseAsarPrefix("short", &prefix));
    std::string bad = asar.substr(0, 16);
    bad[8] = 1; bad[9] = 0; bad[10] = 0; bad[11] = 0;
    assert(!ParseAsarPrefix(bad, &prefix));
    // unpacked 文件、偏移不是数字、头部不是 JSON
    assert(!FindAsarFile("{\"files\":{\"package.json\":{\"size\":10,\"unpacked\":true}}}", "package.json", &off, &size));
    assert(!FindAsarFile("{\"files\":{\"package.json\":{\"size\":10,\"offset\":\"1x\"}}}", "package.json", &off, &size));
    assert(!FindAsarFile("not json", "package.json", &off, &size));

    // 覆盖 package.json：字段全部保留，只换 main 并加标记；原入口经 mainOut 返回
    std::string main;
    const std::string out = BuildOverridePackageJson(pkg, &main);
    assert(!out.empty());
    assert(main == "dist/main.js");
    const auto j = nlohmann::json::parse(out);
    assert(j["main"] == EntryFileName());
    assert(j["version"] == "2.36.0");
    assert(j["productName"] == "Antigravity");
    assert(j["name"] == "antigravity");
    assert(j["author"]["name"] == "G");
    assert(IsOurOverride(out));
    assert(!IsOurOverride(pkg));
    assert(!IsOurOverride("garbage"));
    // ./ 前缀去掉；没写 main 时按 Electron 默认 index.js
    assert(!BuildOverridePackageJson("{\"version\":\"1\",\"main\":\"./dist/m.cjs\"}", &main).empty() && main == "dist/m.cjs");
    assert(!BuildOverridePackageJson("{\"version\":\"1\"}", &main).empty() && main == "index.js");
    // 不安全或异常的入口一律拒绝：越级、绝对路径、反斜杠、引号、非脚本扩展名、缺版本号
    assert(BuildOverridePackageJson("{\"version\":\"1\",\"main\":\"../x.js\"}", &main).empty());
    assert(BuildOverridePackageJson("{\"version\":\"1\",\"main\":\"/x.js\"}", &main).empty());
    assert(BuildOverridePackageJson("{\"version\":\"1\",\"main\":\"dist\\\\main.js\"}", &main).empty());
    assert(BuildOverridePackageJson("{\"version\":\"1\",\"main\":\"a\\\"b.js\"}", &main).empty());
    assert(BuildOverridePackageJson("{\"version\":\"1\",\"main\":\"dist/main.node\"}", &main).empty());
    assert(BuildOverridePackageJson("{\"main\":\"dist/main.js\"}", &main).empty());
    assert(BuildOverridePackageJson("[1]", &main).empty());

    // 入口脚本：先改回 AppPath、再加载钩子、最后加载原入口，并保留原入口标记
    const std::string entry = BuildEntryScript("dist/main.js");
    assert(entry.find("{{MAIN}}") == std::string::npos);
    assert(entry.find("agp-original-main: dist/main.js") != std::string::npos);
    const size_t a = entry.find("setAppPath(asarDir)");
    const size_t b = entry.find("require(\"./agp-client-hook.cjs\")");
    const size_t c = entry.find("require(path.join(asarDir, \"dist/main.js\"))");
    assert(a != std::string::npos && b != std::string::npos && c != std::string::npos);
    assert(a < b && b < c);
    // 钩子脚本里不能出现原始字符串结束符
    assert(std::string(HookScript()).find(")AGPJS\"") == std::string::npos);
    assert(std::string(AsarEntryTemplate()).find(")AGPJS\"") == std::string::npos);

    // ---- 方案 B：等长改写 app.asar 内 package.json 的 main ----
    {
        const std::string pkgB = "{\"name\":\"antigravity\",\"version\":\"2.36.0\",\"main\":\"./dist/main.js\",\"author\":{\"main\":\"inner\"}}";
        std::string patched, raw;
        assert(BuildAsarPatch(pkgB, &patched, &raw));
        assert(raw == "./dist/main.js");
        assert(patched.size() == pkgB.size());  // 文件总长不变，补的空格在闭引号之后
        assert(IsAsarPatched(patched) && !IsAsarPatched(pkgB));
        const auto jp = nlohmann::json::parse(patched);  // 补的空格不影响 JSON 解析，嵌套对象里的同名键不被误改
        assert(jp["main"] == "../agp-m.cjs");
        assert(jp["version"] == "2.36.0");
        assert(jp["author"]["main"] == "inner");
        // 已改写的不能再改写；还原与改写互逆，字节级一致
        std::string again, raw2;
        assert(!BuildAsarPatch(patched, &again, &raw2));
        std::string restored;
        assert(RestoreAsarMain(patched, raw, &restored) && restored == pkgB);
        // 未改写的文件、与实际补位对不上的原值：一律拒绝还原，不乱写
        assert(!RestoreAsarMain(pkgB, raw, &restored));
        assert(!RestoreAsarMain(patched, "./dist/longer/main.js", &restored));
        assert(!RestoreAsarMain(patched, "../x.js", &restored));

        // 原值恰好 12 个字符：不补空格；比 12 短（无法等长）、没有 main、main 不是字符串、入口不安全：拒绝
        std::string p12, r12;
        const std::string pkg12 = "{\"version\":\"1\",\"main\":\"dist/main.js\"}";
        assert(BuildAsarPatch(pkg12, &p12, &r12) && p12.size() == pkg12.size() && r12 == "dist/main.js");
        assert(RestoreAsarMain(p12, r12, &restored) && restored == pkg12);
        assert(!BuildAsarPatch("{\"main\":\"a.js\"}", &p12, &r12));
        assert(!BuildAsarPatch("{\"version\":\"1\"}", &p12, &r12));
        assert(!BuildAsarPatch("{\"main\":123}", &p12, &r12));
        assert(!BuildAsarPatch("{\"main\":\"../outside/entry.js\"}", &p12, &r12));
        assert(!BuildAsarPatch("{\"main\":\"dist/main.node.exe\"}", &p12, &r12));

        // 在最小 asar 里做定点改写：长度与头部不变，按头部找到的位置读回就是改写后的内容
        std::string pkgOff, pkgPatched, pkgRaw;
        uint64_t o2 = 0;
        uint32_t s2 = 0;
        assert(FindAsarFile(header, "package.json", &o2, &s2));
        pkgOff = asar.substr(static_cast<size_t>(prefix.dataStart + o2), s2);
        assert(BuildAsarPatch(pkgOff, &pkgPatched, &pkgRaw));
        std::string asarPatched = asar;
        asarPatched.replace(static_cast<size_t>(prefix.dataStart + o2), s2, pkgPatched);
        assert(asarPatched.size() == asar.size());
        assert(asarPatched.substr(0, static_cast<size_t>(prefix.dataStart + o2)) == asar.substr(0, static_cast<size_t>(prefix.dataStart + o2)));
        assert(nlohmann::json::parse(asarPatched.substr(static_cast<size_t>(prefix.dataStart + o2), s2))["main"] == "../agp-m.cjs");

        // 备份记录：只认带标记、原文合法的记录
        assert(ParseAsarBackup(BuildAsarBackup("./dist/main.js")) == "./dist/main.js");
        assert(ParseAsarBackup("garbage").empty());
        assert(ParseAsarBackup("{\"v\":1,\"main\":\"./dist/main.js\"}").empty());
        // 标记齐全但原文不安全（越级路径）的记录同样拒绝
        assert(ParseAsarBackup("{\"v\":1,\"agpClientHook\":1,\"main\":\"../evil.js\"}").empty());

        // 入口脚本：先加载钩子、再加载 asar 里的原入口；标记行保留 main 原文，可据此还原
        const std::string entryB = BuildAsarEntryScript("./dist/main.js");
        assert(entryB.find("{{") == std::string::npos);
        assert(RawMainFromAsarEntry(entryB) == "./dist/main.js");
        const size_t hb = entryB.find("require(\"./agp-client-hook.cjs\")");
        const size_t ob = entryB.find("require(path.join(process.resourcesPath, \"app.asar\", \"dist/main.js\"))");
        assert(hb != std::string::npos && ob != std::string::npos && hb < ob);
        assert(entryB.find("setAppPath") == std::string::npos);  // 方案 B 本来就从 app.asar 启动，不碰 AppPath
        assert(RawMainFromAsarEntry("nothing").empty());
    }
    return 0;
}
