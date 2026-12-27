// SPDX-License-Identifier: MPL-2.0
#include "../native/windows/LoginItem.hpp"
#include <cassert>
#include <iostream>

namespace {
using namespace login_item;
struct Memory {
    std::optional<std::wstring> value = L"";
    Approval permission = Approval::allowed;
    bool denied = false, dropChange = false;
    unsigned changes = 0;
    std::optional<std::wstring> read() const { return value; }
    Approval approval() const { return permission; }
    bool write(const std::wstring& previous, const std::wstring& command) {
        if (denied || previous != value) return false;
        if (!dropChange) value = command;
        ++changes;
        return true;
    }
    bool remove(const std::wstring& previous) { return write(previous,L""); }
};
}

int main() {
    using namespace login_item;
    assert(automatic(2,L"--login-item"));
    assert(!automatic(1,nullptr) && !automatic(3,L"--login-item") && !automatic(2,L"--page"));
    const std::wstring base = L"http://127.0.0.1:49151/";
    const auto general = base+L"#general";
    assert(canRequest(base,base,general,L"login-get",true));
    assert(canRequest(base,general,general,L"login-on",true));
    assert(canRequest(base,base,general,L"login-off",true));
    assert(!canRequest(base,general,general,L"login-off",false));
    assert(!canRequest(base,base,base+L"#clipboard-history",L"login-on",true));
    assert(!canRequest(base,general,general,L"login-on --extra",true));
    for (const auto& invalid : {base+L"other",base+L"?test",L"http://127.0.0.1:49152/"+base,
                                L"https://example.invalid/"+base}) {
        assert(!canRequest(base,invalid,general,L"login-on",true));
        assert(!canRequest(base,general,invalid,L"login-on",true));
    }

    const std::wstring path = L"C:\\My Apps\\鼠标 & 键盘\\MouseRoam.exe";
    const std::wstring expected = L"\"C:\\My Apps\\鼠标 & 键盘\\MouseRoam.exe\" --login-item";
    const std::wstring moved = L"D:\\New\\MouseRoam.exe";
    Memory store;
    assert(login_item::apply(store,path,L"login-get")==L"off" && store.changes==0);
    assert(login_item::apply(store,path,L"login-on")==L"on" && store.value==expected);
    assert(login_item::apply(store,path,L"login-on")==L"on" && store.changes==1);
    assert(login_item::apply(store,moved,L"login-get")==L"stale" && store.value==expected && store.changes==1);
    assert(login_item::apply(store,moved,L"login-on")==L"on");
    assert(store.value==L"\"D:\\New\\MouseRoam.exe\" --login-item");
    assert(login_item::apply(store,path,L"login-off")==L"off" && store.changes==3);
    assert(login_item::apply(store,path,L"login-off")==L"off" && store.changes==3);

    store.permission = approval(3);
    assert(login_item::apply(store,path,L"login-on")==L"approval");
    assert(store.permission==Approval::blocked && store.value==expected);
    assert(approval(7)==Approval::blocked && approval(6)==Approval::allowed);
    store.permission = approval(15);
    assert(login_item::apply(store,path,L"login-get")==L"approval");
    store.permission = approval(2);
    assert(login_item::apply(store,path,L"login-get")==L"on");
    store.denied = true;
    assert(login_item::apply(store,path,L"login-off")==L"error");
    assert(login_item::apply(store,moved,L"login-on")==L"error");
    assert(store.value==expected);
    store.denied = false;
    store.dropChange = true;
    assert(login_item::apply(store,moved,L"login-on")==L"error");
    assert(login_item::apply(store,path,L"login-off")==L"error");

    Memory foreign;
    for (const auto& existing : {path+L" --login-item", expected+L" --extra",
            L"\"D:\\NotMouseRoam.exe\" --login-item"+std::wstring{},expected+std::wstring(1,L'\0')+expected,
            L"\"D:\\Other.exe\" --launch \"D:\\MouseRoam.exe\" --login-item"+std::wstring{}}) {
        foreign.value = existing;
        for (const auto action : {L"login-get",L"login-on",L"login-off"})
            assert(login_item::apply(foreign,path,action)==L"error");
        assert(foreign.changes==0 && foreign.value==existing);
    }
    foreign.value = std::nullopt;
    assert(login_item::apply(foreign,path,L"login-on")==L"error" && foreign.changes==0);
    Memory unsupported;
    for (const auto& input : {L"C:\\"+std::wstring(250,L'x')+L"\\MouseRoam.exe",
            std::wstring(L"\\\\server\\share\\MouseRoam.exe"), std::wstring(L"MouseRoam.exe"),
            std::wstring(L"C:\\oops\"\r\n\\MouseRoam.exe")}) {
        assert(login_item::apply(unsupported,input,L"login-on")==L"unsupported");
        assert(unsupported.changes==0);
    }
    std::cout << "PASS: login flag, main document, explicit changes, path migration, denial and disabled startup\n";
}
