// SPDX-License-Identifier: MPL-2.0
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <shellapi.h>
#include <dwmapi.h>
#include <WebView2.h>
#include <wrl/client.h>
#include <atomic>
#include <filesystem>
#include <functional>
#include <string>
#include "LaunchView.hpp"
#include "HistoryPopup.hpp"
#include "LoginItem.hpp"

#ifdef __MINGW32__
__CRT_UUID_DECL(ICoreWebView2WebMessageReceivedEventHandler,0x57213f19,0x00e6,0x49fa,0x8e,0x07,0x89,0x8e,0xa0,0x1e,0xcb,0xd2)
__CRT_UUID_DECL(ICoreWebView2AddScriptToExecuteOnDocumentCreatedCompletedHandler, 0xb99369f3, 0x9b11, 0x47b5, 0xbc, 0x6f, 0x8e, 0x78, 0x95, 0xfc, 0xea, 0x17)
__CRT_UUID_DECL(ICoreWebView2NavigationStartingEventHandler, 0x9adbe429, 0xf36d, 0x432b, 0x9d, 0xdc, 0xf8, 0x88, 0x1f, 0xbd, 0x76, 0xe3)
__CRT_UUID_DECL(ICoreWebView2NewWindowRequestedEventHandler, 0xd4c185fe, 0xc81c, 0x4989, 0x97, 0xaf, 0x2d, 0x3f, 0xa7, 0xab, 0x56, 0x51)
__CRT_UUID_DECL(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler, 0x6c4819f3, 0xc9b7, 0x4260, 0x81, 0x27, 0xc9, 0xf5, 0xbd, 0xe7, 0xf6, 0x8c)
__CRT_UUID_DECL(ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler, 0x4e8a3389, 0xc9d8, 0x4bd2, 0xb6, 0xb5, 0x12, 0x4f, 0xee, 0x6c, 0xc1, 0x4d)
#endif

namespace {
using Microsoft::WRL::ComPtr;
constexpr wchar_t windowClass[] = L"CrossScreen.MainWindow";
constexpr UINT_PTR startupTimer = 1;
constexpr UINT_PTR silentWorkerTimer = 4;

template <class Interface, class... Args>
class Callback final : public Interface {
    std::atomic<ULONG> references{1};
    std::function<HRESULT(Args...)> handler;
public:
    explicit Callback(std::function<HRESULT(Args...)> handler) : handler(std::move(handler)) {}
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID type, void** result) override {
        if (!result) return E_POINTER;
        *result = nullptr;
        if (type != __uuidof(Interface) && type != __uuidof(IUnknown)) return E_NOINTERFACE;
        *result = static_cast<Interface*>(this);
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++references; }
    ULONG STDMETHODCALLTYPE Release() override {
        const auto remaining = --references;
        if (!remaining) delete this;
        return remaining;
    }
    HRESULT STDMETHODCALLTYPE Invoke(Args... args) override { return handler(args...); }
};

template <class Interface, class... Args, class Function>
ComPtr<Interface> eventHandler(Function function) {
    ComPtr<Interface> result;
    result.Attach(new Callback<Interface, Args...>(function));
    return result;
}

struct Handle {
    HANDLE value = nullptr;
    ~Handle() { close(); }
    void close() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); value = nullptr; }
};

bool allowedPage(std::wstring_view page) {
    return page.empty() || page == L"settings" || page == L"transfer" || page == L"diagnostics" || page == L"clipboard-history" || page == L"quit";
}

constexpr std::wstring_view diagnosticPrefix = L"diagnostic-copy:";

bool copyDiagnosticText(HWND owner, std::wstring_view text) {
    if (text.size() > 8192 || !text.starts_with(L"MouseRoam v") ||
        text.find(L'\n') == text.npos || text.find(L'\0') != text.npos) return false;
    // Prepare the complete Unicode text before touching the existing clipboard.
    HGLOBAL contents = GlobalAlloc(GHND, (2 * text.size() + 1) * sizeof(wchar_t));
    if (!contents) return false;
    auto out = static_cast<wchar_t*>(GlobalLock(contents));
    if (!out) { GlobalFree(contents); return false; }
    wchar_t previous = 0;
    for (wchar_t c : text) {
        if (c == L'\n' && previous != L'\r') *out++ = L'\r';
        *out++ = previous = c;
    }
    *out = 0;
    GlobalUnlock(contents);
    bool copied = false;
    if (OpenClipboard(owner)) {
        // The normal clipboard monitor applies the user's sharing policy.
        // Only the receiving side marks text to prevent a return trip.
        if (EmptyClipboard() && SetClipboardData(CF_UNICODETEXT, contents)) {
            contents = nullptr;
            copied = true;
        }
        if (!CloseClipboard()) copied = false;
    }
    if (contents) GlobalFree(contents);
    return copied;
}

class DesktopWindow {
    HWND window = nullptr, message = nullptr;
    Handle worker, input, output;
    HMODULE browserLoader = nullptr;
    ComPtr<ICoreWebView2Environment> browser;
    ComPtr<ICoreWebView2Controller> historyController;
    HWND historyWindow = nullptr;
    unsigned historyTicket = 0;
    bool leftHeld = false, rightHeld = false;
    ComPtr<ICoreWebView2Controller> controller;
    ComPtr<ICoreWebView2> web;
    bool pageVisible = true;
    std::wstring url, section, executable;
    std::string line;
    std::filesystem::path root;
    ULONGLONG startupDeadline = 0;
    bool closing = false;
    bool failed = false;
    bool quietLogin = false, loadingBrowser = false, openingMain = false, pendingHistory = false;
    unsigned generation = 0, retries = 0;
    LaunchView splash;
    HWND cover = nullptr;
    LONG captionInset = 0;
    RECT lastBounds{-1,-1,-1,-1};
    HWND dismiss = nullptr, retry = nullptr, exitButton = nullptr;

