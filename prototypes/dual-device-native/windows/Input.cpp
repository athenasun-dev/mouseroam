// SPDX-License-Identifier: MPL-2.0
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>
#include <hidsdi.h>
#include <wtsapi32.h>
#include <algorithm>
#include <array>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <cstdlib>
#include <deque>
#include <iostream>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "EdgeGeometry.hpp"
#include "../../../apps/desktop/native/windows/CursorLocator.hpp"

namespace {
// GUID_SESSION_DISPLAY_STATUS, scoped to this interactive session.
constexpr GUID sessionDisplayStatus{0x2b84c20e,0xad23,0x4ddf,{0x93,0xdb,0x05,0xff,0xbd,0x7e,0xfc,0xa5}};

std::optional<bool> currentSessionLock() {
    LPWSTR buffer = nullptr;
    DWORD bytes{};
    if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION,
            WTSSessionInfoEx, &buffer, &bytes)) return {};
    const auto details = reinterpret_cast<const WTSINFOEXW*>(buffer);
    std::optional<bool> locked;
    if (details && bytes >= sizeof(WTSINFOEXW) && details->Level == 1) {
        const auto flags = details->Data.WTSInfoExLevel1.SessionFlags;
        if (flags == WTS_SESSIONSTATE_LOCK || flags == WTS_SESSIONSTATE_UNLOCK)
            locked = flags == WTS_SESSIONSTATE_LOCK;
    }
    WTSFreeMemory(buffer);
    return locked;
}
using screen_edge::Bounds;
using screen_edge::Edge;
using screen_edge::ForegroundAccess;
using LocatorSource = cursor_locator::Source;
constexpr ULONG_PTR marker = 0x43535052;
constexpr UINT wireMessage = WM_APP + 1;
constexpr int timeoutId = 1;
constexpr int switchHotkey = 0x4D52;
DWORD inputThread;
HHOOK keyboardHook, mouseHook;
std::mutex outputLock;
std::condition_variable outputReady;
using MotionClock = std::chrono::steady_clock;
struct OutputLine {
    std::string text;
    const char* source;
    MotionClock::time_point queued;
};
std::deque<OutputLine> output;
bool outputStopped = false;
bool motionProbe = false;

bool send(std::string line, bool bestEffort = false, const char* source = nullptr) {
    {
        const std::scoped_lock lock(outputLock);
        if (bestEffort && output.size() >= 64) return false;
        if (output.size() >= 128) {
            if (!bestEffort) PostThreadMessageW(inputThread, WM_QUIT, 1, 0);
            return false;
        }
        output.push_back({std::move(line), source, motionProbe && source ? MotionClock::now() : MotionClock::time_point{}});
    }
    outputReady.notify_one();
    return true;
}

void report(const char* text) { std::fprintf(stderr, "[Windows] %s\n", text); }

constexpr WORD vkFor(int usage) {
    if (usage >= 4 && usage <= 29) return static_cast<WORD>('A' + usage - 4);
    if (usage >= 30 && usage <= 38) return static_cast<WORD>('1' + usage - 30);
    if (usage >= 58 && usage <= 69) return static_cast<WORD>(VK_F1 + usage - 58);
    if (usage >= 89 && usage <= 97) return static_cast<WORD>(VK_NUMPAD1 + usage - 89);
    switch (usage) {
        case 39: return '0'; case 40: return VK_RETURN; case 41: return VK_ESCAPE;
        case 42: return VK_BACK; case 43: return VK_TAB; case 44: return VK_SPACE;
        case 45: return VK_OEM_MINUS; case 46: return VK_OEM_PLUS; case 47: return VK_OEM_4;
        case 48: return VK_OEM_6; case 49: return VK_OEM_5; case 51: return VK_OEM_1;
        case 52: return VK_OEM_7; case 53: return VK_OEM_3; case 54: return VK_OEM_COMMA;
        case 55: return VK_OEM_PERIOD; case 56: return VK_OEM_2;
        case 74: return VK_HOME; case 75: return VK_PRIOR; case 76: return VK_DELETE;
        case 77: return VK_END; case 78: return VK_NEXT; case 79: return VK_RIGHT;
        case 80: return VK_LEFT; case 81: return VK_DOWN; case 82: return VK_UP;
        case 84: return VK_DIVIDE; case 85: return VK_MULTIPLY; case 86: return VK_SUBTRACT;
        case 87: return VK_ADD; case 88: return VK_RETURN; case 98: return VK_NUMPAD0;
        case 99: return VK_DECIMAL;
        case 224: return VK_LCONTROL; case 225: return VK_LSHIFT; case 226: return VK_LMENU;
        case 227: return VK_LWIN; case 228: return VK_RCONTROL; case 229: return VK_RSHIFT;
        case 230: return VK_RMENU; case 231: return VK_RWIN;
        default: return 0;
    }
}

constexpr int usageFor(DWORD key, DWORD flags) {
    if (key == VK_RETURN && (flags & LLKHF_EXTENDED)) return 88;
    for (int usage = 4; usage <= 231; ++usage) {
        if (auto candidate = vkFor(usage); candidate && candidate == key) return usage;
    }
    return 0;
}

static_assert(usageFor(VK_RETURN, 0) == 40 && usageFor(VK_RETURN, LLKHF_EXTENDED) == 88);
static_assert(usageFor('1', 0) == 30 && usageFor(VK_NUMPAD1, 0) == 89 && usageFor(VK_NUMPAD0, 0) == 98);
static_assert(usageFor(VK_DECIMAL, 0) == 99 && usageFor(VK_DIVIDE, LLKHF_EXTENDED) == 84);

bool downIn(const auto& keys) {
    return std::any_of(keys.begin(), keys.end(), [](bool value) { return value; });
}

bool onInputDesktop() {
    const auto active = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!active) return false;
    wchar_t currentName[256]{}, activeName[256]{};
    DWORD needed{};
    const bool same = GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), UOI_NAME,
        currentName, sizeof(currentName), &needed) &&
        GetUserObjectInformationW(active, UOI_NAME, activeName, sizeof(activeName), &needed) &&
        lstrcmpiW(currentName, activeName) == 0;
    CloseDesktop(active);
    return same;
}

using screen_edge::integrityLevel;

struct DesktopAccess {
    const std::optional<std::uint32_t> self = integrityLevel(GetCurrentProcess());
    DWORD lastPid = 0;
    ULONGLONG expires = 0;
    ForegroundAccess level = ForegroundAccess::unknown;

    ForegroundAccess foreground() {
        DWORD pid = 0;
        const HWND front = GetForegroundWindow();
        if (!front || !GetWindowThreadProcessId(front, &pid) || !pid) return ForegroundAccess::unknown;
        const auto now = GetTickCount64();
        if (pid == lastPid && now < expires) return level;
        const HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        level = screen_edge::compareIntegrity(self, process ? integrityLevel(process) : std::nullopt);
        if (process) CloseHandle(process);
        lastPid = pid;
        expires = now + (level == ForegroundAccess::unknown ? 250 : 2000);
        return level;
    }
};

bool inputActivityEnabled() {
    wchar_t value[2]{};
    return GetEnvironmentVariableW(L"CROSSSCREEN_INPUT_ACTIVITY", value, 2) == 1 && value[0] == L'1';
}

bool usesManagedControl() {
    wchar_t value[2]{};
    return GetEnvironmentVariableW(L"CROSSSCREEN_MANAGED_CONTROL", value, 2) == 1 && value[0] == L'1';
}

bool edgeTraceEnabled() {
    wchar_t value[2]{};
    return GetEnvironmentVariableW(L"CROSSSCREEN_TRACE_EDGE", value, 2) == 1 && value[0] == L'1';
}

Bounds primaryBounds() { return {0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)}; }

Bounds primaryWorkArea(const Bounds& fallback) {
    MONITORINFO monitor{};
    monitor.cbSize = sizeof(monitor);
    if (!GetMonitorInfoW(MonitorFromPoint(POINT{(fallback.left + fallback.right) / 2, (fallback.top + fallback.bottom) / 2}, MONITOR_DEFAULTTONEAREST), &monitor)) return fallback;
    const auto& work = monitor.rcWork;
    return {work.left, work.top, work.right, work.bottom};
}

std::wstring executableName(std::wstring name) {
    const auto start = name.find_last_of(L"\\/");
    if (start != name.npos) name.erase(0, start + 1);
    if (name.size() >= 4 && lstrcmpiW(name.c_str() + name.size() - 4, L".exe") == 0)
        name.resize(name.size() - 4);
    return name;
}

struct ForegroundFilter {
    std::vector<std::wstring> excluded;
    HWND cachedWindow = nullptr;
    DWORD cachedPid = 0;
    ULONGLONG expires = 0;
    bool cachedResult = false;

    bool configure(const std::string& names) {
        std::vector<std::wstring> next;
        std::istringstream lines(names);
        for (std::string app; std::getline(lines, app); ) {
            if (app.empty()) continue;
            const int size = static_cast<int>(app.size());
            std::wstring wide(size, L'\0');
            const int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, app.data(), size, wide.data(), size);
            if (!count) return false;
            wide.resize(count);
            next.push_back(executableName(wide));
        }
        excluded = std::move(next);
        expires = 0;
        return true;
    }

    bool matches(HWND window) {
        if (excluded.empty()) return false;
        DWORD pid = 0;
        GetWindowThreadProcessId(window, &pid);
        const auto now = GetTickCount64();
        if (cachedWindow == window && cachedPid == pid && now < expires) return cachedResult;
        cachedWindow = window;
        cachedPid = pid;
        expires = now + 500;
        const auto process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (!process) return cachedResult = true;
        std::wstring path(32768, L'\0');
        DWORD size = static_cast<DWORD>(path.size());
        const bool found = QueryFullProcessImageNameW(process, 0, path.data(), &size);
        CloseHandle(process);
        if (!found) return cachedResult = true;
        path.resize(size);
        const auto name = executableName(std::move(path));
        cachedResult = std::any_of(excluded.begin(), excluded.end(), [&](const auto& value) {
            return CompareStringOrdinal(name.c_str(), -1, value.c_str(), -1, TRUE) == CSTR_EQUAL;
        });
        return cachedResult;
    }

    bool blocks(const Bounds& display, bool pauseFullscreen) {
        if (!pauseFullscreen && excluded.empty()) return false;
        const auto window = GetForegroundWindow();
        if (!window) return false;
        if (matches(window)) return true;
        if (!pauseFullscreen || window == GetShellWindow() || window == GetDesktopWindow() || IsIconic(window)) return false;
        wchar_t type[32]{};
        GetClassNameW(window, type, 32);
        if (!lstrcmpiW(type, L"Progman") || !lstrcmpiW(type, L"WorkerW")) return false;
        if (IsZoomed(window) && (GetWindowLongPtrW(window, GWL_STYLE) & WS_CAPTION)) return false;
        RECT rect{};
        return GetWindowRect(window, &rect) && screen_edge::coversScreen(
            {rect.left, rect.top, rect.right, rect.bottom}, display);
    }
};

BOOL CALLBACK collectDisplay(HMONITOR monitor, HDC, LPRECT, LPARAM context) {
    auto& screens = *reinterpret_cast<std::vector<RECT>*>(context);
    MONITORINFO info{};
    info.cbSize = sizeof(info);
    if (!GetMonitorInfoW(monitor, &info)) return TRUE;
    if (info.dwFlags & MONITORINFOF_PRIMARY) screens.insert(screens.begin(), info.rcMonitor);
    else screens.push_back(info.rcMonitor);
    return TRUE;
}

std::vector<RECT> activeDisplays() {
    std::vector<RECT> screens;
    EnumDisplayMonitors(nullptr, nullptr, collectDisplay, reinterpret_cast<LPARAM>(&screens));
    return screens;
}

std::string monitorFingerprint(const DISPLAYCONFIG_PATH_TARGET_INFO& target) {
    DISPLAYCONFIG_TARGET_DEVICE_NAME device{};
    device.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
    device.header.size = sizeof(device);
    device.header.adapterId = target.adapterId;
    device.header.id = target.id;
    if (DisplayConfigGetDeviceInfo(&device.header) != ERROR_SUCCESS) return {};
    const auto path = device.monitorDevicePath;
    const auto length = wcsnlen(path, std::size(device.monitorDevicePath));
    if (!length || length == std::size(device.monitorDevicePath)) return {};
    // Never expose hardware paths to stderr. On a system without BCryptHash,
    // omit identities altogether and use the existing geometry-only fallback.
    static const auto library = LoadLibraryExW(L"bcrypt.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    static const auto hash = library ? reinterpret_cast<decltype(&BCryptHash)>(
        GetProcAddress(library, "BCryptHash")) : nullptr;
    UCHAR digest[32]{};
    if (!hash || hash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0, reinterpret_cast<PUCHAR>(path),
                      static_cast<ULONG>(length * sizeof(wchar_t)), digest, sizeof(digest)) != 0) return {};
    constexpr char hex[] = "0123456789abcdef";
    std::string result;
    for (int i = 0; i < 16; ++i) {
        result += hex[digest[i] >> 4];
        result += hex[digest[i] & 15];
    }
    return result;
}

