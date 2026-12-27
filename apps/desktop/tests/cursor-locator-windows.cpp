// SPDX-License-Identifier: MPL-2.0
#include "../native/windows/CursorLocator.hpp"
#include "../../../prototypes/dual-device-native/windows/EdgeGeometry.hpp"
#include <array>
#include <cassert>
#include <cstdio>
#include <string>

static void skins() {
    using namespace cursor_locator;
    assert(parseSkin("cursor-locator 0") == Skin::off && !filename(Skin::off));
    assert(parseSkin("cursor-locator 1") == Skin::black);
    constexpr std::pair<Skin, std::string_view> choices[] = {
        {Skin::black, "black"}, {Skin::orangeWhite, "orangeWhite"}, {Skin::shorthair, "shorthair"},
        {Skin::siamese, "siamese"}, {Skin::oddWhite, "oddWhite"}, {Skin::tuxedo, "tuxedo"},
        {Skin::ragdoll, "ragdoll"}, {Skin::bengal, "bengal"}, {Skin::lihua, "lihua"}, {Skin::ring, "ring"}
    };
    static_assert(std::size(choices) == std::size(artwork));
    for (auto [choice, id] : choices) {
        assert(parseSkin("cursor-locator 1 " + std::string(id)) == choice);
        const auto expected = choice == Skin::black ? L"CursorLocator.png" :
            L"CursorLocator-" + std::wstring(id.begin(), id.end()) + L".png";
        assert(filename(choice) && filename(choice) == expected);
    }
    for (auto bad : {"", " 1", "1 ", "1 off", "1 ring ", "1  black", "0 ring", "1 Ring",
                     "1 ../ring", "1 black.png", "1 black extra", "1 ../../CursorLocator.png"})
        assert(!parseSkin("cursor-locator " + std::string(bad)));
    assert(!parseSkin(std::string("cursor-locator 1 black") + '\0'));
}

static void extendedDisplays() {
    using namespace cursor_locator;
    using screen_edge::Bounds;
    constexpr Bounds center{0,0,2560,1440};
    constexpr Bounds clone{0,0,2560,1440};
    constexpr Bounds left{-1920,120,0,1200};
    constexpr Bounds right{2560,-160,4480,920};
    constexpr Bounds up{652,-982,2164,0};
    constexpr Bounds down{682,1440,2194,2422};
    constexpr Bounds desktop[]{center,clone,left,right,up,down};
    using screen_edge::Edge;
    assert(left.contains(beyondDisplay(Edge::Left,{0,120},center)));
    assert(!left.contains(beyondDisplay(Edge::Left,{0,119},center)));
    assert(right.contains(beyondDisplay(Edge::Right,{2559,919},center)));
    assert(!right.contains(beyondDisplay(Edge::Right,{2559,920},center)));
    assert(up.contains(beyondDisplay(Edge::Up,{652,0},center)));
    assert(!up.contains(beyondDisplay(Edge::Up,{651,0},center)));
    assert(down.contains(beyondDisplay(Edge::Down,{2193,1439},center)));
    assert(!down.contains(beyondDisplay(Edge::Down,{2194,1439},center)));
    ScreenTracker<Bounds> tracker;
    auto move = [&](long x, long y) {
        for (auto bounds : desktop)
            if (bounds.contains({x,y})) return tracker.moved(bounds);
        return tracker.moved({});
    };
    // No event on first sample, mirror, same screen or out-of-bounds hook coordinates.
    assert(!move(100,550));
    assert(!tracker.moved(clone));
    assert(!move(1111,555));
    assert(!move(-10,-5));
    for (int i=0; i<100; ++i) {
        assert(move(-1,500) && !move(-1919,900) && move(0,500));
        assert(move(2560,100) && move(2559,100));
        assert(move(990,-1) && move(990,0));
        assert(move(1500,1440) && move(1500,1439));
    }
    // Reconfiguration, warp and initial remote placement only establish a baseline.
    tracker.reset();
    assert(!move(-1900,200));
    tracker.reset(down);
    assert(!move(1200,1460));
    assert(move(1200,1400));
    tracker.reset(right);
    assert(!move(2578,15));
    assert(move(2500,15));
    // Skipping an animation still advances the baseline. Releasing or enabling
    // on the new screen never plays a stale crossing.
    assert(move(2580,15) && trigger(true,true,true) == Result::drag);
    assert(!move(2600,15));
    assert(move(2500,15) && trigger(false,false,true) == Result::disabled);
    assert(!move(2450,15));
    assert(move(1500,1460) && trigger(true,false,true) == Result::play);
    assert(trigger(true,false,false) == Result::position);
}

