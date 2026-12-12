#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <algorithm>
#include <chrono>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>
#include "../core/Config.hpp"
#include "../core/Logger.hpp"

namespace Network {

    /**
     * 多代理候选快速探测与自动故障切换（支持主代理 + 备用代理地址）。
     *
     * 设计目标：
     * - 未配置 backup_hosts 时零额外开销、零探测延迟，行为与单代理完全一致。
     * - 配置 backup_hosts 后，使用单线程非阻塞 select() 同时探测所有候选代理：
     *   * 主代理可达：~1-5ms 内直接选中主代理；
     *   * 主代理拒绝/不可达且备用可达：~1-5ms 内选中备用代理；
     *   * 主代理跨网段静默丢包（黑洞 IP）且备用可达：等待极短主代理宽限期（默认 250ms）后立即切到备用代理，避免 5 秒卡顿。
     * - 运行期当前代理连接失败时自动触发冷却保护的重新探测与切换，支持休眠唤醒切换办公场地免重启恢复。
     */
    class ProxyFailoverManager {
    public:
        using SocketFn = SOCKET (WSAAPI*)(int, int, int);
        using ConnectFn = int (WSAAPI*)(SOCKET, const sockaddr*, int);
        using CloseSocketFn = int (WSAAPI*)(SOCKET);
        using GetAddrInfoFn = INT (WSAAPI*)(PCSTR, PCSTR, const ADDRINFOA*, PADDRINFOA*);

        struct ProbeFns {
            SocketFn socketFn = nullptr;
            ConnectFn connectFn = nullptr;
            CloseSocketFn closeSocketFn = nullptr;
            GetAddrInfoFn getAddrInfoFn = nullptr;
        };

        struct ActiveSelection {
            size_t index = 0;
            Core::ProxyEndpoint endpoint;
        };

        static constexpr int kDefaultMaxProbeMs = 1200;
        static constexpr int kDefaultPrimaryGraceMs = 250;
        static constexpr ULONGLONG kFailoverCooldownMs = 3000;

        static bool ResolveSingleAddress(const Core::ProxyEndpoint& ep, GetAddrInfoFn getAddrInfoFn,
                                         sockaddr_storage* outAddr, int* outLen) {
            if (!outAddr || !outLen || ep.host.empty() || ep.port <= 0 || ep.port > 65535) return false;
            std::memset(outAddr, 0, sizeof(*outAddr));
            *outLen = 0;

            in_addr addr4{};
            if (inet_pton(AF_INET, ep.host.c_str(), &addr4) == 1) {
                auto* a4 = reinterpret_cast<sockaddr_in*>(outAddr);
                a4->sin_family = AF_INET;
                a4->sin_port = htons(static_cast<u_short>(ep.port));
                a4->sin_addr = addr4;
                *outLen = static_cast<int>(sizeof(sockaddr_in));
                return true;
            }

            in6_addr addr6{};
            if (inet_pton(AF_INET6, ep.host.c_str(), &addr6) == 1) {
                auto* a6 = reinterpret_cast<sockaddr_in6*>(outAddr);
                a6->sin6_family = AF_INET6;
                a6->sin6_port = htons(static_cast<u_short>(ep.port));
                a6->sin6_addr = addr6;
                *outLen = static_cast<int>(sizeof(sockaddr_in6));
                return true;
            }

            addrinfo hints{};
            hints.ai_family = AF_UNSPEC;
            hints.ai_socktype = SOCK_STREAM;
            hints.ai_protocol = IPPROTO_TCP;
            addrinfo* res = nullptr;
            const int rc = getAddrInfoFn
                ? getAddrInfoFn(ep.host.c_str(), nullptr, &hints, &res)
                : getaddrinfo(ep.host.c_str(), nullptr, &hints, &res);
            if (rc != 0 || !res) return false;

            bool ok = false;
            for (addrinfo* it = res; it; it = it->ai_next) {
                if (!it->ai_addr) continue;
                if (it->ai_addr->sa_family == AF_INET) {
                    auto a4 = *reinterpret_cast<const sockaddr_in*>(it->ai_addr);
                    a4.sin_port = htons(static_cast<u_short>(ep.port));
                    std::memcpy(outAddr, &a4, sizeof(a4));
                    *outLen = static_cast<int>(sizeof(a4));
                    ok = true;
                    break;
                }
                if (it->ai_addr->sa_family == AF_INET6 && !ok) {
                    auto a6 = *reinterpret_cast<const sockaddr_in6*>(it->ai_addr);
                    a6.sin6_port = htons(static_cast<u_short>(ep.port));
                    std::memcpy(outAddr, &a6, sizeof(a6));
                    *outLen = static_cast<int>(sizeof(a6));
                    ok = true;
                }
            }
            freeaddrinfo(res);
            return ok;
        }