void reportDisplays() {
    const auto screens = activeDisplays();
    if (screens.empty()) return;
    std::ostringstream line;
    line << "[native-display] {\"screens\":[";
    const auto count = std::min<std::size_t>(screens.size(), 8);
    for (std::size_t i = 0; i < count; ++i) {
        const auto& screen = screens[i];
        if (i) line << ',';
        line << '[' << screen.left << ',' << screen.top << ',' << screen.right - screen.left
             << ',' << screen.bottom - screen.top << ']';
    }
    std::vector<unsigned> mirrors(count);
    std::vector<std::string> ids(count);
    int builtin = -1;
    UINT32 paths = 0, modes = 0;
    if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &paths, &modes) == ERROR_SUCCESS
        && paths && paths <= 256 && modes <= 1024) {
        std::vector<DISPLAYCONFIG_PATH_INFO> routes(paths);
        std::vector<DISPLAYCONFIG_MODE_INFO> configs(modes);
        if (QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &paths, routes.data(), &modes, configs.data(), nullptr) == ERROR_SUCCESS) {
            for (UINT32 i = 0; i < paths; ++i) {
                const auto& path = routes[i];
                const auto index = path.sourceInfo.modeInfoIdx;
                if (index >= modes || configs[index].infoType != DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE) continue;
                const auto& pos = configs[index].sourceMode.position;
                for (size_t j = 0; j < count; ++j) {
                    if (screens[j].left != pos.x || screens[j].top != pos.y) continue;
                    ++mirrors[j];
                    if (paths == count && count == screens.size() &&
                        screens[j].right - pos.x == static_cast<long>(configs[index].sourceMode.width) &&
                        screens[j].bottom - pos.y == static_cast<long>(configs[index].sourceMode.height)) {
                        ids[j] = monitorFingerprint(path.targetInfo);
                    }
                    const auto tech = path.targetInfo.outputTechnology;
                    if (tech == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INTERNAL || tech == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_LVDS
                        || tech == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_DISPLAYPORT_EMBEDDED
                        || tech == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_UDI_EMBEDDED) builtin = static_cast<int>(j);
                }
            }
        }
    }
    line << "],\"builtin\":" << builtin << ",\"mirrors\":[";
    for (size_t i = 0; i < count; ++i) line << (i ? "," : "") << std::clamp(mirrors[i],1u,8u);
    line << ']';
    if (std::all_of(mirrors.begin(), mirrors.end(), [](unsigned number) { return number == 1; }) &&
        std::all_of(ids.begin(), ids.end(), [&](const auto& id) {
            return !id.empty() && std::count(ids.begin(), ids.end(), id) == 1;
        })) {
        line << ",\"ids\":[";
        for (size_t i = 0; i < count; ++i) line << (i ? "," : "") << '"' << ids[i] << '"';
        line << ']';
    }
    std::fprintf(stderr, "%s}\n", line.str().c_str());
}

// Read an optional digitizer / touchpad collection only while receiving a
// remote session. No raw coordinates or hardware identifiers leave this process.
// Drivers that only report mouse input continue through the existing hook.
struct PrecisionPad {
    static constexpr USAGE digitizer = 0x0d, pad = 0x05, finger = 0x22;
    static constexpr USAGE tip = 0x42, confidence = 0x47, contactId = 0x51;
    static inline const auto library = LoadLibraryExW(L"hid.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    static inline const auto caps = library ? reinterpret_cast<decltype(&HidP_GetCaps)>(GetProcAddress(library,"HidP_GetCaps")) : nullptr;
    static inline const auto axes = library ? reinterpret_cast<decltype(&HidP_GetValueCaps)>(GetProcAddress(library,"HidP_GetValueCaps")) : nullptr;
    static inline const auto pressed = library ? reinterpret_cast<decltype(&HidP_GetUsages)>(GetProcAddress(library,"HidP_GetUsages")) : nullptr;
    static inline const auto value = library ? reinterpret_cast<decltype(&HidP_GetUsageValue)>(GetProcAddress(library,"HidP_GetUsageValue")) : nullptr;
    bool registered = false;
    HANDLE device = nullptr;
    std::vector<ULONG> descriptor;
    USHORT link = 0, length = 0;
    UCHAR reportId = 0;
    LONG xMax = 0, yMax = 0;
    screen_edge::TouchpadMotion motion;

    void listen(HWND target) {
        if (!caps || !axes || !pressed || !value || !target) return;
        const RAWINPUTDEVICE registration{digitizer, pad, RIDEV_INPUTSINK | RIDEV_DEVNOTIFY, target};
        registered = RegisterRawInputDevices(&registration, 1, sizeof(registration)) != FALSE;
    }
    void stop() {
        if (registered) {
            const RAWINPUTDEVICE registration{digitizer, pad, RIDEV_REMOVE, nullptr};
            RegisterRawInputDevices(&registration, 1, sizeof(registration));
        }
        registered = false;
        motion = {};
    }
    PHIDP_PREPARSED_DATA data() { return reinterpret_cast<PHIDP_PREPARSED_DATA>(descriptor.data()); }
    void configure(HANDLE handle) {
        device = handle;
        motion = {};
        link = 0;
        UINT size = 0;
        if (GetRawInputDeviceInfoW(handle, RIDI_PREPARSEDDATA, nullptr, &size) != 0 || !size || size > 65536) return;
        descriptor.resize((size + sizeof(ULONG)-1)/sizeof(ULONG));
        if (GetRawInputDeviceInfoW(handle, RIDI_PREPARSEDDATA, descriptor.data(), &size) == UINT(-1)) return;
        HIDP_CAPS info{};
        if (caps(data(), &info) != HIDP_STATUS_SUCCESS || info.UsagePage != digitizer || info.Usage != pad ||
            !info.NumberInputValueCaps || info.NumberInputValueCaps > 128) return;
        USHORT count = info.NumberInputValueCaps;
        std::vector<HIDP_VALUE_CAPS> fields(count);
        if (axes(HidP_Input, fields.data(), &count, data()) != HIDP_STATUS_SUCCESS) return;
        // Use one finger collection. Never combine coordinates from different
        // fingers. Hybrid reports also have to match the same contact ID.
        auto axis = [](const HIDP_VALUE_CAPS& field, USAGE usage) {
            return field.UsagePage == HID_USAGE_PAGE_GENERIC && field.LinkUsagePage == digitizer &&
                field.LinkUsage == finger && field.LinkCollection && field.IsAbsolute &&
                field.LogicalMin == 0 && field.LogicalMax > 0 &&
                (field.IsRange ? field.Range.UsageMin <= usage && usage <= field.Range.UsageMax
                               : field.NotRange.Usage == usage);
        };
        for (const auto& x : fields) if (axis(x,HID_USAGE_GENERIC_X)) {
            for (const auto& y : fields) if (axis(y,HID_USAGE_GENERIC_Y) &&
                x.LinkCollection == y.LinkCollection && x.ReportID == y.ReportID) {
                link = x.LinkCollection;
                reportId = x.ReportID;
                length = info.InputReportByteLength;
                xMax = x.LogicalMax;
                yMax = y.LogicalMax;
                return;
            }
        }
    }
    bool active(RAWINPUT& input, UINT bytes) {
        if (!registered || !input.header.hDevice || input.header.dwType != RIM_TYPEHID) return false;
        INPUT_MESSAGE_SOURCE source{};
        if (GetCurrentInputMessageSource(&source) && source.originId == IMO_INJECTED) return false;
        if (input.header.hDevice != device) configure(input.header.hDevice);
        auto& hid = input.data.hid;
        constexpr auto offset = offsetof(RAWINPUT, data.hid.bRawData);
        if (!link || !length || bytes < offset || hid.dwSizeHid != length ||
            hid.dwCount > (bytes-offset)/length) return false;
        for (DWORD i=0; i<hid.dwCount; ++i) {
            auto packet = reinterpret_cast<PCHAR>(hid.bRawData + i*length);
            if (static_cast<UCHAR>(packet[0]) != reportId) continue;
            USAGE usages[16]{};
            ULONG count = std::size(usages), x = 0, y = 0, id = 0;
            const auto has = [&](USAGE key) { return std::find(usages,usages+count,key) != usages+count; };
            const auto get = [&](USAGE page, USAGE key, ULONG& out) {
                return value(HidP_Input,page,link,key,&out,data(),packet,length) == HIDP_STATUS_SUCCESS;
            };
            const bool intentional = pressed(HidP_Input,digitizer,link,usages,&count,data(),packet,length) == HIDP_STATUS_SUCCESS
                && count <= std::size(usages) && has(tip) && has(confidence)
                && get(digitizer,contactId,id) && get(HID_USAGE_PAGE_GENERIC,HID_USAGE_GENERIC_X,x)
                && get(HID_USAGE_PAGE_GENERIC,HID_USAGE_GENERIC_Y,y);
            if (motion.sample(intentional,id,double(x)/xMax,double(y)/yMax,GetTickCount64())) return true;
        }
        return false;
    }
};

struct Bridge {
    struct Seam { Bounds bounds; long start; long end; };
    Edge edge;
    std::optional<std::vector<Seam>> seams;
    long seamStart = 0, seamEnd = 0;
    std::vector<RECT> screens = activeDisplays();
    bool online = false, pending = false, sending = false;
    const bool managedControl = usesManagedControl();
    const bool reportsActivity = inputActivityEnabled();
    const bool traceEdge = edgeTraceEnabled();
    std::optional<Edge> receivingEdge;
    cursor_locator::Overlay locator;
    cursor_locator::ScreenTracker<Bounds> locatorScreen;
    PrecisionPad touchpad;
    std::string dragIn, dragOut, offeredDrag, receivingDragId;
    bool dragReceiving = false, dragReturned = false, dragReturnReady = false;
    bool localLocked = false, remoteLocked = false, keyboardOffer = false;
    bool localPaused = false, peerPaused = false;

    // Only the hook/message thread has a handoff deadline. Keep background
    // rendering and all other processes on the system's default policy.
    bool responsiveInput = false;
    void updateInputScheduling() {
        const bool needed = online && !localPaused && !peerPaused;
        if (needed == responsiveInput) return;
        THREAD_POWER_THROTTLING_STATE policy{};
        policy.Version = THREAD_POWER_THROTTLING_CURRENT_VERSION;
        policy.ControlMask = needed ? THREAD_POWER_THROTTLING_EXECUTION_SPEED : 0;
        policy.StateMask = 0;
        // Unsupported Windows builds keep their existing scheduling policy.
        if (SetThreadInformation(GetCurrentThread(), ThreadPowerThrottling, &policy, sizeof(policy)))
            responsiveInput = needed;
    }
    bool layoutBlocked = false, retryEdgeAfterCooldown = false, useRelativeMouse = false;
    bool parkingCursor = false;
    std::array<bool, 12> shortcutKeys{};
    bool groupMode = false;
    std::string groupSides;
    int pendingSlot = -1;
    std::array<std::pair<int, unsigned>, 8> jumpKeys{};
    unsigned pendingJump = 0;
    ULONGLONG jumpUntil = 0;
    screen_edge::HandoffPolicy policy;
    screen_edge::EditingKeys edits;
    ForegroundFilter foreground;
    int edgeTrigger = 0;
    bool edgeArmed = true;
    bool needsRetreat = false;
    ULONGLONG takeoverUntil = 0;
    LONG physicalX = 0, physicalY = 0;
    screen_edge::LocalPetActivity petActivity;
    bool tracksLocalPet() const {
        return reportsActivity && online && !pending && !sending && !receivingEdge && !parkingCursor;
    }
    void physicalAction() {
        if (receivingEdge) reclaimSeat();
        else if (tracksLocalPet() && petActivity.action(GetTickCount64())) send("pet-local", true);
    }
    void reclaimSeat() {
        if (!receivingEdge) return;
        releaseReceiver();
        takeoverUntil = GetTickCount64() + 800;
        needsRetreat = true;
        if (reportsActivity) send("pet-takeover");
        send("return");
    }
    ULONGLONG edgePushTime = 0;
    screen_edge::HistoryBinding history;
    ULONGLONG recordingUntil = 0;
    int historyHeld = 0, remoteHistoryHeld = 0;

