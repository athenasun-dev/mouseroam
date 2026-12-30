// SPDX-License-Identifier: MPL-2.0
// Portable checks. No window, real clipboard, settings, or network resources.
#if defined(_WIN32) && !defined(UNICODE)
#define UNICODE 1
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include "../native/windows/FileRelay.hpp"
#include <cassert>
#include <cstdio>

using namespace file_relay;

static Batch offer(char id, unsigned count=1) {
    Batch task;
    task.selection={std::string(32,id),L"workspace",42};
    task.count=count;
    return task;
}

static void releaseChecks() {
    using screen_edge::DragButton;
    using screen_edge::dragTag;
    const std::string id(32,'a'),other(32,'b');
    const auto forwarded=dragTag(DragButton::Forward,id);
    const auto returned=dragTag(DragButton::Return,id);
    const auto release=dragTag(DragButton::Release,id);
    assert(originFor(forwarded,id)==Origin::Forwarded && originFor(returned,id)==Origin::Returned);
    assert(originFor(forwarded,other)==Origin::Unknown && originFor(release,id)==Origin::Unknown);
    assert(originFor(0,"")==Origin::Unknown && originFor(attachment::inputMarker,id)==Origin::Unknown);
    const Client chat{293,51}, otherWindow{294,51}, reused{293,9};
    auto start=[&](Origin origin=Origin::Forwarded) {
        Gesture gesture{origin,release};
        gesture.present(chat);
        return gesture;
    };
    auto finish=[&](const Gesture& gesture, End end=End::Dropped) -> std::string_view {
        return gesture.outcome(end,false,false,false,false,true,chat);
    };
    for (const auto origin:{Origin::Forwarded,Origin::Returned,Origin::Unknown}) {
        for (bool injected:{false,true}) {
            for (auto tag:{std::uintptr_t{},release,dragTag(DragButton::Release,other),attachment::inputMarker}) {
                auto g=start(origin);
                g.observeUp(injected,tag);
                g.requestDrop(chat);
                const bool valid=(origin==Origin::Forwarded && injected && tag==release) ||
                    (origin==Origin::Returned && !injected && tag!=attachment::inputMarker && tag!=release);
                assert((finish(g)=="preparing")==valid);
            }
        }
    }
    // Neither a rejection nor an OLE return value proves a deliberate drop.
    // The same client must have shown feedback before a single valid up,
    // at QueryContinueDrag(DROP), and when DoDragDrop returns.
    for (const auto end:{End::Dropped,End::Cancelled,End::Error}) {
        for (unsigned mask=0; mask<1024; ++mask) {
            auto g=start();
            if (mask&1) g.present({});
            if (!(mask&2)) g.observeUp(true,release);
            if (mask&4) g.interrupt();
            if (!(mask&8)) g.requestDrop(mask&16 ? otherWindow:chat);
            const std::string_view result=g.outcome(end,mask&32,mask&64,mask&128,false,!(mask&256),mask&512?reused:chat);
            assert((result=="preparing")==(mask==0 && end!=End::Error));
        }
    }
    auto g=start();
    g.observeUp(true,release);
    g.present(otherWindow); // no post-up retargeting
    g.requestDrop(chat);
    assert(finish(g)=="preparing");
    assert(std::string_view(g.outcome(End::Dropped,false,true,true,true,false,{}))=="direct");
    assert(std::string_view(g.outcome(End::Cancelled,false,true,false,false,true,chat))=="partial");
    g.observeUp(true,release);
    assert(finish(g)=="cancelled");
    auto late=start();
    late.requestDrop(chat);
    late.observeUp(true,release);
    assert(finish(late)!="preparing");
    assert(eligibleApp(L"dingtalk.exe",0x2000,0x2000));
    assert(eligibleApp(L"chat.exe",0x2000,0x1000));
    assert(!eligibleApp(L"chat.exe",0x2000,0x2100));
    assert(!eligibleApp(L"chat.exe",0x3000,0x3000));
    assert(!eligibleApp(L"chat.exe",{},0x2000));
    assert(!eligibleApp(L"chat.exe",0x2000,{}));
    for (auto image:{L"",L"keepass.exe",L"credentialuibroker.exe",L"cmd.exe",L"explorer.exe",
                    L"mouseroam.exe",L"consent.exe",L"lockapp.exe",L"systemsettings.exe"})
        assert(!eligibleApp(image,0x2000,0x2000));
}

#ifdef _WIN32
static void oleSourceChecks() {
    // Exercise native callback sequencing without installing a hook, using a
    // real desktop, registering a drop target or loading a single user file.
    DropPhase phase=DropPhase::Dragging;
    bool invalid=false;
    unsigned releases=0;
    const auto source=new IncomingDropSource(phase,[&]{return invalid;},
        [](DWORD effect){return effect==DROPEFFECT_NONE;},[&]{++releases;});
    assert(source->GiveFeedback(DROPEFFECT_COPY)==DRAGDROP_S_USEDEFAULTCURSORS);
    assert(source->GiveFeedback(DROPEFFECT_NONE)==S_OK);
    assert(source->QueryContinueDrag(FALSE,MK_LBUTTON)==S_OK);
    assert(source->QueryContinueDrag(FALSE,0)==DRAGDROP_S_DROP);
    assert(phase==DropPhase::Released && releases==1);
    phase=DropPhase::Dragging;
    assert(source->QueryContinueDrag(TRUE,0)==DRAGDROP_S_CANCEL);
    assert(source->QueryContinueDrag(FALSE,0)==DRAGDROP_S_CANCEL);
    assert(phase==DropPhase::Cancelled && releases==1);
    phase=DropPhase::Dragging;
    invalid=true;
    assert(source->QueryContinueDrag(FALSE,0)==DRAGDROP_S_CANCEL);
    assert(phase==DropPhase::Cancelled && releases==1);
    source->Release();
}
#endif

