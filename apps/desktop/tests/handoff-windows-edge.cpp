// SPDX-License-Identifier: MPL-2.0
#include "../../../prototypes/dual-device-native/windows/EdgeGeometry.hpp"
#include <cassert>
#include <vector>

static void policies() {
    using namespace screen_edge;
    HandoffPolicy policy;
    std::array<bool, 232> keys{};
    auto trigger = [&](bool drag = false, bool physical = true) {
        return policy.trigger(keys, drag, [&](int) { return physical; });
    };
    assert(trigger() == 0);
    keys[224] = true;
    assert(trigger() < 0);
    keys = {};
    policy.mode = 2;
    assert(trigger() < 0 && trigger(true) == 0);
    assert(policy.decodeApps("R2FtZSBOYW1lLmV4ZQrnvJbovpHlmag=") == "Game Name.exe\n编辑器");
    assert(policy.decodeApps("eA==") == "x" && policy.decodeApps("-") == "");
    assert(!policy.decodeApps("a?") && !policy.decodeApps("AA==") && !policy.decodeApps("A=AA"));
    assert(!policy.decodeApps(std::string(1372, 'A')));
    for (int mode = 3; mode <= 5; ++mode) {
        policy.mode = mode;
        const auto left = mode + 221;
        assert(trigger() < 0 && trigger(true) == 0);
        keys[left] = true;
        assert(trigger() == left && trigger(false, false) < 0 && trigger(true) < 0);
        assert(policy.stillEligible(keys, left) && !policy.stillEligible(keys, 0));
        keys[4] = true;
        assert(trigger() < 0 && !policy.stillEligible(keys, left));
        keys[4] = false;
        keys[left+4] = true;
        assert(trigger() < 0);
        keys[left] = false;
        assert(trigger() == left+4);
        keys = {};
        assert(policy.stillEligible(keys, left));
        keys[left+1] = true;
        assert(trigger() < 0);
        keys = {};
    }
    const Bounds screen{-1920,100,0,1180};
    assert(coversScreen(screen, screen));
    assert(!coversScreen({0,100,1920,1180}, screen));
    assert(!coversScreen({-1920,100,0,1140}, screen));
}

static void shortcuts() {
    using namespace screen_edge;
    for (int key : {4, 6, 25, 27, 29}) {
        EditingKeys edits;
        std::array<bool, 232> injected{}, local{};
        std::vector<int> events;
        auto emit = [&](int code, bool down) {
            events.push_back(down ? code : -code);
            injected[code] = down;
        };
        auto send = [&](int usage, bool down, bool convert = true) {
            edits.forward(usage, down, HistoryBinding::modifiers(injected), convert, injected,
                          local, emit, [&] { events.push_back(0); });
        };
        injected[227] = true;
        send(key, true);
        assert((events == std::vector<int>{0,-227,224,key,-224,227}));
        assert(injected[227] && injected[key] && !injected[224] && edits.restored(227));
        events.clear();
        send(key, true, false);
        assert((events == std::vector<int>{0,-227,224,key,-224,227}));
        injected[227] = false;
        edits.forget(227);
        send(key, false, false);
        assert(!injected[key] && !edits.held(key) && !edits.restored(227));
        events.clear();
        injected[231] = true;
        send(key, true, false);
        send(key, false, true);
        assert((events == std::vector<int>{key,-key}));
        events.clear();
        injected[226] = true;
        send(key, true);
        send(key, false);
        assert((events == std::vector<int>{key,-key}));
        events.clear();
        injected[226] = false;
        local[231] = true;
        send(key, true);
        send(key, false);
        assert(events.empty());
        local[231] = false;
        local[224] = true;
        send(key, true);
        send(key, false);
        assert((events == std::vector<int>{0,-231,key,231,-key}));
        events.clear();
        injected[225] = true;
        local[224] = false;
        send(29, true);
        assert((events == std::vector<int>{0,-231,-225,224,28,-224,225,231}));
        events.clear();
        send(28, true); // Native Y must not release Cmd+Shift+Z's synthetic Y.
        send(28, false);
        assert(injected[28] && events.empty());
        injected[231] = injected[225] = false;
        send(29, false, false);
        assert(!injected[28] && !injected[29] && (events == std::vector<int>{-28}));
    }
}

