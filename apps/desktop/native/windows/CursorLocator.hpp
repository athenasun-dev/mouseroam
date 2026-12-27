// SPDX-License-Identifier: MPL-2.0
#pragma once

#include <algorithm>
#include <cstdint>
#include <optional>
#include <string_view>

namespace cursor_locator {
enum class Skin : std::uint8_t {
    off, black, orangeWhite, shorthair, siamese, oddWhite, tuxedo, ragdoll, bengal, lihua, ring
};

struct Artwork {
    Skin skin;
    std::string_view id;
    const wchar_t* file;
};

// Only fixed executable-relative filenames can reach the image decoder.
inline constexpr Artwork artwork[] = {
    {Skin::black, "black", L"CursorLocator.png"},
    {Skin::orangeWhite, "orangeWhite", L"CursorLocator-orangeWhite.png"},
    {Skin::shorthair, "shorthair", L"CursorLocator-shorthair.png"},
    {Skin::siamese, "siamese", L"CursorLocator-siamese.png"},
    {Skin::oddWhite, "oddWhite", L"CursorLocator-oddWhite.png"},
    {Skin::tuxedo, "tuxedo", L"CursorLocator-tuxedo.png"},
    {Skin::ragdoll, "ragdoll", L"CursorLocator-ragdoll.png"},
    {Skin::bengal, "bengal", L"CursorLocator-bengal.png"},
    {Skin::lihua, "lihua", L"CursorLocator-lihua.png"},
    {Skin::ring, "ring", L"CursorLocator-ring.png"}
};

inline std::optional<Skin> parseSkin(std::string_view line) {
    if (line == "cursor-locator 0") return Skin::off;
    if (line == "cursor-locator 1") return Skin::black;
    constexpr std::string_view prefix = "cursor-locator 1 ";
    if (!line.starts_with(prefix)) return {};
    for (const auto& entry : artwork)
        if (line.substr(prefix.size()) == entry.id) return entry.skin;
    return {};
}

inline const wchar_t* filename(Skin skin) {
    for (const auto& entry : artwork)
        if (entry.skin == skin) return entry.file;
    return nullptr;
}

constexpr int columns = 8, rows = 9, tile = 192;
constexpr std::uint32_t minSpan = 400;
constexpr std::uint32_t maxGap = 200;

struct Timeline {
    bool ring = false;
    constexpr std::uint32_t duration() const { return ring ? 720 : 1200; }
    constexpr std::uint32_t lastStart() const { return duration() - minSpan; }
    constexpr bool expired(std::uint32_t elapsed, bool first) const {
        return elapsed >= duration() || (first && elapsed > lastStart());
    }
};

// A build without brand artwork ships the ring under every skin name. Its
// first tile contains the highlight, whereas pet atlases start fully clear.
inline bool hasInk(const std::uint32_t* pixels, int count, unsigned minimumAlpha) {
    return std::any_of(pixels, pixels + count, [minimumAlpha](auto pixel) {
        return (pixel >> 24) >= minimumAlpha;
    });
}

// Render against elapsed time. A delayed paint must never extend the animation.
struct Frame {
    int index;
    unsigned char alpha;
};

inline Frame frameAt(std::int64_t ms, bool reduced, Timeline timeline = {}) {
    if (ms < 0 || ms >= timeline.duration()) return {0, 0};
    if (timeline.ring) {
        // Only the radius and stroke are baked in. Both motion preferences
        // use the same continuous opacity, including the bright first frame.
        const auto ease = [](double value) {
            const double t = std::clamp(value, 0.0, 1.0);
            return t*t*(3 - 2*t);
        };
        const double alpha = (.62 + .36 * ease(ms / 56.0)) * (1 - ease((ms - 86) / 634.0));
        return {reduced ? 18 : static_cast<int>(ms / 10), static_cast<unsigned char>(255 * alpha + .5)};
    }
    // Skip the transparent lead-in. Rejoin the original motion at 200 ms.
    if (!reduced) return {static_cast<int>(ms < 200 ? 4 + ms * 40 / 1000 : ms * 60 / 1000), 255};
    const double f = std::max(0.0, (ms - 800) / 400.0);
    return {18, static_cast<unsigned char>(255 * (1 - f*f*(3 - 2*f)) + .5)};
}

struct Placement {
    long x, y;
    int size;
    bool mirrored;
};

inline Placement placement(long x, long y, long right, int dpi, bool mirrored) {
    dpi = std::clamp(dpi, 48, 768);
    const auto px = [dpi](int dip) { return (dip * dpi + 48) / 96; };
    // Flip around the tip instead of moving it. Hysteresis prevents oscillation.
    mirrored = right - x < px(mirrored ? 70 : 54);
    return {x - (mirrored ? dpi - px(36) : px(36)), y - px(40), dpi, mirrored};
}

inline bool returning(bool sending, bool pending, bool drag, bool buttons, bool blocked) {
    return sending && !pending && !drag && !buttons && !blocked;
}

// The input thread already has the monitor geometry. Never enumerate screens
// from a mouse hook. Identical origins (clones) represent a single desktop.
template<class Bounds>
struct ScreenTracker {
    std::optional<Bounds> previous;