int main() {
    releaseChecks();
#ifdef _WIN32
    oleSourceChecks();
#endif
    auto task=offer('a');
    task.observe({task.id(),Phase::Ready,100},1);
    assert(!task.ready() && task.busy() && task.phase==Phase::Preparing);

    const auto id=task.id();
    const auto queued=offer('b').id();
    const auto state=parseStates(id+" preparing 52\n"+queued+" queued -1\n");
    assert(state && state->size()==2);
    task.observe(state->front(),5);
    assert(task.busy() && task.progress==52);
    task.observe(state->back(),6);
    assert(task.phase==Phase::Preparing && task.progress==52);
    task.observe({id,Phase::Queued,-1},4);
    assert(task.phase==Phase::Preparing && task.progress==52);
    task.observe({id,Phase::Ready,100},7);
    assert(task.busy() && !task.ready() && task.progress==-1);
    assert(parseStates("")->empty());
    for (const auto& invalid:{id+" ready 101",id+" ready -2",id+" failed ",id+" broken 12",
                            id+" preparing 5%",std::string(32,'x')+" queued 0",id+" ready 0\n"+id+" expired 0"})
        assert(!parseStates(invalid));
    assert(parseStates(id+" expired -1")->front().phase==Phase::Expired);

    // A changed clipboard never discards a valid task and never authorizes
    // that old task to publish. A drag cannot displace an explicit file copy.
    assert(task.eligibleForPaste(42,L"workspace",id,"",false));
    assert(!task.eligibleForPaste(43,L"workspace",id,"",false));
    assert(!task.eligibleForPaste(42,L"other",id,"",false));
    assert(!task.eligibleForPaste(42,L"workspace",queued,"",false));
    assert(!task.eligibleForPaste(42,L"workspace",id,"",true));
    task.drag=true;
    assert(!task.eligibleForPaste(42,L"workspace",queued,id,false));
    assert(!task.eligibleForPaste(42,L"workspace","",queued,false));
    assert(task.eligibleForPaste(42,L"workspace","",id,false));
    task.selection.sequence=0;
    assert(!task.eligibleForPaste(0,L"workspace","",id,false));

    const std::wstring root=L"C:\\tmp\\mouseroam-attachments-0123456789abcdef12345678\\";
    const auto folder=root+L"job-asdf12\\folder";
    const auto file=root+L"job-asdf12\\file.txt";
    const auto inspect=[](std::wstring_view path)->std::optional<bool> {
        if (path.ends_with(L"link")) return {};
        return path.ends_with(L"folder");
    };
    const auto mixed=folder+L'\0'+file;
    assert(checkedPaths(mixed,2,true,inspect)==std::vector<std::wstring>({folder,file}));
    assert(checkedPaths(folder,1,true,inspect).size()==1);
    assert(checkedPaths(file,1,false,inspect).size()==1);
    assert(checkedPaths(mixed,2,false,inspect).empty());
    assert(checkedPaths(mixed,3,true,inspect).empty());
    assert(checkedPaths(file+L'\0'+file,2,false,inspect).empty());
    assert(checkedPaths(mixed+L'\0'+file+L"link",3,true,inspect).empty());
    assert(checkedPaths(mixed+L'\0'+root+L"job-123456\\file",3,true,inspect).empty());
    assert(checkedPaths(root+L"job-asdf12\\nested\\file",1,false,inspect).empty());

    List list;
    assert(list.add(offer('a',2))==Admission::Added);
    assert(list.add(offer('a',2))==Admission::Duplicate);
    assert(list.add(offer('b'))==Admission::Added);
    assert(list.add(offer('c'))==Admission::Added);
    list.tasks[2].phase=Phase::Queued;
    list.tasks[0].paths={folder,file};
    list.tasks[0].phase=Phase::Ready;
    const auto held=list.snapshot();
    assert(held==Ids{id});
    list.tasks[1].paths={L"other.txt"};
    list.tasks[1].phase=Phase::Ready;
    assert(list.collect(held)==std::vector<std::wstring>({folder,file}));
    assert(list.collect(list.snapshot()).size()==3);
    assert(list.collect({id,id}).empty());
    list.elapse(lifetime,false);
    assert(list.visible && list.remaining==lifetime);
    list.erase(queued);
    list.tasks[1].phase=Phase::Failed;
    assert(list.collect({id,queued}).empty());
    assert(list.collect(held).size()==2);
    for (char c='0';c<='7';c++) assert(list.add(offer(c))==Admission::Added);
    assert(list.add(offer('8'))==Admission::Full && list.tasks.size()==10);
    assert(list.add(offer('a',2))==Admission::Duplicate);
    list.tasks[0].observe({id,Phase::Expired,-1},500);
    assert(list.collect(held).empty() && list.tasks.front().paths.empty());
    list.erase(id);
    assert(list.add(offer('8'))==Admission::Added);

    List timer;
    auto ready=offer('a');
    ready.phase=Phase::Ready;
    ready.paths={file};
    timer.add(ready);
    timer.elapse(29000,false);
    timer.elapse(30000,true);
    assert(timer.visible && timer.remaining==1000);
    timer.elapse(1000,false);
    assert(!timer.visible && timer.snapshot()==held);
    timer.reopen();
    assert(timer.visible && timer.remaining==30000);
    timer.erase(id);
    assert(!timer.visible && timer.tasks.empty());
    std::puts("PASS Windows file relay: release, states, ownership, integrity, capacity, drag snapshot and lifetime");
}