static void petActivity() {
    screen_edge::LocalPetActivity pet;
    for (int i = 0; i < 40; ++i) assert(!pet.move(i % 2 ? -6 : 6, 0, 12, i * 10));
    assert(!pet.move(6, 0, 12, 400));
    assert(!pet.move(6, 0, 12, 700));
    assert(pet.move(6, 0, 12, 800));
    assert(!pet.move(-20, 0, 12, 860));
    assert(!pet.action(1050));
    assert(pet.action(1110));
    pet = {};
    assert(pet.action(1120));
    assert(!pet.move(0, 12, 18, 1500));
    assert(pet.move(0, 6, 18, 1510));
}

static void ordinaryPrivileges() {
    using namespace screen_edge;
    using Level = ForegroundAccess;
    assert(compareIntegrity(8192, 12288) == Level::higher);
    assert(compareIntegrity(8192, 8192) == Level::ordinary);
    assert(compareIntegrity(8192, 4096) == Level::ordinary);
    assert(compareIntegrity({}, 8192) == Level::unknown);
    assert(compareIntegrity(8192, {}) == Level::unknown);
    for (auto access : {Level::higher, Level::ordinary, Level::unknown}) {
        ReleaseCheck key;
        assert(!reliableInputState(false, access));
        const auto valid = reliableInputState(true, access);
        assert(!key.confirm(true, false, valid, 100));
        assert(key.confirm(true, false, valid, 225) == (access == Level::ordinary));
        assert(!key.confirm(true, false, false, 350));
        assert(!key.confirm(true, false, true, 475));
        assert(key.confirm(true, false, true, 600));
    }
    ButtonCycle cycle;
    assert(!cycle.end(1));
    cycle.begin(1);
    assert(!cycle.end(2));
    cycle.begin(0);
    assert(!cycle.end(0));
    cycle.begin(1);
    cycle.begin(2);
    assert(!cycle.end(2));
    cycle.begin(3);
    assert(cycle.end(3) && !cycle.end(3));
    cycle.begin(4);
    cycle = {}; // New local press invalidates an outstanding raw release.
    assert(!cycle.end(4));
    bool held = false;
    assert(!recordInjection(held, true, false) && !held);
    assert(recordInjection(held, true, true) && held);
    assert(!recordInjection(held, false, false) && held);
    assert(recordInjection(held, false, true) && !held);
    assert(placedPointer({-100, 24}, {-99, 23}));
    assert(!placedPointer({-100, 24}, {0, 24}));
    assert(!placedPointer({-100, 24}, {-100, 26}));
}

static void edgeHintProbe() {
    using namespace screen_edge;
    constexpr Bounds display{-1600,0,0,900};
    constexpr Point inside{-800,450};
    for (const auto side : {Edge::Left,Edge::Right,Edge::Up,Edge::Down}) {
        EdgeHintProbe probe;
        const Point tip = horizontal(side) ? Point{leading(side) ? -1600 : -1,450}
                                          : Point{-800,leading(side) ? 0 : 899};
        auto sample = [&](Point point, unsigned ms, unsigned pid=1, bool valid=true) {
            return probe.observe(pid,side,display,point,valid,ms);
        };
        assert(!sample(tip,100) && !sample(tip,350)); // already parked
        assert(!sample(inside,400) && !sample(tip,450) && !sample(tip,649));
        assert(sample(tip,650) && !sample(tip,850));
        auto near=tip;
        (horizontal(side) ? near.x : near.y) += leading(side) ? 3 : -3;
        assert(!sample(near,900) && !sample(tip,950) && !sample(tip,1150));
        assert(!sample(inside,1200) && !sample(tip,1250) && sample(tip,1450));
        assert(!sample(inside,1500) && !sample(tip,1550) && !sample(tip,1750,2));
        assert(!sample(inside,1800) && !sample(tip,1850) && !sample(tip,2050,1,false));
        assert(!sample(tip,2250) && !sample(inside,2300) && !sample(tip,2750) && !sample(tip,2950));
        const Bounds other{0,0,1600,900};
        assert(!sample(inside,3000) && !probe.observe(1,side,other,{0,0},true,3050));
        assert(!sample(tip,3100) && !sample(tip,3300));
    }
}

