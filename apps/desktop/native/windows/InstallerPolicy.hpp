// SPDX-License-Identifier: MPL-2.0
#pragma once
#include "LoginItem.hpp"
#include <algorithm>
#include <cwctype>
#include <string>
#include <string_view>

namespace installer {
using std::wstring;
using std::wstring_view;

inline bool same(wstring_view a, wstring_view b) {
#ifdef _WIN32
    return CompareStringOrdinal(a.data(), static_cast<int>(a.size()), b.data(), static_cast<int>(b.size()), TRUE) == CSTR_EQUAL;
#else
    return a.size()==b.size() && std::equal(a.begin(),a.end(),b.begin(),[](auto x,auto y){return towupper(x)==towupper(y);});
#endif
}

// Reserve space for the longest real payload path and a sibling staging suffix.
// Reject special device names, alternate streams and ambiguous Win32 spellings.
inline bool folder(wstring_view root, size_t longest) {
    if (root.size()<4 || root.size()+longest+32 >= 260 || root[1]!=L':' || root[2]!=L'\\'
        || !((root[0]>=L'A' && root[0]<=L'Z') || (root[0]>=L'a' && root[0]<=L'z'))) return false;
    for (size_t n=3;;) {
        const size_t end=root.find(L'\\',n);
        const auto part=root.substr(n,end-n);
        if (part.empty() || part.back()==L'.' || part.back()==L' '
            || part.find_first_of(L"/:\"*?|<>")!=wstring_view::npos
            || std::any_of(part.begin(),part.end(),[](auto c){return c<32;})) return false;
        const auto base=part.substr(0,part.find(L'.'));
        if (same(base,L"CON") || same(base,L"AUX") || same(base,L"NUL") || same(base,L"PRN")
            || (base.size()==4 && (same(base.substr(0,3),L"COM") || same(base.substr(0,3),L"LPT"))
                && base[3]>=L'0' && base[3]<=L'9')) return false;
        if (end==wstring_view::npos) break;
        n=end+1;
    }
    return true;
}

// CurrentUser compares the original value again immediately before a write.
// The Explorer approval belongs to the OS. Never change it or create a new Run entry.
template<class Store>
int updateLogin(Store& store, const wstring& exe, bool removing) {
    const auto previous=store.read();
    if (!previous) return removing ? 0 : 20;
    if (previous->empty()) return 0;
    if (!login_item::owned(*previous)) return removing ? 0 : 20;
    const auto desired=L"\""+exe+login_item::suffix;
    if (!login_item::ownPath(exe) || desired.size()>=login_item::maxCommand) return 20;
    if (removing) {
        if (!same(*previous,desired)) return 0;
        if (!store.remove(*previous)) return 20;
        const auto result=store.read();
        return result && result->empty() ? 0 : 20;
    }
    if (same(*previous,desired)) return 0;
    if (store.approval()!=login_item::Approval::allowed) return 20;
    return store.write(*previous,desired) && store.read()==desired ? 0 : 20;
}
}