    ULONGLONG queuedSwitchUntil = 0;
    ULONGLONG pendingUntil = 0, cooldown = 0, lastTyping = 0, lastRelativeMouse = 0, relativeFallbackAt = 0;
    POINT handoffPoint{}, sendingAnchor{}, receivedPoint{};
    screen_edge::Point handoffMotion{}, fallbackMotion{}, lastRelativeMotion{};
    screen_edge::PendingEdgeRetreat handoffRetreat;
    ULONGLONG traceProbeAt = 0, traceHookAt = 0, traceAckAt = 0, blockedAt = 0;
    bool traceHookMoved = false, traceRawMoved = false, traceSentMove = false;
    std::array<bool, 232> pressed{}, injected{};
    std::array<bool, 3> mousePressed{}, mouseInjected{};
    std::array<screen_edge::ReleaseCheck, 232> keyChecks{};
    std::array<screen_edge::ReleaseCheck, 3> buttonChecks{};
    std::array<screen_edge::ButtonCycle, 3> buttonCycles{};
    ULONGLONG nextCheck = 0, recoveryAt = 0;
    std::string recovery;
    bool reportedHeld = false;
    bool localHeld() const { return downIn(pressed) || downIn(mousePressed) || downIn(shortcutKeys) || historyHeld; }
    DesktopAccess access;
    std::array<screen_edge::EdgeHintProbe,4> edgeHints{};
    bool placingPointer = false, injectionFailed = false, restrictionReported = false;
    bool hotkeyRegistered = false;
    screen_edge::DisplayGate display;
    std::string wakingOffer;
    ULONGLONG wakeDeadline = 0;
    bool awaitingDesktop = false;
    bool fallbackReturning = false, cancelBeforeRelease = false;
    ULONGLONG checkDesktopAt = 0, nextAccessNotice = 0, nextRelease = 0;
    ULONGLONG shortcutFallback = 0, lastSwitchKey = 0, recheckPush = 0;
    HWND switchFront = nullptr;
    DWORD restrictedPid = 0;
    bool abandonedInput() const {
        return !receivingEdge && !dragReturned && (downIn(injected) || downIn(mouseInjected));
    }

    void restriction(const char* reason) {
        restrictionReported = true;
        restrictedPid = 0;
        if (const auto front = GetForegroundWindow()) GetWindowThreadProcessId(front, &restrictedPid);
        const auto now = GetTickCount64();
        if (now < nextAccessNotice) return;
        nextAccessNotice = now + 1200;
        std::fprintf(stderr, "[handoff-check] %s\n", reason);
    }

    void reportDenied(const char* fallback) {
        restriction(access.foreground() == ForegroundAccess::higher ? "elevated-input" : fallback);
    }

    bool inputDesktop() const { return !display.blocked() && onInputDesktop(); }

    void requestDisplay(ULONGLONG now) {
        if (!display.request(now)) return;
        // Do not hold an assertion, synthesize a click or prevent future sleep.
        if (SetThreadExecutionState(ES_DISPLAY_REQUIRED)) {
            display.observeUntil = now + 3000;
            std::fprintf(stderr, "[display-check] requested\n");
        } else std::fprintf(stderr, "[display-check] failed\n");
    }
    void cancelWake() {
        if (wakingOffer.empty()) return;
        wakingOffer.clear();
        send(display.locked ? "return locked" : "return");
    }

    // Windows can acknowledge a clipped move. Check the actual pixel before
    // telling the other end that it may relinquish its pointer.
    bool placePointer(POINT point) {
        POINT actual{};
        placingPointer = true;
        const bool ok = SetCursorPos(point.x, point.y) && GetCursorPos(&actual)
            && screen_edge::placedPointer({point.x,point.y}, {actual.x,actual.y});
        placingPointer = false;
        return ok;
    }

    // The ordinary low-level hook remains the primary route. When an elevated
    // app has focus, ask Windows to deliver the existing shortcut directly if
    // it is available. The registration is local to this window and session.
    void enableSwitchHotkey(bool enable) {
        if (!enable) shortcutFallback = 0;
        if (enable == hotkeyRegistered) return;
        if (enable) {
            hotkeyRegistered = RegisterHotKey(window, switchHotkey,
                MOD_CONTROL | MOD_ALT | MOD_SHIFT | MOD_NOREPEAT, VK_F7) != FALSE;
        } else {
            UnregisterHotKey(window, switchHotkey);
            hotkeyRegistered = false;
        }
    }

    void switchHotkeyMessage() {
        const auto now = GetTickCount64();
        if (!hotkeyRegistered || pending || receivingEdge || !online || localLocked ||
            layoutBlocked || localPaused || peerPaused || downIn(mousePressed) || queuedSwitchUntil ||
            shortcutFallback || now - lastSwitchKey < 500 || !inputDesktop()) return;
        switchFront = GetForegroundWindow();
        if (!switchFront) return;
        fallbackReturning = sending;
        shortcutFallback = now + 250;
    }

    void checkDesktop(ULONGLONG now) {
        if (now < checkDesktopAt) return;
        checkDesktopAt = now + 200;
        const bool active = online && !localPaused && !peerPaused && !display.blocked();
        if (!active && !abandonedInput()) { enableSwitchHotkey(false); return; }
        const auto level = access.foreground();
        const bool desktop = inputDesktop();
        enableSwitchHotkey(active && desktop && level == ForegroundAccess::higher && !layoutBlocked);
        if (!desktop) {
            if (pending || sending || receivingEdge || dragReturned) {
                returnLocal("Input desktop changed", false);
                restriction("input-unavailable");
            }
            return;
        }
        if (level != ForegroundAccess::ordinary) return;
        if (awaitingDesktop && !abandonedInput() && !localHeld()) {
            awaitingDesktop = false;
            restrictionReported = false;
            std::fprintf(stderr, "[handoff-check] input-resumed\n");
        }
        if (abandonedInput() && now >= nextRelease) {
            nextRelease = now + 500;
            releaseInjected();
        }
        if (restrictionReported && restrictedPid != access.lastPid && !localHeld() &&
            !abandonedInput() && now >= nextAccessNotice) {
            restrictionReported = false;
            std::fprintf(stderr, "[handoff-check] input-resumed\n");
        }
    }

    static void reportRepairs(screen_edge::LocalRepairs changes) {
        changes.report([](const char* reason) { std::fprintf(stderr, "[handoff-check] %s\n", reason); });
    }

    void reconcile(ULONGLONG now) {
        if (pending || sending || receivingEdge || dragReturned) return;
        if (!localHeld() && !reportedHeld && recovery.empty()) return;
        if (now < nextCheck) return;
        nextCheck = now + 125;
        const bool available = screen_edge::reliableInputState(inputDesktop(), access.foreground());
        screen_edge::LocalRepairs changed;
        auto check = [&](int key, bool& held) {
            if (!held) return;
            const auto vk = vkFor(key);
            if (keyChecks[key].confirm(held, available && vk && (GetAsyncKeyState(vk) & 0x8000),
                                       available && vk && !injected[key], now)) {
                held = false;
                changed.keyboard = true;
            }
        };
        for (int i = 4; i < 232; ++i) check(i, pressed[i]);
        for (int i = 0; i < 12; ++i) check(i < 3 ? i+63 : i+27, shortcutKeys[i]);
        if (historyHeld) {
            bool held = true;
            check(historyHeld, held);
            if (!held) historyHeld = 0;
        }
        constexpr int buttons[] = {VK_LBUTTON, VK_RBUTTON, VK_MBUTTON};
        for (int i = 0; i < 3; ++i) {
            if (mousePressed[i] && buttonChecks[i].confirm(true, available && (GetAsyncKeyState(buttons[i]) & 0x8000),
                    available && !mouseInjected[i], now)) {
                mousePressed[i] = false;
                changed.mouse = true;
            }
        }
        if (changed.keyboard || changed.mouse) {
            queuedSwitchUntil = shortcutFallback = recheckPush = 0;
            pendingJump = 0; pendingSlot = -1;
            reportRepairs(changed);
        }
        if (reportedHeld && !localHeld()) {
            reportedHeld = false;
            std::fprintf(stderr, "[input-state] clear\n");
        }
        if (!recovery.empty() && now >= recoveryAt) {
            send("input-result " + recovery + (!available ? " unavailable" : localHeld() ? " held" : " clear"));
            reportedHeld = localHeld();
            recovery.clear();
        }
    }
    HWND window = nullptr;

    explicit Bridge(Edge edge) : edge(edge) {}

    std::optional<Bounds> screenAt(screen_edge::Point point) const {
        for (const auto& screen : screens) {
            const Bounds bounds{screen.left, screen.top, screen.right, screen.bottom};
            if (bounds.contains(point)) return bounds;
        }
        return {};
    }

    // Shared by hook movement and accepted peer movement. Always advance the
    // baseline while dragging or disabled so releasing cannot replay a crossing.
    void trackScreen(std::optional<Bounds> screen, bool landed = true) {
        if (!locatorScreen.moved(screen)) return;
        locator.show(LocatorSource::local,
            dragReceiving || dragReturned || downIn(mousePressed) || downIn(mouseInjected), landed);
    }

    long across(screen_edge::Point point) const { return screen_edge::horizontal(edge) ? point.y : point.x; }

    // An elevated foreground can stop both input callbacks. The existing
    // timer can still see the system pointer arrive and stay at a shared
    // seam. Never hand off, clear keys or inject input from this observation.
    void checkElevatedEdge(ULONGLONG now) {
        if (access.level != ForegroundAccess::higher || !online || display.blocked() || pending || sending ||
            receivingEdge || parkingCursor || keyboardOffer || localPaused || peerPaused || localLocked ||
            layoutBlocked || policy.mode != 0 || now < cooldown || now < takeoverUntil || dragReturned ||
            !dragOut.empty() || historyHeld || pendingJump || shortcutFallback || queuedSwitchUntil) {
            edgeHints = {};
            return;
        }
        POINT cursor{};
        if (!GetCursorPos(&cursor)) { edgeHints = {}; return; }
        const screen_edge::Point point{cursor.x,cursor.y};
        const auto bounds = screenAt(point);
        if (!bounds || access.foreground() != ForegroundAccess::higher) { edgeHints = {}; return; }
        unsigned index = 0;
        bool reached = false, alreadyReported = false;
        for (auto side : {Edge::Left, Edge::Right, Edge::Up, Edge::Down}) {
            auto& probe = edgeHints[index++];
            const bool shared = groupMode ? groupSides.find(screen_edge::name(side)) != std::string::npos
                : side == edge && (!seams || !seams->empty());
            const bool atEdge = screen_edge::touches(side,point,*bounds);
            const bool valid = shared && (!atEdge ||
                ((groupMode || !seams || seamAt(point,*bounds,1)) &&
                !screenAt(screen_edge::beyondDisplay(side,point,*bounds))));
            // A corner can belong to two peers. Advance both probes before
            // reporting, even if they reach the threshold on different ticks.
            if (probe.observe(access.lastPid,side,*bounds,point,valid,now)) reached = true;
            else if (probe.arrived && !probe.armed) alreadyReported = true;
        }
        if (alreadyReported) {
            // Continuing raw motion must not overwrite the bubble receipt
            // with a generic held-key or idle-hook diagnostic.
            if (restrictionReported && restrictedPid == access.lastPid)
                blockedAt = std::max(blockedAt, now + 100);
            return;
        }
        if (!reached || now < nextAccessNotice || !inputDesktop() || foreground.blocks(*bounds,policy.pauseFullscreen)) return;
        const char* cause = downIn(pressed) ? "edge-key-held" : downIn(mousePressed) ? "edge-button-held"
            : (!traceHookAt || now - traceHookAt >= 400) ? "edge-hook-idle" : "input-unavailable";
        if (downIn(pressed) || downIn(mousePressed)) reportedHeld = true;
        restrictionReported = true;
        restrictedPid = access.lastPid;
        blockedAt = now + 1200;
        std::fprintf(stderr,"[handoff-check] %s elevated\n",cause);
    }

    bool fileDragHeld() const {
        return !dragOut.empty() && mousePressed[0] && !mousePressed[1] && !mousePressed[2];
    }

    // Screen pinning is distinct from locking the Windows desktop. Preserve
    // the first failing condition when more than one gate is closed.
    const char* handoffBlock() const {
        if (sending) return "control-sending";
        if (pending) return "handoff-pending";
        if (localPaused) return "local-paused";
        if (peerPaused) return "peer-paused";
        if (localLocked) return "control-locked";
        return nullptr;
    }

