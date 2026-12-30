// SPDX-License-Identifier: MPL-2.0
#pragma once

#include <algorithm>
#include <array>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

namespace screen_edge {

// Power, console attachment and session lock are independent. In particular,
// a resume event is not an unlock. Keep display requests one-shot.
struct DisplayGate {
    enum class Screen { Unknown, Off, On, Dim };
    Screen screen = Screen::Unknown;
    bool locked = false, suspended = false, detached = false;
    std::uint64_t nextRequest = 0, observeUntil = 0;
    bool blocked() const { return locked || suspended || detached; }
    bool request(std::uint64_t now) {
        if (suspended || detached || screen == Screen::On || now < nextRequest) return false;
        nextRequest = now + 3000;
        return true;
    }
    bool changed(Screen value, std::uint64_t now) {
        screen = value;
        if (value != Screen::On) return false;
        const bool woke = observeUntil && now <= observeUntil;
        observeUntil = 0;
        return woke;
    }
};

// Correlate the input adapter's button with the pet's current handoff.
// The tag is a stale-event filter. The authenticated offer still owns the
// full ID, the workspace and the right to receive any file data.
enum class DragButton : std::uint32_t { Forward = 0x46000000, Return = 0x52000000, Release = 0x55000000 };
inline std::uintptr_t dragTag(DragButton button, std::string_view id) {
    if (id.size()!=32) return 0;
    std::uint32_t stamp=0;
    for (const auto c:id) stamp=stamp*31+static_cast<unsigned char>(c);
    return static_cast<std::uint32_t>(button) | (stamp & 0x00ffffff);
}

// Rate-limit only the local animation hint, never the control stream.
struct LocalPetActivity {
    std::uint64_t next = 0, lastMotion = 0;
    double x = 0, y = 0;

    bool action(std::uint64_t now) {
        if (now < next) return false;
        next = now + 300;
        x = y = 0;
        return true;
    }

    bool move(double dx, double dy, double threshold, std::uint64_t now) {
        if (now < next || (!dx && !dy)) return false;
        if (now - lastMotion > 250) x = y = 0;
        lastMotion = now;
        x += dx;
        y += dy;
        return x*x + y*y >= threshold*threshold && action(now);
    }
};

// The first reliable sample establishes a baseline, never a takeover. Use
// net displacement in normalized pad coordinates so sensor noise cannot
// accumulate, and never join separate contacts or distant samples.
struct TouchpadMotion {
    bool tracking = false;
    std::uint32_t contact = 0;
    std::uint64_t start = 0;
    double x = 0, y = 0;

    bool sample(bool intentional, std::uint32_t id, double u, double v, std::uint64_t now) {
        if (!intentional || !(u >= 0 && u <= 1 && v >= 0 && v <= 1)) {
            tracking = false;
            return false;
        }
        if (!tracking || id != contact || now - start > 160) {
            *this = {true, id, now, u, v};
            return false;
        }
        constexpr double minimum = 0.008;
        return (u-x)*(u-x) + (v-y)*(v-y) >= minimum*minimum;
    }
};

struct HandoffPolicy {
    int mode = 0;
    bool convert = true, pauseFullscreen = false;
    bool explicitConversion = false;
    std::string excluded;

    // A newline-separated UTF-8 list, encoded as a single token to prevent
    // app names with spaces or other punctuation becoming wire commands.
    static std::optional<std::string> decodeApps(std::string_view encoded) {
        if (encoded == "-") return std::string{};
        if (encoded.empty() || encoded.size() > 1368 || encoded.size() % 4) return {};
        constexpr std::string_view alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        std::string result;
        unsigned value = 0, bits = 0, padding = 0;
        for (const auto c : encoded) {
            if (c == '=') { if (++padding > 2) return {}; continue; }
            const auto index = alphabet.find(c);
            if (padding || index == alphabet.npos) return {};
            value = (value << 6) | static_cast<unsigned>(index);
            bits += 6;
            if (bits >= 8) {
                bits -= 8;
                const char byte = static_cast<char>((value >> bits) & 255);
                if (!byte) return {};
                result += byte;
            }
        }
        if (bits != padding * 2 || (value & ((1u << bits) - 1))) return {};
        return result;
    }