    void reset(std::optional<Bounds> screen = {}) { previous = screen; }
    bool moved(std::optional<Bounds> screen) {
        if (!screen) return false; // A hook sample can overshoot a clamped edge.
        const bool changed = previous &&
            (previous->left != screen->left || previous->top != screen->top);
        previous = screen;
        return changed;
    }
};

enum class Source : std::uint8_t { local, remote, home, startup };
enum class Result : std::uint8_t {
    idle, play, resumed, quit, shown, completed, recovered, interrupted,
    disabled, drag, cancelled, asset, window, layer, draw, position, misplaced, timeout, init
};

inline Result trigger(bool enabled, bool drag, bool landed) {
    return !enabled ? Result::disabled : drag ? Result::drag : !landed ? Result::position : Result::play;
}

// Identifiers distinguish rapid crossings even within the same clock tick.
// The entire request, including its source, changes in one atomic operation.
struct Request {
    std::uint32_t start = 0;
    std::uint16_t sequence = 0;
    Source source = Source::local;
    Result action = Result::idle;

    bool operator==(const Request&) const = default;
    bool sameAttempt(const Request& other) const {
        return sequence == other.sequence && start == other.start && source == other.source;
    }
    bool playing() const { return action == Result::play || action == Result::resumed; }
    bool active() const { return playing() || action == Result::position; }
    bool mayResume(bool receiving, std::uint32_t now, Timeline timeline = {}) const {
        // No animation at the previous cursor position after a failed warp.
        // Only a successful move in the original mode can validate a landing.
        return action == Result::position && now - start <= timeline.lastStart() &&
            (receiving ? source == Source::remote || source == Source::local : source == Source::home);
    }
};

// Only the currently overlapping foreground window matters here. Bound the
// walk because the Z order can change concurrently. Never activate a window.
template<class Handle, class Above>
inline bool foregroundAbove(Handle overlay, Handle foreground, Above above) {
    auto current = overlay;
    for (unsigned i = 0; i < 32; ++i) {
        const auto next = above(current);
        if (!next || next == current || next == overlay) break;
        if (next == foreground) return true;
        current = next;
    }
    return false;
}

// A first frame only means playback started. Completion needs multiple
// submissions, a sustained run and progress into the fade, even at low FPS.
struct Attempt {
    std::uint32_t first = 0, last = 0, continuousFrom = 0, count = 0;
    bool sustained = false, recovered = false;
    Result failure = Result::idle;

