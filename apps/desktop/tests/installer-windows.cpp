// SPDX-License-Identifier: MPL-2.0
#include "../native/windows/InstallerPolicy.hpp"
#include <cassert>
#include <iostream>
using namespace installer;
using login_item::Approval;

struct Memory {
    std::optional<wstring> saved{L""};
    Approval state{Approval::allowed};
    unsigned writes{};
    bool fail{}, race{}, lost{};
    auto read() const {return saved;}
    Approval approval() const {return state;}
    bool write(const wstring& old, const wstring& next) {
        if (race) saved=L"";
        if (old!=saved || fail) return false;
        if (!lost) saved=next;
        ++writes;
        return true;
    }
    bool remove(const wstring& old) {return write(old,L"");}
};

int main() {
    const wstring root=LR"(C:\Local Apps\测试 & β\MouseRoam)";
    const auto exe=root+L"\\MouseRoam.exe";
    const wstring zip=LR"("D:\旧版本\MouseRoam.exe" --login-item)";
    const wstring installed=L"\""+exe+login_item::suffix;
    assert(folder(root,137) && folder(root+L".new-5397",137));
    for(auto bad:{L"",L"C:\\",L"C:rel",L"C:/Temp",L"C:\\a\\..\\b",L"C:\\x.\\b",L"C:\\folder ",
                  L"C:\\NUL.txt",L"C:\\aux",L"C:\\com1",L"\\\\server\\drive",L"C:\\x:y",L"C:\\x\n\\y",L"C:\\a\\b\\"})
        assert(!folder(bad,137));
    assert(!folder(root+wstring(100,'x'),137));
    std::cout<<"PASS: unicode local folder, length, devices, traversal, streams and network path rejection\n";
    Memory s;
    assert(!updateLogin(s,exe,false) && !s.writes && s.saved==L"");
    s.saved=zip;
    assert(!updateLogin(s,exe,false) && s.saved==installed && s.writes==1);
    assert(!updateLogin(s,exe,false) && s.writes==1);
    assert(!updateLogin(s,LR"(C:\Old\MouseRoam.exe)",true) && s.saved==installed);
    assert(!updateLogin(s,exe,true) && s.saved==L"" && s.writes==2);
    assert(!updateLogin(s,exe,false) && s.saved==L"" && s.writes==2);
    std::cout<<"PASS: disabled, old ZIP, repeat upgrade, uninstall scope and reinstall\n";
    for (const auto state:{Approval::unknown,Approval::blocked}) {
        Memory m{zip,state};
        assert(updateLogin(m,exe,false)==20 && !m.writes && m.saved==zip);
        m.saved=installed;
        assert(!updateLogin(m,exe,false) && !m.writes && m.state==state);
    }
    for(auto unknown:{zip+L" extra",wstring(L"foreign"),wstring(L"\"C:\\Bad.exe\" --login-item")}) {
        Memory m{unknown};
        assert(updateLogin(m,exe,false)==20 && !updateLogin(m,exe,true) && !m.writes && m.saved==unknown);
    }
    Memory race{zip},lost{zip},denied{zip},damaged{std::nullopt};
    race.race=lost.lost=denied.fail=true;
    assert(updateLogin(race,exe,false)==20 && race.saved==L"" && !race.writes);
    for(auto m:{lost,denied,damaged}) {
        auto original=m.saved;
        assert(updateLogin(m,exe,false)==20 && m.saved==original);
    }
    std::cout<<"PASS: OS block, unsupported and foreign entry, concurrent opt-out, denied write and readback failure\n";
}