    // Negative means blocked, zero means unmodified, positive identifies
    // the one local modifier whose release must bypass remote forwarding.
    template<class Keys, class Physical>
    int trigger(const Keys& keys, bool drag, Physical physical) const {
        const bool require = !drag && mode >= 3;
        if (!drag && mode == 2) return -1;
        int found = 0;
        for (int i = 0; i < 232; ++i) if (keys[i]) {
            if (found || !require || i < 224 || i % 4 != mode - 3 || !physical(i)) return -1;
            found = i;
        }
        return require && !found ? -1 : found;
    }

    template<class Keys> static bool stillEligible(const Keys& keys, int trigger) {
        for (int i = 0; i < 232; ++i) if (keys[i] && i != trigger) return false;
        return true;
    }
};

struct EditingKeys {
    // Positive is a native stroke, negative is a translated Cmd chord.
    // Keep key-up paired with the actual target even after a settings change.
    std::array<int, 224> active{};
    static constexpr int skipped = 256;
    bool restoredLeft = false, restoredRight = false;
    bool held(int key) const { return key > 0 && key < 224 && active[key] != 0; }
    bool restored(int key) const { return (key == 227 && restoredLeft) || (key == 231 && restoredRight); }
    void forget(int key) {
        if (key == 227) restoredLeft = false;
        if (key == 231) restoredRight = false;
    }

