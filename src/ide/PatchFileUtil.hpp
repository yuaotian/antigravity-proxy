#pragma once

// 启动期改写宿主入口用的 Win32 小工具（会话摘要位与桌面客户端钩子共用）。
// 只做小文件读写与路径处理，不加载其它 DLL，可在 DllMain 中安全调用。

#include <windows.h>

#include <string>
#include <vector>

namespace PatchFile {

inline std::string ToUtf8(const std::wstring& w) {
    if (w.empty()) return "";
    const int len = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
    if (len <= 0) return "";
    std::string out(static_cast<size_t>(len), '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), static_cast<int>(w.size()), &out[0], len, nullptr, nullptr);
    return out;
}

inline std::wstring ToWide(const std::string& s) {
    if (s.empty()) return L"";
    const int len = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
    if (len <= 0) return L"";
    std::wstring out(static_cast<size_t>(len), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), &out[0], len);
    return out;
}

inline std::wstring ExePath() {
    std::vector<wchar_t> buf(MAX_PATH);
    for (;;) {
        const DWORD n = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
        if (n == 0) return L"";
        if (n < buf.size()) return std::wstring(buf.data(), n);
        if (buf.size() >= 32768) return L"";
        buf.resize(buf.size() * 2);
    }
}

inline std::wstring DirOf(const std::wstring& p) {
    const size_t i = p.find_last_of(L"\\/");
    return i == std::wstring::npos ? L"" : p.substr(0, i);
}

inline std::wstring BaseOf(const std::wstring& p) {
    const size_t i = p.find_last_of(L"\\/");
    return i == std::wstring::npos ? p : p.substr(i + 1);
}

inline bool IsFile(const std::wstring& p) {
    const DWORD a = GetFileAttributesW(p.c_str());
    return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

inline bool IsDir(const std::wstring& p) {
    const DWORD a = GetFileAttributesW(p.c_str());
    return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_DIRECTORY) != 0;
}

inline bool RunAsNode() {
    return GetEnvironmentVariableW(L"ELECTRON_RUN_AS_NODE", nullptr, 0) > 0;
}

// 读取小文件；文件不存在或超过上限时 ok=false
inline std::string ReadAll(const std::wstring& path, DWORD maxBytes, bool* ok) {
    *ok = false;
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return "";
    std::string out;
    char buf[8192];
    DWORD got = 0;
    bool failed = false;
    for (;;) {
        if (!ReadFile(h, buf, sizeof(buf), &got, nullptr)) { failed = true; break; }
        if (got == 0) break;
        out.append(buf, got);
        if (out.size() > maxBytes) { failed = true; break; }
    }
    CloseHandle(h);
    *ok = !failed;
    return failed ? "" : out;
}

// 从指定偏移读取固定长度（用于读取 app.asar 头部与其中的单个小文件）；读不满即失败
inline bool ReadAt(const std::wstring& path, unsigned long long offset, DWORD size, std::string* out) {
    out->clear();
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    LARGE_INTEGER pos;
    pos.QuadPart = static_cast<LONGLONG>(offset);
    bool ok = SetFilePointerEx(h, pos, nullptr, FILE_BEGIN) != 0;
    if (ok) {
        out->resize(size);
        DWORD done = 0;
        while (ok && done < size) {
            DWORD got = 0;
            if (!ReadFile(h, &(*out)[done], size - done, &got, nullptr) || got == 0) ok = false;
            done += got;
        }
    }
    CloseHandle(h);
    if (!ok) out->clear();
    return ok;
}

// 原地覆盖写入指定偏移处的数据（文件总长不变，用于等长改写 app.asar 里的小文件，数据应不超过 1 MB）；写完刷新到磁盘。
// 目标被其它进程以不共享写入的方式打开时会失败，调用方据此放弃改写。
inline bool WriteAt(const std::wstring& path, unsigned long long offset, const std::string& data) {
    HANDLE h = CreateFileW(path.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    LARGE_INTEGER pos;
    pos.QuadPart = static_cast<LONGLONG>(offset);
    bool ok = SetFilePointerEx(h, pos, nullptr, FILE_BEGIN) != 0;
    size_t done = 0;
    while (ok && done < data.size()) {
        DWORD wrote = 0;
        if (!WriteFile(h, data.data() + done, static_cast<DWORD>(data.size() - done), &wrote, nullptr) || wrote == 0) ok = false;
        done += wrote;
    }
    if (ok) ok = FlushFileBuffers(h) != 0;
    CloseHandle(h);
    return ok;
}

// 先写同目录临时文件再原子替换，避免写到一半时宿主读到残缺文件
inline bool WriteAtomic(const std::wstring& path, const std::string& data) {
    const std::wstring tmp = path + L".agp-tmp";
    HANDLE h = CreateFileW(tmp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    size_t off = 0;
    bool ok = true;
    while (off < data.size()) {
        DWORD wrote = 0;
        // windows.h 的 min 宏会干扰 std::min，这里手写分块上限
        const size_t left = data.size() - off;
        const DWORD chunk = static_cast<DWORD>(left > (1u << 20) ? (1u << 20) : left);
        if (!WriteFile(h, data.data() + off, chunk, &wrote, nullptr) || wrote == 0) { ok = false; break; }
        off += wrote;
    }
    if (ok) FlushFileBuffers(h);
    CloseHandle(h);
    if (ok) ok = MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) != 0;
    if (!ok) DeleteFileW(tmp.c_str());
    return ok;
}

// 内容不同才写；写后回读确认
inline bool EnsureContent(const std::wstring& path, const std::string& content, bool* changed) {
    bool ok = false;
    const std::string cur = ReadAll(path, 4u << 20, &ok);
    if (ok && cur == content) { *changed = false; return true; }
    *changed = true;
    if (!WriteAtomic(path, content)) return false;
    const std::string back = ReadAll(path, 4u << 20, &ok);
    return ok && back == content;
}

}  // namespace PatchFile
