// SPDX-License-Identifier: MPL-2.0
// User-mode installer helper. No shell, arbitrary execution, file deletion or force-quit.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <shellapi.h>
#include <winver.h>
#include <shlobj.h>
#include <vector>
#include <filesystem>
#include "InstallerPolicy.hpp"
#include "InstallerPaths.hpp" // generated from the verified ZIP

namespace {
using namespace installer;
namespace fs=std::filesystem;
bool within(wstring_view path,wstring_view base) {
    return path.size()>=base.size() && same(path.substr(0,base.size()),base)
        && (path.size()==base.size() || path[base.size()]==L'\\');
}
bool validRoot(const wstring& path, bool backup) {
    if (!folder(path,backup ? longestPath-24 : longestPath) ||
        GetDriveTypeW(path.substr(0,3).c_str())!=DRIVE_FIXED) return false;
    wchar_t full[MAX_PATH]{};
    const auto size=GetFullPathNameW(path.c_str(),MAX_PATH,full,nullptr);
    if (!size || size>=MAX_PATH || !same(full,path)) return false;
    // Resolve each existing ancestor. A junction in an otherwise empty target is unsafe.
    for (size_t index=3;;) {
        const auto end=path.find(L'\\',index);
        const auto parent=path.substr(0,end);
        const DWORD attrs=GetFileAttributesW(parent.c_str());
        if (attrs==INVALID_FILE_ATTRIBUTES) {
            const auto code=GetLastError();
            if (code!=ERROR_FILE_NOT_FOUND && code!=ERROR_PATH_NOT_FOUND) return false;
            break;
        }
        if (!(attrs&FILE_ATTRIBUTE_DIRECTORY) || (attrs&FILE_ATTRIBUTE_REPARSE_POINT)) return false;
        wchar_t longName[MAX_PATH]{};
        auto n=GetLongPathNameW(parent.c_str(),longName,MAX_PATH);
        if (!n || n>=MAX_PATH || !same(parent,longName)) return false;
        if (end==wstring::npos) break;
        index=end+1;
    }
    wchar_t windows[MAX_PATH]{};
    if (!GetWindowsDirectoryW(windows,MAX_PATH) || within(path,windows)) return false;
    for (auto id:{CSIDL_PROGRAM_FILES,CSIDL_PROGRAM_FILESX86,CSIDL_PROFILE,CSIDL_LOCAL_APPDATA,CSIDL_APPDATA,
                  CSIDL_COMMON_APPDATA,CSIDL_STARTMENU,CSIDL_STARTUP,CSIDL_DESKTOPDIRECTORY}) {
        wchar_t folderPath[MAX_PATH]{};
        if (FAILED(SHGetFolderPathW(nullptr,id|CSIDL_FLAG_DONT_VERIFY,nullptr,SHGFP_TYPE_CURRENT,folderPath))) return false;
        if (within(folderPath,path)) return false;
        if ((id==CSIDL_LOCAL_APPDATA || id==CSIDL_APPDATA) && within(path,wstring(folderPath)+L"\\CrossScreen")) return false;
        if (id!=CSIDL_LOCAL_APPDATA && id!=CSIDL_APPDATA && id!=CSIDL_PROFILE && id!=CSIDL_DESKTOPDIRECTORY
            && within(path,folderPath)) return false;
    }
    return true;
}
bool product(const wstring& binary) {
    DWORD ignore{};
    DWORD size=GetFileVersionInfoSizeW(binary.c_str(),&ignore);
    if (!size || size>1024*1024) return false;
    std::vector<unsigned char> record(size);
    if (!GetFileVersionInfoW(binary.c_str(),0,size,record.data())) return false;
    const auto field=[&](const wchar_t* key,wstring_view expected) {
        void* text=nullptr;
        UINT len{};
        return VerQueryValueW(record.data(),key,&text,&len) && text && len==expected.size()+1
            && wstring_view(static_cast<const wchar_t*>(text),len-1)==expected;
    };
    return field(L"\\StringFileInfo\\040904B0\\ProductName",L"MouseRoam")
        && field(L"\\StringFileInfo\\040904B0\\OriginalFilename",L"MouseRoam.exe");
}
bool cleanTree(const fs::path& root, bool strict) {
    std::error_code ec;
    size_t files=0;
    fs::recursive_directory_iterator it(root,ec),end;
    for (;!ec && it!=end;it.increment(ec)) {
        const auto& path=it->path();
        if (path.native().size()>=MAX_PATH) return false;
        const auto attrs=GetFileAttributesW(path.c_str());
        if (attrs==INVALID_FILE_ATTRIBUTES || (attrs&FILE_ATTRIBUTE_REPARSE_POINT)) return false;
        if (strict) {
            const auto rel=path.lexically_relative(root).native();
            if (attrs&FILE_ATTRIBUTE_DIRECTORY) {
                if (!std::binary_search(std::begin(payloadDirs),std::end(payloadDirs),wstring_view(rel))) return false;
            } else {
                if (rel!=L"Uninstall.exe" && !std::binary_search(std::begin(payloadFiles),std::end(payloadFiles),wstring_view(rel))) return false;
                ++files;
            }
        }
    }
    return !ec && (!strict || files==std::size(payloadFiles)+1);
}
bool inspect(const wstring& path,wstring_view action) {
    const bool backup=action==L"pristine";
    if (!validRoot(path,backup)) return false;
    std::error_code ec;
    const fs::path root(path);
    if (!fs::exists(root,ec)) return !ec && action==L"validate";
    if (action==L"validate" && fs::is_empty(root,ec)) return !ec;
    if (ec || !cleanTree(root,backup)) return false;
    const auto regular=[&](const wchar_t* name){return fs::is_regular_file(root/name,ec) && !ec;};
    if (!regular(L"MouseRoam.exe") || !regular(L"resources\\apps\\desktop\\desktop-host.mjs")
        || !regular(L"resources\\node.exe") || !regular(L"WebView2Loader.dll")
        || !product(path+L"\\MouseRoam.exe")) return false;
    return action==L"validate" || regular(L"Uninstall.exe");
}

int running(bool quit) {
    const auto window=FindWindowW(L"CrossScreen.MainWindow",nullptr);
    if (!window) {
        HANDLE single=OpenMutexW(SYNCHRONIZE,FALSE,L"Local\\CrossScreen.Desktop");
        if (single) {CloseHandle(single);return 11;}
        return GetLastError()==ERROR_FILE_NOT_FOUND ? 0 : 11;
    }
    DWORD id{};
    if (!GetWindowThreadProcessId(window,&id) || !id) return 11;
    HANDLE process=OpenProcess(SYNCHRONIZE|PROCESS_QUERY_LIMITED_INFORMATION,FALSE,id);
    if (!process) return 11;
    wchar_t exe[1024]{};
    DWORD length=1024;
    const bool ours=QueryFullProcessImageNameW(process,0,exe,&length)
        && login_item::ownPath(exe) && product(exe);
    int result=ours ? 10 : 11;
    if (ours && quit) {
        wchar_t text[]=L"quit";
        COPYDATASTRUCT data{0,sizeof(text),text};
        DWORD current{};
        DWORD_PTR ack{};
        const bool ok=GetWindowThreadProcessId(window,&current) && current==id
            && SendMessageTimeoutW(window,WM_COPYDATA,0,reinterpret_cast<LPARAM>(&data),
                SMTO_ABORTIFHUNG|SMTO_BLOCK,2500,&ack) && ack;
        result=ok && WaitForSingleObject(process,12000)==WAIT_OBJECT_0 ? 0 : 11;
    }
    CloseHandle(process);
    return result;
}
}

int WINAPI wWinMain(HINSTANCE,HINSTANCE,PWSTR,int) {
    int n{};
    auto args=CommandLineToArgvW(GetCommandLineW(),&n);
    if (!args || n!=3) return 2;
    const wstring command(args[1]),root(args[2]);
    LocalFree(args);
    if (command==L"check" || command==L"quit") return running(command==L"quit");
    if (command!=L"validate" && command!=L"pristine" && command!=L"owned" && command!=L"remove" && command!=L"upgrade") return 2;
    if (!inspect(root,command)) return 3;
    if (command==L"upgrade" || command==L"remove") {
        login_item::CurrentUser store;
        return updateLogin(store,root+L"\\MouseRoam.exe",command==L"remove");
    }
    return 0;
}