    template<class Keys, class Emit, class Mask>
    void forward(int key, bool down, int mods, bool convert, const Keys& injected, const Keys& local,
                 Emit emit, Mask mask) {
        if (key <= 0 || key >= 224) return;
        auto& stroke = active[key];
        if (!down) {
            if (stroke && stroke != skipped) emit(stroke < 0 ? -stroke : stroke, false);
            stroke = 0;
            return;
        }
        if (stroke == skipped) return;
        if (!stroke) {
            const bool edit = convert && mods == 8 &&
                (key == 4 || key == 6 || key == 25 || key == 27 || key == 29);
            const bool redo = convert && mods == 10 && key == 29;
            const int target = redo ? 28 : key;
            if (injected[target]) { stroke = skipped; return; } // Cmd+Shift+Z and Y share the same target.
            stroke = edit || redo ? -target : target;
        }
        if (stroke > 0) { emit(stroke, true); return; }

        // Never synthesize the release of a local modifier. Mask the Windows
        // key before substituting Ctrl, including the final restored Win-up.
        if (!(mods & 8) || local[227] || local[231] || local[225] || local[229] || local[226] || local[230]) {
            if (!injected[-stroke]) stroke = skipped;
            return;
        }
        const bool left = injected[227], right = injected[231];
        const bool leftShift = injected[225], rightShift = injected[229];
        const bool synthCtrl = !injected[224] && !injected[228] && !local[224] && !local[228];
        if (left || right) mask();
        if (left) emit(227, false);
        if (right) emit(231, false);
        if (leftShift) emit(225, false);
        if (rightShift) emit(229, false);
        if (synthCtrl) emit(224, true);
        emit(-stroke, true);
        if (synthCtrl) emit(224, false);
        if (leftShift) emit(225, true);
        if (rightShift) emit(229, true);
        if (left) { emit(227, true); restoredLeft = true; }
        if (right) { emit(231, true); restoredRight = true; }
    }
};

// A low-level hook runs before GetAsyncKeyState reflects the event. Require
// independent up samples, and never treat an inaccessible desktop as key-up.
struct ReleaseCheck {
    std::uint64_t firstUp = 0;
    bool confirm(bool tracked, bool physicalDown, bool safe, std::uint64_t now) {
        if (!tracked || physicalDown || !safe) { firstUp = 0; return false; }
        if (!firstUp || now < firstUp || now - firstUp > 1000) { firstUp = now; return false; }
        if (now - firstUp < 100) return false;
        firstUp = 0;
        return true;
    }
};

// One reconciliation pass can clear several keys and buttons. Report each
// affected class once without sharing which keys or buttons were held.
struct LocalRepairs {
    bool keyboard = false;
    bool mouse = false;
    template<class Emit> void report(Emit emit) const {
        if (keyboard) emit("local-state-repaired");
        if (mouse) emit("local-button-repaired");
    }
};

// A zero from GetAsyncKeyState may mean that Windows denied the query.
// Such a sample must never count as evidence of a physical key-up.
#ifdef _WIN32
// Read only the integrity RID. No process names, token contents or window
// titles are retained. An inaccessible process isn't necessarily elevated.
inline std::optional<std::uint32_t> integrityLevel(HANDLE process) {
    HANDLE token = nullptr;
    if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return {};
    alignas(TOKEN_MANDATORY_LABEL) unsigned char buffer[sizeof(TOKEN_MANDATORY_LABEL) + SECURITY_MAX_SID_SIZE]{};
    DWORD used = 0;
    const BOOL ok = GetTokenInformation(token, TokenIntegrityLevel, buffer, sizeof(buffer), &used);
    CloseHandle(token);
    if (!ok) return {};
    PSID sid = reinterpret_cast<TOKEN_MANDATORY_LABEL*>(buffer)->Label.Sid;
    if (!sid || !IsValidSid(sid)) return {};
    const auto count = *GetSidSubAuthorityCount(sid);
    if (!count) return {};
    return *GetSidSubAuthority(sid, count - 1);
}

#endif

enum class ForegroundAccess { ordinary, higher, unknown };
inline ForegroundAccess compareIntegrity(std::optional<std::uint32_t> self,
                                        std::optional<std::uint32_t> front) {
    if (!self || !front) return ForegroundAccess::unknown;
    return *front > *self ? ForegroundAccess::higher : ForegroundAccess::ordinary;
}

inline bool reliableInputState(bool desktop, ForegroundAccess access) {
    return desktop && access == ForegroundAccess::ordinary;
}

// Only a successful injection creates a release obligation. A failed up
// keeps the obligation until it can be retired without affecting local input.
inline bool recordInjection(bool& held, bool down, bool succeeded) {
    if (succeeded) held = down;
    return succeeded;
}

// A full pair from one physical mouse can confirm a missing hook-up even
// when the foreground makes an asynchronous state query inconclusive.
struct ButtonCycle {
    std::uintptr_t source = 0;
    bool ambiguous = false;
    void begin(std::uintptr_t device) {
        if (!device || source) ambiguous = true;
        source = device;
    }
    bool end(std::uintptr_t device) {
        const bool matches = !ambiguous && device && device == source;
        *this = {};
        return matches;
    }
};

struct HistoryBinding {
    int mask = 4, key = 25;
    bool winV = false, windowsSource = false;
    bool matchesRemote(int code, int mods) const {
        if (!windowsSource && code == 25 && mods == 8) return false;
        return matches(code, mods);
    }
    bool matches(int code, int mods) const {
        if (code == 25 && mods == 8) return winV;
        return code == key && mods == mask;
    }
    template<class Keys> static int modifiers(const Keys& keys) {
        int mods = 0;
        for (int i = 224; i <= 231; ++i) if (keys[i]) mods |= 1 << (i % 4);
        return mods;
    }
};

// A raw release can arrive without a corresponding low-level hook event.
// Never consume an old release after a new press or during remote control.
inline bool repairLocalButton(bool& cached, bool released, bool stillDown, bool localIdle) {
    if (!localIdle || !cached || !released || stillDown) return false;
    cached = false;
    return true;
}

enum class Edge { Left, Right, Up, Down };

struct Point { long x; long y; };

inline bool placedPointer(Point expected, Point actual) {
    return actual.x >= expected.x - 1 && actual.x <= expected.x + 1
        && actual.y >= expected.y - 1 && actual.y <= expected.y + 1;
}

inline bool cursorLeftAnchor(Point anchor, Point actual) {
    constexpr long tolerance = 6;
    return actual.x < anchor.x - tolerance || actual.x > anchor.x + tolerance
        || actual.y < anchor.y - tolerance || actual.y > anchor.y + tolerance;
}

struct Bounds {
    long left;
    long top;
    long right;
    long bottom;

