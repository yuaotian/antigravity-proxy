// Release 校验清单解析纯逻辑回归测试（Release 下也必须执行断言）。
#ifdef NDEBUG
#undef NDEBUG
#endif
#include <cassert>
#include <string>

#include "update/ReleaseSums.hpp"

int main() {
    using ReleaseSums::ParseLatestTag;
    const std::string h(64, 'a');

    // 真实清单格式（release.yml: sha256sum *.zip *.vsix）：取第一条合格行；CRLF 换行同样可解析
    assert(ParseLatestTag(h + "  antigravity-proxy-v2.6.21-cli-lite-win-x64.zip\n" + h + "  antigravity-proxy-v2.6.21-ide-win-x64.zip\n") == "v2.6.21");
    assert(ParseLatestTag(h + "  antigravity-proxy-v2.6.21-ide-win-x64.zip\r\n") == "v2.6.21");
    // 两段版本号、二进制模式 * 前缀、大写十六进制
    assert(ParseLatestTag(std::string(64, 'F') + " *antigravity-proxy-v2.7-ide-win-x86.zip") == "v2.7");
    // 代理站返回的错误页等不合格行被跳过
    assert(ParseLatestTag("<html>error</html>\n" + h + "  antigravity-proxy-v3.0.1-ide-extension-win-x64.vsix\n") == "v3.0.1");

    // 不合格：哈希长度不对、非本项目资产、版本号后不是 '-'、只有一段版本号、非十六进制、空文本
    assert(ParseLatestTag(std::string(63, 'a') + "  antigravity-proxy-v2.6.21-ide-win-x64.zip").empty());
    assert(ParseLatestTag(std::string(65, 'a') + "  antigravity-proxy-v2.6.21-ide-win-x64.zip").empty());
    assert(ParseLatestTag(h + "  other-tool-v2.6.21-win-x64.zip").empty());
    assert(ParseLatestTag(h + "  antigravity-proxy-v2.6.21.zip").empty());
    assert(ParseLatestTag(h + "  antigravity-proxy-v2-ide-win-x64.zip").empty());
    assert(ParseLatestTag(std::string(64, 'g') + "  antigravity-proxy-v2.6.21-ide-win-x64.zip").empty());
    assert(ParseLatestTag("").empty());
    return 0;
}
