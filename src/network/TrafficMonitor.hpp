#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <windows.h>
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <mutex>
#include <shared_mutex>
#include <sstream>
#include <string>
#include <unordered_map>
#include "../core/Logger.hpp"
#include "../core/Config.hpp"

namespace Network {

    enum class TrafficRoute : uint8_t {
        Unknown = 0,
        Proxied = 1,
        Direct = 2,
        Local = 3,
    };

    // 流量监控器
    // 1) 始终以无锁原子计数统计本进程走代理 / 非代理直连 / 本地回环的精确上下行字节与连接数，
    //    每 2 秒低开销原子写出 traffic-stats-<pid>.json 供桌面端状态栏聚合展示；
    // 2) 开启 trafficLogging 时保留原有的十六进制摘要日志。
    class TrafficMonitor {
    public:
        static constexpr ULONGLONG kFlushIntervalMs = 2000;
        static constexpr size_t kMaxPendingOverlapped = 8192;

        static TrafficMonitor& Instance() {
            static TrafficMonitor instance;
            return instance;
        }

        // 设置 socket 路由分类（不递增连接计数，适合 loopback 等高频通道）
        void SetSocketRoute(SOCKET s, TrafficRoute route) {
            if (s == INVALID_SOCKET) return;
            std::unique_lock<std::shared_mutex> lock(routeMtx_);
            socketRoutes_[s] = route;
        }

        // 记录新连接路由分类并递增对应连接计数
        void RecordConnection(SOCKET s, TrafficRoute route) {
            if (s != INVALID_SOCKET) {
                SetSocketRoute(s, route);
            }
            if (route == TrafficRoute::Proxied) {
                proxiedConns_.fetch_add(1, std::memory_order_relaxed);
            } else if (route == TrafficRoute::Direct) {
                directConns_.fetch_add(1, std::memory_order_relaxed);
            }
            MaybeFlushStats();
        }

        // 记录被策略阻断的连接（如 UDP/IPv6 block）
        void RecordBlocked() {
            blockedConns_.fetch_add(1, std::memory_order_relaxed);
            MaybeFlushStats();
        }

        // socket 关闭时清理映射，避免句柄复用误分类
        void ForgetSocket(SOCKET s) {
            if (s == INVALID_SOCKET) return;
            std::unique_lock<std::shared_mutex> lock(routeMtx_);
            socketRoutes_.erase(s);
        }

        TrafficRoute GetSocketRoute(SOCKET s) const {
            if (s == INVALID_SOCKET) return TrafficRoute::Unknown;
            std::shared_lock<std::shared_mutex> lock(routeMtx_);
            auto it = socketRoutes_.find(s);
            return it != socketRoutes_.end() ? it->second : TrafficRoute::Unknown;
        }

        // 记录实际已发送字节数
        void RecordSendBytes(SOCKET s, size_t bytes) {
            if (bytes == 0) return;
            const TrafficRoute route = GetSocketRoute(s);
            if (route == TrafficRoute::Proxied) {
                proxiedTxBytes_.fetch_add(bytes, std::memory_order_relaxed);
            } else if (route == TrafficRoute::Local) {
                localTxBytes_.fetch_add(bytes, std::memory_order_relaxed);
            } else {
                directTxBytes_.fetch_add(bytes, std::memory_order_relaxed);
            }
            MaybeFlushStats();
        }

        // 记录实际已接收字节数
        void RecordRecvBytes(SOCKET s, size_t bytes) {
            if (bytes == 0) return;
            const TrafficRoute route = GetSocketRoute(s);
            if (route == TrafficRoute::Proxied) {
                proxiedRxBytes_.fetch_add(bytes, std::memory_order_relaxed);
            } else if (route == TrafficRoute::Local) {
                localRxBytes_.fetch_add(bytes, std::memory_order_relaxed);
            } else {
                directRxBytes_.fetch_add(bytes, std::memory_order_relaxed);
            }
            MaybeFlushStats();
        }

        // 登记挂起中的异步 WSASend / WSARecv（仅在 WSA_IO_PENDING 时调用，避免同步完成重复计数）
        void TrackOverlappedIo(LPOVERLAPPED ovl, SOCKET s, bool isSend) {
            if (!ovl || s == INVALID_SOCKET) return;
            std::lock_guard<std::mutex> lock(ovlMtx_);
            if (pendingIo_.size() >= kMaxPendingOverlapped) {
                pendingIo_.clear();
            }
            pendingIo_[ovl] = PendingIo{ s, isSend };
        }