    void traceEdgeProbe(ULONGLONG now) {
        if ((!traceEdge && !managedControl) || !online || sending || receivingEdge || now < traceProbeAt) return;
        traceProbeAt = now + 180;
        POINT cursor{};
        if (!GetCursorPos(&cursor)) return;
        const screen_edge::Point point{cursor.x, cursor.y};
        const auto bounds = screenAt(point);
        if (!bounds || !screen_edge::touches(edge, point, *bounds, 16)) return;
        const bool touches = screen_edge::touches(edge, point, *bounds);
        const auto* reason = layoutBlocked ? "layout" : localPaused || peerPaused ? "paused" : localLocked ? "locked"
            : keyboardOffer ? "keyboard-offer" : pending ? "pending" : !touches ? "not-at-last-pixel"
            : seams && !seamAt(point, *bounds, 1) ? "outside-shared-span" : downIn(pressed) ? "key-down"
            : downIn(mousePressed) && !fileDragHeld() ? "button-down" : now < cooldown ? "cooldown"
            : fileDragHeld() ? "drag-eligible" : "eligible";
        const auto hookAge = traceHookAt ? now - traceHookAt : 99999;
        const auto rawAge = lastRelativeMouse ? now - lastRelativeMouse : 99999;
        if (managedControl && touches && !pending && now >= cooldown && now >= blockedAt
                && (hookAge < 200 || rawAge < 200)) {
            const char* blocked = handoffBlock();
            const char* code = layoutBlocked ? "layout-mismatch"
                : blocked ? blocked : keyboardOffer ? "handoff-pending"
                : seams && !seamAt(point, *bounds, 1) ? "no-seam"
                : downIn(pressed) && policy.mode < 3 ? "edge-key-held"
                : downIn(mousePressed) && !fileDragHeld() ? "edge-button-held"
                : policy.mode != 0 ? "edge-policy"
                : hookAge >= 500 && rawAge < 200 ? "edge-hook-idle" : nullptr;
            if (code) {
                if (downIn(pressed) || downIn(mousePressed)) reportedHeld = true;
                std::fprintf(stderr, "[handoff-check] %s\n", code);
                blockedAt = now + 1200;
            }
        }
        if (!traceEdge) return;
        std::fprintf(stderr, "[edge-trace] t=%llu edge=%s hookAge=%llu rawAge=%llu\n", now, reason, hookAge, rawAge);
    }

    const Seam* seamAt(screen_edge::Point point, const Bounds& current, long tolerance) const {
        if (!seams) return nullptr;
        for (const auto& seam : *seams) {
            const auto& rect = seam.bounds;
            if (rect.left == current.left && rect.right == current.right && rect.top == current.top && rect.bottom == current.bottom
                && across(point) >= seam.start && across(point) < seam.end
                && screen_edge::touches(edge, point, rect, tolerance)) return &seam;
        }
        return nullptr;
    }

    int seamFraction(long coordinate) const {
        const auto size = std::max(1L, seamEnd - seamStart);
        return static_cast<int>(((coordinate - seamStart) * 10000LL + size / 2) / size);
    }

    std::optional<screen_edge::Point> entrance(int fraction, long inset) const {
        const auto primary = primaryBounds();
        if (!seams) return screen_edge::landing(edge, fraction, primary, primaryWorkArea(primary), inset);
        const auto coordinate = seamStart + static_cast<long>(((seamEnd - seamStart) * static_cast<long long>(fraction) + 5000) / 10000);
        for (const auto& seam : *seams) {
            if (coordinate < seam.start || coordinate > seam.end) continue;
            const auto position = std::min(coordinate, seam.end - 1);
            const screen_edge::Point projection = screen_edge::horizontal(edge)
                ? screen_edge::Point{seam.bounds.left, position} : screen_edge::Point{position, seam.bounds.top};
            return screen_edge::landing(edge, screen_edge::fraction(edge, projection, seam.bounds),
                seam.bounds, primaryWorkArea(seam.bounds), inset);
        }
        return {};
    }

    bool input(INPUT& event) {
        if (!inputDesktop() || SendInput(1, &event, sizeof(event)) != 1) {
            injectionFailed = true;
            return false;
        }
        return true;
    }

    void petInput(const std::string& event) {
        if (online && !sending && reportsActivity) send("pet-input " + event, true);
    }

    void reportTyping(int key, const std::array<bool, 232>& keys) {
        const bool character = (key >= 4 && key <= 39) || (key >= 44 && key <= 56)
            || (key >= 84 && key <= 99 && key != 88);
        const bool shortcut = keys[224] || keys[228] || keys[227] || keys[231];
        if (!reportsActivity || !online || !character || shortcut) return;
        const auto now = GetTickCount64();
        if (lastTyping && now - lastTyping < 350) return;
        lastTyping = now;
        send("activity typing", true);
    }

    void postKey(int key, bool down, bool cleanup = false) {
        if (key <= 0 || key >= static_cast<int>(injected.size())) return;
        const auto vk = vkFor(key);
        if (!vk) return;
        INPUT event{};
        event.type = INPUT_KEYBOARD;
        event.ki.wVk = vk;
        event.ki.dwExtraInfo = marker;
        if (!down) event.ki.dwFlags |= KEYEVENTF_KEYUP;
        if ((key >= 74 && key <= 82) || key == 84 || key == 88
            || key == 228 || key == 230 || key == 227 || key == 231) {
            event.ki.dwFlags |= KEYEVENTF_EXTENDEDKEY;
        }
        if (down && injectionFailed && !cleanup) return;
        if (!screen_edge::recordInjection(injected[key], down, input(event))) return;
        if (down) reportTyping(key, injected);
    }

    void postButton(int button, bool down, ULONG_PTR tag = marker) {
        if (button < 0 || button > 2) return;
        if (down) locator.hide();
        constexpr DWORD downs[] = {MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_MIDDLEDOWN};
        constexpr DWORD ups[] = {MOUSEEVENTF_LEFTUP, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_MIDDLEUP};
        INPUT event{};
        event.type = INPUT_MOUSE;
        event.mi.dwExtraInfo = tag;
        event.mi.dwFlags = down ? downs[button] : ups[button];
        if (down && injectionFailed) return;
        screen_edge::recordInjection(mouseInjected[button], down, input(event));
    }

    // A swallowed main key must not leave a standalone Win or Alt tap.
    void maskMenu(int mods) {
        if (!(mods & 12)) return;
        INPUT neutral{};
        neutral.type = INPUT_KEYBOARD;
        neutral.ki.dwExtraInfo = marker;
        neutral.ki.wVk = 0xE8; // Unassigned
        input(neutral);
        neutral.ki.dwFlags = KEYEVENTF_KEYUP;
        input(neutral);
    }

    void releaseInjected() {
        for (int key = 0; key < static_cast<int>(injected.size()); ++key) if (injected[key]) {
            if (pressed[key]) injected[key] = false;
            else postKey(key, false);
        }
        for (int i = 0; i < 3; ++i) if (mouseInjected[i]) {
            if (mousePressed[i]) mouseInjected[i] = false;
            else {
                // A delayed left-up alone could drop a file in the next
                // foreground window. Retain the cancellation obligation.
                if (i == 0 && cancelBeforeRelease) {
                    if (localHeld() || !cancelSystemDrag()) continue;
                    cancelBeforeRelease = false;
                }
                postButton(i, false);
            }
        }
        if (!mouseInjected[0]) cancelBeforeRelease = false;
    }

    void releaseReceiver() {
        locator.hide();
        petActivity = {};
        touchpad.stop();
        remoteHistoryHeld = 0;
        if (edits.restoredLeft || edits.restoredRight) maskMenu(8);
        edits = {};
        if ((dragReceiving || dragReturned) && mouseInjected[0]) cancelBeforeRelease = true;
        releaseInjected();
        receivingEdge.reset();
        dragReceiving = false;
        receivingDragId.clear();
        dragReturned = false;
        remoteLocked = false;
    }

    bool cancelSystemDrag() {
        if (pressed[41]) return false;
        if (!injected[41]) postKey(41, true, true);
        if (!injected[41]) return false;
        postKey(41, false);
        return !injected[41];
    }

    bool returnFileDrag() {
        if (!receivingEdge || *receivingEdge != edge || dragOut.empty() || !dragReturnReady || dragReceiving
            || !mouseInjected[0] || mouseInjected[1] || mouseInjected[2] || downIn(injected)
            || downIn(pressed) || downIn(mousePressed) || layoutBlocked || localPaused || peerPaused
            || remoteLocked || localLocked) return false;
        const screen_edge::Point point{receivedPoint.x, receivedPoint.y};
        const auto display = screenAt(point);
        if (!display) return false;
        const auto boundary = screen_edge::returnDragBoundary(edge, point, *display, primaryWorkArea(*display));
        if (!boundary || (seams && !seamAt(*boundary, *display, 0))) return false;
        if (screenAt(screen_edge::beyondDisplay(edge, *boundary, *display))) return false;
        const int fraction = seams ? seamFraction(across(point)) : screen_edge::fraction(edge, point, *display);
        // Cancel Explorer before releasing its synthetic button. The physical mouse remains held on Mac.
        if (!cancelSystemDrag()) {
            cancelBeforeRelease = true;
            return true;
        }
        send("return-drag " + std::to_string(std::clamp(fraction, 0, 10000)) + " " + dragOut);
        releaseReceiver();
        return true;
    }

    bool returningPointer() const {
        return cursor_locator::returning(sending, pending, !offeredDrag.empty(), downIn(mousePressed),
            !online || layoutBlocked || localPaused || peerPaused || localLocked);
    }

    bool restoreSource(bool reposition = true) {
        locator.hide();
        petActivity = {};
        const bool wasSending = sending;
        if (wasSending) localLocked = false;
        pending = false;
        sending = false;
        useRelativeMouse = false;
        handoffMotion = {};
        handoffRetreat = {};
        relativeFallbackAt = 0;
        offeredDrag.clear();
        keyboardOffer = false;
        edgeTrigger = 0;
        queuedSwitchUntil = shortcutFallback = recheckPush = 0;
        retryEdgeAfterCooldown = false;
        cooldown = GetTickCount64() + 350;
        locatorScreen.reset();
        if (wasSending && reposition) {
            const auto bounds = screenAt({handoffPoint.x, handoffPoint.y}).value_or(primaryBounds());
            const auto position = screen_edge::landing(edge, screen_edge::fraction(edge, {handoffPoint.x, handoffPoint.y}, bounds),
                bounds, primaryWorkArea(bounds), 24);
            parkingCursor = true;
            const bool landed = SetCursorPos(position.x, position.y) != FALSE;
            parkingCursor = false;
            if (landed) locatorScreen.reset(bounds);
            return landed;
        }
        return false;
    }

    bool returnLocal(const char* reason, bool reposition = true) {
        // Desktop changes have a dedicated input-unavailable diagnostic.
        if (pending && std::string_view(reason) != "Input desktop changed") {
            const auto cause = std::string_view(reason);
            const char* code = cause == "Handoff cancelled at edge" ? "source-retreat"
                : cause == "Peer did not confirm the handoff" ? "source-timeout"
                : cause == "Handoff cancelled: unexpected button state" ? "source-input-held" : "source-cancel";
            std::fprintf(stderr, "[handoff-check] %s\n", code);
        }
        if (traceEdge && (pending || sending)) {
            std::fprintf(stderr, "[edge-trace] t=%llu exit=%s kind=%s phase=%s\n", GetTickCount64(), reason,
                offeredDrag.empty() ? "pointer" : "file", pending ? "pending" : "sending");
        }
        if (localLocked && !pending && !sending && !receivingEdge) {
            localLocked = false;
            if (online) send("screen-lock 0");
        }
        if (pending || sending) send("leave");
        if (receivingEdge) send("return");
        const bool landed = restoreSource(reposition);
        releaseReceiver();
        report(reason);
        return landed;
    }

    void reclaimMovedPointer() {
        if (!sending || parkingCursor) return;
        POINT actual{};
        if (GetCursorPos(&actual) && screen_edge::cursorLeftAnchor({sendingAnchor.x, sendingAnchor.y}, {actual.x, actual.y})) {
            returnLocal("Windows cursor moved locally during remote control", false);
            reportDenied("source-reclaimed");
        }
    }

    bool observeRetreat(screen_edge::Point point, ULONGLONG now) {
        const auto origin = screenAt({handoffPoint.x, handoffPoint.y}).value_or(primaryBounds());
        const bool stillAtEdge = offeredDrag.empty() ? screen_edge::retainsPointerHandoff(edge, point, origin)
            : screen_edge::retainsFileHandoff(edge, point, origin, primaryWorkArea(origin))
                && (!seams || seamAt(point, origin, 16));
        handoffRetreat.observe(stillAtEdge, now);
        return handoffRetreat.confirmed(now);
    }

    bool confirmedRetreat(ULONGLONG now) {
        if (!handoffRetreat.confirmed(now)) return false;
        POINT actual{};
        return !GetCursorPos(&actual) || observeRetreat({actual.x, actual.y}, now);
    }

