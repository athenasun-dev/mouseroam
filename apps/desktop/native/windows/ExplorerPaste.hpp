// SPDX-License-Identifier: MPL-2.0
#pragma once

#include <exdisp.h>
#include <servprov.h>
#include <shlguid.h>
#include <shlobj.h>
#include <uiautomationclient.h>
#include "AttachmentPaste.hpp"
#include <chrono>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>

namespace explorer_paste {
struct Focus {
    HWND window;
    HWND control;
    bool operator==(const Focus&) const = default;
};

inline std::wstring windowClass(HWND window) {
    wchar_t name[64]{};
    return GetClassNameW(window, name, static_cast<int>(std::size(name))) ? name : L"";
}

inline bool isDesktopShellHost(HWND window) {
    const auto name = windowClass(window);
    if (name != L"Progman" && name != L"WorkerW") return false;
    DWORD owner = 0, shell = 0;
    GetWindowThreadProcessId(window, &owner);
    if (const auto shellWindow = GetShellWindow()) GetWindowThreadProcessId(shellWindow, &shell);
    return owner != 0 && owner == shell;
}

inline std::optional<Focus> currentFocus(bool allowWindowOnly = false) {
    const auto window = GetForegroundWindow();
    GUITHREADINFO state{};
    state.cbSize = sizeof(state);
    const auto thread = window ? GetWindowThreadProcessId(window, nullptr) : 0;
    if (!thread || !GetGUIThreadInfo(thread, &state) || state.hwndActive != window
        || (state.flags & (GUI_INMENUMODE | GUI_SYSTEMMENUMODE | GUI_POPUPMENUMODE | GUI_INMOVESIZE))) return {};
    if (state.hwndFocus) return Focus{window, state.hwndFocus};
    if (isDesktopShellHost(window)) return Focus{window, window};
    // Custom compositors do not always expose an HWND for keyboard focus.
    // Only a folder paste needs a view. A preparation never targets a control.
    if (allowWindowOnly) return Focus{window,nullptr};
    return {};
}

struct Target {
    Focus focus;
    HWND view;
    std::wstring directory;
    bool operator==(const Target&) const = default;
};

template <typename T>
struct Release {
    void operator()(T* value) const { value->Release(); }
};

template <typename T>
using ComPtr = std::unique_ptr<T, Release<T>>;

inline std::wstring executableName(DWORD id) {
    const auto process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, id);
    if (!process) return {};
    wchar_t path[1024]{};
    DWORD length = static_cast<DWORD>(std::size(path));
    const auto found = QueryFullProcessImageNameW(process, 0, path, &length);
    CloseHandle(process);
    if (!found) return {};
    const auto leaf = wcsrchr(path, L'\\');
    return leaf ? attachment::lower(leaf+1) : std::wstring{};
}

inline bool excludedFromPreparation(const Focus& focus) {
    DWORD id=0;
    if (!GetWindowThreadProcessId(focus.window,&id) || id==GetCurrentProcessId()) return true;
    const auto top=windowClass(focus.window);
    if (top==L"CabinetWClass" || top==L"ExploreWClass" || top==L"Shell_TrayWnd" ||
        top==L"ConsoleWindowClass" || top==L"Credential Dialog Xaml Host" || isDesktopShellHost(focus.window))
        return true;
    const auto image=executableName(id);
    if (!image.empty() && !attachment::candidateApp(image)) return true;
    if (!focus.control) return false;
    const auto cls=attachment::lower(windowClass(focus.control));
    return (cls==L"edit" || cls.starts_with(L"richedit")) &&
        (GetWindowLongPtrW(focus.control,GWL_STYLE) & ES_PASSWORD);
}

// A cancelled job can discard an outstanding file response without
// waiting on the UI thread. The worker cannot publish to the clipboard.
template<class Work> auto background(Work work) {
    std::packaged_task<decltype(work())()> task(std::move(work));
    auto result = task.get_future();
    std::thread(std::move(task)).detach();
    return result;
}