    bool contains(Point point) const {
        return point.x >= left && point.x < right && point.y >= top && point.y < bottom;
    }
};

inline bool coversScreen(Bounds window, Bounds display) {
    return display.right > display.left && display.bottom > display.top &&
        window.left <= display.left + 1 && window.top <= display.top + 1 &&
        window.right >= display.right - 1 && window.bottom >= display.bottom - 1;
}

inline std::optional<Edge> parse(std::string_view edge) {
    if (edge == "left") return Edge::Left;
    if (edge == "right") return Edge::Right;
    if (edge == "up") return Edge::Up;
    if (edge == "down") return Edge::Down;
    return {};
}

inline std::string_view name(Edge edge) {
    switch (edge) {
        case Edge::Left: return "left";
        case Edge::Right: return "right";
        case Edge::Up: return "up";
        case Edge::Down: return "down";
    }
    return {};
}

inline Edge opposite(Edge edge) {
    switch (edge) {
        case Edge::Left: return Edge::Right;
        case Edge::Right: return Edge::Left;
        case Edge::Up: return Edge::Down;
        case Edge::Down: return Edge::Up;
    }
    return edge;
}

inline bool horizontal(Edge edge) { return edge == Edge::Left || edge == Edge::Right; }
inline bool leading(Edge edge) { return edge == Edge::Left || edge == Edge::Up; }

inline bool touches(Edge edge, Point point, const Bounds& bounds, long tolerance = 0) {
    const auto position = horizontal(edge) ? point.x : point.y;
    const auto low = horizontal(edge) ? bounds.left : bounds.top;
    const auto high = horizontal(edge) ? bounds.right : bounds.bottom;
    return leading(edge) ? position <= low + tolerance : position >= high - 1 - tolerance;
}

inline bool crosses(Edge edge, Point point, const Bounds& bounds) {
    const auto position = horizontal(edge) ? point.x : point.y;
    const auto low = horizontal(edge) ? bounds.left : bounds.top;
    const auto high = horizontal(edge) ? bounds.right : bounds.bottom;
    return leading(edge) ? position < low : position >= high;
}

inline bool spans(Edge edge, Point point, const Bounds& bounds) {
    return horizontal(edge) ? point.y >= bounds.top && point.y < bounds.bottom
                            : point.x >= bounds.left && point.x < bounds.right;
}

inline Point beyondDisplay(Edge edge, Point cursor, const Bounds& display) {
    if (horizontal(edge)) cursor.x = leading(edge) ? display.left - 1 : display.right;
    else cursor.y = leading(edge) ? display.top - 1 : display.bottom;
    return cursor;
}

// Project the work-area strip onto the physical edge for seam and adjacent-display tests.
inline std::optional<Point> returnDragBoundary(Edge edge, Point cursor, Bounds display, Bounds work) {
    if (!display.contains(cursor) || !spans(edge, cursor, work) || !touches(edge, cursor, work, 10)) return {};
    if (horizontal(edge)) cursor.x = leading(edge) ? display.left : display.right - 1;
    else cursor.y = leading(edge) ? display.top : display.bottom - 1;
    return cursor;
}

inline bool retainsPointerHandoff(Edge edge, Point point, const Bounds& bounds) {
    // A small inward movement while the peer confirms is common at a clamped desktop edge.
    constexpr long retreatTolerance = 6;
    return bounds.contains(point) && touches(edge, point, bounds, retreatTolerance);
}

// Diagnostic only. A foreground change or starting with the mouse already
// parked on a seam must never count as a fresh attempt.
struct EdgeHintProbe {
    std::uint32_t pid = 0;
    Bounds display{};
    std::uint64_t sampled = 0, arrived = 0;
    bool armed = false;