    bool hasRecentRawMouse(ULONGLONG now) const {
        return lastRelativeMouse && now - lastRelativeMouse < 100;
    }

    void considerHandoff(POINT point, bool physicalMouse = false) {
        retryEdgeAfterCooldown = false;
        if (!online || layoutBlocked || localPaused || peerPaused || localLocked || keyboardOffer || receivingEdge || sending) return;
        const screen_edge::Point location{point.x, point.y};
        if (pending) {
            // Hook coordinates can keep moving outside the desktop while the
            // real pointer remains clamped at the seam. Recheck like the timer.
            const auto now = GetTickCount64();
            if (observeRetreat(location, now) && confirmedRetreat(now)) returnLocal("Handoff cancelled at edge");
            return;
        }
        const bool drag = fileDragHeld();
        const auto bounds = screenAt(location).value_or(primaryBounds());
        const auto activation = drag ? primaryWorkArea(bounds) : bounds;
        if (needsRetreat) {
            if (point.x > bounds.left + 1 && point.x < bounds.right - 2 &&
                point.y > bounds.top + 1 && point.y < bounds.bottom - 2) needsRetreat = false;
            return;
        }
        if (GetTickCount64() < takeoverUntil) return;
        // A group side can also have internal seams. Match groupCrossing's
        // local-screen precedence before starting a handoff (which hides Mo).
        const auto internal = [&](Edge side) {
            return screens.size() > 1 && screenAt(screen_edge::beyondDisplay(side, location, bounds)).has_value();
        };
        if (groupMode && !drag) {
            bool found=false;
            for (auto side : {Edge::Left,Edge::Right,Edge::Up,Edge::Down}) {
                if (groupSides.find(screen_edge::name(side))!=std::string::npos &&
                    screen_edge::touches(side,location,activation,0) && !internal(side)) {
                    edge=side; found=true; break;
                }
            }
            if (!found) { edgeArmed=true; return; }
        }
        const bool atEdge = bounds.contains(location) && screen_edge::touches(edge, location, activation, drag ? 10 : 0)
            && (groupMode || !seams || seamAt(location, bounds, drag ? 12 : 1))
            && ((groupMode && !drag) || !internal(edge));
        if (!atEdge) edgeArmed = true;
        if (!atEdge || !screen_edge::spans(edge, location, bounds) || historyHeld || downIn(shortcutKeys)
            || (downIn(mousePressed) && !drag)) return;
        if (GetTickCount64() < cooldown) { retryEdgeAfterCooldown = true; return; }
        const int trigger = policy.trigger(pressed, drag, [](int key) {
            return (GetAsyncKeyState(vkFor(key)) & 0x8000) != 0;
        });
        if (trigger < 0) return;
        if (foreground.blocks(bounds, policy.pauseFullscreen)) {
            edgePushTime = 0;
            if (managedControl && GetTickCount64() >= blockedAt) {
                blockedAt = GetTickCount64() + 1200;
                std::fprintf(stderr, "[handoff-check] edge-policy\n");
            }
            return;
        }
        if (!drag && policy.mode == 1) {
            if (!std::exchange(edgeArmed,false)) return;
            const auto now = GetTickCount64();
            if (!edgePushTime || now - edgePushTime > 500) { edgePushTime = now; return; }
            edgePushTime = 0;
        }
        beginHandoff(point, drag, false, physicalMouse, trigger);
    }

    void checkHandoffTimer() {
        const auto now = GetTickCount64();
        if (display.observeUntil && now >= display.observeUntil) {
            display.observeUntil = 0;
            std::fprintf(stderr, "[display-check] unconfirmed\n");
        }
        if (!wakingOffer.empty()) {
            if (now >= wakeDeadline) {
                wakingOffer.clear();
                std::fprintf(stderr, "[handoff-check] display-dark\n");
                send("return dark");
            } else if (display.screen == screen_edge::DisplayGate::Screen::On) {
                // Run every guard again, including button state and drag identity.
                receive(std::exchange(wakingOffer, std::string{}));
            }
        }
        checkDesktop(now);
        reconcile(now);
        reclaimMovedPointer();
        checkElevatedEdge(now);
        traceEdgeProbe(now);
        if (shortcutFallback && now >= shortcutFallback) {
            const auto due = std::exchange(shortcutFallback, 0);
            if (now - due < 1000 && hotkeyRegistered && online && !pending && sending == fallbackReturning &&
                !receivingEdge && !localPaused && !peerPaused && !layoutBlocked && !localLocked &&
                switchFront == GetForegroundWindow() && access.foreground() == ForegroundAccess::higher && inputDesktop()) {
                if (localHeld()) reportDenied("input-unavailable");
                else {
                    queuedSwitchUntil = now + 100;
                    completeKeyboardSwitch();
                }
            }
        }
        // Raw input may precede the system cursor reaching the seam. Sample
        // once after the last outward packet, never on a stationary edge.
        if (recheckPush) {
            const auto at = std::exchange(recheckPush, 0);
            POINT point{};
            if (now - at < 100 && at == lastRelativeMouse && !sending && !receivingEdge && !pending &&
                !keyboardOffer && policy.mode == 0 && !localHeld() && GetCursorPos(&point))
                considerHandoff(point, true);
        }
        if (pending && now >= pendingUntil) returnLocal("Peer did not confirm the handoff");
        if (pending && confirmedRetreat(now)) returnLocal("Handoff cancelled at edge");
        if (sending && relativeFallbackAt && now >= relativeFallbackAt) {
            // Some desktop sessions stop delivering raw packets when the hook consumes movement.
            useRelativeMouse = false;
            relativeFallbackAt = 0;
            sendMove(fallbackMotion.x, fallbackMotion.y, "hook-fallback");
        }
        if (retryEdgeAfterCooldown && now >= cooldown) {
            retryEdgeAfterCooldown = false;
            POINT point{};
            if (GetCursorPos(&point)) considerHandoff(point, hasRecentRawMouse(now));
        }
    }

    void beginHandoff(POINT point, bool drag, bool keyboard, bool physicalMouse = false, int trigger = 0) {
        shortcutFallback = recheckPush = 0;
        if (!inputDesktop() || abandonedInput()) { restriction("input-unavailable"); return; }
        int fraction;
        if (seams && !groupMode) {
            if (seams->empty()) return;
            const auto& first = seams->front();
            fraction = seamFraction(keyboard ? (first.start + first.end) / 2 : across({point.x, point.y}));
        } else fraction = screen_edge::fraction(edge, {point.x, point.y}, screenAt({point.x,point.y}).value_or(primaryBounds()));
        pending = true;
        locator.hide();
        edgeTrigger = trigger;
        const auto now = GetTickCount64();
        pendingUntil = now + 550;
        useRelativeMouse = !keyboard && physicalMouse && hasRecentRawMouse(now);
        handoffMotion = useRelativeMouse && now - lastRelativeMouse < 32
            ? screen_edge::initialCrossingMotion(edge, lastRelativeMotion) : screen_edge::Point{};
        handoffRetreat = {};
        handoffPoint = point;
        offeredDrag = drag ? dragOut : std::string{};
        keyboardOffer = keyboard;
        if (groupMode && !keyboard) send("group-point " + std::to_string(point.x) + " " + std::to_string(point.y));
        send(std::string("offer ") + std::string(screen_edge::name(edge)) + " " + std::to_string(fraction)
            + (drag ? " " + offeredDrag : std::string{}));
        if (traceEdge) std::fprintf(stderr, "[edge-trace] t=%llu offer mode=%s kind=%s\n", now,
            useRelativeMouse ? "raw" : "hook", drag ? "file" : "pointer");
    }

    void sendMove(long dx, long dy, const char* path) {
        if (!dx && !dy) return;
        if (send("move " + std::to_string(std::clamp(dx, -9999L, 9999L)) + " "
            + std::to_string(std::clamp(dy, -9999L, 9999L)), false, localLocked ? nullptr : path) && traceEdge && !traceSentMove) {
            traceSentMove = true;
            const auto now = GetTickCount64();
            std::fprintf(stderr, "[edge-trace] t=%llu first-sent=%s since-ack=%llu\n", now, path, now - traceAckAt);
        }
    }

    void relativeMouse(const RAWINPUT& input) {
        if (input.header.dwType != RIM_TYPEMOUSE) return;
        // A click on a window caption can end without any mouse movement.
        // Process button-only packets before filtering the motion stream.
        const auto flags = input.data.mouse.usButtonFlags;
        if (flags && downIn(mousePressed) && !pending && !sending && !receivingEdge && !dragReturned) {
            constexpr int down[] = {RI_MOUSE_LEFT_BUTTON_DOWN, RI_MOUSE_RIGHT_BUTTON_DOWN, RI_MOUSE_MIDDLE_BUTTON_DOWN};
            constexpr int up[] = {RI_MOUSE_LEFT_BUTTON_UP, RI_MOUSE_RIGHT_BUTTON_UP, RI_MOUSE_MIDDLE_BUTTON_UP};
            constexpr int vk[] = {VK_LBUTTON, VK_RBUTTON, VK_MBUTTON};
            const auto device = reinterpret_cast<std::uintptr_t>(input.header.hDevice);
            for (int i = 0; i < 3; ++i) {
                if ((flags & down[i]) && mousePressed[i]) buttonCycles[i].begin(device);
                if (!(flags & up[i]) || !mousePressed[i]) continue;
                const bool paired = buttonCycles[i].end(device);
                const bool safe = inputDesktop() && (paired || access.foreground() == ForegroundAccess::ordinary);
                if (screen_edge::repairLocalButton(mousePressed[i], true,
                        (GetAsyncKeyState(vk[i]) & 0x8000) != 0, safe && !mouseInjected[i])) {
                    buttonChecks[i] = {};
                    queuedSwitchUntil = shortcutFallback = recheckPush = 0;
                    petInput("button " + std::to_string(i) + " 0");
                    reportRepairs({.mouse = true});
                }
            }
        }
        if (input.data.mouse.usFlags & MOUSE_MOVE_ABSOLUTE) return;
        const auto dx = input.data.mouse.lLastX, dy = input.data.mouse.lLastY;
        if (!dx && !dy) return;
        recheckPush = 0;
        lastRelativeMouse = GetTickCount64();
        lastRelativeMotion = {dx, dy};
        // A physical mouse keeps sending relative packets even when Windows clamps its
        // desktop cursor. Use the actual cursor for the seam check on an outward push.
        if (!pending && !sending && !parkingCursor && online && !layoutBlocked && !receivingEdge
            && (!downIn(mousePressed) || fileDragHeld()) && screen_edge::pushesAcrossEdge(edge, lastRelativeMotion)) {
            POINT cursor{};
            if (GetCursorPos(&cursor)) {
                considerHandoff(cursor, true);
                if (!pending && !sending && policy.mode == 0 && !localHeld() &&
                    lastRelativeMouse - traceHookAt >= 100 && !needsRetreat && lastRelativeMouse >= takeoverUntil &&
                    lastRelativeMouse >= cooldown && !localPaused && !peerPaused && !localLocked)
                    recheckPush = lastRelativeMouse;
            }
            return;
        }
        if (!useRelativeMouse) return;
        if (pending) handoffMotion = screen_edge::carryAcrossEdge(edge, handoffMotion, {dx, dy});
        else if (sending) {
            if (traceEdge && !traceRawMoved) {
                traceRawMoved = true;
                std::fprintf(stderr, "[edge-trace] t=%llu first-raw-motion since-ack=%llu\n", lastRelativeMouse,
                    lastRelativeMouse - traceAckAt);
            }
            relativeFallbackAt = 0;
            sendMove(dx, dy, "raw");
        }
    }

    bool handleShortcut(int key, bool down) {
        const bool slot = groupMode && key >= 30 && key <= 38;
        if (!slot && (key < 63 || key > 65)) return false;
        auto& active = shortcutKeys[slot ? key - 27 : key - 63];
        if (!down) return std::exchange(active, false);
        if (active) return true;
        const bool modifiers = (pressed[224] || pressed[228]) && (pressed[225] || pressed[229])
            && (pressed[226] || pressed[230]) && !pressed[227] && !pressed[231];
        if (!modifiers) return false;
        if (slot) {
            active = true;
            pendingSlot = key == 38 ? 0 : key - 29;
            return true;
        }
        if (key == 63) {
            active = true;
            queuedSwitchUntil = 0;
            send("control-toggle-pause");
            return true;
        }
        if (!online || layoutBlocked || pending || localPaused || peerPaused || receivingEdge) return false;
        active = true;
        if (key == 65) {
            queuedSwitchUntil = 0;
            localLocked = !localLocked;
            if (localLocked) locator.hide();
            send(localLocked ? "screen-lock 1" : "screen-lock 0");
        } else if (!localLocked && !downIn(mousePressed)) {
            lastSwitchKey = GetTickCount64();
            shortcutFallback = 0;
            queuedSwitchUntil = GetTickCount64() + 1500;
        }
        return true;
    }

