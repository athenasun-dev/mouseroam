// SPDX-License-Identifier: MPL-2.0
// No real clipboard or chat applications are accessed by these policy checks.
#include "../native/windows/AttachmentPaste.hpp"
#include "../../../prototypes/dual-device-native/windows/EdgeGeometry.hpp"
#include <cassert>
#include <cstdio>
#include <vector>

int main() {
    using namespace attachment;
    PasteReceipt receipt;
    receipt.begin("preparing",L"desk-a","",10);
    assert(receipt.json()==R"({"reason":"preparing"})");
    assert(!receipt.relocate("preparing",L"desk-a","pet"));
    receipt.begin("ready",L"desk-a","pointer",20);
    assert(receipt.json()==R"({"reason":"ready","hint":"pointer","revision":20})");
    assert(!receipt.relocate("ready",L"desk-a","pointer"));
    assert(!receipt.relocate("input",L"desk-a","pet"));
    assert(!receipt.relocate("ready",L"desk-b","pet"));
    assert(receipt.relocate("ready",L"desk-a","pet"));
    assert(receipt.json()==R"({"reason":"ready","hint":"pet","revision":20})");
    assert(receipt.relocate("ready",L"desk-a","pointer"));
    assert(!receipt.relocate("ready",L"desk-a","missed"));
    receipt.begin("failed",L"desk-b","pet",20);
    assert(receipt.relocate("failed",L"desk-b","pointer"));
    assert(receipt.json()==R"({"reason":"failed","hint":"pointer","revision":21})");
    receipt.begin("ready",L"desk-b","missed",30);
    assert(!receipt.relocate("ready",L"desk-b","pointer"));
    receipt.begin("changed",L"desk-b","",40);
    assert(receipt.json()==R"({"reason":"changed"})");
    assert(!receipt.relocate("ready",L"desk-b","pet"));
    assert(eligibleKey(false,0));
    assert(eligibleKey(true,0x43535052)); // Mac keyboard forwarded by WinInput.
    assert(!eligibleKey(true,0));
    assert(!eligibleKey(true,historyMarker));
    assert(!eligibleKey(false,historyMarker));
    for (unsigned inserted=0; inserted<=4; ++inserted) {
        std::vector<unsigned> releases;
        const bool requested = sendHistoryShortcut([&](unsigned offset,unsigned count) {
            if (count == 4) { assert(offset == 0); return inserted; }
            assert(count == 1 && offset >= 2);
            releases.push_back(offset);
            return 1U;
        });
        assert(requested == (inserted >= 2));
        if (inserted == 2) assert((releases == std::vector<unsigned>{2,3}));
        else if (inserted == 1 || inserted == 3) assert((releases == std::vector<unsigned>{3}));
        else assert(releases.empty());
    }
    std::vector<unsigned> attempted;
    assert(sendHistoryShortcut([&](unsigned offset,unsigned count) {
        if (count == 4) return 2U;
        attempted.push_back(offset);
        return offset == 2 ? 0U : 1U;
    }));
    assert((attempted == std::vector<unsigned>{2,2,3}));
    // Physical Windows and bridged Mac shortcuts have identical semantics.
    // First press only prepares. Even if the file arrives before the first
    // key-up, holding V must never trigger another clipboard request.
    const Selection pending{std::string(32,'a'),L"desk-a",33};
    for (bool bridged : {false,true}) {
        for (bool quick : {false,true}) {
            PasteKey key;
            unsigned sequence=pending.sequence;
            unsigned requests=0, native=0;
            auto press = [&](bool release) {
                assert(eligibleKey(bridged,bridged ? inputMarker : 0));
                return key.handle(release,[&]{
                    if (shortcutRoute(false,pending,sequence,false)==Route::Prepare) {
                        ++requests;
                        return true;
                    }
                    ++native;
                    return false;
                });
            };
            assert(press(false));
            assert(requests==1 && native==0);
            if (quick) ++sequence;
            assert(press(false) && press(true));
            if (!quick) ++sequence;
            assert(requests==1 && native==0);
            assert(!press(false) && !press(true));
            assert(!press(false) && !press(true));
            assert(requests==1 && native==2);
        }
    }
    for (int command : {227,231}) {
        screen_edge::EditingKeys edits;
        std::array<bool,232> injected{}, local{};
        unsigned pasted=0;
        auto emit = [&](int usage,bool down) {
            injected[usage]=down;
            if (down && usage==25) {
                assert(injected[224] && !injected[227] && !injected[231]);
                ++pasted;
            }
        };
        auto mask = [] {};
        emit(command,true);
        edits.forward(25,true,8,true,injected,local,emit,mask);
        edits.forward(25,false,8,true,injected,local,emit,mask);
        assert(edits.restored(command));
        emit(command,false);
        assert(pasted==1 && !injected[25] && !injected[224]);
    }
    assert(shortcutRoute(false,pending,33,false)==Route::Prepare);
    assert(shortcutRoute(false,pending,34,false)==Route::System); // local copy / second Ctrl+V
    assert(shortcutRoute(false,pending,0,false)==Route::System);
    assert(shortcutRoute(false,std::nullopt,33,false)==Route::System);
    assert(shortcutRoute(false,pending,33,true)==Route::System); // explicit exclusion
    assert(shortcutRoute(true,pending,33,true)==Route::Folder);
    assert(shortcutRoute(true,std::nullopt,33,false)==Route::Folder);
    for (auto exe : {L"DingTalk.exe",L"ChatGPT.exe",L"EXAMPLE-Mail.exe",L"samplechat.exe",L"Chrome.exe"})
        assert(candidateApp(lower(exe)));
    for (auto exe : {L"explorer.exe",L"mouseroam.exe",L"cmd.exe",L"windowsterminal.exe",
        L"powershell.exe",L"mstsc.exe",L"keepassxc.exe",L"notepad.exe",L"conhost.exe",L"bad.exe.test"})
        assert(!candidateApp(exe));
    Selection ticket{std::string(32,'e'),L"desk",17};
    assert(allowed(ticket,ticket,true));
    assert(!allowed(ticket,ticket,false));
    auto other = ticket;
    other.sequence++;
    assert(!allowed(ticket,other,true));
    other = ticket;
    other.space += L"x";
    assert(!allowed(ticket,other,true));
    other = ticket;
    other.id[0]='a';
    assert(!allowed(ticket,other,true));

    const auto file=[](std::wstring_view path){ return !path.ends_with(L"folder"); };
    for (const auto* invalid : {L"",L"file",L"C:",L"\\\\other\\share\\file",L"C:\\a\\..\\b",
         L"C:\\name:stream",L"C:\\folder",L"C:\\tmp\\",L"C:\\tmp\\a."})
        assert(!validatePaths(invalid,file));
    const std::wstring root = L"C:\\tmp\\mouseroam-attachments-0123456789abcdef12345678\\";
    const std::wstring job = root + L"job-abc123\\";
    assert(!validatePaths(root + L"job-abc12_\\a",file));
    assert(!validatePaths(job + L"x\\b",file));
    assert(!validatePaths(job + L"test" + L'\0' + root + L"job-abc456\\b",file));
    assert(!validatePaths(L"C:\\tmp\\outside.txt",file));
    std::wstring list;
    for (int i=0; i<17; ++i) {
        if (i) list += L'\0';
        list += job + L"文档 "+std::to_wstring(i)+L".txt";
        assert(validatePaths(list,file)==(i<16));
        assert(!validatePaths(list+L'\0',file));
    }
    assert(!validatePaths(job+L"test"+L'\0'+job+L"folder",file));
    std::puts("PASS Windows attachment preparation, native second paste, held keys, folders, exclusions, selection and paths");
}
