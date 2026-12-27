// SPDX-License-Identifier: MPL-2.0
#pragma once
#include <optional>
#include <string>
#include <string_view>
#ifdef _WIN32
#include <windows.h>
#endif

namespace login_item {

inline constexpr wchar_t argument[] = L"--login-item";
inline constexpr wchar_t suffix[] = L"\" --login-item";
inline constexpr std::size_t maxCommand = 260;

inline bool automatic(int count, const wchar_t* flag) {
    return count == 2 && flag && std::wstring_view(flag) == argument;
}

inline bool mainDocument(std::wstring_view source, std::wstring_view base) {
    return !base.empty() && source.starts_with(base)
        && (source.size() == base.size() || source[base.size()] == L'#');
}

inline bool isCommand(std::wstring_view value) {
    return value == L"login-get" || value == L"login-on" || value == L"login-off";
}

inline bool canRequest(std::wstring_view base, std::wstring_view sender, std::wstring_view current,
                       std::wstring_view action, bool visible) {
    if (!isCommand(action) || !mainDocument(sender,base) || !mainDocument(current,base)) return false;
    return action == L"login-get" || (visible && current.substr(base.size()) == L"#general");
}

// Only a quoted, local MouseRoam binary with our exact single argument
// belongs to this switch. Keep unrecognised entries, even with our name.
inline bool ownPath(std::wstring_view path) {
    if (path.size() < 4 || path[1] != L':' || path[2] != L'\\'
        || !path.ends_with(L"\\MouseRoam.exe")
        || !((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z'))) return false;
    for (const auto c : path.substr(2)) {
        if (c < 32 || c == L'"' || c == L':' || c == L'/') return false;
    }
    return true;
}

inline bool owned(std::wstring_view command) {
    constexpr auto end = std::wstring_view(suffix);
    return command.size() > end.size()+1 && command.front() == L'"' && command.ends_with(end)
        && ownPath(command.substr(1,command.size()-1-end.size()));
}

enum class Approval { allowed, blocked, unknown };

// StartupApproved is Explorer's state, not ours. Recognise known disabled
// values as a hint and never create, update or remove a system approval.
inline Approval approval(unsigned code) {
    if (code == 2 || code == 6) return Approval::allowed;
    if (code == 3 || code == 7) return Approval::blocked;
    return Approval::unknown;
}

// A missing value is an empty string, a failed read is nullopt. Perform
// readback after every requested change rather than caching a preference.
template<class Store>
std::wstring_view apply(Store& store, std::wstring_view path, std::wstring_view action) {
    if (!isCommand(action)) return L"error";
    const auto saved = store.read();
    if (!saved || (!saved->empty() && !owned(*saved))) return L"error";
    const auto desired = L"\"" + std::wstring(path) + suffix;
    if (action == L"login-off") {
        if (saved->empty()) return L"off";
        if (!store.remove(*saved)) return L"error";
        const auto current = store.read();
        return current && current->empty() ? L"off" : L"error";
    }
    if (!ownPath(path) || desired.size() >= maxCommand)
        return saved->empty() ? L"unsupported" : L"stale";
    if (action == L"login-get") {
        if (saved->empty()) return L"off";
        if (*saved != desired) return L"stale";
    } else if (*saved != desired) {
        if (!store.write(*saved,desired) || store.read() != desired) return L"error";
    }
    switch (store.approval()) {
        case Approval::allowed: return L"on";
        case Approval::blocked: return L"approval";
        default: return L"approval";
    }
}

#ifdef _WIN32
class CurrentUser {
    static constexpr wchar_t startup[] = L"Software\\Microsoft\\Windows\\CurrentVersion\\Run";
    static constexpr wchar_t approved[] = L"Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run";
    static constexpr wchar_t name[] = L"MouseRoam";
public:
    std::optional<std::wstring> read() const {
        wchar_t data[maxCommand]{};
        DWORD bytes = sizeof(data);
        const auto code = RegGetValueW(HKEY_CURRENT_USER,startup,name,RRF_RT_REG_SZ | RRF_NOEXPAND,
                                       nullptr,data,&bytes);
        if (code == ERROR_FILE_NOT_FOUND || code == ERROR_PATH_NOT_FOUND) return std::wstring{};
        if (code != ERROR_SUCCESS || bytes <= sizeof(wchar_t) || bytes % sizeof(wchar_t)
            || bytes > sizeof(data) || data[bytes/sizeof(wchar_t)-1]) return std::nullopt;
        return std::wstring(data,bytes/sizeof(wchar_t)-1);
    }
    bool write(const std::wstring& previous, const std::wstring& command) const {
        if (read() != previous) return false;
        return RegSetKeyValueW(HKEY_CURRENT_USER,startup,name,REG_SZ,command.c_str(),
                               static_cast<DWORD>((command.size()+1)*sizeof(wchar_t))) == ERROR_SUCCESS;
    }
    bool remove(const std::wstring& previous) const {
        return read() == previous && RegDeleteKeyValueW(HKEY_CURRENT_USER,startup,name) == ERROR_SUCCESS;
    }
    Approval approval() const {
        DWORD data[8]{}, bytes = sizeof(data);
        const auto result = RegGetValueW(HKEY_CURRENT_USER,approved,name,RRF_RT_REG_BINARY,nullptr,data,&bytes);
        if (result == ERROR_FILE_NOT_FOUND || result == ERROR_PATH_NOT_FOUND) return Approval::allowed;
        if (result != ERROR_SUCCESS || bytes < sizeof(DWORD)) return Approval::unknown;
        return login_item::approval(data[0]);
    }
};
#endif
}
