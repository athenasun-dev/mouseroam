// SPDX-License-Identifier: MPL-2.0
#pragma once
#include <algorithm>
#include <cstdint>
#include <charconv>
#include <string_view>

namespace history_popup {
inline constexpr wchar_t windowClass[] = L"MouseRoam.History";
inline constexpr wchar_t ticketKey[] = L"MouseRoam.History.Ticket";
inline constexpr unsigned restoreMessage = 0x8000 + 83;

inline int position(int cursor, int start, int end, int size, int gap) {
    if (end-start <= size) return start;
    return std::clamp(cursor+gap+size <= end ? cursor+gap : cursor-gap-size, start, end-size);
}

inline bool matches(std::string_view value, std::uint32_t active) {
    if (value.empty() || !active) return false;
    std::uint32_t parsed{};
    const auto end = value.data()+value.size();
    const auto result = std::from_chars(value.data(),end,parsed);
    return result.ec == std::errc{} && result.ptr == end && parsed == active;
}
}