int main() {
    using Gate = screen_edge::DisplayGate;
    for (unsigned i=0;i<32;++i) {
        Gate gate{static_cast<Gate::Screen>(i&3),bool(i&4),bool(i&8),bool(i&16)};
        assert(gate.blocked()==bool(i&28));
        const bool expected=!(i&24) && gate.screen!=Gate::Screen::On;
        assert(gate.request(20)==expected);
        assert(!gate.request(21) && !gate.request(3019));
        assert(gate.request(3020)==expected);
        gate.observeUntil=6500;
        assert(!gate.changed(Gate::Screen::Off,4400));
        assert(gate.changed(Gate::Screen::On,4500));
        assert(!gate.changed(Gate::Screen::On,4501));
        gate.suspended=false;
        assert(gate.blocked()==bool(i&20));
        gate.locked=false;
        assert(gate.blocked()==bool(i&16));
        gate.observeUntil=7400;
        assert(!gate.changed(Gate::Screen::On,7401));
    }
    for (unsigned mask=0; mask<4; ++mask) {
        const screen_edge::LocalRepairs repaired{bool(mask&1),bool(mask&2)};
        std::vector<std::string_view> reported, expected;
        repaired.report([&](const char* reason) { reported.emplace_back(reason); });
        if (mask&1) expected.emplace_back("local-state-repaired");
        if (mask&2) expected.emplace_back("local-button-repaired");
        assert(reported == expected);
    }
    edgeHintProbe();
    ordinaryPrivileges();
    petActivity();
    policies();
    shortcuts();
    screen_edge::TouchpadMotion motion;
    assert(!motion.sample(true, 1, 0.4, 0.5, 10));
    for (int t=11; t<90; ++t) assert(!motion.sample(true, 1, 0.4 + (t%2)*0.002, 0.5, t));
    assert(motion.sample(true, 1, 0.4, 0.49, 100));
    assert(!motion.sample(false, 1, 0.5, 0.6, 101)); // lifted, palm, or unreliable report
    assert(!motion.sample(true, 1, 0.9, 0.5, 102));
    assert(!motion.sample(true, 2, 0.1, 0.3, 105));
    assert(!motion.sample(true, 2, 0.8, 0.9, 500));
    assert(!motion.sample(true, 2, 0.8, 0.9, 510));
    assert(!motion.sample(true, 2, 2.0, 0.3, 515));
    assert(!motion.sample(true, 2, 0.3, 0.2, 520));
    assert(motion.sample(true, 2, 0.31, 0.2, 530));
    screen_edge::ReleaseCheck release;
    assert(!release.confirm(true, false, true, 100));
    assert(!release.confirm(true, false, true, 150));
    assert(!release.confirm(true, true, true, 250));
    assert(!release.confirm(true, false, true, 400));
    assert(!release.confirm(true, false, false, 600));
    assert(!release.confirm(true, false, true, 850));
    assert(release.confirm(true, false, true, 975));
    assert(!release.confirm(false, false, true, 1200));
    assert(!release.confirm(true, false, true, 1400));
    assert(!release.confirm(true, false, true, 6000));
    using namespace screen_edge;
    const Bounds panel{-1920,0,0,1080}, work{-1880,0,0,1040};
    assert(returnDragBoundary(Edge::Left, {-1879,100}, panel, work)->x == -1920);
    assert(returnDragBoundary(Edge::Right, {-3,100}, panel, work)->x == -1);
    assert(returnDragBoundary(Edge::Up, {-800,4}, panel, work)->y == 0);
    assert(returnDragBoundary(Edge::Down, {-800,1037}, panel, work)->y == 1079);
    assert(!returnDragBoundary(Edge::Left, {-100,100}, panel, work));
    assert(!returnDragBoundary(Edge::Left, {-1879,1050}, panel, work));
    assert(!returnDragBoundary(Edge::Right, {5,100}, panel, work));
    HistoryBinding binding;
    assert(binding.matches(25,4) && binding.matchesRemote(25,4) && !binding.matches(25,7) && !binding.matches(25,8) && !binding.matches(25,1));
    binding.winV = true;
    assert(binding.matches(25,8) && !binding.matches(25,9));
    assert(!binding.matchesRemote(25,8));
    binding.windowsSource = true;
    assert(binding.matchesRemote(25,8));
    binding.winV = false;
    assert(!binding.matchesRemote(25,8));
    binding = {4, 30, false, false};
    assert(binding.matches(30,4) && !binding.matches(30,5) && !binding.matches(25,4));
    bool held[232]{};
    held[231] = held[227] = held[226] = true;
    assert(binding.modifiers(held) == 12);
    bool cached = true;
    assert(!repairLocalButton(cached, false, false, true));
    assert(!repairLocalButton(cached, true, true, true));
    assert(!repairLocalButton(cached, true, false, false));
    assert(cached);
    assert(repairLocalButton(cached, true, false, true));
    assert(!cached);
    assert(!repairLocalButton(cached, true, false, true));
    const Bounds display{0, 0, 3840, 2160};

    const Point parked{1920, 1080};
    assert(!cursorLeftAnchor(parked, parked));
    assert(!cursorLeftAnchor(parked, {1924, 1078}));
    assert(cursorLeftAnchor(parked, {1940, 1080}));
    assert(cursorLeftAnchor(parked, {1920, 1073}));

    assert(touches(Edge::Left, {0, 1080}, display));
    assert(!touches(Edge::Left, {1, 1080}, display));
    assert(retainsPointerHandoff(Edge::Left, {1, 1080}, display));
    assert(!retainsPointerHandoff(Edge::Left, {7, 1080}, display));
    assert(!retainsPointerHandoff(Edge::Left, {0, 2160}, display));

    assert(retainsPointerHandoff(Edge::Right, {3838, 1080}, display));
    assert(retainsPointerHandoff(Edge::Up, {1920, 1}, display));
    assert(retainsPointerHandoff(Edge::Down, {1920, 2158}, display));
    assert(!retainsPointerHandoff(Edge::Down, {1920, 2152}, display));

    PendingEdgeRetreat retreat;
    const auto observe = [&](Point point, std::uint64_t now) {
        retreat.observe(retainsPointerHandoff(Edge::Left, point, display), now);
    };
    observe({0, 1080}, 100);
    observe({7, 1080}, 106);
    assert(!retreat.confirmed(111));
    observe({2, 1080}, 115);
    assert(!retreat.confirmed(150));
    observe({16, 1080}, 200);
    observe({20, 1080}, 226);
    assert(!retreat.confirmed(231));
    assert(retreat.confirmed(232));
    // A sustained out-of-bounds hook stream is not a retreat if the
    // system cursor is still pinned at x=0 when cancellation is confirmed.
    observe({0, 1080}, 232);
    observe({-21, 1080}, 233);
    observe({-45, 1080}, 266);
    assert(retreat.confirmed(266));
    observe({0, 1080}, 266);
    assert(!retreat.confirmed(266));
    retreat = {};
    assert(!retreat.confirmed(250));

    assert(!touches(Edge::Left, {11, 1080}, display, 10));
    assert(retainsFileHandoff(Edge::Left, {11, 1080}, display, display));
    assert(!retainsFileHandoff(Edge::Left, {17, 1080}, display, display));
    assert(!retainsFileHandoff(Edge::Left, {-1, 1080}, display, display));
    const Bounds workArea{0, 0, 3840, 2112};
    assert(retainsFileHandoff(Edge::Down, {1920, 2100}, display, workArea));
    assert(!retainsPointerHandoff(Edge::Down, {1920, 2100}, display));

    PendingEdgeRetreat dragRetreat;
    dragRetreat.observe(retainsFileHandoff(Edge::Left, {17, 1080}, display, display), 300);
    assert(!dragRetreat.confirmed(302));
    dragRetreat.observe(retainsFileHandoff(Edge::Left, {0, 1080}, display, display), 310);
    assert(!dragRetreat.confirmed(335));
    dragRetreat.observe(retainsFileHandoff(Edge::Left, {30, 1080}, display, display), 340);
    assert(!dragRetreat.confirmed(371));
    assert(dragRetreat.confirmed(372));

    const auto firstMove = carryAcrossEdge(Edge::Left, {}, {-8, 3});
    assert(firstMove.x == -8 && firstMove.y == 3);
    const auto jitter = carryAcrossEdge(Edge::Left, firstMove, {2, 3});
    assert(jitter.x == -8 && jitter.y == 3);
    const auto bounded = carryAcrossEdge(Edge::Left, jitter, {-100, -200});
    assert(bounded.x == -48 && bounded.y == -45);
    const auto vertical = carryAcrossEdge(Edge::Down, {}, {-3, 9});
    assert(vertical.x == -3 && vertical.y == 9);

    // A raw push stays meaningful when the desktop cursor remains at x=0.
    assert(pushesAcrossEdge(Edge::Left, {-1, 6}));
    assert(!pushesAcrossEdge(Edge::Left, {0, 6}));
    assert(!pushesAcrossEdge(Edge::Left, {1, 6}));
    const auto alreadyClamped = initialCrossingMotion(Edge::Left, {-24, 10});
    assert(alreadyClamped.x == -12 && alreadyClamped.y == 0);
    const auto alongSeam = initialCrossingMotion(Edge::Left, {0, 40});
    assert(alongSeam.x == 0 && alongSeam.y == 0);
    const auto up = initialCrossingMotion(Edge::Up, {17, -2});
    assert(up.x == 0 && up.y == -2);
}