    void completeKeyboardSwitch() {
        if (pendingJump && !historyHeld && !downIn(pressed) && !downIn(shortcutKeys)) {
            const auto handle = std::exchange(pendingJump, 0u);
            if (online && !pending && !localLocked && !localPaused && !peerPaused &&
                GetTickCount64() < jumpUntil && !downIn(mousePressed)) send("group-jump k" + std::to_string(handle));
            return;
        }
        if (pendingSlot >= 0 && !downIn(pressed) && !downIn(shortcutKeys)) {
            auto slot = std::exchange(pendingSlot,-1);
            if (online && !pending && !localLocked && !downIn(mousePressed)) send("group-jump " + std::to_string(slot));
        }
        if (!queuedSwitchUntil) return;
        if (GetTickCount64() >= queuedSwitchUntil) { queuedSwitchUntil = 0; return; }
        if (downIn(pressed) || downIn(shortcutKeys)) return;
        queuedSwitchUntil = 0;
        if (!online || layoutBlocked || pending || localPaused || peerPaused || localLocked || receivingEdge || downIn(mousePressed)) return;
        if (sending) {
            const bool locate = returningPointer();
            const bool landed = returnLocal("Returned using the screen shortcut");
            if (locate) locator.show(LocatorSource::home, false, landed);
        } else {
            POINT point{};
            if (GetCursorPos(&point)) beginHandoff(point, false, true);
            else restriction("pointer-placement");
        }
    }

    void receive(const std::string& line) {
        injectionFailed = false;
        handleMessage(line);
        // Finalize outside postKey/postButton: cleanup itself sends releases.
        // Never retry the failed action in a different foreground application.
        if (injectionFailed) {
            if (receivingEdge || dragReturned) returnLocal("Windows input was refused", false);
            reportDenied("input-denied");
            injectionFailed = false;
        }
    }

    void handleMessage(const std::string& line) {
        std::istringstream stream(line);
        std::string command;
        stream >> command;
        if (command == "leave" || command == "reset-control" || command == "offline" ||
            command == "recover-control") wakingOffer.clear();
        if (command == "offline") display.observeUntil = 0;
        if (command == "layout-block" || command == "layout-edge" || command == "layout-spans" ||
            command == "drag-disarm" || line == "local-paused 1" || line == "peer-paused 1") cancelWake();
        if (command == "cursor-locator") {
            if (const auto skin = cursor_locator::parseSkin(line)) locator.configure(*skin);
            return;
        }
        if (command == "group-sides") { stream >> groupSides; return; }
        if (command == "group-mode") { stream >> groupMode; return; }
        if (command == "edge-policy") {
            auto next = policy;
            if (!(stream >> next.mode) || next.mode < 0 || next.mode > 5) return;
            std::string encoded, extra;
            stream >> std::ws;
            if (!stream.eof()) {
                if (!(stream >> next.convert >> next.pauseFullscreen >> encoded) || stream >> extra) return;
                const auto names = screen_edge::HandoffPolicy::decodeApps(encoded);
                if (!names || !foreground.configure(*names)) return;
                next.explicitConversion = true;
                next.excluded = *names;
            }
            if (next.mode != policy.mode || next.convert != policy.convert ||
                next.explicitConversion != policy.explicitConversion ||
                next.pauseFullscreen != policy.pauseFullscreen || next.excluded != policy.excluded) {
                policy = std::move(next);
                edgePushTime = 0;
                if (pending && !keyboardOffer) returnLocal("Handoff policy changed");
            }
            return;
        }
        if (command == "jump-keys") {
            pendingJump = 0;
            jumpKeys = {};
            int count;
            if (!(stream >> count) || count < 0 || count > 8) return;
            for (int i=0; i<count; ++i) stream >> jumpKeys[i].first >> jumpKeys[i].second;
            return;
        }
        if ((command == "group-jump" && groupMode) || (command == "jump-local" && !groupMode && !sending)) {
            queuedSwitchUntil = GetTickCount64() + 600;
            completeKeyboardSwitch();
            return;
        }
        if (command == "history-key") {
            screen_edge::HistoryBinding next;
            bool recording;
            if ((stream >> next.mask >> next.key >> next.winV >> recording >> next.windowsSource)
                && next.mask > 0 && next.mask <= 15 && next.key >= 4 && next.key <= 69) {
                history = next;
                recordingUntil = recording ? GetTickCount64()+15000 : 0;
            }
            return;
        }
        if (command == "layout-block") {
            locator.hide();
            layoutBlocked = true;
            dragIn.clear();
            dragOut.clear();
            queuedSwitchUntil = shortcutFallback = recheckPush = 0;
            return;
        }
        if (command == "layout-spans") {
            std::string side;
            long first, last;
            if (!(stream >> side >> first >> last) || screen_edge::parse(side) != edge) return;
            std::vector<Seam> proposed;
            long x, y, w, h, start, end;
            while (stream >> x >> y >> w >> h >> start >> end)
                proposed.push_back({Bounds{x, y, x + w, y + h}, start, end});
            seamStart = first;
            seamEnd = last;
            seams = std::move(proposed);
            return;
        }
        if (command == "layout-edge") {
            std::string value;
            if (stream >> value) {
                const auto choice = screen_edge::parse(value);
                if (!choice) return;
                edge = *choice;
                seams.reset();
                layoutBlocked = false;
            }
            return;
        }
        if (command == "recover-control") {
            bool keepLock;
            std::string ticket;
            if (!(stream >> keepLock >> ticket) || ticket.size() != 32) return;
            if (!sending && !receivingEdge && fileDragHeld()) cancelSystemDrag();
            restoreSource();
            releaseReceiver();
            localLocked = keepLock;
            dragOut.clear(); dragIn.clear(); dragReturnReady = false;
            pendingJump = 0; pendingSlot = -1; needsRetreat = true; edgePushTime = 0;
            recovery = ticket;
            nextCheck = 0;
            recoveryAt = GetTickCount64() + 125;
            reconcile(GetTickCount64());
            return;
        }
        if (command == "reset-control") {
            localLocked = false;
            restoreSource();
            releaseReceiver();
            return;
        }
        if (command == "local-paused" || command == "peer-paused") {
            int value = 0;
            if (stream >> value) (command == "local-paused" ? localPaused : peerPaused) = value == 1;
            updateInputScheduling();
            if (localPaused || peerPaused) {
                queuedSwitchUntil = recheckPush = 0;
                enableSwitchHotkey(false);
                locator.hide();
            }
            return;
        }
        if (command == "online") {
            online = true;
            updateInputScheduling();
            report("Peer ready");
            return;
        }
        if (command == "offline") {
            enableSwitchHotkey(false);
            restrictionReported = false;
            recheckPush = 0;
            pendingJump = 0;
            online = false;
            updateInputScheduling();
            localLocked = false;
            peerPaused = false;
            restoreSource();
            releaseReceiver();
            dragIn.clear();
            dragOut.clear();
            report("Peer offline");
            return;
        }
        if (!online) {
            if (command == "offer") std::fprintf(stderr, "[handoff-check] peer-offline\n");
            return;
        }
        if (command == "screen-lock") {
            int value = 0;
            if (receivingEdge && stream >> value) remoteLocked = value == 1;
            if (remoteLocked) locator.hide();
            return;
        }
        if (command == "drag-arm") {
            std::string direction, id;
            if (!(stream >> direction >> id)) return;
            if (direction == "incoming") dragIn = id;
            else {
                dragOut = id;
                std::string mode;
                dragReturnReady = (stream >> mode) && mode == "return";
                if (receivingEdge) { returnFileDrag(); return; }
                POINT current{};
                if (fileDragHeld() && GetCursorPos(&current)) considerHandoff(current, hasRecentRawMouse(GetTickCount64()));
            }
            return;
        }
        if (command == "drag-disarm") {
            std::string id;
            if (!(stream >> id)) return;
            if (dragIn == id) dragIn.clear();
            if (dragOut == id) { dragOut.clear(); dragReturnReady = false; }
            return;
        }
        if (command == "offer") {
            shortcutFallback = recheckPush = 0;
            if (GetTickCount64() < takeoverUntil) {
                std::fprintf(stderr, "[handoff-check] takeover-guard\n");
                send("return");
                return;
            }
            std::string when, id;
            int fraction;
            if (!(stream >> when >> fraction) || when != screen_edge::name(screen_edge::opposite(edge)) || layoutBlocked) {
                std::fprintf(stderr, "[handoff-check] layout-mismatch\n");
                send("return");
                return;
            }
            if (const char* blocked = handoffBlock()) {
                std::fprintf(stderr, "[handoff-check] %s\n", blocked);
                send("return");
                return;
            }
            const bool drag = static_cast<bool>(stream >> id);
            if (drag && id != dragIn) {
                std::fprintf(stderr, "[handoff-check] drag-not-ready\n");
                send("return");
                return;
            }
            const auto position = entrance(fraction, 18);
            if (!position) {
                std::fprintf(stderr, "[handoff-check] no-seam\n");
                send("return");
                return;
            }
            if (display.suspended || display.detached || receivingEdge || abandonedInput()) {
                restriction("input-unavailable");
                send("return");
                return;
            }
            const bool desktop = onInputDesktop();
            if (!desktop || display.locked) {
                if (auto lock = currentSessionLock()) display.locked = *lock;
            }
            const auto now = GetTickCount64();
            if (display.locked) {
                requestDisplay(now);
                std::fprintf(stderr, "[handoff-check] desktop-locked\n");
                send("return locked");
                return;
            }
            if (!desktop) { restriction("input-unavailable"); send("return"); return; }
            if (localHeld()) {
                reportedHeld = true;
                // Keep the held-input flag and elevated-window hint on one entry.
                if (access.foreground() == ForegroundAccess::higher)
                    restriction("local-input-held elevated");
                else std::fprintf(stderr, "[handoff-check] local-input-held\n");
                send("return");
                return;
            }
            requestDisplay(now);
            if (display.screen == screen_edge::DisplayGate::Screen::Off) {
                wakingOffer = line;
                wakeDeadline = now + 300;
                return;
            }
            releaseReceiver();
            receivedPoint = {position->x, position->y};
            if (!inputDesktop() || !placePointer(receivedPoint) || !inputDesktop()) {
                reportDenied("pointer-placement");
                send("return");
                return;
            }
            dragReceiving = drag;
            receivingDragId = drag ? id : std::string{};
            physicalX = physicalY = 0;
            receivingEdge = edge;
            touchpad.listen(window);
            locatorScreen.reset(screenAt(*position));
            if (send("accepted")) locator.show(LocatorSource::remote, drag, true);
            report("Accepted screen handoff");
        } else if (command == "accepted" && pending) {
            if (!inputDesktop()) {
                returnLocal("Input desktop changed", false);
                restriction("input-unavailable");
                return;
            }
            if (confirmedRetreat(GetTickCount64())) { returnLocal("Handoff cancelled at edge"); return; }
            const bool drag = !offeredDrag.empty();
            if (drag && offeredDrag != dragOut) { returnLocal("File preview expired before handoff"); return; }
            const bool ready = drag ? fileDragHeld() : !downIn(mousePressed);
            if (!screen_edge::HandoffPolicy::stillEligible(pressed, edgeTrigger) ||
                historyHeld || downIn(shortcutKeys) || !ready) {
                returnLocal("Handoff cancelled: unexpected button state");
                return;
            }
            if (traceEdge) {
                traceAckAt = GetTickCount64();
                traceHookMoved = traceRawMoved = traceSentMove = false;
                std::fprintf(stderr, "[edge-trace] t=%llu accepted mode=%s buffered=%d\n", traceAckAt,
                    useRelativeMouse ? "raw" : "hook", static_cast<int>(handoffMotion.x || handoffMotion.y));
            }
            pending = false;
            if (edgeTrigger == 226 || edgeTrigger == 230) maskMenu(4);
            if (drag) {
                if (!cancelSystemDrag()) {
                    returnLocal("Could not cancel local file drag", false);
                    reportDenied("input-denied");
                    return;
                }
                postButton(0, false);
            }
            sendingAnchor = {GetSystemMetrics(SM_CXSCREEN) / 2, GetSystemMetrics(SM_CYSCREEN) / 2};
            parkingCursor = true;
            const bool parked = placePointer(sendingAnchor);
            parkingCursor = false;
            if (!parked || injectionFailed) {
                send("leave");
                restoreSource(false);
                reportDenied(parked ? "input-denied" : "pointer-placement");
                return;
            }
            sending = true;
            // The Mac handoff strip must receive the held button before the cursor leaves it.
            if (drag) send("button 0 1");
            if (useRelativeMouse) sendMove(handoffMotion.x, handoffMotion.y, "buffered");
            handoffMotion = {};
            report("Switched to peer");
        } else if (command == "return-drag") {
            int fraction;
            std::string id;
            if (!(stream >> fraction >> id) || !sending) return;
            const auto position = entrance(fraction, 18);
            const bool ready = id == dragIn && position && !layoutBlocked && !localPaused && !peerPaused
                && !localLocked && !downIn(pressed) && mousePressed[0] && !mousePressed[1] && !mousePressed[2];
            restoreSource(!ready);
            if (!ready) {
                if (id == dragIn) std::fprintf(stderr, "[native-drag] rejected %s\n", id.c_str());
                return;
            }
            if (!inputDesktop() || !placePointer({position->x, position->y})) {
                std::fprintf(stderr, "[native-drag] rejected %s\n", id.c_str());
                reportDenied("pointer-placement");
                return;
            }
            locatorScreen.reset(screenAt(*position));
            dragReturned = true;
            postButton(0, true, screen_edge::dragTag(screen_edge::DragButton::Return,id));
            if (injectionFailed) {
                std::fprintf(stderr, "[native-drag] rejected %s\n", id.c_str());
                return;
            }
            locator.show(LocatorSource::home, true);
            report("Accepted returning file drag");
        } else if (command == "return") {
            if (pending) std::fprintf(stderr, "[handoff-check] %s\n",
                line == "return locked" ? "peer-locked" : line == "return dark" ? "peer-dark" : "peer-return");
            const bool locate = returningPointer();
            const bool drag = sending && (!offeredDrag.empty() || downIn(mousePressed));
            const bool landed = restoreSource();
            if (locate || drag) locator.show(LocatorSource::home, drag, landed);
        } else if (command == "leave") {
            releaseReceiver();
        } else if (receivingEdge) {
            int a, b;
            if (!(stream >> a >> b)) return;
            if (!inputDesktop()) {
                returnLocal("Input desktop changed", false);
                restriction("input-unavailable");
                return;
            }
            if (command == "key") {
                petInput("key " + std::to_string(a) + " " + std::to_string(b));
                if (a < 1 || a > 231) return;
                if (a == remoteHistoryHeld) {
                    if (!b) remoteHistoryHeld = 0;
                    return;
                }
                if (a >= 224 && !b && !injected[a]) return;
                const int mods = history.modifiers(injected);
                if (b && !injected[a] && !edits.held(a) && GetTickCount64() >= recordingUntil && history.matchesRemote(a, mods)) {
                    remoteHistoryHeld = a;
                    maskMenu(mods);
                    for (int mod = 224; mod <= 231; ++mod) if (injected[mod]) {
                        edits.forget(mod);
                        if (pressed[mod]) injected[mod] = false;
                        else postKey(mod, false);
                    }
                    send("history-open");
                    return;
                }
                const auto emit = [&](int key, bool down) {
                    if (!down && pressed[key]) injected[key] = false;
                    else postKey(key, down);
                };
                if (a >= 224) {
                    if (!b && edits.restored(a)) { maskMenu(8); edits.forget(a); }
                    emit(a, b != 0);
                } else {
                    const bool convert = policy.explicitConversion ? policy.convert : !history.windowsSource;
                    edits.forward(a, b != 0, mods, convert, injected, pressed,
                                  emit, [&] { maskMenu(8); });
                }
            }
            else if (command == "button") {
                // The peer's held left button and matching release are the only
                // tagged pair. Cleanup and stale events keep the generic marker.
                ULONG_PTR tag = marker;
                if (a == 0 && dragReceiving && !receivingDragId.empty() && receivingDragId == dragIn) {
                    if (b == 1 && !mouseInjected[0]) tag = screen_edge::dragTag(screen_edge::DragButton::Forward,dragIn);
                    if (b == 0 && mouseInjected[0]) tag = screen_edge::dragTag(screen_edge::DragButton::Release,dragIn);
                }
                postButton(a, b != 0, tag);
                petInput("button " + std::to_string(a) + " " + std::to_string(b));
                if (a == 0 && b == 0 && !injectionFailed) dragReceiving = false;
            }
            else if (command == "move") {
                const auto bounds = screenAt({receivedPoint.x, receivedPoint.y}).value_or(primaryBounds());
                const screen_edge::Point target{receivedPoint.x + a, receivedPoint.y + b};
                const bool canReturnHeld = dragReceiving && mouseInjected[0] && !mouseInjected[1] && !mouseInjected[2];
                const auto localTarget = screenAt(target);
                const bool atSeam = !seams || seamAt({receivedPoint.x, receivedPoint.y}, bounds,
                    std::max(std::abs(a), std::abs(b)) + 1);
                if (groupMode && !localTarget && !remoteLocked && !downIn(injected) && !downIn(mouseInjected)) {
                    for (auto side : {Edge::Left,Edge::Right,Edge::Up,Edge::Down}) {
                        if (side != *receivingEdge && screen_edge::crosses(side,target,bounds)) {
                            send("group-point " + std::to_string(receivedPoint.x) + " " + std::to_string(receivedPoint.y));
                            send("group-next " + std::string(screen_edge::name(side)) + " " +
                                 std::to_string(screen_edge::fraction(side,{receivedPoint.x,receivedPoint.y},bounds)));
                            break;
                        }
                    }
                }
                if (!localTarget && atSeam && screen_edge::crosses(*receivingEdge, target, bounds) && !remoteLocked && !downIn(injected)
                    && (!downIn(mouseInjected) || canReturnHeld)) {
                    releaseReceiver();
                    send("return");
                    return;
                }
                receivedPoint.x = localTarget ? target.x : std::clamp(target.x, bounds.left, bounds.right - 1);
                receivedPoint.y = localTarget ? target.y : std::clamp(target.y, bounds.top, bounds.bottom - 1);
                if (!placePointer(receivedPoint)) {
                    if (receivingEdge) returnLocal("Remote pointer position unavailable", false);
                    reportDenied("pointer-placement");
                    return;
                }
                if (!receivingEdge) return;
                locator.landed(true);
                if (screens.size() > 1) trackScreen(localTarget, true);
                const long step = screen_edge::horizontal(*receivingEdge) ? a : b;
                if ((screen_edge::leading(*receivingEdge) ? step < 0 : step > 0) && returnFileDrag()) return;
            } else if (command == "wheel") {
                if (a) petInput(a > 0 ? "wheel 1" : "wheel -1");
                for (auto [delta, flags] : {std::pair{a, MOUSEEVENTF_WHEEL}, std::pair{b, MOUSEEVENTF_HWHEEL}}) {
                    if (!delta) continue;
                    INPUT event{};
                    event.type = INPUT_MOUSE;
                    event.mi.dwExtraInfo = marker;
                    event.mi.dwFlags = flags;
                    event.mi.mouseData = static_cast<DWORD>(delta * WHEEL_DELTA);
                    input(event);
                }
            }
        }
    }