    void failed(Result reason) { failure = reason; }
    bool submitted(std::uint32_t elapsed) {
        const bool gap = elapsed - last > maxGap;
        if (!count) first = elapsed;
        if (gap || failure != Result::idle) recovered = true;
        if (!count || gap || failure != Result::idle) continuousFrom = elapsed;
        if (elapsed - continuousFrom >= maxGap) sustained = true;
        last = elapsed;
        failure = Result::idle;
        return ++count == 1;
    }
    Result cancelled() const { return count ? Result::interrupted : Result::cancelled; }
    Result outcome(Timeline timeline = {}) const {
        if (failure != Result::idle) return failure;
        if (count < 6 || first > timeline.lastStart() || last < timeline.duration() - maxGap ||
                last - first < minSpan || !sustained) return Result::timeout;
        return recovered ? Result::recovered : Result::completed;
    }
};
} // namespace cursor_locator

#ifdef _WIN32
#include <windows.h>
#include <wtypes.h>
#include <gdiplus.h>
#include <shellscalingapi.h>
#include <dwmapi.h>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <memory>
#include <string>
#include <thread>

#ifdef _MSC_VER
#pragma comment(lib, "gdiplus.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "shcore.lib")
#endif

namespace cursor_locator {

// The drawing thread owns the HWND, GDI+ decoder, and reusable premultiplied bitmap.
// Input callbacks only update the requested start time and wake that thread.
class Overlay {
    static std::uint32_t now() {
        using namespace std::chrono;
        return static_cast<std::uint32_t>(duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count());
    }
    static_assert(sizeof(Request) == 8 && std::atomic<Request>::is_always_lock_free);
    std::atomic<Request> requested{};
    std::uint16_t sequence = 0;
    std::atomic<Skin> selected{Skin::black};
    HANDLE wake = nullptr;
    std::thread worker;

    static void diagnostic(Source source, Result result) {
        const char* origin = source == Source::local ? "local" : source == Source::remote ? "remote" :
            source == Source::home ? "return" : "startup";
        const char* text = nullptr;
        switch (result) {
            case Result::shown: text = "shown"; break;
            case Result::completed: text = "completed"; break;
            case Result::recovered: text = "recovered"; break;
            case Result::interrupted: text = "interrupted"; break;
            case Result::disabled: text = "disabled"; break;
            case Result::drag: text = "drag"; break;
            case Result::cancelled: text = "cancelled"; break;
            case Result::asset: text = "asset"; break;
            case Result::window: text = "window"; break;
            case Result::layer: text = "layer"; break;
            case Result::draw: text = "draw"; break;
            case Result::position: text = "position"; break;
            case Result::timeout: text = "timeout"; break;
            case Result::init: text = "init"; break;
            default: return;
        }
        std::fprintf(stderr, "[native-locator] %s %s\n", origin, text);
    }

    static LRESULT CALLBACK windowProc(HWND window, UINT message, WPARAM w, LPARAM l) {
        if (message == WM_NCHITTEST) return HTTRANSPARENT;
        if (message == WM_MOUSEACTIVATE) return MA_NOACTIVATE;
        return DefWindowProcW(window, message, w, l);
    }

    struct Surface {
        HDC dc = nullptr;
        HBITMAP dib = nullptr;
        void* pixels = nullptr;
        int size = 0;

        void reset() {
            if (dc) DeleteDC(dc);
            if (dib) DeleteObject(dib);
            dc = nullptr;
            dib = nullptr;
            pixels = nullptr;
            size = 0;
        }
        ~Surface() { reset(); }
        bool resize(int side) {
            if (!dc) dc = CreateCompatibleDC(nullptr);
            if (!dc) return false;
            if (size == side) return true;
            BITMAPINFO info{};
            info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
            info.bmiHeader.biWidth = side;
            info.bmiHeader.biHeight = -side;
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = BI_RGB;
            void* bits = nullptr;
            auto next = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &bits, nullptr, 0);
            if (!next) return false;
            if (!SelectObject(dc, next)) { DeleteObject(next); return false; }
            if (dib) DeleteObject(dib);
            dib = next;
            pixels = bits;
            size = side;
            return true;
        }

