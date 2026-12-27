// SPDX-License-Identifier: MPL-2.0
#pragma once
#include "NativeLocalization.hpp"

#include <charconv>
#include <optional>
#include <sstream>
#include <string>
#include <string_view>

namespace desktop_pet {

enum class TrayAction { Ignore, Open, Menu };
constexpr TrayAction trayAction(bool modern, unsigned event) {
    // NOTIFYICON_VERSION_4 emits NIN_SELECT / NIN_KEYSELECT and WM_CONTEXTMENU.
    if (modern) {
        if (event == 0x400 || event == 0x401) return TrayAction::Open;
        if (event == 0x007b) return TrayAction::Menu;
    } else {
        if (event == 0x0202) return TrayAction::Open;
        if (event == 0x0205) return TrayAction::Menu;
    }
    return TrayAction::Ignore;
}

enum class Connection { Starting, Waiting, Online, Disconnected, Stopped };
enum class Focus { None, Local, Peer };
enum class LayoutEdge { Legacy, Blocked, Left, Right, Up, Down };
enum class TransferNotice { None, Pending, Received, Delivered, Failed };
enum class InputNotice { None, Elevated, Denied, Placement };

struct Status {
    Connection connection = Connection::Stopped;
    Focus focus = Focus::None;
    bool switching = false;
    bool typing = false;
    bool locked = false;
    bool paused = false;
    bool peerPaused = false;
    LayoutEdge edge = LayoutEdge::Legacy;
    TransferNotice transfer = TransferNotice::None;
    InputNotice input = InputNotice::None;
    unsigned long long inputAt = 0;

