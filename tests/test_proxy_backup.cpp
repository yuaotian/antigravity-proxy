// 回归测试在 Release 构建下也必须执行断言。
#ifdef NDEBUG
#undef NDEBUG
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <cassert>
#include <chrono>
#include <iostream>
#include <string>
#include <vector>
#include "core/Config.hpp"
#include "network/ProxyFailover.hpp"

static SOCKET CreateLoopbackListener(int* outPort) {
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    assert(s != INVALID_SOCKET);
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = 0; // 由系统分配临时端口
    assert(bind(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0);
    assert(listen(s, 8) == 0);
    int len = sizeof(addr);
    assert(getsockname(s, reinterpret_cast<sockaddr*>(&addr), &len) == 0);
    *outPort = ntohs(addr.sin_port);
    return s;
}

static int AllocateUnusedLoopbackPort() {
    int port = 0;
    SOCKET s = CreateLoopbackListener(&port);
    closesocket(s);
    return port;
}

static void TestParseBackupEntry() {
    Core::ProxyEndpoint primary;
    primary.host = "127.0.0.1";
    primary.port = 7890;
    primary.type = "socks5";
    primary.username = "alice";
    primary.password = "secret";

    Core::ProxyEndpoint ep;
    std::string err;

    // 1. 纯 IPv4 继承主代理的端口、协议与账密
    assert(Core::ParseProxyBackupEntry("192.168.3.5", primary, &ep, &err));
    assert(ep.host == "192.168.3.5");
    assert(ep.port == 7890);
    assert(ep.type == "socks5");
    assert(ep.username == "alice");
    assert(ep.password == "secret");

    // 2. host:port 覆盖主机与端口，其余继承主代理
    assert(Core::ParseProxyBackupEntry(" 10.0.0.2:7897 ", primary, &ep, &err));
    assert(ep.host == "10.0.0.2");
    assert(ep.port == 7897);
    assert(ep.type == "socks5");
    assert(ep.username == "alice");

    // 3. 裸 IPv6 继承主代理端口
    assert(Core::ParseProxyBackupEntry("::1", primary, &ep, &err));
    assert(ep.host == "::1");
    assert(ep.port == 7890);

    // 4. 方括号包裹的 IPv6 + 端口
    assert(Core::ParseProxyBackupEntry("[::1]:10808", primary, &ep, &err));
    assert(ep.host == "::1");
    assert(ep.port == 10808);

    // 5. 完整 URL（含协议、账密、末尾斜杠，https 归一为 http）
    assert(Core::ParseProxyBackupEntry("https://bob:pw@10.20.30.40:8080/", primary, &ep, &err));
    assert(ep.type == "http");
    assert(ep.host == "10.20.30.40");
    assert(ep.port == 8080);
    assert(ep.username == "bob");
    assert(ep.password == "pw");

    // 6. 带协议但省略端口时继承主代理端口
    assert(Core::ParseProxyBackupEntry("http://proxy.office.local", primary, &ep, &err));
    assert(ep.type == "http");
    assert(ep.host == "proxy.office.local");
    assert(ep.port == 7890);

    // 7. 非法输入校验
    assert(!Core::ParseProxyBackupEntry("", primary, &ep, &err));
    assert(!Core::ParseProxyBackupEntry("   ", primary, &ep, &err));
    assert(!Core::ParseProxyBackupEntry("ftp://1.2.3.4:21", primary, &ep, &err));
    assert(!Core::ParseProxyBackupEntry("10.0.0.1:0", primary, &ep, &err));
    assert(!Core::ParseProxyBackupEntry("10.0.0.1:70000", primary, &ep, &err));
    assert(!Core::ParseProxyBackupEntry("10.0.0.1:abc", primary, &ep, &err));
    assert(!Core::ParseProxyBackupEntry("[::1:7890", primary, &ep, &err));
    assert(!Core::ParseProxyBackupEntry("10.0.0.1/path", primary, &ep, &err));
    assert(!Core::ParseProxyBackupEntry("10.0.0.1 10.0.0.2", primary, &ep, &err));
}

static void TestBuildCandidatesAndSelfTarget() {
    Core::ProxyConfig cfg;
    cfg.host = "192.168.1.10";
    cfg.port = 7890;
    cfg.type = "socks5";
    cfg.backup_hosts = {
        "192.168.1.10",        // 与主代理重复，应去重
        "192.168.2.20",        // 有效备用 #1
        "192.168.2.20:7890",   // 与备用 #1 重复，应去重
        "http://10.0.0.5:8080",// 有效备用 #2
        "bad://1.2.3.4:80"     // 非法协议，应跳过并输出告警
    };
    std::vector<std::string> warnings;
    cfg.candidates = Core::BuildProxyCandidates(cfg, &warnings);
    assert(cfg.candidates.size() == 3);
    assert(warnings.size() == 1);
    assert(cfg.HasBackupProxies());
    assert(cfg.candidates[0].host == "192.168.1.10" && cfg.candidates[0].port == 7890);
    assert(cfg.candidates[1].host == "192.168.2.20" && cfg.candidates[1].port == 7890);
    assert(cfg.candidates[2].host == "10.0.0.5" && cfg.candidates[2].port == 8080 && cfg.candidates[2].type == "http");

    // 主代理与全部备用代理均需命中自身旁路检查，防止回环
    assert(Core::IsAnyProxyEndpointTarget("192.168.1.10", 7890, cfg));
    assert(Core::IsAnyProxyEndpointTarget("192.168.2.20", 7890, cfg));
    assert(Core::IsAnyProxyEndpointTarget("10.0.0.5", 8080, cfg));
    assert(!Core::IsAnyProxyEndpointTarget("10.0.0.5", 443, cfg));
    assert(!Core::IsAnyProxyEndpointTarget("8.8.8.8", 7890, cfg));
}

static void TestFailoverProbing() {
    WSADATA wsa{};
    assert(WSAStartup(MAKEWORD(2, 2), &wsa) == 0);

    const int deadPort = AllocateUnusedLoopbackPort();
    int livePort1 = 0;
    int livePort2 = 0;
    SOCKET listener1 = CreateLoopbackListener(&livePort1);
    SOCKET listener2 = CreateLoopbackListener(&livePort2);

    Network::ProxyFailoverManager::ProbeFns fns{};
    fns.socketFn = &::socket;
    fns.connectFn = &::connect;
    fns.closeSocketFn = &::closesocket;
    fns.getAddrInfoFn = &::getaddrinfo;

    // 场景 1：主代理不可达、备用代理可达 -> 自动选中备用 #1
    {
        Core::ProxyConfig cfg;
        cfg.host = "127.0.0.1";
        cfg.port = deadPort;
        cfg.type = "socks5";
        cfg.backup_hosts = { "127.0.0.1:" + std::to_string(livePort1) };
        cfg.candidates = Core::BuildProxyCandidates(cfg);

        Network::ProxyFailoverManager mgr;
        auto sel = mgr.GetActive(cfg, fns, 1000);
        assert(sel.index == 1);
        assert(sel.endpoint.port == livePort1);
    }

    // 场景 2：主备均可达 -> 优先选中主代理；主代理断开后重新探测切到备用 #1
    {
        Core::ProxyConfig cfg;
        cfg.host = "127.0.0.1";
        cfg.port = livePort1;
        cfg.type = "socks5";
        cfg.backup_hosts = { "127.0.0.1:" + std::to_string(livePort2) };
        cfg.candidates = Core::BuildProxyCandidates(cfg);

        Network::ProxyFailoverManager mgr;
        auto sel = mgr.GetActive(cfg, fns, 1000);
        assert(sel.index == 0);
        assert(sel.endpoint.port == livePort1);

        closesocket(listener1);
        listener1 = INVALID_SOCKET;
        int picked = Network::ProxyFailoverManager::ProbeCandidates(cfg.candidates, fns, 1000, 150);
        assert(picked == 1);
    }

    if (listener1 != INVALID_SOCKET) closesocket(listener1);
    if (listener2 != INVALID_SOCKET) closesocket(listener2);
    WSACleanup();
}

int main() {
    TestParseBackupEntry();
    TestBuildCandidatesAndSelfTarget();
    TestFailoverProbing();
    std::cout << "All proxy backup & failover tests passed!" << std::endl;
    return 0;
}