    bool observe(std::uint32_t front, Edge side, const Bounds& bounds, Point point,
                 bool valid, std::uint64_t now) {
        if (!valid || !front || !bounds.contains(point)) { *this = {}; return false; }
        if (front != pid || now - sampled > 400 || bounds.left != display.left ||
            bounds.top != display.top || bounds.right != display.right || bounds.bottom != display.bottom) {
            *this = {};
            pid = front;
            display = bounds;
        }
        sampled = now;
        if (!touches(side, point, bounds)) {
            if (!touches(side, point, bounds, 3)) armed = true;
            arrived = 0;
            return false;
        }
        if (!armed) return false;
        if (!arrived) arrived = now;
        if (now - arrived < 200) return false;
        armed = false;
        return true;
    }
};

inline bool retainsFileHandoff(Edge edge, Point point, const Bounds& display, const Bounds& workArea) {
    // File drags activate within 10 px of the work area. Allow small inward jitter while pending.
    return display.contains(point) && touches(edge, point, workArea, 16);
}

class PendingEdgeRetreat {
    std::optional<std::uint64_t> startedAt;

public:
    void observe(bool atEdge, std::uint64_t now) {
        if (atEdge) startedAt.reset();
        else if (!startedAt) startedAt = now;
    }

    bool confirmed(std::uint64_t now) const {
        // One off-edge hook frame can arrive just before the peer's acknowledgement.
        constexpr std::uint64_t retreatHoldMs = 32;
        return startedAt && now - *startedAt >= retreatHoldMs;
    }
};

inline bool pushesAcrossEdge(Edge edge, Point movement) {
    const auto forward = horizontal(edge) ? movement.x : movement.y;
    return leading(edge) ? forward < 0 : forward > 0;
}

inline Point initialCrossingMotion(Edge edge, Point movement) {
    if (!pushesAcrossEdge(edge, movement)) return {};
    // The cursor already used part of this packet to reach the seam. Keep the mapped
    // orthogonal coordinate and carry only a bounded step into the other screen.
    constexpr long limit = 12;
    return horizontal(edge) ? Point{std::clamp(movement.x, -limit, limit), 0}
                            : Point{0, std::clamp(movement.y, -limit, limit)};
}

inline Point carryAcrossEdge(Edge edge, Point accumulated, Point movement) {
    if (!pushesAcrossEdge(edge, movement)) return accumulated;
    const auto add = [](long previous, long incoming) {
        constexpr long limit = 48;
        return std::clamp(previous + std::clamp(incoming, -limit, limit), -limit, limit);
    };
    return {add(accumulated.x, movement.x), add(accumulated.y, movement.y)};
}

inline int fraction(Edge edge, Point point, const Bounds& bounds) {
    const auto offset = horizontal(edge) ? point.y - bounds.top : point.x - bounds.left;
    const auto length = std::max(1L, (horizontal(edge) ? bounds.bottom - bounds.top : bounds.right - bounds.left) - 1);
    return static_cast<int>(std::clamp(offset, 0L, length) * 10000LL / length);
}

inline Point landing(Edge edge, int ratio, const Bounds& bounds, const Bounds& area, long inset) {
    const auto acrossLow = horizontal(edge) ? bounds.top : bounds.left;
    const auto acrossHigh = horizontal(edge) ? bounds.bottom : bounds.right;
    const auto mapped = acrossLow + static_cast<long>(std::max(0L, acrossHigh - acrossLow - 1)
        * static_cast<long long>(std::clamp(ratio, 0, 10000)) / 10000);
    const auto low = horizontal(edge) ? area.left : area.top;
    const auto high = horizontal(edge) ? area.right : area.bottom;
    const auto padding = std::min(inset, std::max(0L, (high - low - 1) / 2));
    const auto position = leading(edge) ? low + padding : high - 1 - padding;
    if (horizontal(edge)) return {position, std::clamp(mapped, area.top, area.bottom - 1)};
    return {std::clamp(mapped, area.left, area.right - 1), position};
}

inline Bounds strip(Edge edge, const Bounds& area, long thickness, long trim = 0) {
    switch (edge) {
        case Edge::Left: return {area.left, area.top + trim, area.left + thickness, area.bottom - trim};
        case Edge::Right: return {area.right - thickness, area.top + trim, area.right, area.bottom - trim};
        case Edge::Up: return {area.left + trim, area.top, area.right - trim, area.top + thickness};
        case Edge::Down: return {area.left + trim, area.bottom - thickness, area.right - trim, area.bottom};
    }
    return area;
}

} // namespace screen_edge