// UI Automation is confined to confirming that Explorer has file-view focus.
// No foreground editor, browser, or chat conversation is inspected.
inline bool fileViewHasKeyboardFocus(std::wstring_view nativeClass) {
    if (nativeClass == L"SysListView32") return true;
    IUIAutomation* rawAutomation = nullptr;
    if (FAILED(CoCreateInstance(CLSID_CUIAutomation, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&rawAutomation)))) return false;
    const ComPtr<IUIAutomation> automation(rawAutomation);
    IUIAutomationElement* rawElement = nullptr;
    if (FAILED(automation->GetFocusedElement(&rawElement)) || !rawElement) return false;
    const ComPtr<IUIAutomationElement> element(rawElement);
    CONTROLTYPEID type = 0;
    if (FAILED(element->get_CurrentControlType(&type))) return false;
    return type == UIA_ListControlTypeId || type == UIA_ListItemControlTypeId || type == UIA_DataGridControlTypeId
        || type == UIA_DataItemControlTypeId || type == UIA_TableControlTypeId
        || (type == UIA_PaneControlTypeId && nativeClass == L"DirectUIHWND");
}

inline std::optional<Target> currentFolder(IDispatch* dispatch, const Focus& focus, bool desktop = false) {
    if (!desktop) {
        IWebBrowser2* rawBrowser = nullptr;
        if (FAILED(dispatch->QueryInterface(IID_PPV_ARGS(&rawBrowser)))) return {};
        const ComPtr<IWebBrowser2> browser(rawBrowser);
        SHANDLE_PTR shellWindow = 0;
        if (FAILED(browser->get_HWND(&shellWindow)) || reinterpret_cast<HWND>(shellWindow) != focus.window) return {};
    }
    IServiceProvider* rawProvider = nullptr;
    if (FAILED(dispatch->QueryInterface(IID_PPV_ARGS(&rawProvider)))) return {};
    const ComPtr<IServiceProvider> provider(rawProvider);
    IShellBrowser* rawShell = nullptr;
    if (FAILED(provider->QueryService(SID_STopLevelBrowser, IID_PPV_ARGS(&rawShell)))) return {};
    const ComPtr<IShellBrowser> shell(rawShell);
    IShellView* rawView = nullptr;
    if (FAILED(shell->QueryActiveShellView(&rawView))) return {};
    const ComPtr<IShellView> view(rawView);
    HWND viewWindow = nullptr;
    if (FAILED(view->GetWindow(&viewWindow)) || !viewWindow || !IsWindowVisible(viewWindow)) return {};
    const bool onView = viewWindow == focus.control || IsChild(viewWindow, focus.control);
    if (desktop) {
        // An empty desktop can focus its shell host or the desktop view itself.
        const bool emptyDesktop = focus.window == focus.control && GetAncestor(viewWindow, GA_ROOT) == focus.window;
        const bool fileArea = onView && (focus.control == viewWindow || fileViewHasKeyboardFocus(windowClass(focus.control)));
        if (!emptyDesktop && !fileArea) return {};
        PWSTR path = nullptr;
        if (FAILED(SHGetKnownFolderPath(FOLDERID_Desktop, 0, nullptr, &path)) || !path) return {};
        const std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> owned(path, CoTaskMemFree);
        return Target{focus, viewWindow, std::wstring(path)};
    }
    if (!onView) return {};
    IFolderView* rawFolder = nullptr;
    if (FAILED(view->QueryInterface(IID_PPV_ARGS(&rawFolder)))) return {};
    const ComPtr<IFolderView> folder(rawFolder);
    IPersistFolder2* rawLocation = nullptr;
    if (FAILED(folder->GetFolder(IID_PPV_ARGS(&rawLocation)))) return {};
    const ComPtr<IPersistFolder2> location(rawLocation);
    PIDLIST_ABSOLUTE pidl = nullptr;
    if (FAILED(location->GetCurFolder(&pidl)) || !pidl) return {};
    const std::unique_ptr<ITEMIDLIST, decltype(&CoTaskMemFree)> owned(pidl, CoTaskMemFree);
    std::wstring directory(32768, L'\0');
    if (!SHGetPathFromIDListEx(pidl, directory.data(), static_cast<DWORD>(directory.size()), GPFIDL_DEFAULT)) return {};
    directory.resize(wcslen(directory.c_str()));
    const auto attributes = GetFileAttributesW(directory.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_DIRECTORY) == 0) return {};
    return Target{focus, viewWindow, std::move(directory)};
}

