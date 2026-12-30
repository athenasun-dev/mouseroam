// SPDX-License-Identifier: MPL-2.0
#pragma once

#include "AttachmentPaste.hpp"
#include "../../../../prototypes/dual-device-native/windows/EdgeGeometry.hpp"
#include <algorithm>
#include <charconv>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace file_relay {
using Tick = std::uint64_t;
constexpr Tick lifetime = 30000;
constexpr std::size_t capacity = 10;
enum class Phase { Queued, Preparing, Ready, Failed, Expired };
struct State {
    std::string id;
    Phase phase;
    int progress;
};

enum class Origin { Unknown, Forwarded, Returned };
inline Origin originFor(std::uintptr_t down, std::string_view id) {
    if (down && down==screen_edge::dragTag(screen_edge::DragButton::Forward,id)) return Origin::Forwarded;
    if (down && down==screen_edge::dragTag(screen_edge::DragButton::Return,id)) return Origin::Returned;
    return Origin::Unknown;
}

// The shared identity is the client window, not a particular child HWND.
// A chat can replace a child with a drag overlay within that same client.
struct Client {
    std::uintptr_t window;
    std::uint32_t pid;
    bool operator==(const Client&) const = default;
};
enum class End { Dropped, Cancelled, Error };
struct Gesture {
    Origin origin;
    std::uintptr_t releaseTag;
    bool invalid=false, up=false, requestedDrop=false;
    std::optional<Client> shown{};
    bool canShow() const { return origin!=Origin::Unknown && !invalid && !up && !requestedDrop; }
    void present(std::optional<Client> client) {
        if (!up && !requestedDrop) shown=canShow()?client:std::nullopt;
    }
    void interrupt() { invalid=true; shown.reset(); }
    void observeUp(bool injected, std::uintptr_t marker) {
        const bool expected=origin==Origin::Forwarded ? injected && releaseTag && marker==releaseTag
            : origin==Origin::Returned && !injected && marker!=attachment::inputMarker && marker!=releaseTag;
        if (!canShow() || !expected) return interrupt();
        up=true;
    }
    void requestDrop(std::optional<Client> atRelease) {
        if (!up || requestedDrop || !shown || shown!=atRelease) shown.reset();
        requestedDrop=true;
    }
    // A vetoed drop can leave DoDragDrop with no effect and a CANCEL
    // result. Only our own explicit DROP callback after a witnessed up
    // distinguishes that case from Escape or a lost drag.
    const char* outcome(End end, bool cancelled, bool attempted, bool effect, bool delivered,
                        bool current, std::optional<Client> after) const {
        if (delivered) return "direct";
        if (attempted || effect) return "partial";
        if (!current) return "unavailable";
        if (cancelled || invalid || (end==End::Cancelled && !requestedDrop)) return "cancelled";
        if (end==End::Error) return "unavailable";
        if (!up || !requestedDrop) return "no-release";
        if (!shown || shown!=after) return "unknown-target";
        return "preparing";
    }
};

inline bool eligibleApp(std::wstring_view image, std::optional<std::uint32_t> self,
                        std::optional<std::uint32_t> level) {
    // High-integrity, unknown and higher-than-us clients are never candidates,
    // even if a user launched MouseRoam elevated.
    constexpr std::uint32_t highIntegrity=0x3000;
    if (!level || *level>=highIntegrity ||
        screen_edge::compareIntegrity(self,level)!=screen_edge::ForegroundAccess::ordinary) return false;
    return attachment::candidateApp(image) && image!=L"logonui.exe" && image!=L"consent.exe" &&
        image!=L"systemsettings.exe" && image!=L"lockapp.exe" && image!=L"taskmgr.exe" &&
        image!=L"startmenuexperiencehost.exe" && image!=L"shellexperiencehost.exe";
}

inline std::optional<std::vector<State>> parseStates(std::string_view text) {
    std::vector<State> result;
    while (!text.empty()) {
        const auto newline = text.find('\n');
        auto row = text.substr(0,newline);
        if (row.size() < 36 || row[32] != ' ' ||
            row.substr(0,32).find_first_not_of("0123456789abcdef") != row.npos) return {};
        std::string id(row.substr(0,32));
        if (std::any_of(result.begin(),result.end(),[&](const auto& x){return x.id==id;})) return {};
        row.remove_prefix(33);
        const auto space = row.find(' ');
        if (space == row.npos) return {};
        const auto phase = row.substr(0, space);
        Phase value;
        if (phase == "preparing") value = Phase::Preparing;
        else if (phase == "queued") value = Phase::Queued;
        else if (phase == "ready") value = Phase::Ready;
        else if (phase == "failed") value = Phase::Failed;
        else if (phase == "expired") value = Phase::Expired;
        else return {};
        row.remove_prefix(space+1);
        int progress = -1;
        const auto end = row.data()+row.size();
        const auto parsed = std::from_chars(row.data(),end,progress);
        if (parsed.ec != std::errc{} || parsed.ptr != end || progress < -1 || progress > 100) return {};
        result.push_back({std::move(id),value,progress});
        if (newline == text.npos) break;
        text.remove_prefix(newline+1);
    }
    return result;
}