        // 异步 IOCP / WSAGetOverlappedResult 成功完成时按实际传输字节入账
        void CompleteOverlappedIo(LPOVERLAPPED ovl, DWORD bytesTransferred) {
            if (!ovl) return;
            PendingIo item{};
            {
                std::lock_guard<std::mutex> lock(ovlMtx_);
                auto it = pendingIo_.find(ovl);
                if (it == pendingIo_.end()) return;
                item = it->second;
                pendingIo_.erase(it);
            }
            if (bytesTransferred == 0) return;
            if (item.isSend) {
                RecordSendBytes(item.sock, static_cast<size_t>(bytesTransferred));
            } else {
                RecordRecvBytes(item.sock, static_cast<size_t>(bytesTransferred));
            }
        }

        // 异步 I/O 失败或取消时清理挂起记录
        void DropOverlappedIo(LPOVERLAPPED ovl) {
            if (!ovl) return;
            std::lock_guard<std::mutex> lock(ovlMtx_);
            pendingIo_.erase(ovl);
        }

        // 记录发送数据（原十六进制摘要日志，仅在 trafficLogging=true 时输出）
        void LogSend(SOCKET s, const char* buf, int len) {
            if (!Core::Config::Instance().trafficLogging) return;
            std::string summary = FormatTrafficSummary("SEND", s, buf, len);
            Core::Logger::Info(summary);
        }

        // 记录接收数据（原十六进制摘要日志，仅在 trafficLogging=true 时输出）
        void LogRecv(SOCKET s, const char* buf, int len) {
            if (!Core::Config::Instance().trafficLogging) return;
            std::string summary = FormatTrafficSummary("RECV", s, buf, len);
            Core::Logger::Info(summary);
        }

        // 生成标准 JSON 快照（供单测与原子落盘共用）
        std::string BuildStatsJson(const std::string& proxyEndpoint = "") const {
            std::ostringstream oss;
            oss << "{"
                << "\"pid\":" << static_cast<unsigned long>(GetCurrentProcessId()) << ","
                << "\"proxied_tx_bytes\":" << proxiedTxBytes_.load(std::memory_order_relaxed) << ","
                << "\"proxied_rx_bytes\":" << proxiedRxBytes_.load(std::memory_order_relaxed) << ","
                << "\"direct_tx_bytes\":" << directTxBytes_.load(std::memory_order_relaxed) << ","
                << "\"direct_rx_bytes\":" << directRxBytes_.load(std::memory_order_relaxed) << ","
                << "\"local_tx_bytes\":" << localTxBytes_.load(std::memory_order_relaxed) << ","
                << "\"local_rx_bytes\":" << localRxBytes_.load(std::memory_order_relaxed) << ","
                << "\"proxied_conns\":" << proxiedConns_.load(std::memory_order_relaxed) << ","
                << "\"direct_conns\":" << directConns_.load(std::memory_order_relaxed) << ","
                << "\"blocked_conns\":" << blockedConns_.load(std::memory_order_relaxed) << ","
                << "\"proxy_endpoint\":\"" << EscapeJson(proxyEndpoint) << "\""
                << "}\n";
            return oss.str();
        }

        // 节流原子写出 traffic-stats-<pid>.json（无后台线程，零 DllMain 死锁风险）
        void MaybeFlushStats(bool force = false) {
            if (!flushEnabled_.load(std::memory_order_relaxed)) return;
            const ULONGLONG now = GetTickCount64();
            ULONGLONG prev = lastFlushTick_.load(std::memory_order_relaxed);
            if (!force && prev != 0 && (now - prev) < kFlushIntervalMs) {
                return;
            }
            if (!lastFlushTick_.compare_exchange_strong(prev, now, std::memory_order_acq_rel)) {
                return;
            }
            WriteStatsFile();
        }

        // 卸载时清理本进程快照文件
        void CleanupStatsFile() {
            flushEnabled_.store(false, std::memory_order_relaxed);
            {
                std::unique_lock<std::shared_mutex> lock(routeMtx_);
                socketRoutes_.clear();
            }
            {
                std::lock_guard<std::mutex> lock(ovlMtx_);
                pendingIo_.clear();
            }
            const std::string statsPath = GetStatsFilePath();
            if (!statsPath.empty()) {
                DeleteFileA(statsPath.c_str());
                DeleteFileA((statsPath + ".tmp").c_str());
            }
        }

        void SetFlushEnabled(bool enabled) {
            flushEnabled_.store(enabled, std::memory_order_relaxed);
        }

        // 单测重置状态
        void ResetForTest() {
            proxiedTxBytes_.store(0, std::memory_order_relaxed);
            proxiedRxBytes_.store(0, std::memory_order_relaxed);
            directTxBytes_.store(0, std::memory_order_relaxed);
            directRxBytes_.store(0, std::memory_order_relaxed);
            localTxBytes_.store(0, std::memory_order_relaxed);
            localRxBytes_.store(0, std::memory_order_relaxed);
            proxiedConns_.store(0, std::memory_order_relaxed);
            directConns_.store(0, std::memory_order_relaxed);
            blockedConns_.store(0, std::memory_order_relaxed);
            lastFlushTick_.store(0, std::memory_order_relaxed);
            {
                std::unique_lock<std::shared_mutex> lock(routeMtx_);
                socketRoutes_.clear();
            }
            {
                std::lock_guard<std::mutex> lock(ovlMtx_);
                pendingIo_.clear();
            }
        }

