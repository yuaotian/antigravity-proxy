// 会话摘要位入口改写纯逻辑回归测试（Release 下也必须执行断言）。
#ifdef NDEBUG
#undef NDEBUG
#endif
#include <cassert>
#include <string>

#include "ide/ConversationSummaryLogic.hpp"

int main() {
    using namespace ConversationSummary;

    // 顶层 main 定位：跳过嵌套对象里的同名键、字符串里的转义引号与花括号
    const std::string pkg =
        "{\r\n  \"name\": \"Antigravity IDE\",\r\n  \"scripts\": { \"main\": \"nested\" },\r\n"
        "  \"note\": \"a \\\"quoted\\\" {brace} , main\",\r\n  \"main\": \"./out/main.js\",\r\n  \"type\": \"module\"\r\n}\r\n";
    assert(TopLevelString(pkg, "main") == "./out/main.js");
    assert(TopLevelString(pkg, "type") == "module");
    assert(TopLevelString(pkg, "missing").empty());
    // 数组里的字符串不会被当成键
    assert(TopLevelString("{\"list\":[\"main\",\"x\"],\"main\":\"./out/a.js\"}", "main") == "./out/a.js");
    // 值不是字符串时不匹配
    assert(TopLevelString("{\"main\": 1}", "main").empty());

    // 替换只改 main 的值，其余字节（含 CRLF、缩进、嵌套同名键）保持原样
    std::string next;
    assert(ReplaceTopLevelString(pkg, "main", EntryMain(), &next));
    assert(TopLevelString(next, "main") == EntryMain());
    assert(next.find("\"main\": \"nested\"") != std::string::npos);
    std::string back;
    assert(ReplaceTopLevelString(next, "main", "./out/main.js", &back));
    assert(back == pkg);
    assert(!ReplaceTopLevelString("{\"name\":\"x\"}", "main", "y", &next));

    // 原入口校验：只接受 ./out/ 下的普通文件名
    assert(OriginalMainFileName("./out/main.js") == "main.js");
    assert(OriginalMainFileName("./out/main.mjs") == "main.mjs");
    assert(OriginalMainFileName("./out/main.cjs") == "main.cjs");
    assert(OriginalMainFileName("./out/../main.js").empty());
    assert(OriginalMainFileName("./out/sub/main.js").empty());
    assert(OriginalMainFileName("./main.js").empty());
    assert(OriginalMainFileName("./out/main.json").empty());
    assert(OriginalMainFileName("./out/.hidden.js").empty());
    assert(OriginalMainFileName("./out/ma in.js").empty());
    assert(OriginalMainFileName(EntryMain()).empty());
    assert(OriginalMainFileName("./out/agp-summary-hook.cjs").empty());

    // 入口脚本：先导入钩子再导入原入口，标记行可还原
    const std::string entry = BuildEntryScript("main.js");
    const size_t hookAt = entry.find("import \"./agp-summary-hook.cjs\";");
    const size_t mainAt = entry.find("import \"./main.js\";");
    assert(hookAt != std::string::npos && mainAt != std::string::npos && hookAt < mainAt);
    assert(entry.find("{{ORIGINAL}}") == std::string::npos);
    assert(OriginalMainFromEntry(entry) == "./out/main.js");
    assert(OriginalMainFromEntry("// nothing").empty());
    assert(OriginalMainFromEntry("// agp-original-main: ./out/../x.js\n").empty());

    // 钩子脚本：只注入聊天页、吞掉异常、不包含原始字符串结束符
    const std::string hook = HookScript();
    assert(hook.find("extensionView=true") != std::string::npos);
    assert(hook.find("did-frame-finish-load") != std::string::npos);
    assert(hook.find(")AGPJS") == std::string::npos);
    // 设置页翻译：只认 /settings-standalone，语言取自 i18n-pref.json，引擎与词典路径取自 client-hook.json
    assert(hook.find("settings-standalone") != std::string::npos);
    assert(hook.find("i18n-pref.json") != std::string::npos);
    assert(hook.find("client-hook.json") != std::string::npos);
    assert(hook.find("__AGP_I18N_ENGINE__") != std::string::npos);
    return 0;
}