    void position(bool cold) {
        RECT current{};
        GetWindowRect(window,&current);
        if (!cold && (IsZoomed(window) || IsIconic(window))) return;
        POINT pt{};
        GetCursorPos(&pt);
        auto monitor = MonitorFromPoint(pt,MONITOR_DEFAULTTONEAREST);
        MONITORINFO info{sizeof(info)};
        if (!cold) {
            const auto previous = MonitorFromWindow(window,MONITOR_DEFAULTTONULL);
            if (previous && GetMonitorInfoW(previous,&info) &&
                current.left+80<info.rcWork.right && current.right-80>info.rcWork.left &&
                current.top>=info.rcWork.top-8 && current.top+40<info.rcWork.bottom) return;
        }
        if (!GetMonitorInfoW(monitor,&info)) return;
        auto work = info.rcWork;
        int dpi=GetDpiForWindow(window);
        int w=std::min<LONG>(work.right-work.left,cold?MulDiv(1000,dpi,96):current.right-current.left);
        int h=std::min<LONG>(work.bottom-work.top,cold?MulDiv(760,dpi,96):current.bottom-current.top);
        SetWindowPos(window,nullptr,work.left+(work.right-work.left-w)/2,work.top+(work.bottom-work.top-h)/2,
                     w,h,SWP_NOZORDER|SWP_NOACTIVATE);
    }

    // An opaque sibling covers WebView2 until the document has painted at its final size.
    static LRESULT CALLBACK coverProc(HWND hwnd, UINT event, WPARAM w, LPARAM l) {
        auto app = reinterpret_cast<DesktopWindow*>(GetWindowLongPtrW(GetParent(hwnd),GWLP_USERDATA));
        if (event == WM_ERASEBKGND) return 1;
        if (event == WM_LBUTTONDOWN && app && app->splash.active) {
            POINT pt{};
            GetCursorPos(&pt);
            SendMessageW(app->window,WM_NCLBUTTONDOWN,HTCAPTION,MAKELPARAM(pt.x,pt.y));
            return 0;
        }
        if (event == WM_PAINT && app && app->splash.active) {
            app->splash.paint(hwnd,app->url.empty()?mrText(L"正在启动本机服务…"):mrText(L"正在加载界面…"),app->captionInset);
            return 0;
        }
        return DefWindowProcW(hwnd,event,w,l);
    }

    // Minimize keeps a taskbar button. Tray close hides the HWND. In either
    // case the page must relinquish its own capture and stop presenting, but
    // the WebView, status connection and input worker must stay alive.
    void setPageVisible(bool visible, bool retryOnce = true) {
        if (closing || failed || splash.active || !controller) return;
        if (!visible) {
            const auto capture = GetCapture();
            if (capture && (capture == window || IsChild(window, capture))) ReleaseCapture();
        }
        if (pageVisible == visible) return;
        if (SUCCEEDED(controller->put_IsVisible(visible ? TRUE : FALSE))) pageVisible = visible;
        else if (retryOnce) PostMessageW(window, WM_APP+85, 0, 0);
    }

    void layoutView() {
        if (!splash.active && IsIconic(window)) return;
        RECT bounds{};
        GetClientRect(window,&bounds);
        if (splash.active && cover) {
            SetWindowPos(cover,HWND_TOP,0,0,bounds.right,bounds.bottom,SWP_NOACTIVATE);
            if (IsWindowVisible(dismiss)) SetWindowPos(dismiss,HWND_TOP,0,0,0,0,SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE);
            bounds.top = std::min(bounds.bottom,captionInset);
        }
        if (controller && !EqualRect(&lastBounds,&bounds) && SUCCEEDED(controller->put_Bounds(bounds))) lastBounds=bounds;
    }

    void refreshFrame() {
        SetWindowPos(window,nullptr,0,0,0,0,SWP_NOMOVE|SWP_NOSIZE|SWP_NOZORDER|SWP_NOACTIVATE|SWP_FRAMECHANGED|SWP_NOCOPYBITS);
        layoutView();
    }

    void finishSplash() {
        if (!splash.active) return;
        KillTimer(window,2);
        ShowWindow(dismiss,SW_HIDE);
        // The caption takes the space previously reserved above the browser.
        splash.stop();
        refreshFrame();
        setPageVisible(IsWindowVisible(window) && !IsIconic(window));
        ShowWindow(cover,SW_HIDE);
        RedrawWindow(window,nullptr,nullptr,RDW_INVALIDATE|RDW_FRAME|RDW_ALLCHILDREN);
    }

    void startSplash() {
        ++generation;
        retries=0;
        failed=false;
        line.clear();
        url.clear();
        showSplash();
    }

    void showSplash() {
        for (auto item : {message,retry,exitButton,dismiss}) ShowWindow(item,SW_HIDE);
        lastBounds = {-1,-1,-1,-1};
        splash.start(root / L"resources/apps/desktop/ui");
        styleCaption();
        refreshFrame();
        ShowWindow(cover,SW_SHOWNA);
        SetTimer(window,2,40,nullptr);
        InvalidateRect(cover,nullptr,FALSE);
    }

    void restart() {
        if (!failed) return;
        if (worker.value && WaitForSingleObject(worker.value,0)==WAIT_TIMEOUT) {
            if (++retries > 34) {
                KillTimer(window,3);
                retries=0;
                SetWindowTextW(message,mrText(L"上一次启动尚未退出，请稍后重试。"));
                return;
            }
            SetTimer(window,3,150,nullptr);
            return;
        }
        KillTimer(window,3);
        dismissHistory();
        if (controller) controller->Close();
        controller.Reset();
        loadingBrowser=openingMain=pendingHistory=false;
        pageVisible = true;
        web.Reset();
        worker.close();
        output.close();
        startSplash();
        if (!launch()) fail(mrText(L"无法启动后台。请检查应用文件。"));
    }