using Receipt = std::map<std::wstring,std::vector<std::uint64_t>>;
struct Batch {
    attachment::Selection selection{};
    std::wstring name;
    std::uint64_t bytes=0;
    bool folder = false, drag = false;
    unsigned count = 1;
    Phase phase = Phase::Preparing;
    int progress = -1;
    Tick seen = 0;
    std::uint32_t published = 0;
    std::vector<std::wstring> paths;
    std::shared_ptr<const Receipt> receipt;
    bool busy() const { return phase == Phase::Queued || phase == Phase::Preparing; }
    bool ready() const { return phase == Phase::Ready && !paths.empty() && paths.size() == count; }
    const std::string& id() const { return selection.id; }
    bool eligibleForPaste(std::uint32_t sequence, const std::wstring& space, std::string_view current,
                          const std::string& latestDrag, bool blocked) const {
        if (blocked || !sequence || sequence!=selection.sequence || space!=selection.space) return false;
        return drag ? current.empty() && latestDrag==id() : current==id();
    }
    void observe(const State& state, Tick now) {
        if (id() != state.id || now < seen) return;
        seen = now;
        if (state.phase == Phase::Expired) { phase = Phase::Expired; paths.clear(); return; }
        if (!busy()) return;
        // Only the authenticated POST response with a complete local selection
        // can make this batch ready. Never infer completion from a progress bar.
        phase = state.phase == Phase::Queued ? Phase::Queued : Phase::Preparing;
        progress = state.progress == 100 ? -1 : state.progress;
    }
};

using Ids = std::vector<std::string>;
enum class Admission { Added, Duplicate, Full };
struct List {
    std::vector<Batch> tasks;
    bool visible = false, expanded = false;
    Tick remaining = lifetime;
    auto find(const std::string& id) {
        return std::find_if(tasks.begin(),tasks.end(),[&](const auto& t){return t.id()==id;});
    }
    void reopen() { visible = !tasks.empty(); remaining = lifetime; }
    Admission add(Batch task) {
        if (find(task.id()) != tasks.end()) { reopen(); return Admission::Duplicate; }
        if (tasks.size() >= capacity) { reopen(); return Admission::Full; }
        tasks.push_back(std::move(task));
        reopen();
        return Admission::Added;
    }
    void erase(const std::string& id) {
        const auto found = find(id);
        if (found != tasks.end()) tasks.erase(found);
        if (tasks.size() < 2) expanded = false;
        if (tasks.empty()) visible = false;
        remaining = lifetime;
    }
    Ids snapshot() const {
        Ids result;
        for (const auto& task : tasks) if (task.ready()) result.push_back(task.id());
        return result;
    }
    std::vector<std::wstring> collect(const Ids& ids) {
        std::vector<std::wstring> result;
        for (auto it=ids.begin();it!=ids.end();++it) {
            const auto task = find(*it);
            if (task==tasks.end() || !task->ready() || std::find(ids.begin(),it,*it)!=it) return {};
            result.insert(result.end(),task->paths.begin(),task->paths.end());
        }
        return result;
    }
    void elapse(Tick delta, bool hold) {
        if (!visible || hold || !std::all_of(tasks.begin(),tasks.end(),[](const auto& t){return t.ready();})) return;
        remaining -= std::min(remaining,delta);
        if (!remaining) visible = expanded = false;
    }
};

template<class Inspect>
std::vector<std::wstring> checkedPaths(std::wstring_view paths, unsigned expected, bool folder, Inspect inspect) {
    std::vector<std::wstring> result;
    bool hasFolder = false;
    const bool valid = attachment::validatePaths(paths, [&](std::wstring_view path) {
        auto directory = inspect(path);
        if (!directory || std::find(result.begin(),result.end(),path)!=result.end()) return false;
        hasFolder |= *directory;
        result.emplace_back(path);
        return true;
    });
    if (!valid || result.size()!=expected || hasFolder!=folder) return {};
    return result;
}
} // namespace file_relay