        bool draw(Gdiplus::Bitmap& atlas, int index, Placement p) {
            if (!resize(p.size)) return false;
            Gdiplus::Bitmap canvas(size, size, 4 * size, PixelFormat32bppPARGB, static_cast<BYTE*>(pixels));
            Gdiplus::Graphics g(&canvas);
            g.SetCompositingMode(Gdiplus::CompositingModeSourceCopy);
            g.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBilinear);
            g.SetPixelOffsetMode(Gdiplus::PixelOffsetModeHalf);
            if (p.mirrored) {
                g.TranslateTransform(static_cast<float>(size), 0);
                g.ScaleTransform(-1, 1);
            }
            return g.DrawImage(&atlas, Gdiplus::Rect(0, 0, size, size),
                (index % columns) * tile, (index / columns) * tile, tile, tile, Gdiplus::UnitPixel) == Gdiplus::Ok;
        }
    };

    struct Renderer {
        ULONG_PTR token = 0;
        Skin skin = Skin::black;
        Timeline timeline{};
        std::unique_ptr<Gdiplus::Bitmap> atlas;
        WNDCLASSW cls{};
        HWND window = nullptr;
        Surface surface;
        bool visible = false, mirrored = false, reduced = false;
        // A window on another virtual desktop can retain WS_VISIBLE. Query
        // the compositor on first show and periodically, never in a hook.
        HMODULE dwm = LoadLibraryExW(L"dwmapi.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        decltype(&DwmGetWindowAttribute) attribute = dwm ?
            reinterpret_cast<decltype(&DwmGetWindowAttribute)>(GetProcAddress(dwm, "DwmGetWindowAttribute")) : nullptr;
        std::uint32_t nextProbe = 0;

        void discardWindow() {
            if (window && IsWindow(window)) DestroyWindow(window);
            window = nullptr;
            visible = false;
            surface.reset();
        }

        ~Renderer() {
            discardWindow();
            if (cls.lpszClassName) UnregisterClassW(cls.lpszClassName, cls.hInstance);
            atlas.reset();
            if (token) Gdiplus::GdiplusShutdown(token);
            if (dwm) FreeLibrary(dwm);
        }

        // Keep the worker alive and retry missing resources on the next request.
        Result prepare() {
            if (!token) {
                Gdiplus::GdiplusStartupInput input;
                ULONG_PTR next = 0;
                if (Gdiplus::GdiplusStartup(&next, &input, nullptr) != Gdiplus::Ok) return Result::init;
                token = next;
            }
            if (!atlas) {
                timeline = {skin == Skin::ring};
                wchar_t path[32768]{};
                const auto length = GetModuleFileNameW(nullptr, path, 32768);
                if (!length || length >= 32768) return Result::asset;
                auto file = std::wstring(path, length);
                const auto slash = file.find_last_of(L"\\/");
                if (slash == file.npos) return Result::asset;
                file.resize(slash + 1);
                auto load = [&](Skin choice) {
                    const auto name = filename(choice);
                    if (!name) return false;
                    auto bitmap = std::make_unique<Gdiplus::Bitmap>((file + name).c_str());
                    if (bitmap->GetLastStatus() != Gdiplus::Ok ||
                        bitmap->GetWidth() != columns * tile || bitmap->GetHeight() != rows * tile)
                        return false;
                    // Detect fallback artwork once on the decoding thread.
                    // Test just tile zero and respect the decoder's row stride.
                    if (choice == Skin::ring) {
                        timeline = {true};
                    } else {
                        Gdiplus::Rect first(0, 0, tile, tile);
                        Gdiplus::BitmapData data{};
                        if (bitmap->LockBits(&first, Gdiplus::ImageLockModeRead,
                                             PixelFormat32bppPARGB, &data) != Gdiplus::Ok) return false;
                        const auto start = static_cast<const BYTE*>(data.Scan0);
                        for (int y = 0; y < tile; ++y) {
                            const auto row = reinterpret_cast<const std::uint32_t*>(start + y * data.Stride);
                            if (hasInk(row, tile, 1)) { timeline = {true}; break; }
                        }
                        if (bitmap->UnlockBits(&data) != Gdiplus::Ok) return false;
                    }
                    atlas = std::move(bitmap);
                    return true;
                };
                if (!load(skin) && (skin == Skin::ring || !load(Skin::ring))) return Result::asset;
            }
            if (!cls.lpszClassName) {
                cls.hInstance = GetModuleHandleW(nullptr);
                cls.lpfnWndProc = windowProc;
                cls.lpszClassName = L"MouseRoamCursorLocator";
                if (!RegisterClassW(&cls)) {
                    cls.lpszClassName = nullptr;
                    return Result::window;
                }
            }
            if (!window || !IsWindow(window)) {
                visible = false;
                window = CreateWindowExW(WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_TRANSPARENT,
                    cls.lpszClassName, L"", WS_POPUP, 0, 0, 0, 0, nullptr, nullptr, cls.hInstance, nullptr);
            }
            return window ? Result::play : Result::window;
        }

        void conceal() {
            if (visible && IsWindow(window)) ShowWindow(window, SW_HIDE);
            visible = false;
        }

        bool isCloaked(HWND handle) const {
            DWORD cloaked = 0;
            return attribute && SUCCEEDED(attribute(handle, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked;
        }

        // SetWindowPos succeeding and WS_VISIBLE being set do not tell us
        // whether the layered popup really stayed over the foreground app.
        Result checkLayer(const Placement& p) const {
            RECT actual{};
            if (!GetWindowRect(window, &actual)) return Result::window;
            if (actual.left != p.x || actual.top != p.y ||
                actual.right != p.x + p.size || actual.bottom != p.y + p.size) return Result::misplaced;
            if (!(GetWindowLongPtrW(window, GWL_EXSTYLE) & WS_EX_TOPMOST)) return Result::layer;
            const HWND front = GetForegroundWindow();
            RECT box{};
            if (front && front != window && IsWindowVisible(front) && !IsIconic(front) &&
                GetWindowRect(front, &box) && box.left < actual.right && box.right > actual.left &&
                box.top < actual.bottom && box.bottom > actual.top &&
                foregroundAbove(window, front, [](HWND w) { return GetWindow(w, GW_HWNDPREV); }) &&
                !isCloaked(front))
                return Result::layer;
            return Result::shown;
        }

        Result paint(const Frame& frame, const std::atomic<Request>& latest, Request active,
                     std::uint32_t ms, bool first) {
            if (!window || !atlas) {
                const auto ready = prepare();
                if (ready != Result::play) return ready;
            }
            if (!IsWindow(window) || IsIconic(window) || (visible && !IsWindowVisible(window)))
                return Result::window;
            POINT tip{};
            MONITORINFO screen{};
            screen.cbSize = sizeof(screen);
            const auto monitor = GetCursorPos(&tip) ? MonitorFromPoint(tip, MONITOR_DEFAULTTONULL) : nullptr;
            if (!monitor || !GetMonitorInfoW(monitor, &screen)) return Result::position;
            UINT dpiX = 96, dpiY = 96;
            if (FAILED(GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &dpiX, &dpiY))) dpiX = GetDpiForSystem();
            const auto p = placement(tip.x, tip.y, screen.rcMonitor.right, static_cast<int>(dpiX), mirrored);
            mirrored = p.mirrored;
            POINT position{p.x, p.y}, origin{};
            SIZE size{p.size, p.size};
            BLENDFUNCTION blend{AC_SRC_OVER, 0, frame.alpha, AC_SRC_ALPHA};
            // The pet's final fade is baked in. The thin ring fades at blend time.
            const unsigned minimum = timeline.ring ? 24 : ms <= 1000 ? 96 : 1;
            if (!surface.draw(*atlas, frame.index, p) ||
                !hasInk(static_cast<const std::uint32_t*>(surface.pixels), p.size * p.size, minimum))
                return Result::draw;
            if (latest.load() != active) return Result::cancelled;
            const auto elapsed = now() - active.start;
            if (timeline.expired(elapsed, first)) return Result::timeout;
            if (!UpdateLayeredWindow(window, nullptr, &position, &size, surface.dc, &origin, 0, &blend, ULW_ALPHA))
                return Result::draw;
            if (!visible) {
                if (latest.load() != active) return Result::cancelled;
                nextProbe = 0;
                visible = SetWindowPos(window, HWND_TOPMOST, p.x, p.y, p.size, p.size,
                    SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_SHOWWINDOW) != FALSE;
            }
            if (!visible || !IsWindowVisible(window) || IsIconic(window)) return Result::window;
            if (ms >= nextProbe) {
                nextProbe = ms + (first ? 34 : 100);
                if (isCloaked(window)) return Result::window;
                const auto layer = checkLayer(p);
                if (layer != Result::shown) return layer;
            }
            return latest.load() == active ? Result::shown : Result::cancelled;
        }
    };

    void run() {
        SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        Renderer renderer;
        renderer.skin = selected.load();
        if (renderer.skin != Skin::off) {
            const auto initial = renderer.prepare();
            if (initial != Result::play && renderer.skin == selected.load()) diagnostic(Source::startup, initial);
        }
        Request current{};
        Attempt attempt;
        std::uint32_t nextDue = 0;
        unsigned repairs = 0, layerRepairs = 0;
        DWORD wait = INFINITE;
        auto finish = [&](Result result) {
            renderer.conceal();
            auto expected = current;
            if (requested.compare_exchange_strong(expected, {})) {
                diagnostic(current.source, result);
                current = {};
                wait = INFINITE;
            } else {
                wait = 0; // A newer request already owns the slot.
            }
        };
        while (MsgWaitForMultipleObjectsEx(1, &wake, wait, QS_ALLINPUT, MWMO_INPUTAVAILABLE) != WAIT_FAILED) {
            MSG message;
            while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
                if (message.message == WM_QUIT) return;
                DispatchMessageW(&message);
            }
            const auto active = requested.load();
            if (active.action == Result::quit) return;
            // Preload on this worker even when there is no crossing. A skin
            // change cancels the old request before publishing its new value.
            // Recheck both after decoding in case another setting or landing
            // arrived while we were busy. Never restart an expired attempt.
            const auto choice = selected.load();
            if (renderer.skin != choice) {
                renderer.conceal();
                renderer.atlas.reset();
                renderer.skin = choice;
                const auto ready = choice == Skin::off ? Result::idle : renderer.prepare();
                if (selected.load() != choice || requested.load() != active) {
                    wait = 0;
                    continue;
                }
                if (ready != Result::play && ready != Result::idle) diagnostic(Source::startup, ready);
            }
            if (active.action == Result::idle) { wait = INFINITE; continue; }
            if (active != current) {
                if (current.action == Result::idle || !active.sameAttempt(current)) {
                    renderer.conceal();
                    if (current.active()) diagnostic(current.source, attempt.cancelled());
                    attempt = {};
                    repairs = layerRepairs = 0;
                }
                current = active;
                nextDue = 0;
                if (active.playing()) {
                    if (active.action == Result::resumed) attempt.failed(Result::position);
                    renderer.mirrored = false;
                    BOOL animate = TRUE;
                    renderer.reduced = SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &animate, 0) && !animate;
                }
            }
            // A retry after a load failure can select a different fallback.
            // Resolve its clock before choosing a frame or a cutoff.
            if (active.playing() && !renderer.atlas) {
                const auto ready = renderer.prepare();
                if (ready == Result::asset || ready == Result::init) {
                    finish(ready);
                    continue;
                }
            }
            const auto timeline = renderer.timeline;
            // Unsigned subtraction also works across the 32-bit timer wrap.
            const auto ms = now() - active.start;
            if (active.action == Result::position && ms <= timeline.lastStart()) {
                wait = timeline.lastStart() + 1 - ms;
                continue;
            }
            if (!active.playing()) {
                finish(active.action == Result::cancelled ? attempt.cancelled() : active.action);
                continue;
            }
            if (timeline.expired(ms, !attempt.count)) {
                finish(attempt.outcome(timeline));
                continue;
            }
            // Window messages may wake us several times during the same tick.
            if (ms < nextDue) {
                wait = nextDue - ms;
                continue;
            }
            const auto frame = frameAt(ms, renderer.reduced, timeline);
            if (!frame.alpha) {
                renderer.conceal();
                wait = timeline.duration() - ms;
                continue;
            }
            const auto paint = renderer.paint(frame, requested, active, ms, !attempt.count);
            const auto result = paint == Result::misplaced ? Result::position : paint;
            const auto elapsed = now() - active.start;
            if (result == Result::cancelled || requested.load() != active) {
                renderer.conceal();
                wait = 0;
                continue;
            }
            if (result == Result::init || result == Result::asset) {
                finish(result);
                continue;
            }
            if (result == Result::timeout || timeline.expired(elapsed, !attempt.count)) {
                if (result != Result::shown && result != Result::timeout) attempt.failed(result);
                finish(attempt.outcome(timeline));
                continue;
            }
            if (result == Result::shown) {
                if (attempt.submitted(elapsed)) diagnostic(active.source, Result::shown);
            } else {
                renderer.conceal();
                // Re-show at the next frame using a fresh pointer sample.
                // Never keep competing with another topmost window.
                if ((paint == Result::layer || paint == Result::misplaced) && ++layerRepairs > 2) {
                    finish(result);
                    continue;
                }
                // Recreate a lost or cloaked tool window only on this thread.
                // Bound repairs even if the desktop stays inaccessible.
                if (repairs < 2 && (result == Result::window ||
                        (result == Result::draw && attempt.failure == Result::draw))) {
                    renderer.discardWindow();
                    ++repairs;
                } else if (result == Result::draw) {
                    renderer.surface.reset();
                }
                attempt.failed(result);
            }
            nextDue = std::min(timeline.duration(), ((elapsed * 60 / 1000 + 1) * 1000 + 59) / 60);
            wait = nextDue - elapsed;
        }
        diagnostic(Source::startup, Result::init);
    }

