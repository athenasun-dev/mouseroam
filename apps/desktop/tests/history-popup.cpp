// SPDX-License-Identifier: MPL-2.0
#include "../native/windows/HistoryPopup.hpp"
#include <cassert>
int main() {
    using namespace history_popup;
    assert(position(400,0,1920,420,10)==410);
    assert(position(1900,0,1920,420,10)==1470);
    assert(position(-8,-1920,0,420,10)==-438);
    assert(position(-1918,-1920,0,420,10)==-1908);
    assert(position(100,0,300,300,10)==0);
    assert(matches("534",534));
    for (auto input: {"", "0","-1","4294967296","534junk","533"}) assert(!matches(input,534));
    assert(!matches("0",0));
}