        uint64_t GetProxiedTxBytes() const { return proxiedTxBytes_.load(std::memory_order_relaxed); }
        uint64_t GetProxiedRxBytes() const { return proxiedRxBytes_.load(std::memory_order_relaxed); }
        uint64_t GetDirectTxBytes() const { return directTxBytes_.load(std::memory_order_relaxed); }
        uint64_t GetDirectRxBytes() const { return directRxBytes_.load(std::memory_order_relaxed); }
        uint64_t GetLocalTxBytes() const { return localTxBytes_.load(std::memory_order_relaxed); }
        uint64_t GetLocalRxBytes() const { return localRxBytes_.load(std::memory_order_relaxed); }
        uint64_t GetProxiedConns() const { return proxiedConns_.load(std::memory_order_relaxed); }
        uint64_t GetDirectConns() const { return directConns_.load(std::memory_order_relaxed); }
        uint64_t GetBlockedConns() const { return blockedConns_.load(std::memory_order_relaxed); }

    private:
        struct PendingIo {
            SOCKET sock = INVALID_SOCKET;
            bool isSend = false;
        };

        static std::string EscapeJson(const std::string& input) {
            std::string out;
            out.reserve(input.size());
            for (char c : input) {
                if (c == '\\') out += "\\\\";
                else if (c == '"') out += "\\\"";
                else if (static_cast<unsigned char>(c) >= 0x20) out += c;
            }
            return out;
        }

        static std::string GetStatsFilePath() {
            const std::string dir = Core::Logger::GetLogDirectoryPath();
            if (dir.empty()) return "";
            return dir + "\\traffic-stats-" + std::to_string(GetCurrentProcessId()) + ".json";
        }

        void WriteStatsFile() {
            const std::string statsPath = GetStatsFilePath();
            if (statsPath.empty()) return;
            const auto& proxy = Core::Config::Instance().proxy;
            std::string ep;
            if (proxy.port > 0 && !proxy.host.empty()) {
                ep = proxy.type + "://" + proxy.host + ":" + std::to_string(proxy.port);
            }
            const std::string payload = BuildStatsJson(ep);
            const std::string tmpPath = statsPath + ".tmp";
            std::lock_guard<std::mutex> lock(flushMtx_);
            std::ofstream ofs(tmpPath, std::ios::binary | std::ios::trunc);
            if (!ofs.is_open()) return;
            ofs.write(payload.data(), static_cast<std::streamsize>(payload.size()));
            ofs.close();
            if (!ofs.fail()) {
                MoveFileExA(tmpPath.c_str(), statsPath.c_str(), MOVEFILE_REPLACE_EXISTING);
            }
        }

        // 格式化流量摘要
        std::string FormatTrafficSummary(const char* direction, SOCKET s, const char* buf, int len) {
            std::string result = "[" + std::string(direction) + "] Socket=" + std::to_string((uintptr_t)s);
            result += " Len=" + std::to_string(len);

            // 显示前 32 字节的十六进制摘要
            if (len > 0 && buf) {
                result += " Data=";
                int displayLen = (len > 32) ? 32 : len;
                for (int i = 0; i < displayLen; i++) {
                    char hex[4];
                    sprintf_s(hex, "%02X ", (unsigned char)buf[i]);
                    result += hex;
                }
                if (len > 32) result += "...";
            }

            return result;
        }

        mutable std::shared_mutex routeMtx_;
        std::unordered_map<SOCKET, TrafficRoute> socketRoutes_;

        std::mutex ovlMtx_;
        std::unordered_map<LPOVERLAPPED, PendingIo> pendingIo_;

        std::mutex flushMtx_;
        std::atomic<bool> flushEnabled_{ true };
        std::atomic<ULONGLONG> lastFlushTick_{ 0 };

        std::atomic<uint64_t> proxiedTxBytes_{ 0 };
        std::atomic<uint64_t> proxiedRxBytes_{ 0 };
        std::atomic<uint64_t> directTxBytes_{ 0 };
        std::atomic<uint64_t> directRxBytes_{ 0 };
        std::atomic<uint64_t> localTxBytes_{ 0 };
        std::atomic<uint64_t> localRxBytes_{ 0 };
        std::atomic<uint64_t> proxiedConns_{ 0 };
        std::atomic<uint64_t> directConns_{ 0 };
        std::atomic<uint64_t> blockedConns_{ 0 };
    };
}