static void diagnostics() {
    using namespace cursor_locator;
    constexpr int duration = Timeline{}.duration();
    const Request first{42,1,Source::remote,Result::play};
    const Request click{42,1,Source::remote,Result::cancelled};
    const Request replacement{42,2,Source::remote,Result::play};
    const Request other{42,1,Source::local,Result::play};
    assert(first != click && first.sameAttempt(click));
    assert(!first.sameAttempt(replacement) && !first.sameAttempt(other));
    const Request wrap{0xfffffff0u,1,Source::home,Result::play};
    assert(frameAt(1u - wrap.start,false).index == 4);
    assert(first.active() && !click.active());
    // A failed warp may resume only on a matching real move before the
    // fade. Do not revive a stale attempt after a click or a mode change.
    for (auto source : {Source::home, Source::remote, Source::local}) {
        const bool peer = source != Source::home;
        Request delayed{wrap.start, 1, source, Result::position};
        assert(delayed.active() && !delayed.playing());
        assert(delayed.mayResume(peer, 1));
        assert(!delayed.mayResume(!peer, 1));
        assert(delayed.mayResume(peer, delayed.start + 800));
        assert(!delayed.mayResume(peer, delayed.start + 801));
        for (auto action : {Result::resumed, Result::play, Result::cancelled, Result::drag,
                            Result::idle, Result::disabled}) {
            delayed.action = action;
            assert(!delayed.mayResume(peer, 1));
        }
    }

    Attempt attempt;
    assert(attempt.cancelled() == Result::cancelled);
    assert(attempt.outcome() == Result::timeout);
    assert(attempt.submitted(0));
    assert(attempt.cancelled() == Result::interrupted);
    assert(attempt.outcome() == Result::timeout);
    for (unsigned ms = 17; ms < duration; ms += 17) assert(!attempt.submitted(ms));
    assert(attempt.outcome() == Result::completed);
    for (auto failure : {Result::position,Result::draw,Result::window,Result::layer}) {
        for (int n : {0, 1, 6, 71}) {
            Attempt interrupted;
            for (int i = 0; i < n; ++i) interrupted.submitted(i * 17);
            interrupted.failed(failure);
            assert(interrupted.outcome() == failure);
            assert(interrupted.cancelled() == (n ? Result::interrupted : Result::cancelled));
        }
        Attempt temporary;
        temporary.failed(failure);
        for (unsigned ms = 100; ms <= 1100; ms += 100)
            assert(temporary.submitted(ms) == (ms == 100));
        assert(temporary.outcome() == Result::recovered);
        temporary.failed(failure);
        assert(temporary.outcome() == failure);
        assert(!temporary.submitted(1150));
        assert(temporary.outcome() == Result::recovered);
    }
    auto play = [](std::initializer_list<unsigned> times) {
        Attempt sample;
        for (auto time : times) sample.submitted(time);
        return sample.outcome();
    };
    assert(play({0,200,400,600,800,1000}) == Result::completed);
    assert(play({0,100,200,800,900,1000}) == Result::recovered);
    assert(play({350,450,550,650,750,850,950,1050}) == Result::recovered);
    assert(play({0,100,200,300,400,999}) == Result::timeout);
    assert(play({0,250,500,750,1000,1150}) == Result::timeout);
    assert(play({0,200,400,600,1000}) == Result::timeout);
    assert(play({1184}) == Result::timeout);
    assert(play({800,880,960,1040,1120,1199}) == Result::timeout);
    assert(play({780,860,940,1020,1100,1180}) == Result::recovered);
}