    bool keyboard(WPARAM kind, const KBDLLHOOKSTRUCT& event) {
        if (event.dwExtraInfo == marker || (event.flags & LLKHF_INJECTED)) return false;
        // Num Lock controls which virtual keys the Windows keyboard generates.
        if (event.vkCode == VK_NUMLOCK) return false;
        const bool down = kind == WM_KEYDOWN || kind == WM_SYSKEYDOWN;
        if (!managedControl && event.vkCode == VK_ESCAPE && down && (pressed[224] || pressed[228]) && (pressed[226] || pressed[230])) {
            returnLocal("Returned using Ctrl+Alt+Esc");
            return true;
        }
        const int key = usageFor(event.vkCode, event.flags);
        if (key) keyChecks[key] = {};
        if (down && key > 0 && key < 224) {
            if (key != 64) shortcutFallback = recheckPush = 0;
            physicalAction();
        }
        const bool forwarded = sending;
        if (key) {
            if (handleShortcut(key, down)) { completeKeyboardSwitch(); return true; }
            if (key == historyHeld) {
                if (!down) { historyHeld = 0; completeKeyboardSwitch(); }
                return true;
            }
            if (managedControl && down && key<224 && !pressed[key] && !historyHeld && online &&
                !pending && !localLocked && !localPaused && !peerPaused && !downIn(mousePressed) &&
                GetTickCount64() >= recordingUntil) {
                const int modifiers = history.modifiers(pressed);
                for (auto [code,handle]: jumpKeys) if (handle && code == modifiers*256 + key) {
                    historyHeld = key;
                    pendingJump = handle;
                    jumpUntil = GetTickCount64() + 1500;
                    queuedSwitchUntil = 0;
                    maskMenu(modifiers);
                    return true;
                }
            }
            if (!sending && managedControl && down && !pressed[key] && GetTickCount64() >= recordingUntil && history.matches(key, history.modifiers(pressed))) {
                historyHeld = key;
                maskMenu(history.modifiers(pressed));
                send("history-open");
                return true;
            }
            if (down && key < 224) { queuedSwitchUntil = 0; pendingJump = 0; }
            pressed[key] = down;
            if (key == edgeTrigger) {
                // This key went down on the source before the offer. Complete
                // the press locally rather than forwarding an orphan key-up.
                if (!down) edgeTrigger = 0;
                completeKeyboardSwitch();
                return false;
            }
            if (sending) send("key " + std::to_string(key) + (down ? " 1" : " 0"));
            else {
                if (!receivingEdge) petInput("key " + std::to_string(key) + (down ? " 1" : " 0"));
                if (down) reportTyping(key, pressed);
            }
        }
        completeKeyboardSwitch();
        return forwarded;
    }