inline std::optional<Target> resolve(const Focus& focus) {
    const bool desktop = isDesktopShellHost(focus.window);
    if (!desktop) {
        const auto windowName = windowClass(focus.window);
        if ((windowName != L"CabinetWClass" && windowName != L"ExploreWClass")
            || !fileViewHasKeyboardFocus(windowClass(focus.control))) return {};
    }
    IShellWindows* rawWindows = nullptr;
    if (FAILED(CoCreateInstance(CLSID_ShellWindows, nullptr, CLSCTX_ALL, IID_PPV_ARGS(&rawWindows)))) return {};
    const ComPtr<IShellWindows> windows(rawWindows);
    VARIANT index{};
    if (desktop) {
        VARIANT location{};
        location.vt = VT_I4;
        location.lVal = CSIDL_DESKTOP;
        long top = 0;
        IDispatch* rawDesktop = nullptr;
        if (windows->FindWindowSW(&location, &index, SWC_DESKTOP, &top, SWFO_NEEDDISPATCH, &rawDesktop) != S_OK || !rawDesktop) return {};
        const ComPtr<IDispatch> dispatch(rawDesktop);
        return currentFolder(dispatch.get(), focus, true);
    }
    long count = 0;
    if (FAILED(windows->get_Count(&count))) return {};
    index.vt = VT_I4;
    std::optional<Target> target;
    for (long position = 0; position < count; ++position) {
        index.lVal = position;
        IDispatch* raw = nullptr;
        if (windows->Item(index, &raw) != S_OK || !raw) continue;
        const ComPtr<IDispatch> dispatch(raw);
        auto found = currentFolder(dispatch.get(), focus);
        if (!found) continue;
        if (target && target != found) return {};
        target = std::move(found);
    }
    return target;
}

struct ArmedPaste {
    Target target;
    DWORD clipboardSequence;
    std::string selection;
    ULONGLONG sampled;
    std::wstring generation;
    attachment::Route route = attachment::Route::Folder;
    attachment::Selection ticket() const { return {selection,generation,clipboardSequence}; }
};

class Shortcut {
    HWND owner;
    UINT dispatchMessage;
    DWORD threadId = 0;
    std::thread thread;
    std::mutex bindings;
    std::shared_ptr<const ArmedPaste> armed;
    std::shared_ptr<const ArmedPaste> requested;
    std::shared_ptr<const ArmedPaste> folderTask;
    static inline thread_local Shortcut* current = nullptr;
    attachment::PasteKey pasteKey;
    std::optional<attachment::Selection> candidate, warned;
    ULONGLONG retryAfter = 0;
    std::optional<std::wstring> excludedSpace;

    static bool down(int key) { return (GetAsyncKeyState(key) & 0x8000) != 0; }
    static LRESULT CALLBACK hook(int code, WPARAM kind, LPARAM input) {
        if (code == HC_ACTION && current->handleKey(kind, *reinterpret_cast<const KBDLLHOOKSTRUCT*>(input))) return 1;
        return CallNextHookEx(nullptr, code, kind, input);
    }

    std::shared_ptr<const ArmedPaste> capture() {
        std::optional<attachment::Selection> offer;
        std::shared_ptr<const ArmedPaste> sample;
        {
            const std::scoped_lock lock(bindings);
            sample=armed;
            offer=candidate;
        }
        if (!offer && !sample) return {};
        const auto focus=currentFocus(true);
        if (!focus) return {};
        const auto now=GetTickCount64();
        const auto sequence=GetClipboardSequenceNumber();
        const bool fresh = sample && sample->clipboardSequence==sequence && sample->target.focus==*focus &&
            now-sample->sampled<=330;
        const bool folder = fresh && sample->route==attachment::Route::Folder;
        if (!folder && (!offer || offer->sequence!=sequence)) return {};

        const bool excluded=!folder && excludedFromPreparation(*focus);
        const auto route=attachment::shortcutRoute(folder,offer,sequence,excluded,now);
        if (route==attachment::Route::Warning) {
            if (folder && (sample->selection!=offer->id || sample->generation!=offer->space)) return {};
            return std::make_shared<ArmedPaste>(ArmedPaste{{*focus,nullptr,{}},sequence,offer->id,now,
                offer->space,attachment::Route::Warning});
        }
        if (route==attachment::Route::Folder) return sample;
        if (route==attachment::Route::System) {
            if (excluded && offer) {
                const std::scoped_lock lock(bindings);
                excludedSpace=offer->space;
                PostMessageW(owner,dispatchMessage,1,0);
            }
            return {};
        }
        return std::make_shared<ArmedPaste>(ArmedPaste{{*focus,nullptr,{}},sequence,offer->id,now,
            offer->space,route});
    }

