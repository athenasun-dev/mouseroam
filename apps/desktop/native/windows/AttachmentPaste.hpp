// SPDX-License-Identifier: MPL-2.0
#pragma once
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>

namespace attachment {
constexpr std::size_t byteLimit = 128 * 1024;
constexpr std::uintptr_t historyMarker = 0x4d524154;
constexpr std::uintptr_t inputMarker = 0x43535052;

// The diagnostic follows a single result bubble across pet visibility and
// monitor changes. Its revision is local to this machine. No clipboard
// sequence, workspace identifier, window title or cursor position goes on wire.
struct PasteReceipt {
    std::uint64_t revision = 0;
    std::wstring space;
    std::string reason, hint;

    void begin(const std::string& result, const std::wstring& generation,
               const std::string& anchor, std::uint64_t now) {
        reason = result;
        space = generation;
        hint = anchor;
        if (!hint.empty()) revision = now > revision ? now : revision + 1;
    }
    bool relocate(const std::string& result, const std::wstring& generation, std::string_view anchor) {
        if (result != reason || generation != space || (reason != "ready" && reason != "failed") ||
            (hint != "pet" && hint != "pointer") || (anchor != "pet" && anchor != "pointer") ||
            hint == anchor) return false;
        hint = anchor;
        return true;
    }
    std::string json() const {
        std::string body = "{\"reason\":\"" + reason + "\"";
        if (!hint.empty()) body += ",\"hint\":\"" + hint + "\",\"revision\":" + std::to_string(revision);
        return body + "}";
    }
};

// Only explicit clipboard history selections can request an injected paste.
// Submit Ctrl-down, V-down, V-up, Ctrl-up in order. A partial insertion
// can already have invoked paste. Never issue another key-down on recovery.
template<class Submit> bool sendHistoryShortcut(Submit submit) {
    const unsigned inserted = submit(0,4);
    if (inserted == 0) return false;
    if (inserted < 4) {
        const unsigned firstRelease = inserted == 2 ? 2 : 3;
        for (unsigned index=firstRelease; index<4; ++index) {
            if (submit(index,1) == 0) submit(index,1);
        }
    }
    return inserted >= 2;
}

inline bool eligibleKey(bool injected, std::uintptr_t tag) {
    // Remote keyboard actions use the input adapter marker. An explicit
    // history paste must not enter the same hook a second time.
    return tag != historyMarker && (!injected || tag == inputMarker);
}

// Treat auto-repeat as part of the first press even when the download
// finishes before V comes up. A new press after release is native Ctrl+V.
struct PasteKey {
    bool down = false;
    bool consumed = false;

    template<class Handle> bool handle(bool released, Handle firstPress) {
        if (released) {
            const bool result = consumed;
            down = consumed = false;
            return result;
        }
        if (!down) {
            down = true;
            consumed = firstPress();
        }
        return consumed;
    }
};

inline std::wstring lower(std::wstring value) {
    for (auto& c : value) if (c >= L'A' && c <= L'Z') c += L'a' - L'A';
    return value;
}

inline bool candidateApp(std::wstring_view filename) {
    if (!filename.ends_with(L".exe")) return false;
    for (auto blocked : {L"explorer.exe",L"mouseroam.exe",L"mouseroampet.exe",L"searchhost.exe",
         L"cmd.exe",L"conhost.exe",L"openconsole.exe",L"windowsterminal.exe",L"powershell.exe",
         L"pwsh.exe",L"mintty.exe",L"wezterm-gui.exe",L"alacritty.exe",L"mstsc.exe",
         L"credentialuibroker.exe",L"keepass.exe",L"keepassxc.exe",L"bitwarden.exe",L"1password.exe",
         L"notepad.exe",L"regedit.exe"}) {
        if (filename == blocked) return false;
    }
    return true;
}

// Local drive paths only. Reject UNC, device paths, streams, traversal,
// invalid delimiters and partial batches before touching the clipboard.
template<class CheckFile> bool validatePaths(std::wstring_view paths, CheckFile isFile) {
    if (paths.empty() || paths.back() == L'\0') return false;
    unsigned count = 0;
    std::wstring_view batch;
    while (!paths.empty()) {
        const auto stop = paths.find(L'\0');
        auto item = paths.substr(0,stop);
        if (++count > 16 || item.size() < 4 || item.size() >= 32767
            || !((item[0] >= L'A' && item[0] <= L'Z') || (item[0] >= L'a' && item[0] <= L'z'))
            || item[1] != L':' || item[2] != L'\\' || item.find_first_of(L":/*?\"<>|",2) != item.npos) return false;
        for (const auto c : item) if (c < 32) return false;
        auto tail = item.substr(3);
        for (;;) {
            const auto slash = tail.find(L'\\');
            const auto part = tail.substr(0,slash);
            if (part.empty() || part.back() == L'.' || part.back() == L' ') return false;
            if (slash == tail.npos) break;
            tail.remove_prefix(slash+1);
        }
        const auto directory = item.substr(0,item.rfind(L'\\'));
        const auto slash = directory.rfind(L'\\');
        if (slash == directory.npos || (!batch.empty() && batch != directory)) return false;
        batch = directory;
        const auto job = directory.substr(slash+1);
        if (job.size() != 10 || !job.starts_with(L"job-") ||
            job.find_first_not_of(L"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",4) != job.npos) return false;
        const auto parent = directory.substr(0,slash);
        const auto root = parent.substr(parent.rfind(L'\\')+1);
        constexpr std::wstring_view prefix = L"mouseroam-attachments-";
        if (!root.starts_with(prefix) || root.size() != prefix.size()+24 ||
            root.find_first_not_of(L"0123456789abcdef",prefix.size()) != root.npos) return false;
        if (!isFile(item)) return false;
        if (stop == paths.npos) break;
        paths.remove_prefix(stop+1);
    }
    return count > 0;
}

struct Selection {
    std::string id;
    std::wstring space;
    std::uint32_t sequence;
    bool operator==(const Selection&) const = default;
};
inline bool allowed(const Selection& ticket, const Selection& current, bool active) {
    return active && ticket.sequence != 0 && ticket.id.size() == 32 && ticket == current &&
        ticket.id.find_first_not_of("0123456789abcdef") == std::string::npos;
}

enum class Route { System, Folder, Prepare };

// A pending file consumes the first shortcut outside a verified shell folder.
// Once published as CF_HDROP, the new sequence always falls through to Windows.
inline Route shortcutRoute(bool freshFolder, const std::optional<Selection>& offer,
                           std::uint32_t sequence, bool excluded) {
    if (freshFolder) return Route::Folder;
    if (excluded || !offer || !sequence || offer->sequence!=sequence) return Route::System;
    return Route::Prepare;
}
}