static void lightRing() {
    using namespace cursor_locator;
    constexpr Timeline ring{true};
    static_assert(ring.duration() == 720 && ring.lastStart() == 320);
    static_assert(Timeline{}.duration() == 1200 && Timeline{}.lastStart() == 800);
    // A transparent pet tile must not detect the visible tile directly beside it.
    std::array<std::uint32_t, tile * 2> row{};
    row[tile] = 0xff000000u;
    row[0] = 0x00ffffffu;
    assert(!hasInk(row.data(), tile, 1));
    row[tile - 1] = 0x01000000u;
    assert(hasInk(row.data(), tile, 1) && !hasInk(row.data(), tile, 24));
    row[tile - 1] = 0x18000000u;
    assert(hasInk(row.data(), tile, 24));

    assert(frameAt(-1, false, ring).alpha == 0);
    assert(frameAt(0, false, ring).alpha == 158);
    assert(frameAt(56, false, ring).alpha == 250);
    assert(frameAt(86, false, ring).alpha == 250);
    assert(frameAt(403, false, ring).alpha == 125);
    assert(frameAt(719, false, ring).alpha == 0);
    assert(frameAt(720, true, ring).alpha == 0);
    assert(frameAt(720, false, ring).alpha == 0);
    unsigned lastAlpha = 0;
    for (int ms = 0; ms < 720; ++ms) {
        const auto pose = frameAt(ms, false, ring), still = frameAt(ms, true, ring);
        assert(pose.index == ms / 10 && pose.index < columns * rows);
        assert(still.index == 18 && pose.alpha == still.alpha);
        if (ms <= 56) assert(pose.alpha >= lastAlpha);
        else assert(pose.alpha <= lastAlpha);
        lastAlpha = pose.alpha;
    }

    Request pending{0xfffffff0u, 1, Source::remote, Result::position};
    assert(pending.mayResume(true, pending.start + 320, ring));
    assert(!pending.mayResume(true, pending.start + 321, ring));
    assert(!ring.expired(320, true) && ring.expired(321, true));
    assert(!ring.expired(719, false) && ring.expired(720, false));
    assert(!Timeline{}.expired(720, false));

    for (bool reduced : {false, true}) {
        Attempt played;
        for (unsigned ms = 0; ms < ring.duration(); ms += 17)
            if (frameAt(ms, reduced, ring).alpha) played.submitted(ms);
        assert(played.outcome(ring) == Result::completed);
        assert(played.outcome() == Result::timeout);
        played.failed(Result::layer);
        assert(played.outcome(ring) == Result::layer);
    }
    Attempt repaired;
    repaired.failed(Result::position);
    for (unsigned ms : {120, 180, 240, 300, 360, 420, 519}) repaired.submitted(ms);
    assert(repaired.outcome(ring) == Result::timeout);
    repaired.submitted(520);
    assert(repaired.outcome(ring) == Result::recovered);
    Attempt late;
    for (unsigned ms : {320, 380, 440, 500, 560, 620, 700}) late.submitted(ms);
    assert(late.outcome(ring) == Result::timeout);
}

static void foregroundOrder() {
    using cursor_locator::foregroundAbove;
    // Fewer handles are nearer the top. A hidden or unrelated foreground
    // does not occur above the popup. Concurrent changes may form a cycle.
    const auto above = [](int w) { return w - 1; };
    assert(foregroundAbove(3, 2, above));
    assert(foregroundAbove(3, 1, above));
    assert(!foregroundAbove(1, 2, above));
    assert(!foregroundAbove(3, 4, above));
    assert(!foregroundAbove(3, 1, [](int w){ return w; }));
    assert(!foregroundAbove(3, 1, [](int w){ return w == 3 ? 4 : 3; }));
    int calls = 0;
    assert(!foregroundAbove(3, 1, [&](int w){ ++calls; return w == 5 ? 4 : w + 1; }));
    assert(calls == 32);
}

int main() {
    foregroundOrder();
    using namespace cursor_locator;
    constexpr int duration = Timeline{}.duration();
    skins();
    extendedDisplays();
    diagnostics();
    lightRing();

    // Accept plain returns only after the origin was actually sending.
    for (unsigned mask = 0; mask < 32; ++mask)
        assert(returning(mask & 1, mask & 2, mask & 4, mask & 8, mask & 16) == (mask == 1));

    assert(frameAt(0,false).index == 4 && frameAt(0,false).alpha == 255);
    assert(frameAt(200,false).index == 12);
    int last = 4;
    int staticAlpha = 255;
    for (int ms = 0; ms < duration; ++ms) {
        auto moving = frameAt(ms, false);
        assert(moving.index >= last && moving.index <= last + 1 && moving.alpha == 255);
        assert(moving.index >= 0 && moving.index < columns * rows);
        auto still = frameAt(ms, true);
        assert(still.index == 18 && still.alpha <= staticAlpha);
        if (ms <= 800) assert(still.alpha == 255);
        last = moving.index;
        staticAlpha = still.alpha;
    }
    assert(last == 71);
    assert(frameAt(1000, true).alpha == 128);
    for (bool reduced : {true,false})
        for (int ms : {-1, duration, duration + 1000}) assert(frameAt(ms, reduced).alpha == 0);

    unsigned samples = 0;
    for (const int dpi : {96,120,144,168,192,216,240,288,384}) {
        const auto px = [dpi](int dip) { return (dip * dpi + 48) / 96; };
        for (const long right : {-1920L,0L,2560L}) {
            for (const long y : {-900L,0L,947L}) {
                bool mirrored = false;
                for (const int dip : {80,55,53,18,0,60,68,71,61,80}) {
                    long x = right - px(dip);
                    auto p = placement(x, y, right, dpi, mirrored);
                    assert(p.size == dpi);
                    assert(p.y + px(40) == y);
                    assert(p.x + (p.mirrored ? dpi - px(36) : px(36)) == x);
                    if (dip < 54) assert(p.mirrored);
                    else if (dip >= 70) assert(!p.mirrored);
                    else assert(p.mirrored == mirrored);
                    mirrored = p.mirrored;
                    ++samples;
                }
            }
        }
    }
    std::printf("Cursor locator: 10 skins, %u placements, 32 return states, 720/1200 ms, reduced motion, "
        "800 display crossings, landing retries and playback diagnostics passed\n", samples);
}