public:
    void initialize() {
        wake = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        if (!wake) { diagnostic(Source::startup, Result::init); return; }
        try {
            worker = std::thread([this] {
                try { run(); } catch (...) { diagnostic(Source::startup, Result::init); }
            });
        } catch (...) {
            CloseHandle(wake);
            wake = nullptr;
            diagnostic(Source::startup, Result::init);
        }
    }
    void hide() {
        auto active = requested.load();
        if (!active.active()) return;
        auto cancelled = active;
        cancelled.action = Result::cancelled;
        if (requested.compare_exchange_strong(active, cancelled)) SetEvent(wake);
    }
    void landed(bool receiving) {
        auto active = requested.load();
        if (active.action != Result::position ||
                !active.mayResume(receiving, now(), {selected.load() == Skin::ring})) return;
        auto resumed = active;
        resumed.action = Result::resumed;
        if (requested.compare_exchange_strong(active, resumed)) SetEvent(wake);
    }
    void show(Source source, bool drag = false, bool landed = true) {
        if (!wake) return;
        requested.store({now(), ++sequence, source, trigger(selected.load() != Skin::off, drag, landed)});
        SetEvent(wake);
    }
    void configure(Skin value) {
        if (selected.load() == value) return;
        hide();
        selected.store(value);
        if (wake) SetEvent(wake);
    }
    void shutdown() {
        if (!wake) return;
        requested.store({0, 0, Source::startup, Result::quit});
        SetEvent(wake);
        worker.join();
        CloseHandle(wake);
        wake = nullptr;
    }
    ~Overlay() { shutdown(); }
};
} // namespace cursor_locator
#endif