    void fail(const wchar_t* reason) {
        if (closing || failed) return;
        failed = true;
        if (quietLogin) {
            // There is no tray without the worker. Release the instance lock
            // so the next deliberate launch can show the normal recovery UI.
            PostMessageW(window,WM_APP,0,0);
            return;
        }
        finishSplash();
        ShowWindow(retry, SW_SHOW);
        ShowWindow(exitButton, SW_SHOW);
        KillTimer(window, startupTimer);
        ShowWindow(message, SW_SHOW);
        SetWindowTextW(message, reason);
        if (controller) controller->put_IsVisible(FALSE);
        input.close();
    }

    std::wstring session;
    bool launch() {
        GUID id{};
        wchar_t value[40]{};
        if (FAILED(CoCreateGuid(&id)) || !StringFromGUID2(id,value,40)) return false;
        session=value;
        SECURITY_ATTRIBUTES attributes{sizeof(attributes), nullptr, TRUE};
        Handle childInput, childOutput, childError;
        if (!CreatePipe(&childInput.value, &input.value, &attributes, 0)
            || !SetHandleInformation(input.value, HANDLE_FLAG_INHERIT, 0)
            || !CreatePipe(&output.value, &childOutput.value, &attributes, 0)
            || !SetHandleInformation(output.value, HANDLE_FLAG_INHERIT, 0)) return false;
        childError.value = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &attributes, OPEN_EXISTING, 0, nullptr);
        if (childError.value == INVALID_HANDLE_VALUE) return false;
        const auto node = (root / L"resources/node.exe").wstring();
        const auto script = (root / L"resources/apps/desktop/desktop-host.mjs").wstring();
        SetEnvironmentVariableW(L"CROSSSCREEN_DESKTOP_PET", (root / L"resources/apps/desktop/target/windows/MouseRoamPet.exe").c_str());
        SYSTEM_POWER_STATUS power{};
        if (GetSystemPowerStatus(&power) && power.BatteryFlag != 255)
            SetEnvironmentVariableW(L"CROSSSCREEN_FORM", (power.BatteryFlag & 128) ? L"tower" : L"laptop");
        SetEnvironmentVariableW(L"CROSSSCREEN_MAIN_WINDOW", L"1");
        auto command = L"\"" + node + L"\" \"" + script + L"\" 0";
        if (quietLogin) command += L" --login-item";
        STARTUPINFOW startup{sizeof(startup)};
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = childInput.value;
        startup.hStdOutput = childOutput.value;
        startup.hStdError = childError.value;
        PROCESS_INFORMATION child{};
        if (!SetEnvironmentVariableW(L"CROSSSCREEN_PROTECT_PAIR",L"1")) return false;
        if (!SetEnvironmentVariableW(L"CROSSSCREEN_APP_SESSION",value)) return false;
        const auto started = CreateProcessW(node.c_str(), command.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW,
                            nullptr, root.c_str(), &startup, &child);
        SetEnvironmentVariableW(L"CROSSSCREEN_APP_SESSION",nullptr);
        if (!started) return false;
        CloseHandle(child.hThread);
        worker.value = child.hProcess;
        startupDeadline = GetTickCount64() + (quietLogin ? 45000 : 12000);
        return SetTimer(window, startupTimer, 50, nullptr) != 0;
    }

    void poll() {
        if (WaitForSingleObject(worker.value, 0) == WAIT_OBJECT_0 || GetTickCount64() >= startupDeadline) {
            fail(mrText(L"无法启动后台。请检查应用文件后重新打开。"));
            return;
        }
        DWORD available = 0;
        if (!PeekNamedPipe(output.value, nullptr, 0, nullptr, &available, nullptr) || !available) return;
        char buffer[128];
        DWORD used = 0;
        if (!ReadFile(output.value, buffer, sizeof(buffer), &used, nullptr)) return;
        line.append(buffer, used);
        const auto end = line.find('\n');
        if (line.size() > 128) { fail(mrText(L"无法确认后台状态。")); return; }
        if (end == std::string::npos) return;
        line.resize(end);
        if (line.ends_with('\r')) line.pop_back();
        constexpr std::string_view prefix = "http://127.0.0.1:";
        if (!line.starts_with(prefix) || !line.ends_with('/') || line.size() <= prefix.size() + 1
            || line.substr(prefix.size(), line.size() - prefix.size() - 1).find_first_not_of("0123456789") != std::string::npos) {
            fail(mrText(L"无法确认后台地址。"));
            return;
        }
        KillTimer(window, startupTimer);
        url.assign(line.begin(), line.end());
        if (quietLogin) SetTimer(window,silentWorkerTimer,1500,nullptr);
        loadViews();
    }

    void browserFailed(const wchar_t* reason) {
        loadingBrowser = pendingHistory = false;
        // A failed history popup must not stop input or the tray at login.
        if (!quietLogin) fail(reason);
    }

    void createBrowser() {
        loadingBrowser = true;
        // Keep one module reference for the process, including retries after
        // failed environment creation. Callbacks can outlive a single attempt.
        if (!browserLoader) browserLoader = LoadLibraryExW((root / L"WebView2Loader.dll").c_str(), nullptr,
                                           LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
        using CreateEnvironment = HRESULT (STDAPICALLTYPE*)(PCWSTR, PCWSTR, ICoreWebView2EnvironmentOptions*,
            ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler*);
        const auto create = browserLoader ? reinterpret_cast<CreateEnvironment>(GetProcAddress(browserLoader, "CreateCoreWebView2EnvironmentWithOptions")) : nullptr;
        if (!create) { browserFailed(mrText(L"无法加载 WebView2 窗口组件。请检查应用文件。")); return; }
        wchar_t appData[32768]{};
        const auto length = GetEnvironmentVariableW(L"LOCALAPPDATA", appData, static_cast<DWORD>(std::size(appData)));
        if (!length || length >= std::size(appData)) { browserFailed(mrText(L"找不到 Windows 用户目录。")); return; }
        const auto folder = std::filesystem::path(appData) / L"CrossScreen" / L"WebView";
        auto completed = eventHandler<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler, HRESULT, ICoreWebView2Environment*>(
            [this,attempt=generation](HRESULT code, ICoreWebView2Environment* environment) -> HRESULT {
                if (closing || failed || generation!=attempt) return S_OK;
                if (FAILED(code) || !environment) {
                    browserFailed(mrText(L"无法启动 WebView2。请安装或修复 Microsoft Edge WebView2 Runtime。"));
                    return S_OK;
                }
                loadingBrowser = false;
                browser = environment;
                loadViews();
                return S_OK;
            });
        if (FAILED(create(nullptr, folder.c_str(), nullptr, completed.Get()))) {
            browserFailed(mrText(L"无法启动 WebView2。请安装 Microsoft Edge WebView2 Runtime。"));
        }
    }

    // The native tray and paired input session work without a WebView.
    // A history shortcut may need its own page while the main window is
    // still unopened. Never navigate a hidden setup page just for history.
    void loadViews() {
        if (closing || failed || url.empty() || loadingBrowser || (quietLogin && !pendingHistory)) return;
        if (!browser) { createBrowser(); return; }
        if (pendingHistory) { pendingHistory = false; openHistory(); }
        if (quietLogin || controller || openingMain) return;
        openingMain = true;
        auto viewCompleted = eventHandler<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler, HRESULT, ICoreWebView2Controller*>(
            [this,attempt=generation](HRESULT result, ICoreWebView2Controller* view) -> HRESULT {
                if (closing || failed || generation!=attempt) {
                    if (view) view->Close();
                    return S_OK;
                }
                openingMain = false;
                if (FAILED(result) || !view) {
                    if (view) view->Close();
                    fail(mrText(L"无法创建桌面窗口。"));
                    return S_OK;
                }
                controller = view;
                layoutView();
                if (FAILED(controller->get_CoreWebView2(web.GetAddressOf()))) {
                    fail(mrText(L"无法读取窗口组件。"));
                    return S_OK;
                }
                configureView();
                return S_OK;
            });
        if (FAILED(browser->CreateCoreWebView2Controller(window, viewCompleted.Get()))) fail(mrText(L"无法创建桌面窗口。"));
    }

    void revealLogin() {
        quietLogin = false;
        KillTimer(window,silentWorkerTimer);
        if (failed || closing) return;
        showSplash();
        constexpr char request[] = "show\n";
        DWORD written = 0;
        if (!WriteFile(input.value,request,sizeof(request)-1,&written,nullptr) || written!=sizeof(request)-1) {
            fail(mrText(L"无法启动后台。请检查应用文件后重新打开。"));
            return;
        }
        PostMessageW(window,WM_APP+86,0,0);
    }

    void dismissHistory() {
        const auto hwnd = historyWindow;
        if (!hwnd) return;
        historyWindow = nullptr;
        RemovePropW(hwnd,history_popup::ticketKey);
        KillTimer(hwnd,1);
        ShowWindow(hwnd,SW_HIDE);
        if (historyController) historyController->Close();
        historyController.Reset();
        DestroyWindow(hwnd);
    }

    static LRESULT CALLBACK historyProc(HWND hwnd, UINT event, WPARAM first, LPARAM second) {
        if (event == WM_NCCREATE) {
            auto data = reinterpret_cast<CREATESTRUCTW*>(second);
            SetWindowLongPtrW(hwnd,GWLP_USERDATA,reinterpret_cast<LONG_PTR>(data->lpCreateParams));
        }
        auto app = reinterpret_cast<DesktopWindow*>(GetWindowLongPtrW(hwnd,GWLP_USERDATA));
        if (!app || app->historyWindow != hwnd) return DefWindowProcW(hwnd,event,first,second);
        if (event == WM_CLOSE) { app->dismissHistory(); return 0; }
        if (event == WM_KEYDOWN && first == VK_ESCAPE) {
            PostMessageW(hwnd,WM_CLOSE,0,0);
            return 0;
        }
        if (event == WM_ACTIVATE && LOWORD(first)==WA_INACTIVE) {
            PostMessageW(hwnd,WM_CLOSE,0,0);
            return 0;
        }
        if (event == history_popup::restoreMessage) {
            const auto destination = reinterpret_cast<HWND>(second);
            if (first != app->historyTicket || GetForegroundWindow()!=hwnd || !IsWindow(destination)) return FALSE;
            const auto restored = SetForegroundWindow(destination);
            PostMessageW(hwnd,WM_CLOSE,0,0);
            return restored;
        }
        if (event == WM_TIMER) {
            const bool left = GetAsyncKeyState(VK_LBUTTON)<0, right = GetAsyncKeyState(VK_RBUTTON)<0;
            POINT point{};
            RECT rect{};
            if (((left && !app->leftHeld) || (right && !app->rightHeld)) &&
                GetCursorPos(&point) && GetWindowRect(hwnd,&rect) && !PtInRect(&rect,point))
                PostMessageW(hwnd,WM_CLOSE,0,0);
            app->leftHeld=left;
            app->rightHeld=right;
            return 0;
        }
        if (event == WM_SIZE && app->historyController) {
            RECT rect{};
            GetClientRect(hwnd,&rect);
            app->historyController->put_Bounds(rect);
        }
        return DefWindowProcW(hwnd,event,first,second);
    }

    void openHistory() {
        if (!browser || closing || failed || url.empty()) return;
        if (historyWindow) { dismissHistory(); return; }
        POINT point{};
        GetCursorPos(&point);
        MONITORINFO info{sizeof(info)};
        if (!GetMonitorInfoW(MonitorFromPoint(point,MONITOR_DEFAULTTONEAREST),&info)) return;
        historyWindow = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_TOPMOST,history_popup::windowClass,
            mrText(L"MouseRoam · 剪贴板历史"),WS_POPUP | WS_CLIPCHILDREN,point.x,point.y,1,1,
            nullptr,nullptr,GetModuleHandleW(nullptr),this);
        if (!historyWindow) return;
        if (++historyTicket == 0) ++historyTicket;
        if (!SetPropW(historyWindow,history_popup::ticketKey,reinterpret_cast<HANDLE>(static_cast<ULONG_PTR>(historyTicket)))) {
            dismissHistory(); return;
        }
        const auto work = info.rcWork;
        const auto dpi = GetDpiForWindow(historyWindow);
        const int width = std::min<int>(work.right-work.left,MulDiv(420,dpi,96));
        const int height = std::min<int>(work.bottom-work.top,MulDiv(470,dpi,96));
        const int gap = MulDiv(10,dpi,96);
        DWORD rounded=2;
        DwmSetWindowAttribute(historyWindow,33,&rounded,sizeof(rounded));
        SetWindowPos(historyWindow,HWND_TOPMOST,
            history_popup::position(point.x,work.left,work.right,width,gap),
            history_popup::position(point.y,work.top,work.bottom,height,gap),width,height,SWP_SHOWWINDOW);
        SetForegroundWindow(historyWindow);
        leftHeld=GetAsyncKeyState(VK_LBUTTON)<0;
        rightHeld=GetAsyncKeyState(VK_RBUTTON)<0;
        SetTimer(historyWindow,1,32,nullptr);
        auto done = eventHandler<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler,HRESULT,ICoreWebView2Controller*>(
            [this,id=historyTicket](HRESULT hr,ICoreWebView2Controller* view)->HRESULT {
                if (!historyWindow || historyTicket!=id || closing) { if(view) view->Close(); return S_OK; }
                ComPtr<ICoreWebView2> page;
                if (FAILED(hr) || !view || FAILED(view->get_CoreWebView2(page.GetAddressOf()))) {
                    if (view) view->Close();
                    dismissHistory(); return S_OK;
                }
                historyController=view;
                RECT rect{};
                GetClientRect(historyWindow,&rect);
                view->put_Bounds(rect);
                configureView(page.Get(),id);
                return S_OK;
            });
        if (FAILED(browser->CreateCoreWebView2Controller(historyWindow,done.Get()))) dismissHistory();
    }

    void loginRequest(ICoreWebView2* page, std::wstring_view source, std::wstring_view command) {
        if (page != web.Get() || !login_item::mainDocument(source,url) || !login_item::isCommand(command)) return;
        LPWSTR current = nullptr;
        const bool trusted = SUCCEEDED(page->get_Source(&current)) && current
            && login_item::canRequest(url,source,current,command,IsWindowVisible(window) && !IsIconic(window));
        CoTaskMemFree(current);
        if (!trusted) return;
        login_item::CurrentUser store;
        const auto status = login_item::apply(store,executable,command);
        // The only values marshalled back are fixed state names. No registry
        // values, filenames or executable arguments cross this boundary.
        const auto script = L"window.dispatchEvent(new CustomEvent('mouseroam-login',{detail:'"
            + std::wstring(status) + L"'}));";
        page->ExecuteScript(script.c_str(),nullptr);
    }

    void diagnosticRequest(ICoreWebView2* page, ICoreWebView2WebMessageReceivedEventArgs* args,
                           std::wstring_view source, std::wstring_view command) {
        if (page != web.Get() || !login_item::mainDocument(source,url)) return;
        command.remove_prefix(diagnosticPrefix.size());
        if (command.size() < 17 || command[16] != L':') return;
        const auto id = command.substr(0,16);
        if (id.find_first_not_of(L"0123456789abcdef") != id.npos) return;
        LPWSTR current = nullptr, json = nullptr;
        const bool allowed = pageVisible && !splash.active && IsWindowVisible(window) && !IsIconic(window)
            && SUCCEEDED(page->get_Source(&current)) && current && current == url + L"#diagnostics";
        CoTaskMemFree(current);
        // TryGetWebMessageAsString provides a null-terminated LPWSTR without
        // a length. Check the JSON encoding too so embedded NUL cannot truncate a report.
        const bool ok = allowed && SUCCEEDED(args->get_WebMessageAsJson(&json)) && json
            && std::wstring_view(json).find(L"\\u0000") == std::wstring_view::npos
            && copyDiagnosticText(window,command.substr(17));
        CoTaskMemFree(json);
        const auto script = L"window.dispatchEvent(new CustomEvent('mouseroam-diagnostic-copy',{detail:{id:'"
            + std::wstring(id) + L"',ok:" + (ok ? L"true" : L"false") + L"}}));";
        page->ExecuteScript(script.c_str(),nullptr);
    }

    void configureView(ICoreWebView2* page=nullptr, unsigned id=0) {
        if (!page) page=web.Get();
        const auto problem=[this,id](const wchar_t* reason) {
            if (id) dismissHistory(); else fail(reason);
        };
        auto navigation = eventHandler<ICoreWebView2NavigationStartingEventHandler, ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs*>(
            [this](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
                LPWSTR uri = nullptr;
                if (FAILED(args->get_Uri(&uri)) || !uri) return args->put_Cancel(TRUE);
                const bool local = std::wstring_view(uri).starts_with(url);
                CoTaskMemFree(uri);
                return args->put_Cancel(!local);
            });
        auto popup = eventHandler<ICoreWebView2NewWindowRequestedEventHandler, ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs*>(
            [](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) { return args->put_Handled(TRUE); });
        auto launchMessage = eventHandler<ICoreWebView2WebMessageReceivedEventHandler, ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs*>(
            [this,attempt=generation,id](ICoreWebView2* sender,ICoreWebView2WebMessageReceivedEventArgs* args)->HRESULT {
                if (closing || failed || attempt!=generation || (id && (!historyWindow || historyTicket!=id))) return S_OK;
                LPWSTR source=nullptr, signal=nullptr;
                if (SUCCEEDED(args->get_Source(&source)) && source && std::wstring_view(source).starts_with(url)
                    && SUCCEEDED(args->TryGetWebMessageAsString(&signal)) && signal) {
                    if (id) {
                        if (std::wstring_view(signal)==L"history-close") PostMessageW(historyWindow,WM_CLOSE,0,0);
                    } else if (login_item::isCommand(signal)) loginRequest(sender,source,signal);
                    else if (std::wstring_view(signal).starts_with(diagnosticPrefix)) diagnosticRequest(sender,args,source,signal);
                    else if (splash.active && std::wstring_view(signal)==L"content-ready") finishSplash();
                    else if (splash.active && std::wstring_view(signal)==L"launch-error") fail(mrText(L"无法启动后台，请检查本机权限和应用文件。"));
                }
                CoTaskMemFree(source);
                CoTaskMemFree(signal);
                return S_OK;
            });
        EventRegistrationToken token{};
        if (FAILED(page->add_WebMessageReceived(launchMessage.Get(),&token))) { problem(mrText(L"无法连接启动界面。")); return; }
        if (FAILED(page->add_NavigationStarting(navigation.Get(), &token))
            || FAILED(page->add_NewWindowRequested(popup.Get(), &token))) { problem(mrText(L"无法配置桌面窗口。")); return; }
        ComPtr<ICoreWebView2Settings> settings;
        if (SUCCEEDED(page->get_Settings(settings.GetAddressOf()))) {
            settings->put_IsStatusBarEnabled(FALSE);
            settings->put_AreDevToolsEnabled(FALSE);
            settings->put_AreDefaultContextMenusEnabled(FALSE);
        }
        if (!id) { layoutView(); ShowWindow(message, SW_HIDE); }
        auto script=L"window.mouseRoamNativeCaption=true;if(location.origin+'/'==='" + url + L"') window.crossScreenSession='" + session + L"'";
        if (id) script+=L";window.mouseRoamHistoryPopup="+std::to_wstring(id);
        auto injected=eventHandler<ICoreWebView2AddScriptToExecuteOnDocumentCreatedCompletedHandler,HRESULT,LPCWSTR>(
            [this,attempt=generation,id](HRESULT hr,LPCWSTR)->HRESULT {
                if (!closing && !failed && attempt==generation) {
                    if (id) {
                        if (historyWindow && historyTicket==id) {
                            ComPtr<ICoreWebView2> popupPage;
                            if (FAILED(hr) || FAILED(historyController->get_CoreWebView2(popupPage.GetAddressOf())) ||
                                FAILED(popupPage->Navigate((url+L"#clipboard-history").c_str()))) dismissHistory();
                            else historyController->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
                        }
                    } else if (SUCCEEDED(hr)) navigate(); else fail(mrText(L"无法初始化窗口。"));
                }
                return S_OK;
            });
        if (FAILED(page->AddScriptToExecuteOnDocumentCreated(script.c_str(),injected.Get()))) problem(mrText(L"无法初始化本机授权。"));
    }

    void navigate() const {
        const auto destination = section.empty() ? url : url + L"#" + section;
        web->Navigate(destination.c_str());
    }

    void showSection(std::wstring_view requested) {
        if (requested.empty()) return;
        section.assign(requested);
        if (web && !failed) {
            const auto script = L"location.hash = '" + section + L"';";
            web->ExecuteScript(script.c_str(), nullptr);
        }
    }

    static LRESULT CALLBACK procedure(HWND window, UINT event, WPARAM first, LPARAM second) {
        auto app = reinterpret_cast<DesktopWindow*>(GetWindowLongPtrW(window, GWLP_USERDATA));
        if (event == WM_NCCREATE) {
            app = static_cast<DesktopWindow*>(reinterpret_cast<CREATESTRUCTW*>(second)->lpCreateParams);
            app->window = window;
            SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(app));
        }
        return app ? app->onMessage(event, first, second) : DefWindowProcW(window, event, first, second);
    }

    void styleCaption() {
        // Retain native caption controls, snapping, system menu and resize borders.
        HIGHCONTRASTW contrast{sizeof(contrast)};
        const bool accessible = SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(contrast), &contrast, 0)
            && (contrast.dwFlags & HCF_HIGHCONTRASTON);
        DWORD light = 1, bytes = sizeof(light);
        RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
                     L"AppsUseLightTheme", RRF_RT_REG_DWORD, nullptr, &light, &bytes);
        const BOOL dark = !accessible && !light;
        splash.dark = dark;
        DWORD rounded=2;
        DwmSetWindowAttribute(window,33,&rounded,sizeof(rounded));
        const COLORREF system = 0xffffffff;
        const COLORREF background = accessible ? system : dark ? RGB(35,38,64) : RGB(237,241,255);
        const COLORREF foreground = accessible ? system : dark ? RGB(214,218,240) : RGB(81,84,107);
        const COLORREF border = accessible ? system : dark ? RGB(64,68,94) : RGB(215,221,241);
        // Unsupported attributes leave the Windows default frame intact.
        DwmSetWindowAttribute(window, 20 /* immersive dark mode */, &dark, sizeof(dark));
        DwmSetWindowAttribute(window, 34 /* border */, &border, sizeof(border));
        DwmSetWindowAttribute(window, 35 /* caption */, &background, sizeof(background));
        DwmSetWindowAttribute(window, 36 /* text */, &foreground, sizeof(foreground));
    }

    LRESULT onMessage(UINT event, WPARAM first, LPARAM second) {
        switch (event) {
            case WM_NCCALCSIZE: {
                // Keep the standard frame and its DPI-dependent invisible borders for the
                // entire lifetime. Only extend the splash over the reserved caption.
                auto* rect = first ? &reinterpret_cast<NCCALCSIZE_PARAMS*>(second)->rgrc[0]
                                   : reinterpret_cast<RECT*>(second);
                const RECT outer = *rect;
                const LRESULT flags = DefWindowProcW(window,event,first,second);
                if (splash.active && !IsIconic(window)) {
                    const LONG border = std::max(0L,rect->left-outer.left);
                    captionInset = std::max(0L,rect->top-outer.top-border);
                    rect->top -= captionInset;
                    return 0;
                }
                return flags;
            }
            case WM_ERASEBKGND:
                if (splash.active || (controller && !failed)) return 1;
                break;
            case WM_NCHITTEST:
                if (splash.active) {
                    POINT point{static_cast<short>(LOWORD(second)),static_cast<short>(HIWORD(second))};
                    RECT button{};
                    if (dismiss && IsWindowVisible(dismiss) && GetWindowRect(dismiss,&button) && PtInRect(&button,point)) return HTCLIENT;
                    return HTCAPTION;
                }
                break;
            case WM_COMMAND:
                if (second && reinterpret_cast<HWND>(second)==retry) { restart(); return 0; }
                if (second && (reinterpret_cast<HWND>(second)==dismiss || reinterpret_cast<HWND>(second)==exitButton)) {
                    DestroyWindow(window); return 0;
                }
                break;
            case WM_DISPLAYCHANGE: position(false); return 0;
            case WM_DPICHANGED: {
                auto rect=reinterpret_cast<RECT*>(second);
                SetWindowPos(window,nullptr,rect->left,rect->top,rect->right-rect->left,rect->bottom-rect->top,SWP_NOZORDER|SWP_NOACTIVATE);
                return 0;
            }
            case WM_SETTINGCHANGE:
            case WM_THEMECHANGED:
                styleCaption();
                return DefWindowProcW(window, event, first, second);
            case WM_SHOWWINDOW:
                setPageVisible(first && !IsIconic(window));
                break;
            case WM_SIZE: {
                if (first == SIZE_MINIMIZED) {
                    setPageVisible(false);
                    return 0;
                }
                RECT bounds{};
                GetClientRect(window, &bounds);
                if (message) {
                    MoveWindow(message,24,bounds.bottom/2-60,bounds.right-48,56,TRUE);
                    MoveWindow(retry,bounds.right/2-112,bounds.bottom/2,100,36,TRUE);
                    MoveWindow(exitButton,bounds.right/2+12,bounds.bottom/2,100,36,TRUE);
                    MoveWindow(dismiss,bounds.right-52,12,36,32,TRUE);
                }
                layoutView();
                setPageVisible(IsWindowVisible(window) && !IsIconic(window));
                return 0;
            }
            case WM_TIMER:
                if (first==2 && splash.active) {
                    if (splash.age()>=15000) fail(mrText(L"启动超时，请检查本机服务或重试。"));
                    else {
                        if (splash.age()>=3000 && !IsWindowVisible(dismiss))
                            SetWindowPos(dismiss,HWND_TOP,0,0,0,0,SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE|SWP_SHOWWINDOW);
                        InvalidateRect(cover,nullptr,FALSE);
                    }
                }
                if (first==3) restart();
                if (first == startupTimer && !failed) poll();
                if (first == silentWorkerTimer && quietLogin && WaitForSingleObject(worker.value,0) != WAIT_TIMEOUT)
                    PostMessageW(window,WM_APP,0,0);
                return 0;
            case WM_COPYDATA: {
                const auto* data = reinterpret_cast<const COPYDATASTRUCT*>(second);
                if (!data || !data->lpData || data->cbData < sizeof(wchar_t)
                    || data->cbData > 32 * sizeof(wchar_t) || data->cbData % sizeof(wchar_t)) return FALSE;
                const std::wstring_view requested(static_cast<const wchar_t*>(data->lpData), data->cbData / sizeof(wchar_t) - 1);
                if (!allowedPage(requested)) return FALSE;
                if (requested == L"quit") { PostMessageW(window, WM_APP, 0, 0); return TRUE; }
                // Run WebView creation outside the synchronous cross-process tray request.
                if (requested == L"clipboard-history") return PostMessageW(window,WM_APP+84,0,0);
                if (quietLogin) revealLogin();
                ShowWindow(window, IsIconic(window) ? SW_RESTORE : SW_SHOW);
                position(false);
                setPageVisible(IsWindowVisible(window) && !IsIconic(window));
                SetForegroundWindow(window);
                showSection(requested);
                return TRUE;
            }
            case WM_APP+84: pendingHistory = true; loadViews(); return 0;
            case WM_APP+86: loadViews(); return 0;
            case WM_APP+85:
                // A failed call during the minimize transition must not leave
                // a blank restored page or override a later hide.
                setPageVisible(IsWindowVisible(window) && !IsIconic(window), false);
                return 0;
            case WM_APP: DestroyWindow(window); return 0;
            case WM_CLOSE:
                if (web && !failed && !splash.active) {
                    setPageVisible(false);
                    ShowWindow(window, SW_HIDE);
                }
                else DestroyWindow(window);
                return 0;
            case WM_DESTROY:
                closing = true;
                dismissHistory();
                input.close();
                if (controller) controller->Close();
                PostQuitMessage(0);
                return 0;
            default: break;
        }
        return DefWindowProcW(window,event,first,second);
    }

