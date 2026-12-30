// SPDX-License-Identifier: MPL-2.0
#include "../native/windows/Status.hpp"
#include "../../../prototypes/dual-device-native/windows/EdgeGeometry.hpp"
#include <cassert>

using namespace desktop_pet;

int main() {
    assert(trayAction(true, 0x400) == TrayAction::Open);
    assert(trayAction(true, 0x401) == TrayAction::Open);
    assert(trayAction(true, 0x7b) == TrayAction::Menu);
    assert(trayAction(true, 0x202) == TrayAction::Ignore);
    assert(trayAction(true, 0x205) == TrayAction::Ignore);
    assert(trayAction(false, 0x202) == TrayAction::Open);
    assert(trayAction(false, 0x205) == TrayAction::Menu);
    assert(trayAction(false, 0x200) == TrayAction::Ignore);
    const auto local = parseStatus("v1 online local 0 0\n").value();
    const auto remote = parseStatus("v1 online peer 0 0\n").value();
    const auto typing = parseStatus("v1 online local 0 1\n").value();
    const auto switching = parseStatus("v1 online local 1 0\n").value();
    const auto disconnected = parseStatus("v1 disconnected local 0 0\n").value();
    const auto locked = parseStatus("v2 online peer 0 0 1\n").value();
    const auto paused = parseStatus("v3 online local 0 0 0 1 0\n").value();
    const auto peerPaused = parseStatus("v3 online local 0 0 0 0 1\n").value();
    assert(parseStatus("v4 online local 0 0 0 0 0 left\n")->edge == LayoutEdge::Left);
    assert(parseStatus("v4 online local 0 0 0 0 0 blocked\n")->edge == LayoutEdge::Blocked);
    assert(peerPaused.edge == LayoutEdge::Legacy);
    assert(parseStatus("v4 online local 0 0 0 0 0 up\n")->edge == LayoutEdge::Up);
    assert(parseStatus("v4 online local 0 0 0 0 0 down\n")->edge == LayoutEdge::Down);
    assert(parseStatus("v5 online peer 0 0 0 0 0 right received\n")->transfer == TransferNotice::Received);
    assert(parseStatus("v5 online local 0 0 0 0 0 left pending\n")->transfer == TransferNotice::Pending);
    assert(parseStatus("v4 online local 0 0 0 0 0 up\n")->transfer == TransferNotice::None);
    assert(!parseStatus("v5 online peer 0 0 0 0 0 right\n"));
    assert(!parseStatus("v5 online peer 0 0 0 0 0 right path\n"));
    const auto warning = parseStatus("v6 online local 0 0 0 0 0 legacy none elevated-input\n").value();
    assert(warning.input == InputNotice::Elevated && canShowInputHint(warning));
    assert(hintLabel("input",warning,true) == L"这个窗口把我拦住了。\n按 Alt + Tab 换个窗口试试。");
    assert(hintLabel("input",warning,false) == L"当前窗口限制了切屏\n按 Alt + Tab 换个窗口重试");
    assert(hintLabel("input",paused,true).empty() && hintLabel("input",disconnected,false).empty());
    assert(inputLabel(InputNotice::Denied,true) == L"我没能送出操作，再试一次吧。");
    assert(inputLabel(InputNotice::Denied,false) == L"未能发送键鼠操作，请重试");
    assert(inputLabel(InputNotice::Placement,true) == L"我没能移到位，再试一次吧。");
    assert(inputLabel(InputNotice::Placement,false) == L"Windows 指针未就位，请重试");
    assert(hintLabel("ready",local,true) == L"搬好啦，再按 Ctrl+V");
    assert(hintLabel("ready",local,false) == L"再按 Ctrl+V");
    assert(hintLabel("preparing",local,true) == L"正在搬运…");
    assert(hintLabel("preparing",local,false) == L"正在准备…");
    assert(hintLabel("failed",local,true) == L"没搬成功，再复制一次吧。");
    assert(hintLabel("failed",local,false) == L"请重新复制");
    assert(hintLabel("delivered",local,true).empty() && hintLabel("other",local,false).empty());
    assert(warning.inputAt == 0);
    const std::string v7 = "v7 online local 0 0 0 0 0 legacy none ";
    auto lockedScreen = parseStatus(v7+"peer-locked 118\n");
    assert(lockedScreen && lockedScreen->input == InputNotice::Locked && canShowInputHint(*lockedScreen));
    assert(hintLabel("input",*lockedScreen,true)==L"那边锁屏啦，解锁后再过去吧。");
    assert(hintLabel("input",*lockedScreen,false)==L"对方电脑已锁屏，请先解锁");
    assert(parseStatus(v7+"peer-dark 119\n")->input==InputNotice::Dark);
    assert(!parseStatus(v7+"peer-locked 0\n"));
    const auto timed = parseStatus(v7+"elevated-input 1797890123456\n").value();
    assert(timed.inputAt == 1797890123456ull && timed.input == warning.input && canShowInputHint(timed));
    assert(timed != parseStatus(v7+"elevated-input 1797890123457").value());
    assert(parseStatus(v7+"none 0\n")->inputAt == 0);
    assert(!parseStatus(v7+"none 1797890123456\n"));
    for (auto invalid : {"", "0", "001", "-1", "+1", "1.2", "1x", "17978901234567", "13 14"}) {
        assert(!parseStatus(v7+"elevated-input "+invalid));
    }
    assert(!parseStatus("v6 online local 0 0 0 0 0 legacy none elevated-input 1797890123456"));
    for (auto [result, label] : {std::pair{HintResult::Pet,"pet"}, {HintResult::Pointer,"pointer"},
             {HintResult::Busy,"busy"}, {HintResult::Missed,"missed"}, {HintResult::Covered,"covered"}}) {
        const HintReceipt receipt{timed.inputAt,result};
        assert(receipt.json() == std::string("{\"at\":1797890123456,\"hint\":\"")+label+"\"}");
    }
    // Busy, transient window creation failure, unchanged polls and expiry.
    auto until = inputHintUntil(warning,100);
    assert(inputHintAction(warning,100,until,false,true) == HintAction::Idle);
    assert(inputHintAction(warning,220,until,false,false) == HintAction::Show);
    assert(inputHintAction(warning,340,until,false,false) == HintAction::Show);
    assert(inputHintAction(warning,460,until,true,false) == HintAction::Keep);
    assert(inputHintAction(warning,470,until,true,true) == HintAction::Clear);
    for (unsigned t = 480; t <= 6000; t += 120) {
        until = inputHintUntil(warning,t);
        assert(inputHintAction(warning,t,until,true,false) == HintAction::Keep);
    }
    assert(inputHintAction(warning,6001,until,false,false) == HintAction::Show);
    assert(inputHintAction(warning,until,until,true,false) == HintAction::Clear);
    assert(inputHintAction(warning,until,until,false,false) == HintAction::Idle);
    for (const auto& cancelled : {local,remote,disconnected,paused,peerPaused}) {
        assert(inputHintUntil(cancelled,6001)==0);
        assert(inputHintAction(cancelled,6001,until,true,false) == HintAction::Clear);
    }
    assert(!canShowInputHint(local));
    assert(parseStatus("v6 online peer 0 0 0 0 0 right none input-denied\n")->input == InputNotice::Denied);
    assert(parseStatus("v6 online local 0 0 0 0 0 right none pointer-placement\n")->input == InputNotice::Placement);
    assert(!canShowInputHint(parseStatus("v6 online local 0 0 0 0 0 left pending input-denied\n").value()));
    assert(!canShowInputHint(parseStatus("v6 online local 0 0 0 1 0 left none elevated-input\n").value()));
    assert(!canShowInputHint(parseStatus("v6 disconnected local 0 0 0 0 0 left none elevated-input\n").value()));
    assert(!parseStatus("v6 online local 0 0 0 0 0 legacy none\n"));
    assert(!parseStatus("v6 online local 0 0 0 0 0 legacy none unknown\n"));
    assert(!parseStatus("v5 online local 0 0 0 0 0 legacy none elevated-input\n"));
    assert(transferLabel(TransferNotice::Received) == L"文件已接收");
    assert(!parseStatus("v4 online local 0 0 0 0 0 diagonal\n"));
    assert(!parseStatus("v1 online local 0 0 trailing"));
    assert(!parseStatus("v2 online local 0 0"));
    assert(!parseStatus("v1 online local 2 0"));
    assert(!parseStatus("v1 online other 0 0"));
    assert(!parseStatus("v1 invalid local 0 0"));
    assert(appearance(local, false, false) == Appearance::Visible);
    assert(appearance(switching, false, false) == Appearance::Visible);
    assert(appearance(remote, false, false) == Appearance::Hidden);
    assert(appearance(disconnected, false, false) == Appearance::Hidden);
    assert(appearance(local, true, false) == Appearance::Hidden);
    assert(appearance(local, false, true) == Appearance::Dimmed);
    assert(appearance(typing, false, false) == Appearance::Visible);
    assert(trayLabel(switching) == L"正在交接键鼠");
    assert(trayLabel(remote) == L"键鼠在对侧设备");
    assert(locked.locked && trayLabel(locked) == L"已锁定到对侧设备");
    assert(!parseStatus("v2 online local 0 0 2"));
    assert(paused.paused && trayLabel(paused) == L"已暂停共享" && trayLabel(paused,true) == L"我先歇会儿。");
    assert(trayLabel(disconnected) == L"设备连接已断开" && trayLabel(disconnected,true) == L"暂时联系不上另一台电脑了。");
    assert(peerPaused.peerPaused && trayLabel(peerPaused) == L"对侧已暂停键鼠共享");
    for (unsigned language=0;language<std::size(native_translations::codes);++language) {
        native_language::language().store(language);
        assert(trayLabel(peerPaused,true) == trayLabel(peerPaused,false));
        assert(trayLabel(disconnected,true) != trayLabel(disconnected,false));
        assert(trayLabel(paused,true) != trayLabel(paused,false));
        for (auto reason : {"input","ready","preparing","failed"}) {
            const auto pet = hintLabel(reason,warning,true), plain = hintLabel(reason,warning,false);
            assert(!pet.empty() && !plain.empty() && pet != plain);
            for (const auto& text : {pet,plain}) {
                assert(text.size() < 192 && text.find(L"{0}") == text.npos);
                if (reason == std::string_view("ready")) assert(text.find(L"Ctrl+V") != text.npos);
                if (reason == std::string_view("input")) {
                    const auto line = text.find(L'\n');
                    assert(line > 0 && line != text.npos && line == text.rfind(L'\n') && line+1 < text.size());
                    assert(text.find(L"Alt") != text.npos && text.find(L"Tab") != text.npos);
                }
            }
        }
    }
    native_language::language().store(0);
    assert(!parseStatus("v3 online local 0 0 0 1"));
    assert(canPasteFile(local, false));
    assert(!canPasteFile(local, true));
    assert(!canPasteFile(remote, false));
    assert(!canPasteFile(switching, false));
    assert(!canPasteFile(disconnected, false));
    assert((arrivalOffset(LayoutEdge::Left, 7) == ArrivalOffset{-7, 0}));
    assert((arrivalOffset(LayoutEdge::Right, 7) == ArrivalOffset{7, 0}));
    assert((arrivalOffset(LayoutEdge::Up, 7) == ArrivalOffset{0, -7}));
    assert((arrivalOffset(LayoutEdge::Down, 7) == ArrivalOffset{0, 7}));
    assert((arrivalOffset(LayoutEdge::Blocked, 7) == ArrivalOffset{0, 0}));
    auto arrived = local;
    arrived.edge = LayoutEdge::Down;
    assert(shouldAnimateArrival(remote, arrived, true));
    assert(!shouldAnimateArrival(remote, arrived, false));
    assert(!shouldAnimateArrival(local, arrived, true));
    arrived.typing = true;
    assert(!shouldAnimateArrival(remote, arrived, true));

    const std::string firstId(32,'a'), secondId(32,'b');
    const auto big=parsePasteProgress(firstId+" 3221225472 10737418240 1048576 64 文档\n");
    assert(big.size()==1 && big[0].count==64 && big[0].percent()==30 && big[0].remaining()==7*1024);
    assert(hintLabel("limit",local,true)==L"文件数量或大小超限");
    assert(hintLabel("source",local,false)==L"文件不可用，请重新复制");
    assert(hintLabel("space",local,true)==L"收件磁盘空间不足");
    assert(hintLabel("attachment-limit",local,false)==L"附件最多 16 项，共 1 GiB");
    const auto firstLine=firstId+" 9 10 2 1 报表 1.png\n";
    const auto secondLine=secondId+" 0 0 0 0 \n";
    PasteSnapshot snapshot{L"a",parsePasteProgress(firstLine+secondLine)};
    assert(snapshot.tasks.size()==2 && snapshot.tasks.front().name=="报表 1.png");
    assert(snapshot.tasks.front().percent()==90 && snapshot.tasks.front().remaining()==1);
    assert(snapshot.tasks.back().percent()==-1 && snapshot.tasks.back().remaining()==0);
    assert(snapshot.tasks.back().name.empty());
    assert(snapshot.contains(L"a",firstId) && !snapshot.contains(L"b",firstId));
    snapshot.tasks.erase(snapshot.tasks.begin());
    assert(!snapshot.contains(L"a",firstId) && snapshot.contains(L"a",secondId));
    for (const auto& invalid : {firstLine+firstLine,firstLine+secondId+" 1 2 3 4 t",firstId+" 1 2 3 4\n",
         firstId+" 11 10 1 1 x\n",firstId+" 1 -1 0 1 x\n",firstId+" 0 2 18446744073709551616 1 x\n",
         std::string(32,'A')+" 1 1 1 1 x\n"}) assert(parsePasteProgress(invalid).empty());
    assert(parsePasteProgress(firstId+" 1 2 0 1 a/b\n").front().name.empty());
    assert(parsePasteProgress(firstId+" 0 18446744073709551615 2 1 x\n").front().remaining()==(1ULL<<63));
    std::string many;
    for (char ch='0';ch<='7';++ch) many+=std::string(32,ch)+" 1 1 1 1 t\n";
    assert(parsePasteProgress(many).size()==8 && parsePasteProgress(many+firstLine).empty());

    using screen_edge::Bounds;
    using screen_edge::Edge;
    const Bounds screen{0, 0, 1920, 1080};
    const Bounds area{0, 24, 1920, 1032};
    assert(screen_edge::opposite(Edge::Up) == Edge::Down);
    assert(screen_edge::touches(Edge::Up, {700, 32}, area, 10));
    assert(!screen_edge::touches(Edge::Down, {700, 1010}, area, 10));
    assert(screen_edge::crosses(Edge::Up, {700, -1}, screen));
    assert(screen_edge::crosses(Edge::Down, {700, 1080}, screen));
    assert(!screen_edge::crosses(Edge::Down, {700, 1079}, screen));
    assert(screen_edge::fraction(Edge::Down, {1919, 1079}, screen) == 10000);
    const auto above = screen_edge::landing(Edge::Up, 3500, screen, area, 18);
    const auto below = screen_edge::landing(Edge::Down, 3500, screen, area, 18);
    assert(above.x == below.x && above.y == 42 && below.y == 1013);
    assert(screen_edge::strip(Edge::Up, area, 34).contains(above));
    assert(screen_edge::strip(Edge::Down, area, 34).contains(below));
}