#ifdef _WIN32
#include <windows.h>
#include <wtypes.h>
#include <gdiplus.h>
#include <shellapi.h>
#include "IncomingDrag.hpp"
#include "ExplorerPaste.hpp"
#include "NativeLocalization.hpp"
#include <windowsx.h>
#include <functional>

namespace file_relay {
// Observe only the button sequence during this DoDragDrop. Neither current
// key state, capture loss, nor the adapter's cleanup left-up counts.
class ReleaseWitness {
    static inline thread_local ReleaseWitness* active = nullptr;
    HHOOK hook = nullptr;
    Gesture& gesture;
    std::optional<POINT> point;
    static LRESULT CALLBACK observe(int code, WPARAM kind, LPARAM value) {
        if (active && code == HC_ACTION && kind == WM_LBUTTONUP) {
            const auto& event = *reinterpret_cast<const MSLLHOOKSTRUCT*>(value);
            active->gesture.observeUp((event.flags & LLMHF_INJECTED)!=0,event.dwExtraInfo);
            if (!active->gesture.invalid) active->point=event.pt;
        } else if (active && code == HC_ACTION && (kind==WM_LBUTTONDOWN || kind==WM_RBUTTONDOWN ||
                   kind==WM_MBUTTONDOWN || kind==WM_XBUTTONDOWN)) {
            active->gesture.interrupt();
        }
        return CallNextHookEx(nullptr,code,kind,value);
    }
public:
    explicit ReleaseWitness(Gesture& gesture): gesture(gesture) {
        if (gesture.origin==Origin::Unknown) return;
        active = this;
        hook = SetWindowsHookExW(WH_MOUSE_LL,observe,GetModuleHandleW(nullptr),0);
        if (!hook) gesture.interrupt();
    }
    void stop() {
        active = nullptr;
        if (hook) UnhookWindowsHookEx(std::exchange(hook,nullptr));
    }
    ~ReleaseWitness() { stop(); }
    std::optional<POINT> release() const { return point; }
};

inline bool ordinaryProcess(DWORD pid) {
    if (!pid || pid==GetCurrentProcessId()) return false;
    const auto process=OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,FALSE,pid);
    if (!process) return false;
    const auto level=screen_edge::integrityLevel(process);
    CloseHandle(process);
    static const auto self=screen_edge::integrityLevel(GetCurrentProcess());
    return eligibleApp(explorer_paste::executableName(pid),self,level);
}

inline bool ordinaryControl(HWND control) {
    const auto name=attachment::lower(explorer_paste::windowClass(control));
    WINDOWINFO info{};
    info.cbSize=sizeof(info);
    if (name.empty() || !GetWindowInfo(control,&info) || name.find(L"password")!=name.npos ||
        name.find(L"credential")!=name.npos || name==L"#32770" || name==L"#32768" ||
        name==L"tooltips_class32" || name==L"shell_secondarytraywnd" || name==L"progman" ||
        name==L"workerw" || name==L"syslistview32" || name==L"shelldll_defview") return false;
    return !((name==L"edit" || name.starts_with(L"richedit")) && (info.dwStyle&ES_PASSWORD));
}

// Check the root client and the control under the pointer on every decision.
// Native password controls, inaccessible processes and system UI fail closed.
// No target window title, document text, or conversation is queried.
inline std::optional<Client> ordinaryClient(POINT pt) {
    const auto child = WindowFromPoint(pt);
    const auto app = child ? GetAncestor(child,GA_ROOT) : nullptr;
    RECT bounds{};
    DWORD process=0, childPid=0;
    if (!app || !IsWindowVisible(app) || !IsWindowEnabled(app) || IsIconic(app) || !IsWindowEnabled(child) ||
        !GetWindowThreadProcessId(app,&process) || !GetClientRect(app,&bounds) ||
        !ScreenToClient(app,&pt) || !PtInRect(&bounds,pt)) return {};
    const auto thread=GetWindowThreadProcessId(child,&childPid);
    if (!thread || !ordinaryProcess(process) || (process!=childPid && !ordinaryProcess(childPid)) ||
        !ordinaryControl(app) || !ordinaryControl(child) || explorer_paste::excludedFromPreparation({app,child})) return {};
    GUITHREADINFO state{};
    state.cbSize=sizeof(state);
    if (!GetGUIThreadInfo(thread,&state) ||
        (state.flags & (GUI_INMENUMODE|GUI_SYSTEMMENUMODE|GUI_POPUPMENUMODE|GUI_INMOVESIZE)) ||
        (state.hwndFocus && GetAncestor(state.hwndFocus,GA_ROOT)==app && !ordinaryControl(state.hwndFocus))) return {};
    return Client{reinterpret_cast<std::uintptr_t>(app),process};
}