        /**
         * 并发非阻塞 TCP 探测候选代理，返回最佳可达候选的下标；全部不可达返回 -1。
         * - 优先级按 candidates 下标升序（0 为主代理，1..N 为备用代理）。
         * - 若主代理在宽限期内连上则立刻返回 0；
         * - 若所有更高优先级候选均已失败且某备用已连上，则立刻返回该备用；
         * - 若主代理静默丢包超过 primaryGraceMs 且某备用已连上，则立刻返回优先级最高的已连通备用。
         */
        static int ProbeCandidates(const std::vector<Core::ProxyEndpoint>& candidates,
                                   const ProbeFns& fns,
                                   int maxProbeMs = kDefaultMaxProbeMs,
                                   int primaryGraceMs = kDefaultPrimaryGraceMs) {
            if (candidates.empty()) return -1;
            if (maxProbeMs <= 0) maxProbeMs = kDefaultMaxProbeMs;
            if (primaryGraceMs < 0) primaryGraceMs = 0;
            if (primaryGraceMs > maxProbeMs) primaryGraceMs = maxProbeMs;

            const SocketFn rawSocket = fns.socketFn ? fns.socketFn : &::socket;
            const ConnectFn rawConnect = fns.connectFn ? fns.connectFn : &::connect;
            const CloseSocketFn rawClose = fns.closeSocketFn ? fns.closeSocketFn : &::closesocket;

            enum class State { Failed, Pending, Succeeded };
            struct Slot {
                SOCKET sock = INVALID_SOCKET;
                State state = State::Failed;
            };

            const size_t count = (std::min)(candidates.size(), static_cast<size_t>(FD_SETSIZE));
            std::vector<Slot> slots(count);

            auto cleanup = [&]() {
                for (auto& sl : slots) {
                    if (sl.sock != INVALID_SOCKET) {
                        rawClose(sl.sock);
                        sl.sock = INVALID_SOCKET;
                    }
                }
            };

            for (size_t i = 0; i < count; ++i) {
                sockaddr_storage ss{};
                int ssLen = 0;
                if (!ResolveSingleAddress(candidates[i], fns.getAddrInfoFn, &ss, &ssLen)) {
                    slots[i].state = State::Failed;
                    continue;
                }
                SOCKET s = rawSocket(ss.ss_family, SOCK_STREAM, IPPROTO_TCP);
                if (s == INVALID_SOCKET) {
                    slots[i].state = State::Failed;
                    continue;
                }
                u_long nb = 1;
                ioctlsocket(s, FIONBIO, &nb);
                const int rc = rawConnect(s, reinterpret_cast<const sockaddr*>(&ss), ssLen);
                if (rc == 0) {
                    slots[i].sock = s;
                    slots[i].state = State::Succeeded;
                    if (i == 0) {
                        cleanup();
                        return 0;
                    }
                } else {
                    const int err = WSAGetLastError();
                    if (err == WSAEWOULDBLOCK || err == WSAEINPROGRESS) {
                        slots[i].sock = s;
                        slots[i].state = State::Pending;
                    } else {
                        rawClose(s);
                        slots[i].state = State::Failed;
                    }
                }
            }

            const auto start = std::chrono::steady_clock::now();
            const auto deadline = start + std::chrono::milliseconds(maxProbeMs);

            auto pickEarly = [&](int elapsedMs) -> int {
                if (slots[0].state == State::Succeeded) return 0;
                int bestSucceeded = -1;
                for (size_t i = 0; i < count; ++i) {
                    if (slots[i].state == State::Succeeded) {
                        bestSucceeded = static_cast<int>(i);
                        break;
                    }
                }
                if (bestSucceeded >= 0) {
                    bool anyHigherPending = false;
                    for (int i = 0; i < bestSucceeded; ++i) {
                        if (slots[static_cast<size_t>(i)].state == State::Pending) {
                            anyHigherPending = true;
                            break;
                        }
                    }
                    if (!anyHigherPending || elapsedMs >= primaryGraceMs) {
                        return bestSucceeded;
                    }
                }
                return -1;
            };

            for (;;) {
                const auto now = std::chrono::steady_clock::now();
                const int elapsedMs = static_cast<int>(
                    std::chrono::duration_cast<std::chrono::milliseconds>(now - start).count());

                const int early = pickEarly(elapsedMs);
                if (early >= 0) {
                    cleanup();
                    return early;
                }

                fd_set writeSet;
                fd_set exceptSet;
                FD_ZERO(&writeSet);
                FD_ZERO(&exceptSet);
                int pendingCount = 0;
                for (size_t i = 0; i < count; ++i) {
                    if (slots[i].state == State::Pending && slots[i].sock != INVALID_SOCKET) {
                        FD_SET(slots[i].sock, &writeSet);
                        FD_SET(slots[i].sock, &exceptSet);
                        ++pendingCount;
                    }
                }
                if (pendingCount == 0 || now >= deadline) {
                    break;
                }

                int remainMs = static_cast<int>(
                    std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count());
                if (remainMs <= 0) break;
                int sliceMs = (std::min)(remainMs, 50);
                timeval tv{};
                tv.tv_sec = sliceMs / 1000;
                tv.tv_usec = (sliceMs % 1000) * 1000;

                const int ready = select(0, nullptr, &writeSet, &exceptSet, &tv);
                if (ready < 0) {
                    break;
                }
                if (ready == 0) {
                    continue;
                }

                for (size_t i = 0; i < count; ++i) {
                    if (slots[i].state != State::Pending || slots[i].sock == INVALID_SOCKET) continue;
                    const bool isWrite = FD_ISSET(slots[i].sock, &writeSet) != 0;
                    const bool isExcept = FD_ISSET(slots[i].sock, &exceptSet) != 0;
                    if (!isWrite && !isExcept) continue;

                    int soErr = 0;
                    int soLen = sizeof(soErr);
                    const bool optOk = getsockopt(slots[i].sock, SOL_SOCKET, SO_ERROR,
                                                  reinterpret_cast<char*>(&soErr), &soLen) == 0;
                    if (isWrite && !isExcept && optOk && soErr == 0) {
                        slots[i].state = State::Succeeded;
                    } else {
                        slots[i].state = State::Failed;
                    }
                    rawClose(slots[i].sock);
                    slots[i].sock = INVALID_SOCKET;
                }
            }

            int best = -1;
            for (size_t i = 0; i < count; ++i) {
                if (slots[i].state == State::Succeeded) {
                    best = static_cast<int>(i);
                    break;
                }
            }
            cleanup();
            return best;
        }