    bool mouse(WPARAM kind, const MSLLHOOKSTRUCT& event) {
        if (kind == WM_MOUSEMOVE && placingPointer) return false;
        if (event.dwExtraInfo == marker || (event.flags & LLMHF_INJECTED)) {
            // An unrelated synthetic warp must not be counted on the next
            // physical movement. Our own received moves are sampled explicitly.
            if (kind == WM_MOUSEMOVE && !receivingEdge && !parkingCursor && !sending)
                locatorScreen.reset();
            return false;
        }
        // Peer clicks already dismiss the animation in postButton. Ignore
        // their hook echo and unrelated synthetic clicks from other programs.
        if (kind == WM_LBUTTONDOWN || kind == WM_RBUTTONDOWN || kind == WM_MBUTTONDOWN || kind == WM_XBUTTONDOWN)
            locator.hide();
        if (kind == WM_MOUSEMOVE && (receivingEdge || (tracksLocalPet() && GetTickCount64() >= petActivity.next))) {
            POINT last{};
            if (GetCursorPos(&last)) {
                const auto threshold = MulDiv(12, GetDpiForSystem(), 96);
                if (receivingEdge) {
                    physicalX += event.pt.x - last.x;
                    physicalY += event.pt.y - last.y;
                    if (double(physicalX)*physicalX + double(physicalY)*physicalY >= threshold*threshold) reclaimSeat();
                } else if (petActivity.move(event.pt.x - last.x, event.pt.y - last.y, threshold, GetTickCount64())) {
                    send("pet-local", true);
                }
            }
        } else if (kind == WM_LBUTTONDOWN || kind == WM_RBUTTONDOWN || kind == WM_MBUTTONDOWN) physicalAction();
        else if ((receivingEdge || tracksLocalPet()) && (kind == WM_MOUSEWHEEL || kind == WM_MOUSEHWHEEL) && HIWORD(event.mouseData)) {
            INPUT_MESSAGE_SOURCE source{};
            // Ignore system-generated touchpad output when the driver marks it.
            // Unclassified wheels retain the ordinary physical wheel rule.
            if (!GetCurrentInputMessageSource(&source) ||
                (source.originId != IMO_INJECTED && !(source.deviceType == IMDT_TOUCHPAD && source.originId == IMO_SYSTEM)))
                physicalAction();
        }
        if (kind != WM_MOUSEMOVE) {
            reclaimMovedPointer();
        }
        if (kind == WM_MOUSEMOVE) {
            if (parkingCursor) return false;
            if (traceEdge || managedControl) traceHookAt = GetTickCount64();
            if (sending) {
                const auto dx = event.pt.x - sendingAnchor.x, dy = event.pt.y - sendingAnchor.y;
                if (traceEdge && (dx || dy) && !traceHookMoved) {
                    traceHookMoved = true;
                    std::fprintf(stderr, "[edge-trace] t=%llu first-hook-motion since-ack=%llu\n", traceHookAt,
                        traceHookAt - traceAckAt);
                }
                if (!useRelativeMouse) sendMove(dx, dy, "hook");
                else if (dx || dy) {
                    const auto now = GetTickCount64();
                    if (now - lastRelativeMouse >= 12) {
                        if (!relativeFallbackAt) relativeFallbackAt = now + 20;
                        fallbackMotion = {dx, dy};
                    }
                }
                return true;
            }
            if (!pending && !receivingEdge) {
                locator.landed(false);
                if (screens.size() > 1) trackScreen(screenAt({event.pt.x, event.pt.y}));
            }
            considerHandoff(event.pt, !(event.flags & LLMHF_INJECTED));
        } else if (kind == WM_MOUSEWHEEL || kind == WM_MOUSEHWHEEL) {
            if (!receivingEdge && kind == WM_MOUSEWHEEL)
                petInput(static_cast<SHORT>(HIWORD(event.mouseData)) > 0 ? "wheel 1" : "wheel -1");
            if (sending) {
                const int delta = static_cast<SHORT>(HIWORD(event.mouseData)) / WHEEL_DELTA;
                send(kind == WM_MOUSEWHEEL ? "wheel " + std::to_string(delta) + " 0" :
                     "wheel 0 " + std::to_string(delta));
            }
        } else {
            int button = -1;
            bool down = false;
            switch (kind) {
                case WM_LBUTTONDOWN: down = true; [[fallthrough]];
                case WM_LBUTTONUP: button = 0; break;
                case WM_RBUTTONDOWN: down = true; [[fallthrough]];
                case WM_RBUTTONUP: button = 1; break;
                case WM_MBUTTONDOWN: down = true; [[fallthrough]];
                case WM_MBUTTONUP: button = 2; break;
                default: break;
            }
            if (button >= 0) {
                if (down) queuedSwitchUntil = shortcutFallback = recheckPush = 0;
                buttonChecks[button] = {};
                buttonCycles[button] = {};
                mousePressed[button] = down;
                if (dragReturned && button == 0 && !down) {
                    dragReturned = false;
                    mouseInjected[0] = false;
                }
                if (!receivingEdge) petInput("button " + std::to_string(button) + (down ? " 1" : " 0"));
                if (sending) send("button " + std::to_string(button) + (down ? " 1" : " 0"));
                else if (pending && !offeredDrag.empty() && button == 0 && !down) returnLocal("Button released before handoff");
            }
        }
        return sending;
    }
};

Bridge* bridge;
LRESULT CALLBACK keyboardCallback(int code, WPARAM kind, LPARAM input) {
    if (code == HC_ACTION && bridge->keyboard(kind, *reinterpret_cast<KBDLLHOOKSTRUCT*>(input))) return 1;
    return CallNextHookEx(nullptr, code, kind, input);
}
LRESULT CALLBACK mouseCallback(int code, WPARAM kind, LPARAM input) {
    if (code == HC_ACTION && bridge->mouse(kind, *reinterpret_cast<MSLLHOOKSTRUCT*>(input))) return 1;
    return CallNextHookEx(nullptr, code, kind, input);
}
LRESULT CALLBACK windowCallback(HWND window, UINT message, WPARAM first, LPARAM second) {
    if (message == WM_HOTKEY && first == switchHotkey && HIWORD(second) == VK_F7 &&
        (LOWORD(second) & ~MOD_NOREPEAT) == (MOD_CONTROL | MOD_ALT | MOD_SHIFT)) {
        bridge->switchHotkeyMessage();
        return 0;
    }
    if (message == WM_DISPLAYCHANGE) {
        bridge->locator.hide();
        bridge->locatorScreen.reset();
        bridge->screens = activeDisplays();
        reportDisplays();
    }
    if (message == WM_INPUT_DEVICE_CHANGE) bridge->touchpad.device = nullptr;
    if (message == WM_INPUT) {
        alignas(RAWINPUT) BYTE buffer[4096];
        UINT size = sizeof(buffer);
        const auto bytes = GetRawInputData(reinterpret_cast<HRAWINPUT>(second), RID_INPUT, buffer, &size, sizeof(RAWINPUTHEADER));
        if (bytes >= sizeof(RAWINPUTHEADER) && bytes <= sizeof(buffer)) {
            auto& input = *reinterpret_cast<RAWINPUT*>(buffer);
            if (input.header.dwType == RIM_TYPEMOUSE && bytes >= sizeof(RAWINPUT)) bridge->relativeMouse(input);
            else if (bridge->receivingEdge && bridge->touchpad.active(input,bytes)) bridge->reclaimSeat();
        }
    }
    if (message == WM_TIMER && first == timeoutId) bridge->checkHandoffTimer();
    if (message == WM_POWERBROADCAST && first == PBT_POWERSETTINGCHANGE && second) {
        const auto setting = reinterpret_cast<const POWERBROADCAST_SETTING*>(second);
        if (IsEqualGUID(setting->PowerSetting,sessionDisplayStatus) && setting->DataLength == sizeof(DWORD)) {
            DWORD value{};
            std::memcpy(&value, setting->Data, sizeof(value));
            using Screen = screen_edge::DisplayGate::Screen;
            if (value <= 2 && bridge->display.changed(value == 0 ? Screen::Off : value == 1 ? Screen::On : Screen::Dim, GetTickCount64()))
                std::fprintf(stderr, "[display-check] lit\n");
        }
    }
    if ((message == WM_WTSSESSION_CHANGE && (first == WTS_SESSION_UNLOCK || first == WTS_CONSOLE_CONNECT)) ||
        (message == WM_POWERBROADCAST && first == PBT_APMRESUMEAUTOMATIC)) {
        if (message == WM_POWERBROADCAST) bridge->display.suspended = false;
        else if (first == WTS_CONSOLE_CONNECT) bridge->display.detached = false;
        else bridge->display.locked = false;
        if (first != WTS_SESSION_UNLOCK || message != WM_WTSSESSION_CHANGE)
            if (auto lock = currentSessionLock()) bridge->display.locked = *lock;
        bridge->awaitingDesktop = true;
        bridge->checkDesktopAt = 0;
        bridge->locatorScreen.reset();
        bridge->nextCheck = 0;
        bridge->reconcile(GetTickCount64());
    }
    if ((message == WM_WTSSESSION_CHANGE && (first == WTS_SESSION_LOCK || first == WTS_CONSOLE_DISCONNECT)) ||
        (message == WM_POWERBROADCAST && first == PBT_APMSUSPEND)) {
        if (message == WM_POWERBROADCAST) {
            bridge->display.suspended = true;
            bridge->display.observeUntil = 0;
            bridge->display.screen = screen_edge::DisplayGate::Screen::Unknown;
        } else if (first == WTS_SESSION_LOCK) bridge->display.locked = true;
        else bridge->display.detached = true;
        bridge->cancelWake();
        bridge->enableSwitchHotkey(false);
        if (bridge->pending || bridge->sending || bridge->receivingEdge || bridge->dragReturned)
            bridge->returnLocal("Desktop session suspended", false);
    }
    return DefWindowProcW(window, message, first, second);
}
} // namespace

int main(int argc, char** argv) {
    const auto edge = argc == 2 ? screen_edge::parse(argv[1]) : std::nullopt;
    if (!edge) {
        report("Usage: WinInput.exe left|right|up|down");
        return 2;
    }
    SetProcessDPIAware();
    Bridge state(*edge);
    bridge = &state;
    inputThread = GetCurrentThreadId();
    WNDCLASSW cls{};
    cls.lpfnWndProc = windowCallback;
    cls.hInstance = GetModuleHandleW(nullptr);
    cls.lpszClassName = L"CrossScreenInputPrototype";
    if (!RegisterClassW(&cls)) return 3;
    state.window = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, cls.lpszClassName, L"", WS_POPUP,
                                  0, 0, 0, 0, nullptr, nullptr, cls.hInstance, nullptr);
    if (!state.window) return 3;
    const RAWINPUTDEVICE relativeMouse{0x01, 0x02, RIDEV_INPUTSINK, state.window};
    if (!RegisterRawInputDevices(&relativeMouse, 1, sizeof(relativeMouse))) report("Raw mouse input unavailable; using cursor movement");
    WTSRegisterSessionNotification(state.window, NOTIFY_FOR_THIS_SESSION);
    state.display.locked = currentSessionLock().value_or(false);
    const auto powerNotice = RegisterPowerSettingNotification(state.window, &sessionDisplayStatus, DEVICE_NOTIFY_WINDOW_HANDLE);
    SetTimer(state.window, timeoutId, 50, nullptr);
    keyboardHook = SetWindowsHookExW(WH_KEYBOARD_LL, keyboardCallback, cls.hInstance, 0);
    const auto keyboardError = keyboardHook ? ERROR_SUCCESS : GetLastError();
    mouseHook = SetWindowsHookExW(WH_MOUSE_LL, mouseCallback, cls.hInstance, 0);
    const auto mouseError = mouseHook ? ERROR_SUCCESS : GetLastError();
    if (!keyboardHook || !mouseHook) {
        const auto choice = keyboardError == ERROR_ACCESS_DENIED || mouseError == ERROR_ACCESS_DENIED ? "permission" : "failed";
        std::fprintf(stderr, "[native-diagnostic] adapter %s\n", choice);
        report("Could not install input hooks");
        return 3;
    }
    state.locator.initialize();
    wchar_t probe[2]{};
    motionProbe = GetEnvironmentVariableW(L"MOUSEROAM_MOTION_STATS", probe, 2) == 1 && probe[0] == L'1';
    std::thread writer([] {
        auto reportAt = MotionClock::now() + std::chrono::seconds(2);
        int raw = 0, hook = 0, fallback = 0, depth = 0;
        long long waitUs = 0, writeUs = 0;
        const auto micros = [](auto span) -> long long {
            return std::chrono::duration_cast<std::chrono::microseconds>(span).count();
        };
        for (;;) {
            std::unique_lock lock(outputLock);
            outputReady.wait(lock, [] { return !output.empty() || outputStopped; });
            if (output.empty()) return;
            const int queued = static_cast<int>(output.size());
            auto line = std::move(output.front());
            output.pop_front();
            // Flush immediately. Only pack moves already waiting in order;
            // no sampling tick and no crossing a button or session boundary.
            std::string packet = std::move(line.text);
            packet += '\n';
            int count = 1;
            while (line.source && !output.empty() && count < 16 && output.front().source == line.source) {
                packet += output.front().text;
                packet += '\n';
                output.pop_front();
                ++count;
            }
            lock.unlock();
            const bool sample = motionProbe && line.source;
            const auto started = sample ? MotionClock::now() : MotionClock::time_point{};
            std::cout << packet << std::flush;
            if (!sample) continue;
            const auto now = MotionClock::now();
            if (!std::strcmp(line.source, "raw")) raw += count;
            else if (!std::strcmp(line.source, "hook-fallback")) fallback += count;
            else if (!std::strcmp(line.source, "hook")) hook += count;
            depth = std::max(depth, queued);
            waitUs = std::max(waitUs, micros(started - line.queued));
            writeUs = std::max(writeUs, micros(now - started));
            if (now >= reportAt) {
                std::fprintf(stderr, "[motion-stats] win %d %d %d %d %lld %lld\n", raw, hook, fallback, depth, waitUs, writeUs);
                reportAt = now + std::chrono::seconds(2);
                raw = hook = fallback = depth = 0;
                waitUs = writeUs = 0;
            }
        }
    });
    std::thread([] {
        for (std::string line; std::getline(std::cin, line);) {
            auto input = std::make_unique<std::string>(line);
            if (PostThreadMessageW(inputThread, wireMessage, 0, reinterpret_cast<LPARAM>(input.get()))) input.release();
        }
        PostThreadMessageW(inputThread, WM_QUIT, 0, 0);
    }).detach();
    reportDisplays();
    send("ready");
    report("Input adapter ready; Ctrl+Alt+Esc returns to this computer");
    MSG msg{};
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        if (msg.message == wireMessage) {
            const std::unique_ptr<std::string> command(reinterpret_cast<std::string*>(msg.lParam));
            state.receive(*command);
        } else {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    state.returnLocal("Input adapter stopped");
    state.enableSwitchHotkey(false);
    state.online = false;
    state.updateInputScheduling();
    UnhookWindowsHookEx(keyboardHook);
    UnhookWindowsHookEx(mouseHook);
    state.locator.shutdown();
    if (powerNotice) UnregisterPowerSettingNotification(powerNotice);
    WTSUnRegisterSessionNotification(state.window);
    {
        const std::scoped_lock lock(outputLock);
        outputStopped = true;
    }
    outputReady.notify_one();
    writer.join();
    std::_Exit(static_cast<int>(msg.wParam));
}