inline std::optional<bool> inspect(std::wstring_view path) {
    const auto flags = GetFileAttributesW(std::wstring(path).c_str());
    if (flags==INVALID_FILE_ATTRIBUTES || (flags & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE))) return {};
    return (flags & FILE_ATTRIBUTE_DIRECTORY)!=0;
}

// Called on workers only. Compare identity and change metadata for the
// complete tree, including empty folders. No payload is opened for writing.
inline std::shared_ptr<const Receipt> seal(const std::vector<std::wstring>& paths) {
    auto all=std::make_shared<Receipt>();
    const auto inspectHandle=[&](const std::wstring& path, bool parent=false)->std::optional<bool> {
        const auto handle=CreateFileW(path.c_str(),FILE_READ_ATTRIBUTES,FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,
            nullptr,OPEN_EXISTING,FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT,nullptr);
        if (handle==INVALID_HANDLE_VALUE) return {};
        BY_HANDLE_FILE_INFORMATION meta{};
        FILE_BASIC_INFO times{};
        const bool valid=GetFileInformationByHandle(handle,&meta) &&
            GetFileInformationByHandleEx(handle,FileBasicInfo,&times,sizeof(times));
        CloseHandle(handle);
        const bool folder=(meta.dwFileAttributes&FILE_ATTRIBUTE_DIRECTORY)!=0;
        if (!valid || meta.dwFileAttributes&(FILE_ATTRIBUTE_REPARSE_POINT|FILE_ATTRIBUTE_DEVICE) ||
            (!folder && meta.nNumberOfLinks!=1)) return {};
        using UInt=std::uint64_t;
        (*all)[path]={meta.dwVolumeSerialNumber,meta.nFileIndexHigh,meta.nFileIndexLow,UInt(times.CreationTime.QuadPart),
            UInt(folder),parent?0:UInt(times.ChangeTime.QuadPart),parent?0:UInt(times.LastWriteTime.QuadPart),
            meta.nFileSizeHigh,meta.nFileSizeLow};
        return folder;
    };
    if (paths.empty()) return {};
    const auto job=std::filesystem::path(paths.front()).parent_path();
    if (inspectHandle(job.parent_path().native(),true)!=true || inspectHandle(job.native())!=true) return {};
    for (const auto& root:paths) {
        const auto folder=inspectHandle(root);
        if (!folder) return {};
        if (!*folder) continue;
        std::error_code error;
        std::filesystem::recursive_directory_iterator iter(root,error),end;
        unsigned count=0;
        while (!error && iter!=end) {
            if (++count>4096 || iter.depth()>=32 || !inspectHandle(iter->path().native())) return {};
            iter.increment(error);
        }
        if (error) return {};
    }
    return all;
}

enum class Action { None, Toggle, Hide, Remove, Retry, Drag, Changed };
struct Intent {
    Action kind = Action::None;
    Ids ids;
    bool operator==(const Intent&) const = default;
};