        ActiveSelection GetActive(const Core::ProxyConfig& proxy, const ProbeFns& fns, int connectTimeoutMs) {
            if (proxy.candidates.size() <= 1) {
                ActiveSelection sel{};
                sel.index = 0;
                sel.endpoint = proxy.candidates.empty() ? proxy.PrimaryEndpoint() : proxy.candidates[0];
                return sel;
            }

            std::lock_guard<std::mutex> lock(mtx_);
            if (activeIndex_ >= proxy.candidates.size()) {
                activeIndex_ = 0;
            }
            if (!initialProbeDone_) {
                const int probeBudget = (std::min)(connectTimeoutMs > 0 ? connectTimeoutMs : kDefaultMaxProbeMs, kDefaultMaxProbeMs);
                const int picked = ProbeCandidates(proxy.candidates, fns, probeBudget, kDefaultPrimaryGraceMs);
                initialProbeDone_ = true;
                lastProbeTick_ = GetTickCount64();
                if (picked >= 0 && static_cast<size_t>(picked) < proxy.candidates.size()) {
                    activeIndex_ = static_cast<size_t>(picked);
                    if (activeIndex_ == 0) {
                        Core::Logger::Info("代理探测: 主代理可达 " + proxy.candidates[0].ToDisplayString() +
                                           "（已配置 " + std::to_string(proxy.candidates.size() - 1) + " 个备用代理）");
                    } else {
                        Core::Logger::Info("代理自动切换: 主代理 " + proxy.candidates[0].ToDisplayString() +
                                           " 不可达，启动已自动选用备用代理 #" + std::to_string(activeIndex_) +
                                           " (" + proxy.candidates[activeIndex_].ToDisplayString() + ")");
                    }
                } else {
                    Core::Logger::Warn("代理探测: 主代理与全部 " + std::to_string(proxy.candidates.size() - 1) +
                                       " 个备用代理均暂不可达，暂时保持使用 " + proxy.candidates[activeIndex_].ToDisplayString());
                }
            }
            return ActiveSelection{ activeIndex_, proxy.candidates[activeIndex_] };
        }