public:
    int run(HINSTANCE instance, std::wstring initialPage, bool login) {
        quietLogin = login;
        section = std::move(initialPage);
        std::wstring path(32768, L'\0');
        const auto count = GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
        if (!count || count >= path.size()) return 2;
        path.resize(count);
        executable = path;
        root = std::filesystem::path(path).parent_path();
        WNDCLASSW type{};
        type.hInstance = instance;
        type.lpszClassName = windowClass;
        type.lpfnWndProc = procedure;
        type.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        type.hIcon = LoadIconW(instance, MAKEINTRESOURCEW(1));
        if (!type.hIcon) type.hIcon = LoadIconW(nullptr, IDI_APPLICATION);
        type.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
        POINT cursor{};
        GetCursorPos(&cursor);
        WNDCLASSW overlay{};
        overlay.hInstance=instance;
        overlay.lpszClassName=L"MouseRoam.LaunchCover";
        overlay.lpfnWndProc=coverProc;
        overlay.hCursor=type.hCursor;
        WNDCLASSW historyType=type;
        historyType.lpszClassName=history_popup::windowClass;
        historyType.lpfnWndProc=historyProc;
        if (!RegisterClassW(&historyType) || !RegisterClassW(&overlay) || !RegisterClassW(&type)
            || !CreateWindowExW(0, windowClass, L"MouseRoam", WS_OVERLAPPEDWINDOW|WS_CLIPCHILDREN,
            cursor.x,cursor.y,1,1,nullptr,nullptr,instance,this)) return 2;
        cover=CreateWindowW(overlay.lpszClassName,L"",WS_CHILD|WS_CLIPSIBLINGS,0,0,1,1,window,nullptr,instance,nullptr);
        if (!cover) return 2;
        message=CreateWindowW(L"STATIC",L"",WS_CHILD|SS_CENTER,0,0,1,1,window,nullptr,instance,nullptr);
        retry=CreateWindowW(L"BUTTON",mrText(L"重试"),WS_CHILD|BS_PUSHBUTTON,0,0,1,1,window,nullptr,instance,nullptr);
        exitButton=CreateWindowW(L"BUTTON",mrText(L"退出"),WS_CHILD|BS_PUSHBUTTON,0,0,1,1,window,nullptr,instance,nullptr);
        dismiss=CreateWindowW(L"BUTTON",L"×",WS_CHILD|BS_FLAT,0,0,1,1,window,nullptr,instance,nullptr);
        for (auto item:{message,retry,exitButton,dismiss})
            SendMessageW(item,WM_SETFONT,reinterpret_cast<WPARAM>(GetStockObject(DEFAULT_GUI_FONT)),TRUE);
        position(true);
        if (!quietLogin) {
            startSplash();
            ShowWindow(window,SW_SHOW);
            UpdateWindow(window);
            UpdateWindow(cover);
        }
        if (!launch()) fail(mrText(L"无法启动后台。请检查应用文件。"));
        MSG event{};
        while (GetMessageW(&event, nullptr, 0, 0) > 0) {
            TranslateMessage(&event);
            DispatchMessageW(&event);
        }
        if (worker.value) WaitForSingleObject(worker.value, 2500);
        return 0;
    }
};
} // namespace

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR, int) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    int count = 0;
    auto args = CommandLineToArgvW(GetCommandLineW(), &count);
    if (!args) return 2;
    const bool login = login_item::automatic(count,count>1 ? args[1] : nullptr);
    std::wstring page = count == 3 && std::wstring_view(args[1]) == L"--page" && allowedPage(args[2]) ? args[2] : L"";
    if (args) LocalFree(args);
    Handle single;
    single.value = CreateMutexW(nullptr, FALSE, L"Local\\CrossScreen.Desktop");
    if (!single.value) return 2;
    if (GetLastError() == ERROR_ALREADY_EXISTS) {
        if (login) return 0;
        for (int attempt = 0; attempt < 15; ++attempt) {
            if (const auto window = FindWindowW(windowClass, nullptr)) {
                DWORD owner = 0;
                if (GetWindowThreadProcessId(window,&owner)) AllowSetForegroundWindow(owner);
                COPYDATASTRUCT message{0, static_cast<DWORD>((page.size() + 1) * sizeof(wchar_t)), page.data()};
                SendMessageTimeoutW(window, WM_COPYDATA, 0, reinterpret_cast<LPARAM>(&message), SMTO_ABORTIFHUNG, 1000, nullptr);
                return 0;
            }
            Sleep(40);
        }
        return 2;
    }
    if (page == L"quit") return 0;
    if (FAILED(OleInitialize(nullptr))) return 2;
    Gdiplus::GdiplusStartupInput startup;
    ULONG_PTR graphics{};
    if (Gdiplus::GdiplusStartup(&graphics,&startup,nullptr)!=Gdiplus::Ok) { OleUninitialize(); return 2; }
    const auto result = DesktopWindow{}.run(instance, page, login);
    Gdiplus::GdiplusShutdown(graphics);
    OleUninitialize();
    return result;
}