// Non-activating, per-monitor window. The list is owned and mutated on the
// OLE thread. Workers never hold a window, brush, clipboard or task reference.
class Panel {
    List& list;
    HWND handle = nullptr;
    std::function<void(Intent)> invoke;
    POINT origin{}, start{};
    Intent pressed;
    std::future<std::string> verification;
    DWORD dpi = 96;
    int width = 344, height = 64, row = 48;
    int first = 0, rows = 0;
    bool byPet = false, dragging = false;
    Tick last = 0, noteUntil = 0, repaint=0;
    std::wstring note;
    int px(int d) const { return MulDiv(d,dpi,96); }
    int dip(int d) const { return MulDiv(d,96,dpi); }
    bool open() const { return list.expanded && list.tasks.size()>1; }
    const Batch& item(int index) const { return list.tasks[list.tasks.size()-1-first-index]; }
    Intent mainAction(const Batch& task) const {
        if (task.ready()) return {Action::Drag,{task.id()}};
        if (task.phase == Phase::Failed) return {Action::Retry,{task.id()}};
        return {};
    }
    Intent hit(POINT pt) const {
        const int x=dip(pt.x), y=dip(pt.y);
        if (x<0 || x>=width || y<0 || y>=height || list.tasks.empty()) return {};
        if (open()) {
            if (y<44) return {x>=width-40 ? Action::Hide : Action::Toggle,{}};
            const int index=(y-44)/row;
            if (index<rows && first+index<static_cast<int>(list.tasks.size())) {
                const auto& task=item(index);
                if (x>=width-40) return {Action::Remove,{task.id()}};
                return mainAction(task);
            }
            if (y>=height-54) {
                auto ids=list.snapshot();
                if (!ids.empty()) return {Action::Drag,std::move(ids)};
            }
            return {};
        }
        if (list.tasks.size()==1) {
            const auto& task=list.tasks.back();
            if (x>=width-40 && !task.ready()) return {Action::Remove,{task.id()}};
            if (x>=width-40) return {Action::Hide,{}};
            return mainAction(task);
        }
        return {x>=width-40 ? Action::Hide : Action::Toggle,{}};
    }
    void prepareDrag() {
        std::vector<Batch> snapshot;
        for (const auto& id:pressed.ids) {
            const auto task=list.find(id);
            if (task==list.tasks.end() || !task->ready() || !task->receipt) { pressed={}; return; }
            snapshot.push_back(*task);
        }
        try {
            verification=explorer_paste::background([snapshot=std::move(snapshot)] {
                for (const auto& task:snapshot) {
                    const auto checked=seal(task.paths);
                    if (!checked || *checked!=*task.receipt) return task.id();
                }
                return std::string{};
            });
        } catch (...) { pressed={}; }
    }
    void motion() {
        if (pressed.kind!=Action::Drag || dragging) return;
        POINT pt{};
        if (!GetCursorPos(&pt) || !(GetAsyncKeyState(VK_LBUTTON)&0x8000)) return;
        if (std::abs(pt.x-start.x)<GetSystemMetricsForDpi(SM_CXDRAG,dpi) &&
            std::abs(pt.y-start.y)<GetSystemMetricsForDpi(SM_CYDRAG,dpi)) return;
        if (!verification.valid() || verification.wait_for(std::chrono::milliseconds(0))!=std::future_status::ready) return;
        auto snapshot=std::exchange(pressed,Intent{});
        try {
            const auto changed=verification.get();
            if (!changed.empty()) snapshot={Action::Changed,{changed}};
        } catch (...) { snapshot={Action::Changed,{snapshot.ids.front()}}; }
        dragging=true;
        if (GetCapture()==handle) ReleaseCapture();
        invoke(std::move(snapshot));
        dragging=false;
        list.remaining=lifetime;
    }
    void click(Intent intent) {
        switch(intent.kind) {
            case Action::Toggle: list.expanded=!list.expanded; first=0; list.reopen(); break;
            case Action::Hide: list.visible=list.expanded=false; break;
            case Action::Retry: case Action::Remove: invoke(std::move(intent)); break;
            default: break;
        }
    }
    static LRESULT CALLBACK procedure(HWND window, UINT message, WPARAM arg, LPARAM value) {
        if (message==WM_NCCREATE) SetWindowLongPtrW(window,GWLP_USERDATA,
            reinterpret_cast<LONG_PTR>(reinterpret_cast<CREATESTRUCTW*>(value)->lpCreateParams));
        auto self=reinterpret_cast<Panel*>(GetWindowLongPtrW(window,GWLP_USERDATA));
        if (!self) return DefWindowProcW(window,message,arg,value);
        const POINT pt{GET_X_LPARAM(value),GET_Y_LPARAM(value)};
        switch(message) {
            case WM_MOUSEACTIVATE: return MA_NOACTIVATE;
            case WM_ERASEBKGND: return 1;
            case WM_PAINT: self->paint(window); return 0;
            case WM_LBUTTONDOWN:
                if (!self->dragging && GetCursorPos(&self->start)) {
                    self->pressed=self->hit(pt);
                    if (self->pressed.kind==Action::Drag) self->prepareDrag();
                    if (self->pressed.kind!=Action::None) SetCapture(window);
                }
                return 0;
            case WM_MOUSEMOVE:
                SetCursor(LoadCursorW(nullptr,self->hit(pt).kind==Action::None ? IDC_ARROW : IDC_HAND));
                self->motion();
                return 0;
            case WM_MOUSEWHEEL:
                if (self->open() && self->pressed.kind==Action::None) self->first=std::clamp(
                    self->first+(GET_WHEEL_DELTA_WPARAM(arg)<0 ? 1 : -1),0,
                    std::max(0,static_cast<int>(self->list.tasks.size())-self->rows));
                return 0;
            case WM_LBUTTONUP: {
                auto action=std::exchange(self->pressed,Intent{});
                if (GetCapture()==window) ReleaseCapture();
                if (!self->dragging && action==self->hit(pt)) self->click(std::move(action));
                return 0;
            }
            case WM_CANCELMODE:
            case WM_CAPTURECHANGED: self->pressed={}; return 0;
            case WM_CLOSE: self->list.visible=false; return 0;
            default: return DefWindowProcW(window,message,arg,value);
        }
    }