    bool operator==(const Status&) const = default;
};

struct ArrivalOffset {
    int x;
    int y;
    bool operator==(const ArrivalOffset&) const = default;
};

inline ArrivalOffset arrivalOffset(LayoutEdge edge, int distance) {
    switch (edge) {
        case LayoutEdge::Left: return {-distance, 0};
        case LayoutEdge::Right: return {distance, 0};
        case LayoutEdge::Up: return {0, -distance};
        case LayoutEdge::Down: return {0, distance};
        default: return {0, 0};
    }
}

inline bool shouldAnimateArrival(Status previous, Status next, bool animationsEnabled) {
    return animationsEnabled && previous.connection == Connection::Online && previous.focus == Focus::Peer
        && next.connection == Connection::Online && next.focus == Focus::Local && !next.switching
        && !next.typing && !next.paused && !next.peerPaused
        && arrivalOffset(next.edge, 1) != ArrivalOffset{0, 0};
}

inline std::optional<Status> parseStatus(const std::string& text) {
    std::istringstream stream(text);
    std::string version, connection, focus, switching, typing, locked = "0", paused = "0", peerPaused = "0",
        edge = "legacy", transfer = "none", input = "none", at, extra;
    if (!(stream >> version >> connection >> focus >> switching >> typing)
        || (version != "v1" && version != "v2" && version != "v3" && version != "v4" && version != "v5" && version != "v6" && version != "v7")
        || (version != "v1" && !(stream >> locked)) || (version >= "v3" && !(stream >> paused >> peerPaused))
        || (version >= "v4" && !(stream >> edge)) || (version >= "v5" && !(stream >> transfer))
        || (version >= "v6" && !(stream >> input)) || (version == "v7" && !(stream >> at)) || stream >> extra) {
        return std::nullopt;
    }
    Status result;
    if (connection == "starting") result.connection = Connection::Starting;
    else if (connection == "waiting") result.connection = Connection::Waiting;
    else if (connection == "online") result.connection = Connection::Online;
    else if (connection == "disconnected") result.connection = Connection::Disconnected;
    else if (connection != "stopped") return std::nullopt;

    if (focus == "local") result.focus = Focus::Local;
    else if (focus == "peer") result.focus = Focus::Peer;
    else if (focus != "none") return std::nullopt;

    if ((switching != "0" && switching != "1") || (typing != "0" && typing != "1")) return std::nullopt;
    result.switching = switching == "1";
    result.typing = typing == "1";
    const auto bit = [](std::string_view flag) { return flag == "0" || flag == "1"; };
    if (!bit(locked) || !bit(paused) || !bit(peerPaused)) return std::nullopt;
    result.locked = locked == "1";
    result.paused = paused == "1";
    result.peerPaused = peerPaused == "1";
    if (edge == "blocked") result.edge = LayoutEdge::Blocked;
    else if (edge == "left") result.edge = LayoutEdge::Left;
    else if (edge == "right") result.edge = LayoutEdge::Right;
    else if (edge == "up") result.edge = LayoutEdge::Up;
    else if (edge == "down") result.edge = LayoutEdge::Down;
    else if (edge != "legacy") return std::nullopt;
    if (transfer == "pending") result.transfer = TransferNotice::Pending;
    else if (transfer == "received") result.transfer = TransferNotice::Received;
    else if (transfer == "delivered") result.transfer = TransferNotice::Delivered;
    else if (transfer == "failed") result.transfer = TransferNotice::Failed;
    else if (transfer != "none") return std::nullopt;
    if (input == "elevated-input") result.input = InputNotice::Elevated;
    else if (input == "input-denied") result.input = InputNotice::Denied;
    else if (input == "pointer-placement") result.input = InputNotice::Placement;
    else if (input != "none") return std::nullopt;
    if (version == "v7") {
        if (at.size() > 13 || (at.size() > 1 && at.front() == '0')) return std::nullopt;
        const auto end = at.data() + at.size();
        const auto parsed = std::from_chars(at.data(), end, result.inputAt);
        if (parsed.ec != std::errc{} || parsed.ptr != end ||
            (result.inputAt == 0) != (result.input == InputNotice::None)) return std::nullopt;
    }
    return result;
}

enum class HintResult { Pet, Pointer, Missed, Busy, Covered };
struct HintReceipt {
    unsigned long long at;
    HintResult result;
    bool operator==(const HintReceipt&) const = default;
    std::string json() const {
        constexpr const char* names[]{"pet","pointer","missed","busy","covered"};
        return "{\"at\":" + std::to_string(at) + ",\"hint\":\"" + names[static_cast<unsigned>(result)] + "\"}";
    }
};

inline bool canShowInputHint(const Status& status) {
    return status.input != InputNotice::None && status.connection == Connection::Online &&
        !status.paused && !status.peerPaused && status.transfer != TransferNotice::Pending;
}

// Polls refresh this short lease even if the status has not changed. If the
// worker stalls, the UI must not replay a stale denial after a later action.
inline unsigned long long inputHintUntil(const Status& status, unsigned long long now) {
    return canShowInputHint(status) ? now + 1500 : 0;
}

enum class HintAction { Idle, Show, Keep, Clear };
inline HintAction inputHintAction(const Status& status, unsigned long long now, unsigned long long until,
                                  bool showing, bool busy) {
    const bool wanted = now < until && canShowInputHint(status) && !busy;
    if (showing) return wanted ? HintAction::Keep : HintAction::Clear;
    return wanted ? HintAction::Show : HintAction::Idle;
}

inline std::wstring_view inputLabel(InputNotice notice, bool byPet) {
    switch (notice) {
        case InputNotice::Elevated: return byPet ? mrText(L"这个窗口把我拦住了。\n按 Alt + Tab 换个窗口试试。")
                                                  : mrText(L"当前窗口限制了切屏\n按 Alt + Tab 换个窗口重试");
        case InputNotice::Denied: return byPet ? mrText(L"我没能送出操作，再试一次吧。") : mrText(L"未能发送键鼠操作，请重试");
        case InputNotice::Placement: return byPet ? mrText(L"我没能移到位，再试一次吧。") : mrText(L"Windows 指针未就位，请重试");
        case InputNotice::None: return L"";
    }
    return L"";
}

inline std::wstring hintLabel(std::string_view reason, const Status& status, bool byPet) {
    if (reason == "input" && canShowInputHint(status)) return std::wstring(inputLabel(status.input,byPet));
    if (reason == "ready") return byPet ? mrText(L"搬好啦，再按 {0}",L"Ctrl+V") : mrText(L"再按 {0}",L"Ctrl+V");
    if (reason == "preparing") return byPet ? mrText(L"正在搬运…") : mrText(L"正在准备…");
    if (reason == "failed") return byPet ? mrText(L"没搬成功，再复制一次吧。") : mrText(L"请重新复制");
    return {};
}

inline std::wstring_view transferLabel(TransferNotice transfer) {
    switch (transfer) {
        case TransferNotice::Pending: return mrText(L"文件传输中");
        case TransferNotice::Received: return mrText(L"文件已接收");
        case TransferNotice::Delivered: return mrText(L"文件已送达");
        case TransferNotice::Failed: return mrText(L"文件传输未完成");
        case TransferNotice::None: return L"";
    }
    return L"";
}

inline std::wstring_view trayLabel(Status status, bool byPet = false) {
    if (status.paused && status.connection != Connection::Stopped)
        return byPet ? mrText(L"我先歇会儿。") : mrText(L"已暂停共享");
    switch (status.connection) {
        case Connection::Starting: return mrText(L"正在读取状态");
        case Connection::Waiting: return mrText(L"等待对端连接");
        case Connection::Disconnected: return byPet ? mrText(L"暂时联系不上另一台电脑了。") : mrText(L"设备连接已断开");
        case Connection::Stopped: return mrText(L"后台已离线");
        case Connection::Online:
            if (status.peerPaused) return mrText(L"对侧已暂停键鼠共享");
            if (status.switching) return mrText(L"正在交接键鼠");
            if (status.locked) return status.focus == Focus::Peer ? mrText(L"已锁定到对侧设备") : mrText(L"已锁定本机屏幕");
            if (status.focus == Focus::Peer) return mrText(L"键鼠在对侧设备");
            if (status.focus == Focus::Local) return mrText(L"键鼠在本机");
            return mrText(L"当前控制位置不可用");
    }
    return mrText(L"后台已离线");
}

enum class Appearance { Hidden, Visible, Dimmed };

inline bool canPasteFile(Status status, bool busy) {
    return !busy && status.connection == Connection::Online && status.focus == Focus::Local && !status.switching;
}

inline Appearance appearance(Status status, bool hidden, bool hovering) {
    if (hidden || status.connection != Connection::Online || status.focus != Focus::Local) {
        return Appearance::Hidden;
    }
    return hovering ? Appearance::Dimmed : Appearance::Visible;
}

} // namespace desktop_pet
