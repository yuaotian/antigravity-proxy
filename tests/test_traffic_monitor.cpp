#include <cassert>
#include <iostream>
#include <string>
#include "network/TrafficMonitor.hpp"

int main() {
    auto& tm = Network::TrafficMonitor::Instance();
    tm.SetFlushEnabled(false);
    tm.ResetForTest();

    const SOCKET sProxy = static_cast<SOCKET>(101);
    const SOCKET sDirect = static_cast<SOCKET>(102);
    const SOCKET sLocal = static_cast<SOCKET>(103);

    tm.RecordConnection(sProxy, Network::TrafficRoute::Proxied);
    tm.RecordConnection(sDirect, Network::TrafficRoute::Direct);
    tm.SetSocketRoute(sLocal, Network::TrafficRoute::Local);
    tm.RecordBlocked();

    // 同步收发计数
    tm.RecordSendBytes(sProxy, 1200);
    tm.RecordRecvBytes(sProxy, 4800);
    tm.RecordSendBytes(sDirect, 300);
    tm.RecordRecvBytes(sDirect, 900);
    tm.RecordSendBytes(sLocal, 512);
    tm.RecordRecvBytes(sLocal, 1024);

    // 异步 Overlapped IOCP 收发计数与失败清理
    OVERLAPPED ovlSend{};
    OVERLAPPED ovlRecv{};
    OVERLAPPED ovlDrop{};
    tm.TrackOverlappedIo(&ovlSend, sProxy, true);
    tm.TrackOverlappedIo(&ovlRecv, sProxy, false);
    tm.TrackOverlappedIo(&ovlDrop, sDirect, false);

    tm.CompleteOverlappedIo(&ovlSend, 800);
    tm.CompleteOverlappedIo(&ovlRecv, 2200);
    // 重复完成不得重复计费
    tm.CompleteOverlappedIo(&ovlRecv, 9999);
    tm.DropOverlappedIo(&ovlDrop);
    tm.CompleteOverlappedIo(&ovlDrop, 9999);

    assert(tm.GetProxiedTxBytes() == 2000);
    assert(tm.GetProxiedRxBytes() == 7000);
    assert(tm.GetDirectTxBytes() == 300);
    assert(tm.GetDirectRxBytes() == 900);
    assert(tm.GetLocalTxBytes() == 512);
    assert(tm.GetLocalRxBytes() == 1024);
    assert(tm.GetProxiedConns() == 1);
    assert(tm.GetDirectConns() == 1);
    assert(tm.GetBlockedConns() == 1);

    // 关闭后忘记路由，句柄复用不再误判为代理
    tm.ForgetSocket(sProxy);
    assert(tm.GetSocketRoute(sProxy) == Network::TrafficRoute::Unknown);

    const std::string json = tm.BuildStatsJson("socks5://127.0.0.1:10808");
    assert(json.find("\"proxied_tx_bytes\":2000") != std::string::npos);
    assert(json.find("\"proxied_rx_bytes\":7000") != std::string::npos);
    assert(json.find("\"direct_tx_bytes\":300") != std::string::npos);
    assert(json.find("\"direct_rx_bytes\":900") != std::string::npos);
    assert(json.find("\"local_tx_bytes\":512") != std::string::npos);
    assert(json.find("\"local_rx_bytes\":1024") != std::string::npos);
    assert(json.find("\"proxied_conns\":1") != std::string::npos);
    assert(json.find("\"direct_conns\":1") != std::string::npos);
    assert(json.find("\"blocked_conns\":1") != std::string::npos);
    assert(json.find("\"proxy_endpoint\":\"socks5://127.0.0.1:10808\"") != std::string::npos);

    std::cout << "traffic_monitor_tests passed!" << std::endl;
    return 0;
}