        bool NotifyFailureAndFailover(size_t failedIndex,
                                      const Core::ProxyConfig& proxy,
                                      const ProbeFns& fns,
                                      int connectTimeoutMs,
                                      ActiveSelection* outNew = nullptr) {
            if (proxy.candidates.size() <= 1) return false;

            std::lock_guard<std::mutex> lock(mtx_);
            if (activeIndex_ >= proxy.candidates.size()) {
                activeIndex_ = 0;
            }
            // 其他线程已经切换到了别的代理，直接返回新代理，不再重复探测
            if (activeIndex_ != failedIndex) {
                if (outNew) *outNew = ActiveSelection{ activeIndex_, proxy.candidates[activeIndex_] };
                return true;
            }

            const ULONGLONG now = GetTickCount64();
            if (initialProbeDone_ && (now - lastProbeTick_) < kFailoverCooldownMs) {
                return false;
            }

            const int probeBudget = (std::min)(connectTimeoutMs > 0 ? connectTimeoutMs : kDefaultMaxProbeMs, kDefaultMaxProbeMs);
            const int picked = ProbeCandidates(proxy.candidates, fns, probeBudget, kDefaultPrimaryGraceMs);
            initialProbeDone_ = true;
            lastProbeTick_ = GetTickCount64();

            if (picked >= 0 && static_cast<size_t>(picked) < proxy.candidates.size()) {
                const size_t nextIdx = static_cast<size_t>(picked);
                if (nextIdx != activeIndex_) {
                    const std::string prevDesc = proxy.candidates[activeIndex_].ToDisplayString();
                    const std::string nextLabel = (nextIdx == 0)
                        ? ("主代理 " + proxy.candidates[0].ToDisplayString())
                        : ("备用代理 #" + std::to_string(nextIdx) + " (" + proxy.candidates[nextIdx].ToDisplayString() + ")");
                    activeIndex_ = nextIdx;
                    Core::Logger::Info("代理自动切换: 当前代理 " + prevDesc + " 不可达，已切换至 " + nextLabel);
                }
                if (outNew) *outNew = ActiveSelection{ activeIndex_, proxy.candidates[activeIndex_] };
                return nextIdx != failedIndex;
            }
            return false;
        }

        void Reset() {
            std::lock_guard<std::mutex> lock(mtx_);
            activeIndex_ = 0;
            initialProbeDone_ = false;
            lastProbeTick_ = 0;
        }

    private:
        std::mutex mtx_;
        size_t activeIndex_ = 0;
        bool initialProbeDone_ = false;
        ULONGLONG lastProbeTick_ = 0;
    };

}