    bool firstPress(WPARAM kind) {
        if (kind != WM_KEYDOWN || !down(VK_CONTROL) || down(VK_MENU) || down(VK_SHIFT) || down(VK_LWIN) || down(VK_RWIN))
            return false;
        if (const auto task = currentFolderTask()) {
            // Explorer can navigate without changing the focused HWND. Ask
            // its original resolver on the UI thread, never run COM in the hook.
            if (GetClipboardSequenceNumber()!=task->clipboardSequence || currentFocus()!=task->target.focus)
                return false;
            DWORD_PTR matched = 0;
            return SendMessageTimeoutW(owner,dispatchMessage,4,0,SMTO_ABORTIFHUNG|SMTO_BLOCK|SMTO_ERRORONEXIT,
                       40,&matched) && matched && currentFolderTask()==task &&
                GetClipboardSequenceNumber()==task->clipboardSequence && currentFocus()==task->target.focus;
        }
        auto active=capture();
        if (!active || GetClipboardSequenceNumber()!=active->clipboardSequence) {
            // A second physical paste goes straight to the foreground app.
            PostMessageW(owner,dispatchMessage,3,0);
            return false;
        }
        const std::scoped_lock lock(bindings);
        if (!candidate || candidate->id!=active->selection || candidate->space!=active->generation ||
            candidate->sequence!=active->clipboardSequence) return false;
        const bool warning=active->route==attachment::Route::Warning;
        if (warning!=(candidate->warningUntil!=0) || (warning &&
            (warned==candidate || GetTickCount64()>=candidate->warningUntil || requested))) return false;
        if (requested) return true;
        requested = std::move(active);
        if (!PostMessageW(owner, dispatchMessage, 0, 0)) { requested.reset(); return false; }
        if (warning) warned=candidate;
        return true;
    }

    bool handleKey(WPARAM kind, const KBDLLHOOKSTRUCT& event) {
        if (event.vkCode != 'V' || !attachment::eligibleKey(event.flags & LLKHF_INJECTED, event.dwExtraInfo))
            return false;
        return pasteKey.handle(kind == WM_KEYUP || kind == WM_SYSKEYUP, [&]{ return firstPress(kind); });
    }

    void start() {
        if (thread.joinable() || GetTickCount64()<retryAfter) return;
        std::promise<DWORD> ready;
        auto result = ready.get_future();
        thread = std::thread([this, ready = std::move(ready)]() mutable {
            current = this;
            MSG message{};
            PeekMessageW(&message, nullptr, WM_USER, WM_USER, PM_NOREMOVE);
            const auto registration = SetWindowsHookExW(WH_KEYBOARD_LL, hook, GetModuleHandleW(nullptr), 0);
            ready.set_value(registration ? GetCurrentThreadId() : 0);
            while (registration && GetMessageW(&message, nullptr, 0, 0) > 0) {
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            if (registration) UnhookWindowsHookEx(registration);
        });
        threadId = result.get();
        if (!threadId) { thread.join(); retryAfter=GetTickCount64()+1000; }
    }

public:
    void setCandidate(std::optional<attachment::Selection> ticket) {
        if (ticket) start();
        const std::scoped_lock lock(bindings);
        // A failed new copy must get its normal one-shot warning.
        if (ticket && ticket->warningUntil) folderTask.reset();
        candidate=std::move(ticket);
    }
    void setFolderTask(std::shared_ptr<const ArmedPaste> task) {
        const std::scoped_lock lock(bindings);
        folderTask=std::move(task);
        if (folderTask) { armed.reset(); candidate.reset(); }
    }
    std::shared_ptr<const ArmedPaste> currentFolderTask() {
        const std::scoped_lock lock(bindings);
        return folderTask;
    }
    auto takeExclusion() {
        const std::scoped_lock lock(bindings);
        return std::exchange(excludedSpace,std::nullopt);
    }
    Shortcut(HWND owner, UINT message) : owner(owner), dispatchMessage(message) {}
    ~Shortcut() {
        if (threadId) PostThreadMessageW(threadId, WM_QUIT, 0, 0);
        if (thread.joinable()) thread.join();
    }

    void set(std::shared_ptr<const ArmedPaste> binding) {
        if (binding) start();
        const std::scoped_lock lock(bindings);
        armed = std::move(binding);
    }

    std::shared_ptr<const ArmedPaste> take() {
        const std::scoped_lock lock(bindings);
        return std::exchange(requested, nullptr);
    }
};
}
