// SPDX-License-Identifier: MPL-2.0
// MouseRoam's C++ adapter for WebView2 on MinGW. Based on the documented ABI:
// https://learn.microsoft.com/en-us/windows/win32/api/eventtoken/ns-eventtoken-eventregistrationtoken
#pragma once

#include <cstddef>
#include <cstdint>
#include <type_traits>

struct EventRegistrationToken final {
    std::int64_t value;
};

static_assert(std::is_trivially_copyable_v<EventRegistrationToken>);
static_assert(std::is_standard_layout_v<EventRegistrationToken>);
static_assert(sizeof(EventRegistrationToken) == 8 && offsetof(EventRegistrationToken, value) == 0);
static_assert(alignof(EventRegistrationToken) == alignof(std::int64_t));
