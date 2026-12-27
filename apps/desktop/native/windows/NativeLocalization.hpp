// SPDX-License-Identifier: MPL-2.0
#pragma once
#include "NativeTranslations.hpp"
#include <atomic>
#include <iterator>
#include <string>
#include <string_view>
#ifdef _WIN32
#include <windows.h>
#endif

namespace native_language {
inline unsigned normalized(std::wstring locale) {
    for (auto& ch : locale) {
        if (ch == L'_') ch = L'-';
        if (ch >= L'A' && ch <= L'Z') ch += L'a' - L'A';
    }
    const auto lang = locale.substr(0,locale.find(L'-'));
    if (lang == L"zh") {
        const auto contains = [&](const wchar_t* part){return locale.find(part) != locale.npos;};
        return !contains(L"-hans") && (contains(L"-hant") || contains(L"-hk") || contains(L"-tw") || contains(L"-mo")) ? 1 : 0;
    }
    for (unsigned i=2; i<std::size(native_translations::codes); ++i) {
        const std::wstring_view code(native_translations::codes[i]);
        if (lang == code.substr(0,code.find(L'-'))) return i;
    }
    return 2;
}

inline unsigned selected() {
#ifdef _WIN32
    std::wstring path(32768, L'\0');
    DWORD size = GetEnvironmentVariableW(L"CROSSSCREEN_SETTINGS_FILE",path.data(),static_cast<DWORD>(path.size()));
    if (size && size < path.size()) {
        path.resize(size);
    } else {
        size = GetEnvironmentVariableW(L"LOCALAPPDATA",path.data(),static_cast<DWORD>(path.size()));
        if (!size || size >= path.size()) path.clear();
        else { path.resize(size); path += L"\\CrossScreen\\settings.json"; }
    }
    if (!path.empty()) {
        const auto file = CreateFileW((path + L".language").c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                      nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (file != INVALID_HANDLE_VALUE) {
            char buf[32]{};
            DWORD used=0;
            const BOOL ok = ReadFile(file,buf,sizeof(buf),&used,nullptr);
            CloseHandle(file);
            if (ok && used && used < sizeof(buf)) {
                std::wstring saved(buf,buf+used);
                saved.erase(saved.find_last_not_of(L" \t\r\n")+1);
                for (unsigned i=0; i<std::size(native_translations::codes); ++i)
                    if (saved == native_translations::codes[i]) return i;
            }
        }
    }
    wchar_t names[1024]{};
    ULONG length=std::size(names), count=0;
    if (GetUserPreferredUILanguages(MUI_LANGUAGE_NAME,&count,names,&length) && count) return normalized(names);
    if (LCIDToLocaleName(MAKELCID(GetUserDefaultUILanguage(),SORT_DEFAULT),names,LOCALE_NAME_MAX_LENGTH,0)) return normalized(names);
    return 2;
#else
    return 0;
#endif
}

inline std::atomic<unsigned>& language() {
    static std::atomic<unsigned> value{selected()};
    return value;
}
inline bool reload() {
    const auto next=selected();
    return language().exchange(next)!=next;
}
}

inline const wchar_t* mrText(const wchar_t* key) {
    const auto index = native_language::language().load();
    if (index) for (const auto& row : native_translations::table)
        if (std::wstring_view(key)==row[0]) return row[index];
    return key;
}

inline std::wstring mrText(const wchar_t* key, const std::wstring& value) {
    std::wstring text(mrText(key));
    if (const auto pos=text.find(L"{0}"); pos!=text.npos) text.replace(pos,3,value);
    return text;
}