    static constexpr COLORREF ink=RGB(32,36,63), dim=RGB(98,102,127), blue=RGB(80,83,216),
        green=RGB(35,122,98), red=RGB(172,63,59), white=RGB(255,255,255);
    void label(HDC dc, const std::wstring& text, int left, int right, int center, COLORREF color,
               int size=13, bool bold=false, bool centered=false) const {
        RECT rect{px(left),px(center-12),px(right),px(center+12)};
        const auto font=CreateFontW(-px(size),0,0,0,bold?FW_SEMIBOLD:FW_NORMAL,0,0,0,DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,CLEARTYPE_QUALITY,DEFAULT_PITCH,L"Segoe UI");
        const auto old=SelectObject(dc,font);
        SetTextColor(dc,color);
        SetBkMode(dc,TRANSPARENT);
        DrawTextW(dc,text.c_str(),-1,&rect,DT_NOPREFIX|DT_VCENTER|DT_SINGLELINE|DT_END_ELLIPSIS|(centered?DT_CENTER:DT_LEFT));
        SelectObject(dc,old);
        if (font) DeleteObject(font);
    }
    void box(HDC dc, int x, int y, int w, int h, int radius, COLORREF fill, COLORREF edge) const {
        const auto oldBrush=SelectObject(dc,GetStockObject(DC_BRUSH));
        const auto oldPen=SelectObject(dc,GetStockObject(DC_PEN));
        SetDCBrushColor(dc,fill);
        SetDCPenColor(dc,edge);
        RoundRect(dc,px(x),px(y),px(x+w),px(y+h),px(radius),px(radius));
        SelectObject(dc,oldBrush);
        SelectObject(dc,oldPen);
    }
    void icon(HDC dc, int cy, const Batch& task, unsigned count, bool busy, int percent) const {
        if (busy) {
            using namespace Gdiplus;
            Graphics g(dc);
            g.SetSmoothingMode(SmoothingModeAntiAlias);
            g.ScaleTransform(dpi/96.f,dpi/96.f);
            Pen rail(Color(255,229,231,244),2.4f),active(Color(255,83,91,225),2.4f);
            active.SetStartCap(LineCapRound);
            active.SetEndCap(LineCapRound);
            g.DrawEllipse(&rail,14,cy-17,34,34);
            const int startAngle=percent < 0 ? static_cast<int>(GetTickCount64()%1200)*360/1200 : -90;
            g.DrawArc(&active,14,cy-17,34,34,static_cast<float>(startAngle),
                percent < 0 ? 98.f : std::max(3.f,percent*3.6f));
        }
        if (count>1) box(dc,19,cy-10,18,20,5,RGB(215,220,255),RGB(164,174,235));
        if (task.folder) {
            box(dc,20,cy-9,11,7,3,RGB(248,178,65),RGB(234,168,52));
            box(dc,20,cy-6,23,15,4,RGB(255,205,93),RGB(236,170,55));
        } else {
            box(dc,23,cy-11,17,22,5,RGB(237,241,255),RGB(143,152,224));
            box(dc,27,cy-5,9,2,1,blue,blue);
            box(dc,27,cy,7,2,1,blue,blue);
        }
        if (count>1) {
            box(dc,34,cy+2,18,15,13,blue,blue);
            label(dc,std::to_wstring(count),34,52,cy+9,white,10,true,true);
        }
    }
    std::wstring status(const Batch& task) const {
        if (task.phase==Phase::Failed) return mrText(L"准备失败，点击重试");
        if (task.phase==Phase::Queued) return mrText(L"排队中");
        if (task.ready() && !task.folder) return task.published && GetClipboardSequenceNumber()==task.published
            ? mrText(L"拖到聊天窗口或按 {0}",L"Ctrl+V") : mrText(L"拖到聊天窗口");
        if (task.ready()) return task.published && GetClipboardSequenceNumber()==task.published
            ? mrText(L"拖动或按 {0}",L"Ctrl+V") : mrText(L"拖动到目标位置");
        if (task.progress>=0) return std::wstring(mrText(L"准备中"))+L"  "+std::to_wstring(task.progress)+L"%";
        if (task.folder) return mrText(L"正在统计…");
        return byPet ? mrText(L"正在搬运…") : mrText(L"正在准备…");
    }
    void taskRow(HDC dc, const Batch& task, int y, bool single) const {
        const auto color=task.ready()?green:task.phase==Phase::Failed?red:blue;
        icon(dc,y,task,task.count,task.busy(),task.progress);
        const int right=width-42;
        auto name=task.count>1 ? mrText(L"{0} 项",std::to_wstring(task.count)) : task.name;
        if (task.bytes) {
            wchar_t size[64]{};
            if (StrFormatByteSizeW(task.bytes,size,64)) name+=std::wstring(L" · ")+size;
        }
        label(dc,single?status(task):name,62,right,y-9,single?color:ink,13,true);
        label(dc,single?name:status(task),62,right,y+10,single?dim:color,12);
        label(dc,L"×",width-40,width-6,y,dim,20,false,true);
    }
    void paint(HWND window) {
        PAINTSTRUCT ps{};
        auto target=BeginPaint(window,&ps);
        auto dc=CreateCompatibleDC(target);
        auto bitmap=CreateCompatibleBitmap(target,px(width),px(height));
        if (dc && bitmap) {
            auto previous=SelectObject(dc,bitmap);
            RECT rect{0,0,px(width),px(height)};
            FillRect(dc,&rect,GetSysColorBrush(COLOR_WINDOW));
            box(dc,0,0,width,height,34,white,RGB(205,210,236));
            if (!list.tasks.empty()) render(dc);
            BitBlt(target,0,0,px(width),px(height),dc,0,0,SRCCOPY);
            SelectObject(dc,previous);
        }
        if (dc) DeleteDC(dc);
        if (bitmap) DeleteObject(bitmap);
        EndPaint(window,&ps);
    }
    void render(HDC dc) const {
        const auto& latest=list.tasks.back();
        const auto n=static_cast<unsigned>(list.tasks.size());
        if (n==1) {
            taskRow(dc,latest,32,true);
        } else {
            unsigned ready=0, count=0, busy=0, waiting=0, failed=0;
            for (const auto& t:list.tasks) {
                if (t.ready()) {++ready;count+=t.count;}
                if (t.phase==Phase::Preparing) ++busy;
                if (t.phase==Phase::Queued) ++waiting;
                if (t.phase==Phase::Failed) ++failed;
            }
            const int center=open()?22:32;
            if (!open()) icon(dc,center,latest,n,busy!=0,-1);
            const int left=open()?16:62;
            std::wstring summary;
            const auto group=[&](unsigned amount,const std::wstring& word) {
                if (!amount) return;
                if (!summary.empty()) summary+=L"  ·  ";
                summary+=word;
            };
            group(ready,mrText(L"{0} 批已就绪",std::to_wstring(ready)));
            group(busy,mrText(L"{0} 批准备中",std::to_wstring(busy)));
            group(waiting,mrText(L"{0} 批排队中",std::to_wstring(waiting)));
            group(failed,mrText(L"{0} 批失败",std::to_wstring(failed)));
            const auto title=std::wstring(mrText(L"文件接力"))+L"  "+std::to_wstring(n)+L"   ⌃";
            label(dc,open()?title:summary,left,width-42,center-9,ink,13,true);
            label(dc,open()?summary:mrText(L"点击展开，逐批拖出或一起拖动"),left,width-42,center+10,dim,12);
            label(dc,L"×",width-40,width-6,center,dim,20,false,true);
            if (open()) {
                for (int i=0;i<rows && first+i<static_cast<int>(n);++i) {
                    const int top=44+i*row;
                    box(dc,12,top,width-24,1,0,RGB(232,234,245),RGB(232,234,245));
                    taskRow(dc,item(i),top+row/2,false);
                }
                const auto fill=ready?blue:RGB(238,240,248);
                box(dc,12,height-46,width-24,36,20,fill,fill);
                label(dc,ready ? mrText(L"拖动全部就绪文件 · {0} 项",std::to_wstring(count)) : mrText(L"正在准备…"),
                    18,width-18,height-28,ready?white:dim,13,true,true);
                if (rows<static_cast<int>(n)) box(dc,width-5,44+row*rows*first/n,3,row*rows*rows/n,3,blue,blue);
            }
        }
        if (noteUntil>GetTickCount64()) {
            box(dc,5,4,width-45,33,14,RGB(255,244,235),RGB(255,244,235));
            label(dc,note,12,width-45,20,red,12,true);
        }
    }
public:
    explicit Panel(List& list):list(list){}
    ~Panel(){ if (handle) DestroyWindow(handle); }
    bool inDrag() const { return dragging; }
    bool atPet() const { return byPet; }
    RECT bounds() const { RECT rect{}; if (shown()) GetWindowRect(handle,&rect); return rect; }
    bool shown() const { return handle && IsWindowVisible(handle); }
    void notify(const wchar_t* message) { note=message; noteUntil=GetTickCount64()+3600; list.reopen(); }
    void reopen(POINT at) { origin=at; first=0; last=GetTickCount64(); repaint=0; list.reopen(); }
    void init(HINSTANCE module, HWND owner, std::function<void(Intent)> action) {
        invoke=std::move(action);
        WNDCLASSW wc{};
        wc.lpfnWndProc=procedure;
        wc.hInstance=module;
        wc.lpszClassName=L"MouseRoamFileRelay";
        if (!RegisterClassW(&wc)) return;
        handle=CreateWindowExW(WS_EX_NOACTIVATE|WS_EX_TOOLWINDOW|WS_EX_TOPMOST,
            wc.lpszClassName,mrText(L"文件接力"),WS_POPUP,0,0,1,1,owner,nullptr,module,this);
    }
    void sync(const RECT* pet, bool blocked) {
        if (!handle) return;
        const auto now=GetTickCount64();
        POINT pt{};
        const bool hover=shown() && GetCursorPos(&pt) && WindowFromPoint(pt)==handle;
        if (last) list.elapse(now-last,hover || dragging || blocked || pressed.kind!=Action::None);
        last=now;
        if (!list.visible || blocked || list.tasks.empty()) {
            if (shown()) ShowWindow(handle,SW_HIDE);
            pressed={};
            if (GetCapture()==handle) ReleaseCapture();
            return;
        }
        if (dragging) return;
        if (pressed.kind!=Action::None) {
            motion();
            if (!(GetAsyncKeyState(VK_LBUTTON)&0x8000) || (GetAsyncKeyState(VK_ESCAPE)&0x8000)) {
                pressed={};
                if (GetCapture()==handle) ReleaseCapture();
            }
            return;
        }
        const auto monitor=MonitorFromPoint(origin,MONITOR_DEFAULTTONEAREST);
        MONITORINFO info{};
        info.cbSize=sizeof(info);
        if (!GetMonitorInfoW(monitor,&info)) return;
        const auto& area=info.rcWork;
        byPet=pet && MonitorFromRect(pet,MONITOR_DEFAULTTONULL)==monitor;
        dpi=GetDpiForWindow(handle);
        if (!dpi) dpi=96;
        width=std::min(open()?368:344,dip(area.right-area.left));
        const int available=dip(area.bottom-area.top);
        row=std::clamp((available-100)/static_cast<int>(list.tasks.size()),42,50);
        rows=std::min(static_cast<int>(list.tasks.size()),std::max(1,(available-100)/row));
        first=std::clamp(first,0,static_cast<int>(list.tasks.size())-rows);
        height=open()?98+row*rows:64;
        const LONG w=px(width),h=px(height);
        const LONG center=byPet?(pet->left+pet->right)/2:(area.left+area.right)/2;
        const LONG x=std::clamp(center-w/2,area.left,std::max(area.left,area.right-w));
        LONG y=area.top+px(12);
        if (byPet) {
            const auto above=pet->top-h+MulDiv(pet->bottom-pet->top,10,100);
            y=above>=area.top ? above : pet->bottom+px(4);
        }
        y=std::clamp(y,area.top,std::max(area.top,area.bottom-h));
        RECT current{};
        GetWindowRect(handle,&current);
        const bool reshape=current.right-current.left!=w || current.bottom-current.top!=h;
        if (!shown() || reshape || current.left!=x || current.top!=y) {
            SetWindowPos(handle,HWND_TOPMOST,x,y,w,h,SWP_NOACTIVATE|SWP_SHOWWINDOW);
            if (reshape) {
                const auto region=CreateRoundRectRgn(0,0,w+1,h+1,px(34),px(34));
                if (region && !SetWindowRgn(handle,region,TRUE)) DeleteObject(region);
            }
        }
        if (now>=repaint || reshape) {
            InvalidateRect(handle,nullptr,FALSE);
            const bool animated=std::any_of(list.tasks.begin(),list.tasks.end(),[](const auto& t){return t.busy();});
            repaint=now+(animated ? 50 : 150);
        }
    }
};
} // namespace file_relay
#endif
