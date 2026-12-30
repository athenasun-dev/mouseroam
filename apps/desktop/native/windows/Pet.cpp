// SPDX-License-Identifier: MPL-2.0
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#ifndef UNICODE
#define UNICODE 1
#endif
#define _UNICODE
#include <windows.h>
#include <wtypes.h>
#include <gdiplus.h>
#include <shellapi.h>
#include <winhttp.h>
#include <shlwapi.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <charconv>
#include <cmath>
#include <cstring>
#include <cwchar>
#include <memory>
#include <mutex>
#include <string>
#include <thread>

#include "Status.hpp"
#include "HistoryPopup.hpp"
#include "EdgeDrop.hpp"
#include "IncomingDrag.hpp"
#include "ClipboardImage.hpp"
#include "ExplorerPaste.hpp"
#include "FileRelay.hpp"
#include <map>
#include "../../../../prototypes/dual-device-native/windows/EdgeGeometry.hpp"

namespace {
using namespace desktop_pet;
using screen_edge::Edge;

constexpr UINT trayMessage = WM_APP + 1;
constexpr UINT statusMessage = WM_APP + 2;
constexpr UINT fileSubmittedMessage = WM_APP + 3;
constexpr UINT incomingMessage = WM_APP + 4;
constexpr UINT clipboardResultMessage = WM_APP + 5;
constexpr UINT explorerPasteMessage = WM_APP + 6;
constexpr UINT settingsResultMessage = WM_APP + 7;
constexpr UINT clipboardHistoryMessage = WM_APP + 8;
constexpr UINT petFrameMessage = WM_APP + 9;
constexpr UINT copyFailureMessage = WM_APP + 10;
constexpr UINT_PTR historyTimer = 5;
constexpr UINT_PTR activityTimer = 1;
constexpr UINT_PTR arrivalTimer = 2;
constexpr UINT_PTR dragEdgeTimer = 3;
constexpr UINT_PTR petInteractionTimer = 4;
constexpr ULONGLONG arrivalDuration = 160;
enum MenuItem { OpenStatus = 100, OpenDiagnostics, OpenSettings, OpenTransfers, OpenClipboardHistory, SelectReceiveDirectory, PauseInput, RecoverInput, ReturnInput, OpenFeeding, OpenIncoming, ToggleTextClipboard, ToggleImageClipboard, ToggleClipboard, PasteClipboard,
    TogglePet, PlaceLeft, PlaceRight, PrepareAttachment, OpenRelay, Quit };
enum class NativeBody { JSON, Text, PNG };

using HttpHandle = std::unique_ptr<void, decltype(&WinHttpCloseHandle)>;

bool authorize(HINTERNET request) {
    wchar_t value[64]{};
    DWORD size=GetEnvironmentVariableW(L"CROSSSCREEN_APP_SESSION", value,64);
    if (!size) return true;
    if (size>=64) return false;
    auto header=std::wstring(L"X-CrossScreen-Session: ")+value+L"\r\n";
    return WinHttpAddRequestHeaders(request,header.c_str(),-1L,WINHTTP_ADDREQ_FLAG_ADD);
}
struct IdleClipboard {
    std::wstring space;
    std::string file, text, image;
};

bool readGeneration(HINTERNET request, std::wstring& generation) {
    std::array<wchar_t, 37> header{};
    DWORD size = sizeof(header);
    if (!WinHttpQueryHeaders(request, WINHTTP_QUERY_CUSTOM, L"X-MR-Generation",
        header.data(), &size, WINHTTP_NO_HEADER_INDEX)) return true; // Standalone adapter.
    const std::wstring_view value(header.data());
    if (value.size() != 36 || value.find_first_not_of(L"0123456789abcdef-") != value.npos) return false;
    generation.assign(value);
    return true;
}

struct PasteHeader {
    std::wstring space;
    bool active=false;
};

Status readStatus(HINTERNET endpoint, int version = 7, bool* noDrag = nullptr, IdleClipboard* idle = nullptr,
                  PasteHeader* paste = nullptr) {
    const auto route = version == 7 ? L"/native-state-v7" : version == 6 ? L"/native-state-v6"
        : version == 5 ? L"/native-state-v5" : version == 4 ? L"/native-state-v4"
        : version == 3 ? L"/native-state-v3" : L"/native-state";
    HttpHandle request(WinHttpOpenRequest(endpoint, L"GET", route, nullptr,
        WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, 0), WinHttpCloseHandle);
    if (!request) return {};
    DWORD flags = WINHTTP_DISABLE_REDIRECTS | WINHTTP_DISABLE_AUTHENTICATION;
    if (!WinHttpSetOption(request.get(), WINHTTP_OPTION_DISABLE_FEATURE, &flags, sizeof(flags))) return {};
    const auto headers = idle ? L"X-CrossScreen-Native: 1\r\nX-MR-Check-Clipboard: 1\r\n" : L"X-CrossScreen-Native: 1\r\n";
    if (!authorize(request.get()) || !WinHttpSendRequest(request.get(), headers, static_cast<DWORD>(-1), nullptr, 0, 0, 0)
        || !WinHttpReceiveResponse(request.get(), nullptr)) return {};

    DWORD code = 0, length = sizeof(code);
    if (!WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
        WINHTTP_HEADER_NAME_BY_INDEX, &code, &length, WINHTTP_NO_HEADER_INDEX)) return {};
    if (version > 2 && code == HTTP_STATUS_NOT_FOUND) return readStatus(endpoint, version - 1);
    if (code != HTTP_STATUS_OK) return {};

    std::array<char, 128> body{};
    DWORD used = 0;
    while (used < body.size()) {
        DWORD chunk = 0;
        if (!WinHttpReadData(request.get(), body.data() + used, static_cast<DWORD>(body.size()) - used, &chunk)) return {};
        if (!chunk) {
            const auto status = parseStatus(std::string(body.data(), used));
            if (status && noDrag && version == 7) {
                wchar_t value[4]{};
                DWORD size = sizeof(value);
                *noDrag = WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_CUSTOM, L"X-MR-No-Drag",
                    value, &size, WINHTTP_NO_HEADER_INDEX) && std::wstring_view(value) == L"1";
            }
            if (status && paste && version == 7 && readGeneration(request.get(),paste->space)) {
                wchar_t flag[4]{};
                DWORD size=sizeof(flag);
                paste->active=WinHttpQueryHeaders(request.get(),WINHTTP_QUERY_CUSTOM,L"X-MR-Paste",
                    flag,&size,WINHTTP_NO_HEADER_INDEX) && std::wstring_view(flag)==L"1";
            }
            if (status && idle && version == 7) {
                wchar_t flags[4]{};
                DWORD size = sizeof(flags);
                if (WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_CUSTOM, L"X-MR-Idle-Clipboard",
                    flags, &size, WINHTTP_NO_HEADER_INDEX) && size == 3*sizeof(wchar_t) &&
                    std::wstring_view(flags,3).find_first_not_of(L"01") == std::wstring_view::npos &&
                    readGeneration(request.get(), idle->space) && !idle->space.empty()) {
                    idle->file = flags[0] == L'1' ? "1\n" : "0\n";
                    idle->text = flags[1] == L'1' ? "1\n" : "0\n";
                    idle->image = flags[2] == L'1' ? "1\n" : "0\n";
                }
            }
            return status.value_or(Status{});
        }
        used += chunk;
    }
    return {};
}

std::string pathValue(const std::wstring& path) {
    const int length = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, path.data(), static_cast<int>(path.size()),
        nullptr, 0, nullptr, nullptr);
    if (!length) return {};
    std::string utf8(static_cast<std::size_t>(length), '\0');
    if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, path.data(), static_cast<int>(path.size()),
        utf8.data(), length, nullptr, nullptr)) return {};
    std::string body = "\"";
    for (const char c : utf8) {
        if (static_cast<unsigned char>(c) < 32) return {};
        if (c == '\\' || c == '"') body.push_back('\\');
        body.push_back(c);
    }
    body.push_back('"');
    return body;
}

std::string encodeFilePath(const std::wstring& path, std::string_view field = "path") {
    const auto value = pathValue(path);
    return value.empty() ? std::string{} : "{\"" + std::string(field) + "\":" + value + "}";
}

std::string encodeDroppedPaths(HDROP drop,bool copy=false) {
    const auto count=drop?DragQueryFileW(drop,0xFFFFFFFF,nullptr,0):0;
    return attachment::pathList(count,copy,[&](UINT index){return pathValue(droppedFilePath(drop,index));});
}

DWORD postNative(HINTERNET endpoint, const wchar_t* route, std::string body, std::string* response = nullptr,
                 int receiveTimeout = 1000, NativeBody format = NativeBody::JSON, const std::wstring& generation = {},
                 const std::atomic<bool>* cancelled = nullptr) {
    const std::wstring_view path(route);
    const bool paths=path==L"/copy-file-clipboard" || path==L"/send-file" ||
        path==L"/preview-drag" || path==L"/preview-edge-drag";
    const auto limit = format == NativeBody::PNG ? clipboard_image::byteLimit : paths ? attachment::pathListLimit : 65536;
    if (body.empty() || body.size() > limit) return 400;
    HttpHandle request(WinHttpOpenRequest(endpoint, L"POST", route, nullptr,
        WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, 0), WinHttpCloseHandle);
    if (!request) return 0;
    if (!WinHttpSetTimeouts(request.get(), 1000, 1000, 1000, receiveTimeout)) return 0;
    DWORD flags = WINHTTP_DISABLE_REDIRECTS | WINHTTP_DISABLE_AUTHENTICATION;
    if (!WinHttpSetOption(request.get(), WINHTTP_OPTION_DISABLE_FEATURE, &flags, sizeof(flags))) return 0;
    const auto size = static_cast<DWORD>(body.size());
    const auto headers = format == NativeBody::PNG ? L"Content-Type: image/png\r\nX-CrossScreen-Native: 1\r\n"
        : format == NativeBody::Text ? L"Content-Type: text/plain; charset=utf-8\r\nX-CrossScreen-Native: 1\r\n"
        : L"Content-Type: application/json\r\nX-CrossScreen-Native: 1\r\n";
    if (!generation.empty() && !WinHttpAddRequestHeaders(request.get(), (L"X-MR-Generation: " + generation + L"\r\n").c_str(),
        static_cast<DWORD>(-1), WINHTTP_ADDREQ_FLAG_ADD)) return 0;
    if (!authorize(request.get()) || (cancelled && cancelled->load()) ||
        !WinHttpSendRequest(request.get(), headers, static_cast<DWORD>(-1), body.data(), size, size, 0)
        || (cancelled && cancelled->load()) || !WinHttpReceiveResponse(request.get(), nullptr)) return 0;
    DWORD code = 0, length = sizeof(code);
    if (!WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
        WINHTTP_HEADER_NAME_BY_INDEX, &code, &length, WINHTTP_NO_HEADER_INDEX)) return 0;
    if (code == 200 && response && (std::wstring_view(route) == L"/paste-attachment-clipboard" ||
        std::wstring_view(route) == L"/relay-clipboard" || std::wstring_view(route) == L"/relay-drag")) {
        wchar_t mime[64]{};
        DWORD len = sizeof(mime);
        if (!WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_CONTENT_TYPE, WINHTTP_HEADER_NAME_BY_INDEX,
                mime, &len, WINHTTP_NO_HEADER_INDEX) || std::wstring_view(mime) != L"application/octet-stream") return 0;
        if (!generation.empty()) {
            wchar_t stamp[37]{};
            DWORD bytes = sizeof(stamp);
            if (!WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_CUSTOM, L"X-MR-Generation",
                    stamp, &bytes, WINHTTP_NO_HEADER_INDEX) || generation != stamp) return 0;
        }
        response->clear();
        std::array<char,4096> buffer{};
        for (;;) {
            DWORD count = 0;
            if (!WinHttpReadData(request.get(), buffer.data(), static_cast<DWORD>(buffer.size()), &count)) return 0;
            if (!count) return response->empty() ? 0 : code;
            if (response->size() + count > attachment::byteLimit) return 0;
            response->append(buffer.data(), count);
        }
    }
    if (code == 202 && response) {
        std::array<char, 80> buffer{};
        DWORD used = 0;
        while (used < buffer.size()) {
            DWORD count = 0;
            if (!WinHttpReadData(request.get(), buffer.data() + used, static_cast<DWORD>(buffer.size()) - used, &count)) return 0;
            if (!count) { response->assign(buffer.data(), used); return code; }
            used += count;
        }
        return 0;
    }
    return code;
}

struct PendingDrop {
    std::mutex mutex;
    std::atomic<ULONGLONG> inputUntil{0};
    std::optional<HintReceipt> inputHint;
    std::string feedingBody;
    std::string edgeBody;
    unsigned long long edgeRevision = 0;
    HANDLE edgeChanged = nullptr;
    std::optional<IncomingFile> incoming;
    std::wstring incomingSpace;
    bool clipboardEnabled = false;
    bool textClipboardEnabled = false;
    bool imageClipboardEnabled = false;
    bool changingTextClipboard = false;
    unsigned long long textClipboardRevision = 0;
    std::optional<IncomingFile> clipboardFile;
    attachment::FailedCopy failedCopy;
    std::wstring copyFailureSpace;
    std::optional<DWORD> nativePasteSequence;
    ULONGLONG clipboardSample = 0;
    std::optional<DWORD> clipboardStart;
    std::string historySelection;
    std::wstring clipboardGeneration, historyGeneration;
    std::optional<std::pair<std::string,std::wstring>> pasteCheck, dragCheck;
    PasteSnapshot paste;
    std::atomic<ULONGLONG> pasteRevision{0};
    ULONGLONG pasteSample=0;
    std::atomic<bool> hasRelay{false};
    std::vector<file_relay::State> states;
    ULONGLONG sampled = 0;
    std::wstring relaySpace;
    DWORD relaySequence = 0;
    bool clipboardBlocked = false;
};

std::string parseDragTicket(const std::string& body) {
    if (body.size() != 41 || !body.starts_with("{\"id\":\"") || !body.ends_with("\"}")) return {};
    auto id = body.substr(7, 32);
    return id.find_first_not_of("0123456789abcdef") == id.npos ? id : std::string{};
}

std::string readNativeText(HINTERNET endpoint, const wchar_t* route, DWORD capacity = 256, DWORD* petScale = nullptr,
                           bool* petVisible = nullptr, std::wstring* generation = nullptr, bool* ringOnly = nullptr,
                           unsigned* fileCount = nullptr, bool* success = nullptr) {
    HttpHandle request(WinHttpOpenRequest(endpoint, L"GET", route, nullptr,
        WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, 0), WinHttpCloseHandle);
    if (!request) return {};
    DWORD flags = WINHTTP_DISABLE_REDIRECTS | WINHTTP_DISABLE_AUTHENTICATION;
    const wchar_t headers[] = L"X-CrossScreen-Native: 1\r\n";
    if (!WinHttpSetOption(request.get(), WINHTTP_OPTION_DISABLE_FEATURE, &flags, sizeof(flags))
        || !authorize(request.get()) || !WinHttpSendRequest( request.get(), headers, static_cast<DWORD>(-1), nullptr, 0, 0, 0)
        || !WinHttpReceiveResponse(request.get(), nullptr)) return {};
    DWORD code = 0, length = sizeof(code);
    if (!WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
        WINHTTP_HEADER_NAME_BY_INDEX, &code, &length, WINHTTP_NO_HEADER_INDEX)) return {};
    if (petScale && (code == 200 || code == 204)) {
        std::array<wchar_t, 4> header{};
        DWORD size = sizeof(header);
        if (WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_CUSTOM, L"X-CrossScreen-Pet-Scale",
            header.data(), &size, WINHTTP_NO_HEADER_INDEX)) {
            const std::wstring_view value(header.data());
            const auto valid = value.size() >= 2 && value.find_first_not_of(L"0123456789") == value.npos;
            if (valid) {
                DWORD percent = 0;
                for (const auto digit : value) percent = percent * 10 + static_cast<DWORD>(digit - L'0');
                if (percent >= 75 && percent <= 225) *petScale = percent;
            }
        }
    }
    if (ringOnly && code == 200) {
        std::array<wchar_t, 4> header{};
        DWORD size = sizeof(header);
        *ringOnly = WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_CUSTOM, L"X-CrossScreen-Pet-Ring-Only",
            header.data(), &size, WINHTTP_NO_HEADER_INDEX) && std::wstring_view(header.data()) == L"1";
    }
    if (petVisible && (code == 200 || code == 204)) {
        std::array<wchar_t, 4> header{};
        DWORD size = sizeof(header);
        if (WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_CUSTOM, L"X-CrossScreen-Pet-Visible",
            header.data(), &size, WINHTTP_NO_HEADER_INDEX)) {
            const std::wstring_view value(header.data());
            if (value == L"0" || value == L"1") *petVisible = value == L"1";
        }
    }
    if (code != 200) return {};
    if (fileCount) {
        wchar_t count[4]{};
        DWORD bytes=sizeof(count);
        if (WinHttpQueryHeaders(request.get(),WINHTTP_QUERY_CUSTOM,L"X-MR-Count",count,&bytes,WINHTTP_NO_HEADER_INDEX)) {
            unsigned n=0;
            for (const auto digit:std::wstring_view(count)) {
                if (digit<L'0' || digit>L'9') return {};
                n=n*10+digit-L'0';
            }
            if (n>attachment::maxTransferItems) return {};
            *fileCount=n?n:1;
        }
    }
    if (generation && !readGeneration(request.get(), *generation)) return {};
    std::string body;
    std::array<char, 4096> chunk{};
    while (body.size() < capacity) {
        DWORD count = 0;
        const auto limit = static_cast<DWORD>(std::min<std::size_t>(chunk.size(), capacity - body.size()));
        if (!WinHttpReadData(request.get(), chunk.data(), limit, &count)) return {};
        if (!count) break;
        body.append(chunk.data(), count);
    }
    if (body.size() == capacity) return {};
    if (success) *success=true;
    return body;
}

std::optional<IncomingFile> parseIncoming(std::string_view value) {
    if (value.size() < 36 || value[32] != '\n') return {};
    const auto id = value.substr(0, 32);
    const auto separator = value.find('\n', 33);
    if (id.find_first_not_of("0123456789abcdef") != id.npos || separator == value.npos) return {};
    const auto size=attachment::transferSize(value.substr(33,separator-33));
    if (!size) return {};
    if (value.size() <= separator + 3 || value[separator + 2] != '\n'
        || value[separator + 1] < '0' || value[separator + 1] > '3') return {};
    const auto flags = value[separator + 1] - '0';
    const bool handoff = (flags & 1) != 0;
    const auto name = value.substr(separator + 3);
    const int chars = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, name.data(), static_cast<int>(name.size()), nullptr, 0);
    if (!chars || chars >= MAX_PATH) return {};
    std::wstring wide(chars, L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, name.data(), static_cast<int>(name.size()), wide.data(), chars)) return {};
    return IncomingFile{std::string(id), std::move(wide), *size, handoff, {}, (flags & 2) != 0};
}

std::optional<IncomingFile> parseNativeDrag(std::string_view value) {
    auto end = value.find('\n');
    for (int index = 0; index < 3 && end != value.npos; ++index) end = value.find('\n', end + 1);
    if (end == value.npos) return parseIncoming(value);
    auto result = parseIncoming(value.substr(0, end));
    if (!result) return {};
    ULONGLONG total = 0;
    value.remove_prefix(end + 1);
    while (!value.empty()) {
        const auto sizeEnd = value.find('\n');
        if (sizeEnd == value.npos || result->entries.size() == attachment::maxTransferItems) return {};
        const auto nameEnd = value.find('\n', sizeEnd + 1);
        const auto name = value.substr(sizeEnd + 1, nameEnd == value.npos ? value.npos : nameEnd - sizeEnd - 1);
        const bool directory = value.front() == 'd';
        const std::size_t begin = directory ? 1 : 0;
        if (sizeEnd <= begin) return {};
        const auto entry = parseIncoming(result->id + "\n" + std::string(value.substr(begin, sizeEnd - begin))
            + (directory ? "\n2\n" : "\n0\n") + std::string(name));
        if (!entry || entry->size>result->size-total) return {};
        result->entries.push_back({entry->name, entry->size, entry->folder});
        total += entry->size;
        if (nameEnd == value.npos) break;
        value.remove_prefix(nameEnd + 1);
    }
    if (result->entries.size() < 2 || total != result->size) return {};
    result->count=static_cast<unsigned>(result->entries.size());
    result->folder=std::any_of(result->entries.begin(),result->entries.end(),[](const auto& item){return item.folder;});
    return result;
}

DWORD localCommand(INTERNET_PORT port, const wchar_t* route, std::string body, int receiveTimeout = 1000,
                   NativeBody format = NativeBody::JSON, const std::wstring& generation = {}) {
    HttpHandle client(WinHttpOpen(L"MouseRoam Drag", WINHTTP_ACCESS_TYPE_NO_PROXY,
        WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0), WinHttpCloseHandle);
    if (!client) return 0;
    HttpHandle endpoint(WinHttpConnect(client.get(), L"127.0.0.1", port, 0), WinHttpCloseHandle);
    if (!endpoint) return 0;
    return postNative(endpoint.get(), route, std::move(body), nullptr, receiveTimeout, format, generation);
}

DWORD dropCommand(INTERNET_PORT port, const wchar_t* route, const std::string& id, const std::wstring& path = {},
                  std::string_view field = "path", std::optional<std::size_t> index = std::nullopt, const std::wstring& generation = {}) {
    std::string body = "{\"id\":\"" + id + "\"";
    if (index) body += ",\"index\":" + std::to_string(*index);
    if (!path.empty()) {
        const auto encoded = encodeFilePath(path, field);
        if (encoded.empty()) return 0;
        body += "," + encoded.substr(1);
    } else body += "}";
    return localCommand(port, route, std::move(body), path.empty() ? 1000 : 24*60*60*1000, NativeBody::JSON, generation);
}

bool clipboardCurrent(HINTERNET endpoint, const std::wstring& generation) {
    if (generation.empty()) return true; // Standalone single-workspace worker.
    std::wstring current;
    readNativeText(endpoint, L"/native-file-clipboard-text", 1024, nullptr, nullptr, &current);
    return current == generation;
}

bool clipboardCurrent(INTERNET_PORT port, const std::wstring& generation) {
    if (generation.empty()) return true;
    HttpHandle client(WinHttpOpen(L"MouseRoam History", WINHTTP_ACCESS_TYPE_NO_PROXY,
        WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0), WinHttpCloseHandle);
    if (!client || !WinHttpSetTimeouts(client.get(), 300, 300, 300, 300)) return false;
    HttpHandle endpoint(WinHttpConnect(client.get(), L"127.0.0.1", port, 0), WinHttpCloseHandle);
    return endpoint && clipboardCurrent(endpoint.get(), generation);
}

constexpr DWORD maxTextBytes = 16 * 1024;

UINT excludedClipboardFormat() {
    static const UINT format = RegisterClipboardFormatW(L"ExcludeClipboardContentFromMonitorProcessing");
    return format;
}

bool deniesClipboardSharing(const wchar_t* formatName) {
    const auto format = RegisterClipboardFormatW(formatName);
    const auto memory = format ? static_cast<HGLOBAL>(GetClipboardData(format)) : nullptr;
    if (!memory || GlobalSize(memory) < sizeof(DWORD)) return false;
    const auto value = static_cast<const DWORD*>(GlobalLock(memory));
    if (!value) return false;
    const bool denied = *value == 0;
    GlobalUnlock(memory);
    return denied;
}

std::string readLocalClipboardText() {
    const auto memory = static_cast<HGLOBAL>(GetClipboardData(CF_UNICODETEXT));
    if (!memory) return {};
    const auto maxChars = std::min<std::size_t>(GlobalSize(memory) / sizeof(wchar_t), maxTextBytes + 1);
    const auto start = static_cast<const wchar_t*>(GlobalLock(memory));
    if (!start) return {};
    const auto end = std::find(start, start + maxChars, L'\0');
    std::wstring normalized;
    if (end != start + maxChars) {
        for (auto current = start; current != end; ++current) {
            if (*current != L'\r' || current + 1 == end || current[1] != L'\n') normalized.push_back(*current);
        }
    }
    GlobalUnlock(memory);
    const auto length = static_cast<int>(normalized.size());
    const int bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, normalized.data(), length, nullptr, 0, nullptr, nullptr);
    if (bytes <= 0 || static_cast<DWORD>(bytes) > maxTextBytes) return {};
    std::string utf8(bytes, '\0');
    if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, normalized.data(), length, utf8.data(), bytes, nullptr, nullptr) != bytes) return {};
    return utf8;
}

HGLOBAL clipboardMemory(const void* value, std::size_t bytes) {
    const auto handle = GlobalAlloc(GMEM_MOVEABLE, bytes);
    if (!handle) return nullptr;
    const auto target = GlobalLock(handle);
    if (!target) { GlobalFree(handle); return nullptr; }
    std::memcpy(target, value, bytes);
    GlobalUnlock(handle);
    return handle;
}

constexpr DWORD maxBundleBytes = 64 * 1024;

std::string clipboardFormatBytes(const wchar_t* name, size_t budget) {
    const auto format = RegisterClipboardFormatW(name);
    const auto memory = format ? static_cast<HGLOBAL>(GetClipboardData(format)) : nullptr;
    if (!memory) return {};
    const auto size = std::min<size_t>(GlobalSize(memory), budget + 1);
    const auto bytes = static_cast<const char*>(GlobalLock(memory));
    if (!bytes) return {};
    const auto end = std::find(bytes, bytes + size, '\0');
    std::string value;
    if (static_cast<size_t>(end - bytes) <= budget) value.assign(bytes, end);
    GlobalUnlock(memory);
    return value;
}

void addFormattedText(std::string& text) {
    if (text.empty()) return;
    auto budget = maxBundleBytes - text.size() - 2;
    const auto html = clipboardFormatBytes(L"HTML Format", budget);
    const auto rtf = clipboardFormatBytes(L"Rich Text Format", budget - html.size());
    if (!html.empty() || !rtf.empty()) text += '\0' + html + '\0' + rtf;
}

void publishFormat(const wchar_t* name, const std::string& value) {
    const auto format = RegisterClipboardFormatW(name);
    if (!format || value.empty()) return;
    const auto data = clipboardMemory(value.c_str(), value.size() + 1);
    if (data && !SetClipboardData(format, data)) GlobalFree(data);
}

std::string windowsHtml(std::string_view fragment) {
    // CF_HTML offsets are byte offsets from the start of the ASCII header.
    std::string result = "Version:1.0\r\nStartHTML:0000000000\r\nEndHTML:0000000000\r\n"
                         "StartFragment:0000000000\r\nEndFragment:0000000000\r\n";
    const auto start = result.size();
    result += "<html><body><!--StartFragment-->";
    const auto first = result.size();
    result += fragment;
    const auto last = result.size();
    result += "<!--EndFragment--></body></html>";
    auto offset = [&](std::string_view label, size_t n) {
        const auto digits = std::to_string(n);
        result.replace(result.find(label) + label.size() + 10 - digits.size(), digits.size(), digits);
    };
    offset("StartHTML:", start); offset("EndHTML:", result.size());
    offset("StartFragment:", first); offset("EndFragment:", last);
    return result;
}

std::optional<DWORD> writeClipboardText(HWND owner, DWORD expected, std::string_view utf8) {
    std::string_view html, rtf;
    if (const auto split = utf8.find('\0'); split != utf8.npos) {
        const auto end = utf8.find('\0', split + 1);
        if (end == utf8.npos || utf8.size() > maxBundleBytes) return {};
        html = utf8.substr(split + 1, end - split - 1);
        rtf = utf8.substr(end + 1);
        utf8 = utf8.substr(0, split);
    }
    if (utf8.empty() || utf8.size() > maxTextBytes || !excludedClipboardFormat()) return {};
    const int length = static_cast<int>(utf8.size());
    const int chars = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8.data(), length, nullptr, 0);
    if (!chars) return {};
    std::wstring wide(chars, L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8.data(), length, wide.data(), chars)) return {};
    std::wstring normalized;
    for (std::size_t i = 0; i < wide.size(); ++i) {
        if (wide[i] == L'\n' && (i == 0 || wide[i - 1] != L'\r')) normalized.push_back(L'\r');
        normalized.push_back(wide[i]);
    }
    const DWORD excluded = 0;
    auto marker = clipboardMemory(&excluded, sizeof(excluded));
    auto contents = clipboardMemory(normalized.c_str(), (normalized.size() + 1) * sizeof(wchar_t));
    std::optional<DWORD> ownership;
    if (marker && contents && OpenClipboard(owner)) {
        if (GetClipboardSequenceNumber() == expected && EmptyClipboard() && SetClipboardData(excludedClipboardFormat(), marker)) {
            marker = nullptr;
            if (SetClipboardData(CF_UNICODETEXT, contents)) {
                contents = nullptr;
                if (!html.empty()) publishFormat(L"HTML Format", windowsHtml(html));
                if (!rtf.empty()) publishFormat(L"Rich Text Format", std::string(rtf));
                ownership = GetClipboardSequenceNumber();
            }
        }
        CloseClipboard();
    }
    if (contents) GlobalFree(contents);
    if (marker) GlobalFree(marker);
    return ownership;
}

std::optional<DWORD> writeClipboardImage(HWND owner, DWORD expected, std::string_view png) {
    auto bitmap = clipboard_image::decode(png);
    const DWORD excluded = 0;
    auto marker = clipboardMemory(&excluded, sizeof(excluded));
    auto bytes = clipboardMemory(png.data(), png.size());
    std::optional<DWORD> ownership;
    if (bitmap && marker && bytes && clipboard_image::pngFormat() && excludedClipboardFormat() && OpenClipboard(owner)) {
        if (GetClipboardSequenceNumber() == expected && EmptyClipboard() && SetClipboardData(excludedClipboardFormat(), marker)) {
            marker = nullptr;
            if (SetClipboardData(clipboard_image::pngFormat(), bytes)) {
                bytes = nullptr;
                if (SetClipboardData(CF_BITMAP, bitmap)) bitmap = nullptr;
                ownership = GetClipboardSequenceNumber();
            }
        }
        CloseClipboard();
    }
    if (bitmap) DeleteObject(bitmap);
    if (marker) GlobalFree(marker);
    if (bytes) GlobalFree(bytes);
    return ownership;
}

void checkClipboard(HWND owner, HINTERNET endpoint, bool online, std::optional<DWORD>& lastSequence,
                    std::string& lastRemote, std::string& lastImage, PendingDrop& pending,
                    const IdleClipboard& idle, unsigned long long revision) {
    const auto sampled=GetTickCount64();
    const auto before=GetClipboardSequenceNumber();
    const bool empty = !idle.space.empty();
    std::wstring generation = idle.space, textGeneration = idle.space, imageGeneration = idle.space;
    unsigned count=1;
    const auto clipboard = empty ? idle.file : readNativeText(endpoint, L"/native-file-clipboard-text", 1024, nullptr, nullptr, &generation,nullptr,&count);
    const bool enabled = clipboard.starts_with("1\n");
    const bool readFileSetting = enabled || clipboard.starts_with("0\n");
    const auto remoteText = empty ? idle.text : readNativeText(endpoint, L"/native-text-clipboard", maxBundleBytes + 64, nullptr, nullptr, &textGeneration);
    const auto imageState = empty ? idle.image : readNativeText(endpoint, L"/native-image-clipboard", 256, nullptr, nullptr, &imageGeneration);
    if (generation != textGeneration || generation != imageGeneration) {
        const std::scoped_lock lock(pending.mutex);
        pending.clipboardSample=0;
        return;
    }
    const DWORD sequence = GetClipboardSequenceNumber();
    bool textEnabled = false;
    bool imageEnabled = false;
    {
        const std::scoped_lock lock(pending.mutex);
        const auto previousSequence=pending.nativePasteSequence;
        const bool spaceChanged=pending.clipboardGeneration != generation;
        pending.clipboardBlocked=remoteText.size()>2 || imageState.size()>2;
        pending.clipboardSample=online && enabled && before==sequence && remoteText.size()==2 &&
            imageState.size()==2 ? sampled : 0;
        // Publishing verified CF_HDROP is not a local copy. It must never
        // clear a newer remote file offer when the poller sees the change.
        if (sequence && sequence==pending.relaySequence && GetClipboardOwner()==owner)
            lastSequence=sequence;
        bool selectionChanged=false;
        if (spaceChanged) {
            // The poller can miss a brief disconnect between two online workspaces.
            pending.clipboardGeneration = generation;
            pending.clipboardStart.reset();
            pending.clipboardFile.reset();
            pending.nativePasteSequence.reset();
            lastSequence.reset();
            lastRemote.clear();
            lastImage.clear();
        }
        const bool previouslyFileEnabled = pending.clipboardEnabled;
        const bool previouslyTextEnabled = pending.textClipboardEnabled;
        const bool previouslyImageEnabled = pending.imageClipboardEnabled;
        if (readFileSetting) pending.clipboardEnabled = enabled;
        if (!pending.changingTextClipboard && pending.textClipboardRevision == revision) {
            textEnabled = remoteText.starts_with("1\n");
            pending.textClipboardEnabled = textEnabled;
            imageEnabled = imageState.starts_with("1\n");
            pending.imageClipboardEnabled = imageEnabled;
        }
        const auto warning=pending.failedCopy.ticket;
        pending.failedCopy.observe(clipboard,generation,sequence,GetTickCount64(),
            online && enabled && previouslyFileEnabled && !spaceChanged && !pending.clipboardBlocked &&
            before==sequence && lastSequence==sequence);
        if (warning!=pending.failedCopy.ticket) selectionChanged=true;
        if (sequence && ((!previouslyFileEnabled && pending.clipboardEnabled)
            || (!previouslyTextEnabled && pending.textClipboardEnabled)
            || (!previouslyImageEnabled && pending.imageClipboardEnabled))) lastSequence = sequence;
        if (!online || readFileSetting) {
            auto candidate = enabled && online ? parseIncoming(std::string_view(clipboard).substr(2)) : std::nullopt;
            if (candidate) candidate->count=count;
            if (candidate != pending.clipboardFile) {
                selectionChanged=true;
                pending.nativePasteSequence.reset();
                if (candidate && sequence && (!lastSequence || *lastSequence == sequence) && remoteText.size() <= 2 && imageState.size() <= 2) {
                    pending.nativePasteSequence = sequence;
                }
            }
            pending.clipboardFile = std::move(candidate);
        }
        if (pending.nativePasteSequence && pending.nativePasteSequence != sequence) pending.nativePasteSequence.reset();
        if (spaceChanged || selectionChanged || previousSequence!=pending.nativePasteSequence)
            PostMessageW(owner,explorerPasteMessage,2,0);
        if (pending.clipboardStart) {
            lastSequence = pending.clipboardStart;
            pending.clipboardStart.reset();
        }
    }
    if (!online || (!enabled && !textEnabled && !imageEnabled)) { lastSequence.reset(); return; }
    if (!sequence) return;
    if (!lastSequence) { lastSequence = sequence; return; }
    const bool hasRemote = textEnabled && remoteText.size() > 35 && remoteText[34] == '\n';
    const auto remoteId = hasRemote ? remoteText.substr(2, 32) : std::string{};
    const bool hasRemoteImage = imageEnabled && imageState.size() == 35 && imageState.back() == '\n';
    const auto imageId = hasRemoteImage ? imageState.substr(2, 32) : std::string{};
    if (*lastSequence != sequence) {
        if (!OpenClipboard(nullptr)) return;
        const bool excluded = IsClipboardFormatAvailable(excludedClipboardFormat())
            || deniesClipboardSharing(L"CanIncludeInClipboardHistory") || deniesClipboardSharing(L"CanUploadToCloudClipboard");
        const bool files = IsClipboardFormatAvailable(CF_HDROP);
        const bool formatted = IsClipboardFormatAvailable(CF_UNICODETEXT) &&
            (IsClipboardFormatAvailable(RegisterClipboardFormatW(L"HTML Format")) ||
             IsClipboardFormatAvailable(RegisterClipboardFormatW(L"Rich Text Format")));
        const bool picture = !files && !excluded && !formatted && clipboard_image::hasImage();
        std::string pathList;
        if (enabled && files && !excluded) {
            bool copy=true;
            const auto preferred = RegisterClipboardFormatW(CFSTR_PREFERREDDROPEFFECT);
            const auto memory = preferred ? static_cast<HGLOBAL>(GetClipboardData(preferred)) : nullptr;
            if (memory && GlobalSize(memory) >= sizeof(DWORD)) {
                if (const auto effect = static_cast<const DWORD*>(GlobalLock(memory))) {
                    copy=(*effect & DROPEFFECT_COPY)!=0;
                    GlobalUnlock(memory);
                }
            }
            if (copy) pathList=encodeDroppedPaths(static_cast<HDROP>(GetClipboardData(CF_HDROP)),true);
        }
        auto text = textEnabled && !files && !excluded && !picture ? readLocalClipboardText() : std::string{};
        if (formatted) addFormattedText(text);
        auto png = imageEnabled && picture ? clipboard_image::pngData() : std::string{};
        const auto bitmap = imageEnabled && picture && png.empty() ? clipboard_image::copyClipboardBitmap() : nullptr;
        CloseClipboard();
        if (GetClipboardSequenceNumber() != sequence) return;
        lastSequence = sequence;
        if (!text.empty()) postNative(endpoint, L"/native-text-clipboard", std::move(text), nullptr, 1000, NativeBody::Text, generation);
        if (imageEnabled) {
            if (bitmap) png = clipboard_image::encode(*bitmap);
            if (!png.empty() && GetClipboardSequenceNumber() == sequence) {
                postNative(endpoint, L"/native-image-clipboard", std::move(png), nullptr, 5000, NativeBody::PNG, generation);
            } else {
                postNative(endpoint, L"/clear-image-clipboard", "1", nullptr, 1000, NativeBody::Text, generation);
            }
        }
        if (enabled && GetClipboardSequenceNumber() == sequence) {
            const bool copying=!pathList.empty();
            const auto code=postNative(endpoint, L"/copy-file-clipboard", copying ? std::move(pathList) : "{\"paths\":null}",
                       nullptr, 1000, NativeBody::JSON, generation);
            if (copying && (code==413 || code==422) && sequence==GetClipboardSequenceNumber()) {
                const std::scoped_lock lock(pending.mutex);
                pending.copyFailureSpace=generation;
                PostMessageW(owner,copyFailureMessage,code,sequence);
            }
        }
    } else if (hasRemoteImage && imageId != lastImage) {
        if (imageId.find_first_not_of("0123456789abcdef") != imageId.npos) return;
        const auto route = L"/clipboard-image-body/" + std::wstring(imageId.begin(), imageId.end());
        const auto png = readNativeText(endpoint, route.c_str(), clipboard_image::byteLimit + 1);
        {
            const std::scoped_lock lock(pending.mutex);
            if (pending.changingTextClipboard || pending.textClipboardRevision != revision) return;
        }
        if (!clipboardCurrent(endpoint, generation)) return;
        const auto saved = writeClipboardImage(owner, sequence, png);
        if (!saved) return;
        lastSequence = saved;
    } else if (hasRemote && remoteId != lastRemote) {
        {
            const std::scoped_lock lock(pending.mutex);
            if (pending.changingTextClipboard || pending.textClipboardRevision != revision) return;
        }
        if (!clipboardCurrent(endpoint, generation)) return;
        const auto saved = writeClipboardText(owner, sequence, std::string_view(remoteText).substr(35));
        if (!saved) return;
        lastSequence = saved;
    }
    if (hasRemote) {
        lastRemote = remoteId;
        postNative(endpoint, L"/ack-text-clipboard", remoteId, nullptr, 1000, NativeBody::Text, generation);
    }
    if (hasRemoteImage) {
        lastImage = imageId;
        postNative(endpoint, L"/ack-image-clipboard", imageId, nullptr, 1000, NativeBody::Text, generation);
    }
}

std::wstring historyPaths(std::string_view paths) {
    if (paths.empty()) return {};
    const auto length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, paths.data(), static_cast<int>(paths.size()), nullptr, 0);
    if (!length) return {};
    std::wstring wide(length, L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, paths.data(), static_cast<int>(paths.size()), wide.data(), length)) return {};
    return wide;
}

bool writeHistoryFiles(HWND owner, std::string_view value, DWORD expected, DWORD* published = nullptr) {
    const auto paths = historyPaths(value);
    if (paths.empty() || std::count(paths.begin(),paths.end(),L'\0')>=attachment::maxTransferItems) return false;
    HGLOBAL memory = GlobalAlloc(GHND, sizeof(DROPFILES) + (paths.size() + 2) * sizeof(wchar_t));
    HGLOBAL marker = GlobalAlloc(GHND, sizeof(DWORD));
    if (!memory || !marker) { if (memory) GlobalFree(memory); if (marker) GlobalFree(marker); return false; }
    auto header = static_cast<DROPFILES*>(GlobalLock(memory));
    if (!header) { GlobalFree(memory); GlobalFree(marker); return false; }
    header->pFiles = sizeof(DROPFILES);
    header->fWide = TRUE;
    std::copy(paths.begin(), paths.end(), reinterpret_cast<wchar_t*>(header + 1));
    GlobalUnlock(memory);
    bool done = false;
    if (OpenClipboard(owner)) {
        if (expected && GetClipboardSequenceNumber() == expected && EmptyClipboard() && SetClipboardData(excludedClipboardFormat(), marker)) {
            marker = nullptr;
            done = SetClipboardData(CF_HDROP, memory) != nullptr;
            if (done && published) *published = GetClipboardSequenceNumber();
        }
        CloseClipboard();
    }
    if (!done) GlobalFree(memory);
    if (marker) GlobalFree(marker);
    return done;
}

struct AttachmentResult {
    std::string files;
    ULONGLONG checked = 0;
    bool publish = false, overLimit=false;
    std::vector<std::wstring> paths;
    std::shared_ptr<const file_relay::Receipt> receipt;
};

AttachmentResult prepareAttachment(INTERNET_PORT port, const file_relay::Batch& task, const std::atomic<bool>& cancelled) {
    const auto& selection=task.selection;
    HttpHandle client(WinHttpOpen(L"MouseRoam Attachment", WINHTTP_ACCESS_TYPE_NO_PROXY,
        WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0), WinHttpCloseHandle);
    if (!client || !WinHttpSetTimeouts(client.get(), 500, 500, 500, 1000)) return {};
    HttpHandle endpoint(WinHttpConnect(client.get(), L"127.0.0.1", port, 0), WinHttpCloseHandle);
    if (!endpoint) return {};
    AttachmentResult result;
    // Every press reserves its own source immediately. A newer copy affects
    // only publication, never the validity of an earlier in-flight request.
    const auto code=postNative(endpoint.get(), task.drag ? L"/relay-drag" : L"/relay-clipboard",
            "{\"id\":\"" + selection.id + "\"}", &result.files, 1800000, NativeBody::JSON, selection.space,&cancelled);
    if (cancelled.load()) return {};
    if (code==413) { result.overLimit=true; return result; }
    if (code!=200) return {};
    result.paths=file_relay::checkedPaths(historyPaths(result.files),task.count,task.folder,file_relay::inspect);
    if (result.paths.empty()) return {};
    result.receipt=file_relay::seal(result.paths);
    if (!result.receipt) return {};
    std::wstring space;
    const auto state=readNativeText(endpoint.get(),L"/native-finder-paste",1024,nullptr,nullptr,&space);
    if (space!=selection.space) return {};
    result.publish=selection.sequence && GetClipboardSequenceNumber()==selection.sequence &&
        state.find("\"blocked\":false")!=state.npos && (task.drag ? state.find("\"id\":null")!=state.npos :
            state.find("\"enabled\":true")!=state.npos && state.find("\"id\":\""+selection.id+"\"")!=state.npos);
    result.checked=GetTickCount64();
    return result;
}

// Only explicit clipboard history selections of text, images or local files
// can synthesize this shortcut. Receiving a remote attachment never does.
bool pasteHistorySelection() {
    INPUT inputs[4]{};
    for (int index = 0; index < 4; ++index) {
        inputs[index].type = INPUT_KEYBOARD;
        inputs[index].ki.wVk = index == 0 || index == 3 ? VK_CONTROL : 'V';
        inputs[index].ki.dwFlags = index >= 2 ? KEYEVENTF_KEYUP : 0;
        inputs[index].ki.dwExtraInfo = attachment::historyMarker;
    }
    return attachment::sendHistoryShortcut([&](unsigned offset,unsigned count) {
        return SendInput(count,inputs+offset,sizeof(INPUT));
    });
}

void pollStatus(HWND owner, HANDLE stop, INTERNET_PORT port, PendingDrop& pending, bool nativeDrag) {
    HttpHandle client(WinHttpOpen(L"MouseRoam Pet", WINHTTP_ACCESS_TYPE_NO_PROXY,
        WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0), WinHttpCloseHandle);
    if (!client || !WinHttpSetTimeouts(client.get(), 1000, 1000, 1000, 1000)) return;
    HttpHandle endpoint(WinHttpConnect(client.get(), L"127.0.0.1", port, 0), WinHttpCloseHandle);
    if (!endpoint) return;
    Status current;
    std::optional<HintReceipt> sentHint;
    unsigned long long previousEdge = 0;
    std::string liveTicket;
    std::string edgeBody;
    ULONGLONG previewRetryUntil = 0;
    std::optional<DWORD> lastClipboard;
    std::string lastRemoteText;
    std::string lastRemoteImage;
    unsigned clipboardPoll = 0;
    ULONGLONG nextPaste=0;
    std::wstring pasteSpace;
    const HANDLE wake[] = {stop, pending.edgeChanged};
    DWORD waitResult = WAIT_TIMEOUT;
    do {
        std::string feedingBody;
        unsigned long long revision;
        {
            const std::scoped_lock lock(pending.mutex);
            feedingBody.swap(pending.feedingBody);
            revision = pending.edgeRevision;
            if (revision != previousEdge) edgeBody = pending.edgeBody;
        }
        if (revision != previousEdge) {
            previousEdge = revision;
            previewRetryUntil = GetTickCount64() + 500;
            if (!liveTicket.empty()) {
                postNative(endpoint.get(), L"/leave-drag-edge", "{\"id\":\"" + liveTicket + "\"}");
                liveTicket.clear();
            }
        }
        if (!edgeBody.empty() && GetTickCount64() < previewRetryUntil) {
            std::string result;
            const auto response = postNative(endpoint.get(), L"/preview-edge-drag", edgeBody, &result);
            // The preceding armed preview can keep its slot briefly after leaving the strip.
            if (response != 409) {
                previewRetryUntil = 0;
                liveTicket = parseDragTicket(result);
            }
        }
        if (!feedingBody.empty()) PostMessageW(owner, fileSubmittedMessage,
            postNative(endpoint.get(), L"/send-file", std::move(feedingBody)), 0);
        bool noDrag = false;
        const bool pollClipboard = !nativeDrag || clipboardPoll++ % 4 == 0;
        IdleClipboard idle;
        unsigned long long clipboardRevision = 0;
        if (pollClipboard) {
            const std::scoped_lock lock(pending.mutex);
            clipboardRevision = pending.textClipboardRevision;
        }
        PasteHeader header;
        const auto next = readStatus(endpoint.get(), 7, &noDrag, pollClipboard ? &idle : nullptr,&header);
        const auto now=GetTickCount64();
        const bool active=header.active;
        if (header.space!=pasteSpace || (active ? now>=nextPaste : nextPaste!=0)) {
            pasteSpace=header.space;
            nextPaste=active ? now+240 : 0;
            PasteSnapshot sample{pasteSpace,{}};
            if (active) {
                std::wstring space;
                const auto text=readNativeText(endpoint.get(),L"/native-paste-progress",16384,nullptr,nullptr,&space);
                if (space==pasteSpace) sample.tasks=parsePasteProgress(text);
            }
            const std::scoped_lock lock(pending.mutex);
            pending.paste=std::move(sample);
            pending.pasteSample=now;
            ++pending.pasteRevision;
        }
        pending.inputUntil.store(inputHintUntil(next,GetTickCount64()));
        std::optional<std::pair<std::string,std::wstring>> check, dragCheck;
        std::optional<HintReceipt> receipt;
        {
            const std::scoped_lock lock(pending.mutex);
            check=std::exchange(pending.pasteCheck,std::nullopt);
            dragCheck=std::exchange(pending.dragCheck,std::nullopt);
            receipt=pending.inputHint;
        }
        if (check && next.connection==Connection::Online)
            postNative(endpoint.get(),L"/native-paste-check",std::move(check->first),
                nullptr,500,NativeBody::JSON,check->second);
        if (dragCheck)
            postNative(endpoint.get(),L"/native-drag-diagnostic",std::move(dragCheck->first),
                nullptr,500,NativeBody::JSON,dragCheck->second);
        if (next != current) {
            current = next;
            // The x64 tray carries the notice timestamp in the same message as its reason.
            static_assert(sizeof(WPARAM) >= 8);
            const WPARAM state = static_cast<WPARAM>(next.connection) | (next.inputAt << 3);
            const LPARAM detail = static_cast<LPARAM>(next.focus) | (next.switching ? 4 : 0) | (next.typing ? 8 : 0)
                | (next.locked ? 16 : 0) | (next.paused ? 32 : 0) | (next.peerPaused ? 64 : 0)
                | (static_cast<LPARAM>(next.edge) << 7) | (static_cast<LPARAM>(next.transfer) << 10)
                | (static_cast<LPARAM>(next.input) << 13);
            if (!PostMessageW(owner, statusMessage, state, detail)) return;
        }
        if (receipt && receipt != sentHint && receipt->at == next.inputAt) {
            sentHint = receipt;
            postNative(endpoint.get(),L"/native-input-hint",receipt->json(),nullptr,250);
        }
        if (nativeDrag) {
            std::wstring space;
            auto incoming = noDrag ? std::nullopt :
                parseNativeDrag(readNativeText(endpoint.get(), L"/native-drag-text", 65536,nullptr,nullptr,&space));
            const std::scoped_lock lock(pending.mutex);
            if (incoming != pending.incoming || space!=pending.incomingSpace) {
                pending.incoming = std::move(incoming);
                pending.incomingSpace=space;
                if (!PostMessageW(owner, incomingMessage, 0, 0)) return;
            }
        }
        if (pollClipboard) {
            std::wstring generation;
            auto selection = !idle.space.empty() ? std::string{} : readNativeText(endpoint.get(), L"/native-clipboard-history-selection",
                                            clipboard_image::byteLimit + 1024, nullptr, nullptr, &generation);
            if (!selection.empty()) {
                {
                    const std::scoped_lock lock(pending.mutex);
                    pending.historySelection = std::move(selection);
                    pending.historyGeneration = std::move(generation);
                }
                if (!PostMessageW(owner, clipboardHistoryMessage, 0, 0)) return;
            }
            checkClipboard(owner, endpoint.get(), next.connection == Connection::Online, lastClipboard,
                lastRemoteText, lastRemoteImage, pending, idle, clipboardRevision);
            if (pending.hasRelay.load() && next.connection==Connection::Online) {
                bool valid=false;
                std::wstring space;
                const auto sample=GetTickCount64();
                const auto body=readNativeText(endpoint.get(),L"/native-relay-state",8192,nullptr,nullptr,
                    &space,nullptr,nullptr,&valid);
                if (valid) if (auto states=file_relay::parseStates(body)) {
                    const std::scoped_lock lock(pending.mutex);
                    pending.states=std::move(*states);
                    pending.sampled=sample;
                    pending.relaySpace=space;
                }
            }
        }
        waitResult = WaitForMultipleObjects(nativeDrag ? 2 : 1, wake, FALSE,
            current.connection == Connection::Stopped ? 1000 : nativeDrag ? 60 : 300);
    } while (waitResult == WAIT_TIMEOUT || waitResult == WAIT_OBJECT_0 + 1);
    if (!liveTicket.empty()) postNative(endpoint.get(), L"/leave-drag-edge", "{\"id\":\"" + liveTicket + "\"}");
}

struct PetFrames {
    std::mutex mutex;
    std::string png;
    DWORD scale = 100;
    bool visible = true;
    bool ringOnly = false;
    std::atomic<bool> lifted{false};
    std::atomic<int> visibilityRequest{-1};
    std::atomic<DWORD> delay{100};
    std::atomic<int> gazeX{0}, gazeY{0};
};

void pollPetFrames(HWND owner, HANDLE stop, INTERNET_PORT port, PetFrames& frames) {
    HttpHandle client(WinHttpOpen(L"MouseRoam Pet", WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_NO_PROXY_NAME,
        WINHTTP_NO_PROXY_BYPASS,0), WinHttpCloseHandle);
    if (!client || !WinHttpSetTimeouts(client.get(),500,500,500,500)) return;
    HttpHandle endpoint(WinHttpConnect(client.get(),L"127.0.0.1",port,0),WinHttpCloseHandle);
    if (!endpoint) return;
    bool visibleSetting = true;
    do {
        const int requested = frames.visibilityRequest.exchange(-1);
        if (requested >= 0) {
            postNative(endpoint.get(), L"/settings", requested
                ? R"({"key":"petVisible","value":true})" : R"({"key":"petVisible","value":false})");
        }
        BOOL animations=TRUE;
        SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION,0,&animations,0);
        auto route = L"/native-pet-frame?" + std::wstring(animations?L"1":L"0")
            + L"&x=" + std::to_wstring(frames.gazeX.load()) + L"&y=" + std::to_wstring(frames.gazeY.load())
            + (frames.lifted ? L"&lift=1" : L"");
        DWORD scale = 100;
        bool ringOnly = false;
        auto next=readNativeText(endpoint.get(),route.c_str(),256*1024,&scale,&visibleSetting,nullptr,&ringOnly);
        const bool visible=!next.empty();
        bool changed=false;
        {
            const std::scoped_lock lock(frames.mutex);
            if (frames.png != next || frames.scale != scale || frames.visible != visibleSetting || frames.ringOnly != ringOnly) {
                frames.ringOnly = ringOnly;
                frames.png = std::move(next);
                frames.scale = scale;
                frames.visible = visibleSetting;
                changed = true;
            }
        }
        if (changed && !PostMessageW(owner,petFrameMessage,0,0)) return;
        frames.delay=visible ? 40 : visibleSetting ? 100 : 240;
    } while (WaitForSingleObject(stop,frames.delay.load()) == WAIT_TIMEOUT);
}

HBITMAP drawPet(int width, int height, const std::string& frame = {}) {
    using namespace Gdiplus;
    BITMAPINFO info{};
    info.bmiHeader.biSize = sizeof(info.bmiHeader);
    info.bmiHeader.biWidth = width;
    info.bmiHeader.biHeight = -height;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB;
    void* pixels = nullptr;
    const auto dib = CreateDIBSection(nullptr, &info, DIB_RGB_COLORS, &pixels, nullptr, 0);
    if (!dib) return nullptr;

    Bitmap bitmap(width, height, width * 4, PixelFormat32bppPARGB, static_cast<BYTE*>(pixels));
    Graphics graphics(&bitmap);
    graphics.Clear(Color(0, 0, 0, 0));
    if (!frame.empty()) {
        if (auto stream = SHCreateMemStream(reinterpret_cast<const BYTE*>(frame.data()), static_cast<UINT>(frame.size()))) {
            {
                Image picture(stream);
                graphics.SetInterpolationMode(InterpolationModeHighQualityBicubic);
                graphics.DrawImage(&picture,0,0,width,height);
            }
            stream->Release();
            return dib;
        }
    }
    graphics.SetSmoothingMode(SmoothingModeAntiAlias);
    graphics.ScaleTransform(width / 78.0F, height / 72.0F);
    GraphicsPath pet;
    pet.StartFigure();
    pet.AddBezier(15.0F, 39.0F, 15.0F, 33.0F, 18.0F, 28.0F, 22.0F, 25.0F);
    pet.AddBezier(22.0F, 25.0F, 17.0F, 6.0F, 30.0F, 4.0F, 33.0F, 20.0F);
    pet.AddBezier(33.0F, 20.0F, 37.0F, 19.0F, 41.0F, 19.0F, 44.0F, 20.0F);
    pet.AddBezier(44.0F, 20.0F, 47.0F, 4.0F, 60.0F, 6.0F, 55.0F, 25.0F);
    pet.AddBezier(55.0F, 25.0F, 60.0F, 29.0F, 63.0F, 34.0F, 62.0F, 40.0F);
    pet.AddBezier(62.0F, 40.0F, 62.0F, 54.0F, 52.0F, 59.0F, 39.0F, 58.0F);
    pet.AddBezier(39.0F, 58.0F, 25.0F, 59.0F, 15.0F, 54.0F, 15.0F, 39.0F);
    pet.CloseFigure();
    const SolidBrush coat(Color(255, 240, 247, 255)), ink(Color(255, 31, 59, 105)), muzzle(Color(255, 117, 145, 191));
    const Pen outline(Color(255, 117, 145, 191), 1.0F);
    graphics.FillPath(&coat, &pet);
    graphics.DrawPath(&outline, &pet);
    graphics.FillEllipse(&ink, 27.0F, 38.0F, 5.0F, 3.5F);
    graphics.FillEllipse(&ink, 46.0F, 38.0F, 5.0F, 3.5F);
    graphics.FillEllipse(&muzzle, 37.0F, 42.0F, 4.0F, 2.5F);
    return dib;
}

HICON makeTrayIcon() {
    const int size = GetSystemMetrics(SM_CXSMICON);
    if (auto mo = LoadImageW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(1),
                             IMAGE_ICON, size, size, LR_DEFAULTCOLOR)) return static_cast<HICON>(mo);
    const auto color = drawPet(32, 32);
    std::array<BYTE, 128> maskData{};
    const auto mask = CreateBitmap(32, 32, 1, 1, maskData.data());
    ICONINFO icon{};
    icon.fIcon = TRUE;
    icon.hbmColor = color;
    icon.hbmMask = mask;
    const HICON result = color && mask ? CreateIconIndirect(&icon) : nullptr;
    if (color) DeleteObject(color);
    if (mask) DeleteObject(mask);
    return result;
}

LRESULT CALLBACK panelProcedure(HWND window, UINT message, WPARAM first, LPARAM second) {
    if (message == WM_NCHITTEST) return HTTRANSPARENT;
    if (message == WM_MOUSEACTIVATE) return MA_NOACTIVATE;
    return DefWindowProcW(window, message, first, second);
}

constexpr wchar_t attachmentHintClass[] = L"MouseRoamAttachmentHint";

struct HintGeometry {
    LONG x, y, tip;
    bool above;
};

HintGeometry hintGeometry(const RECT& area, const POINT& pointer, const RECT* pet, SIZE size, int dpi) {
    const LONG center = pet ? (pet->left+pet->right)/2 : pointer.x;
    const LONG x = std::clamp(center-(pet ? size.cx/2 : MulDiv(32,dpi,96)),
        area.left,std::max(area.left,area.right-size.cx));
    // Exclude the transparent handle area when pointing at a pet sprite.
    const LONG above = (pet ? pet->top+MulDiv(pet->bottom-pet->top,16,100) : pointer.y-MulDiv(14,dpi,96))-size.cy;
    const LONG below = pet ? pet->bottom-MulDiv(pet->bottom-pet->top,8,100) : pointer.y+MulDiv(24,dpi,96);
    const LONG inset = std::min<LONG>(size.cx/2,MulDiv(22,dpi,96));
    return {x, std::clamp(above >= area.top ? above : below,area.top,std::max(area.top,area.bottom-size.cy)),
        std::clamp(center-x,inset,size.cx-inset),above >= area.top};
}

struct HintStyle {
    HFONT font = nullptr;
    std::string reason;
    unsigned language = 0;
    int dpi = 96;
    SIZE size{};
    LONG tip = 0;
    bool above = true;
    bool painted = false;
    unsigned repairs = 0;
    int px(int value) const { return MulDiv(value,dpi,96); }
};

bool shapeHint(HWND window, HintStyle& style, const HintGeometry& pos) {
    const LONG h = style.size.cy, tail = style.px(9), diameter = style.px(26);
    const LONG top = pos.above ? 0 : tail, bottom = pos.above ? h-tail : h;
    const LONG base = pos.above ? bottom-1 : top+1;
    const POINT points[]{{pos.tip-tail,base},{pos.tip,pos.above ? h : 0},{pos.tip+tail,base}};
    const auto body = CreateRoundRectRgn(0,top,style.size.cx+1,bottom+1,diameter,diameter);
    const auto triangle = CreatePolygonRgn(points,3,WINDING);
    const bool merged = body && triangle && CombineRgn(body,body,triangle,RGN_OR) != ERROR;
    if (triangle) DeleteObject(triangle);
    style.above = pos.above;
    style.tip = pos.tip;
    if (merged && SetWindowRgn(window,body,TRUE)) return true; // The window now owns body.
    if (body) DeleteObject(body);
    return false;
}

LRESULT CALLBACK attachmentHintProcedure(HWND window, UINT message, WPARAM first, LPARAM second) {
    const auto style = reinterpret_cast<HintStyle*>(GetWindowLongPtrW(window,GWLP_USERDATA));
    if (message != WM_PAINT || !style) return panelProcedure(window,message,first,second);
    PAINTSTRUCT paint{};
    const auto dc = BeginPaint(window,&paint);
    style->painted = false;
    if (!dc) return 0;
    RECT area{};
    GetClientRect(window,&area);
    SetDCBrushColor(dc,RGB(43,46,87));
    const bool filled = FillRect(dc,&area,static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
    if (style->above) area.bottom -= style->px(9); else area.top += style->px(9);
    InflateRect(&area,-style->px(14),-style->px(9));
    wchar_t text[192]{};
    const int count = GetWindowTextW(window,text,static_cast<int>(std::size(text)));
    const auto font = SelectObject(dc,style->font);
    SetTextColor(dc,RGB(255,255,255));
    SetBkMode(dc,TRANSPARENT);
    const bool drawn = count > 0 && DrawTextW(dc,text,count,&area,DT_CENTER | DT_WORDBREAK | DT_NOPREFIX) > 0;
    SelectObject(dc,font);
    style->painted = EndPaint(window,&paint) && filled && drawn;
    return 0;
}

bool measureHint(HWND window, HintStyle& style, const std::wstring& message, LONG maxWidth) {
    if (message.empty()) return false;
    const auto dc = GetDC(window);
    if (!dc) return false;
    const auto oldFont = SelectObject(dc,style.font);
    const LONG padding = 2*style.px(14)+2;
    RECT size{0,0,std::min<LONG>(style.px(360),maxWidth-padding),0};
    const auto measured = size.right > 0 && DrawTextW(dc,message.c_str(),-1,&size,DT_CALCRECT | DT_WORDBREAK | DT_NOPREFIX);
    SelectObject(dc,oldFont);
    ReleaseDC(window,dc);
    if (!measured || size.right <= 0 || size.bottom <= 0 ||
        !SetWindowTextW(window,message.c_str())) return false;
    style.size = {size.right+padding,size.bottom+3*style.px(9)};
    style.painted = false;
    style.language = native_language::language().load();
    return true;
}


// A drag hint is not a drop target or a button. Keep it off the hot spot and
// out of hit testing so Explorer and OLE applications always negotiate first.
class DragHint {
    HINSTANCE instance;
    HWND window=nullptr;
    HMONITOR monitor=nullptr;
    HintStyle style;
    void reset() {
        if (window) DestroyWindow(std::exchange(window,nullptr));
        if (style.font) DeleteObject(style.font);
        style={};
    }
public:
    explicit DragHint(HINSTANCE instance):instance(instance){}
    ~DragHint() { reset(); }
    void hide() { if (window && IsWindowVisible(window)) ShowWindow(window,SW_HIDE); }
    bool show(POINT pt,bool overLimit) {
        const auto display=MonitorFromPoint(pt,MONITOR_DEFAULTTONULL);
        MONITORINFO info{};
        info.cbSize=sizeof(info);
        if (!display || !GetMonitorInfoW(display,&info)) return false;
        const auto area=info.rcWork;
        if (!PtInRect(&area,pt)) return false;
        if (!window || monitor!=display) {
            reset();
            monitor=display;
            window=CreateWindowExW(WS_EX_TOPMOST|WS_EX_LAYERED|WS_EX_TOOLWINDOW|WS_EX_TRANSPARENT|WS_EX_NOACTIVATE,
                attachmentHintClass,L"",WS_POPUP,pt.x,pt.y,1,1,nullptr,nullptr,instance,nullptr);
            if (!window) return false;
            SetWindowLongPtrW(window,GWLP_USERDATA,reinterpret_cast<LONG_PTR>(&style));
            style.dpi=GetDpiForWindow(window);
            style.font=CreateFontW(-style.px(14),0,0,0,FW_SEMIBOLD,FALSE,FALSE,FALSE,DEFAULT_CHARSET,
                OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,ANTIALIASED_QUALITY,DEFAULT_PITCH,L"Segoe UI");
            if (!style.font || !SetLayeredWindowAttributes(window,0,250,LWA_ALPHA) ||
                !measureHint(window,style,overLimit?mrText(L"附件最多 16 项，共 1 GiB"):mrText(L"松开准备文件"),area.right-area.left)) {
                reset();
                return false;
            }
        }
        const auto pos=hintGeometry(area,pt,nullptr,style.size,style.dpi);
        const RECT frame{pos.x,pos.y,pos.x+style.size.cx,pos.y+style.size.cy};
        if (PtInRect(&frame,pt)) return false;
        const bool reshape=!IsWindowVisible(window) || pos.above!=style.above || pos.tip!=style.tip;
        if (reshape && !shapeHint(window,style,pos)) return false;
        if (!SetWindowPos(window,HWND_TOPMOST,pos.x,pos.y,style.size.cx,style.size.cy,SWP_NOACTIVATE|SWP_SHOWWINDOW))
            return false;
        if (reshape || !style.painted) {
            style.painted=false;
            RedrawWindow(window,nullptr,nullptr,RDW_INVALIDATE|RDW_UPDATENOW|RDW_NOCHILDREN);
        }
        return style.painted && IsWindowVisible(window);
    }
};

static bool ordinaryInputDesktop() {
    const auto active = OpenInputDesktop(0,FALSE,DESKTOP_READOBJECTS);
    if (!active) return false;
    wchar_t currentName[256]{}, activeName[256]{};
    DWORD needed = 0;
    const bool safe = GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()),UOI_NAME,
            currentName,sizeof(currentName),&needed) &&
        GetUserObjectInformationW(active,UOI_NAME,activeName,sizeof(activeName),&needed) &&
        lstrcmpiW(currentName,L"Default") == 0 && lstrcmpiW(currentName,activeName) == 0;
    CloseDesktop(active);
    return safe;
}

// The display is click-through across processes. Only the separate
// close buttons accept mouse input. Neither window activates the application.
class PastePanel {
    HWND frame=nullptr;
    HINSTANCE instance=nullptr;
    INTERNET_PORT port=0;
    PendingDrop* pending=nullptr;
    struct Button {
        HWND handle=nullptr;
        std::string id;
        bool waitForExit=false;
    };
    std::array<Button,8> buttons{};
    PasteSnapshot snapshot;
    std::string pressed;
    std::map<std::string,std::future<DWORD>> requests;
    std::map<std::string,ULONGLONG> confirmed;
    ULONGLONG revision=0,sampled=0,hoverUntil=0;
    int dpi=96,width=0,height=0,row=0;
    bool expanded=false,notice=false;
    int px(int d) const { return MulDiv(d,dpi,96); }
    static std::wstring bytes(std::uint64_t value) {
        wchar_t result[64]{};
        if (value<=INT64_MAX && StrFormatByteSizeW(static_cast<LONGLONG>(value),result,64)) return result;
        return std::to_wstring(value)+L" B";
    }
    static std::wstring details(const PasteProgress& task) {
        std::wstring text;
        if (task.total) text=bytes(task.done)+L" / "+bytes(task.total);
        else text=task.done ? bytes(task.done) : std::wstring(mrText(L"正在统计…"));
        if (task.rate) text+=L"  ·  "+bytes(task.rate)+L"/s";
        if (auto seconds=task.remaining()) {
            wchar_t clock[40]{};
            std::swprintf(clock,std::size(clock),L"%llu:%02u:%02u",
                static_cast<unsigned long long>(seconds/3600),unsigned(seconds/60%60),unsigned(seconds%60));
            text+=std::wstring(mrText(L"　剩余 "))+clock;
        }
        return text;
    }
    void label(HDC dc,const std::wstring& value,int left,int right,int mid,int size,COLORREF color,bool center=false) const {
        RECT area{px(left),px(mid-11),px(right),px(mid+11)};
        auto font=CreateFontW(-px(size),0,0,0,size>12?FW_SEMIBOLD:FW_NORMAL,0,0,0,DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,CLEARTYPE_QUALITY,DEFAULT_PITCH,L"Segoe UI");
        const auto old=SelectObject(dc,font);
        SetBkMode(dc,TRANSPARENT);
        SetTextColor(dc,color);
        DrawTextW(dc,value.c_str(),-1,&area,DT_SINGLELINE|DT_VCENTER|DT_NOPREFIX|DT_END_ELLIPSIS|(center?DT_CENTER:DT_LEFT));
        SelectObject(dc,old);
        if (font) DeleteObject(font);
    }
    void draw(HDC dc) const {
        constexpr auto blue=RGB(71,76,203),ink=RGB(32,36,63),dim=RGB(89,95,120);
        const auto brush=SelectObject(dc,GetStockObject(DC_BRUSH));
        const auto pen=SelectObject(dc,GetStockObject(DC_PEN));
        SetDCBrushColor(dc,RGB(255,255,255));
        SetDCPenColor(dc,RGB(205,210,236));
        RoundRect(dc,0,0,px(width),px(height),px(24),px(24));
        SelectObject(dc,pen);
        SelectObject(dc,brush);
        if (notice) label(dc,mrText(L"已取消"),8,width-8,17,13,dim,true);
        if (snapshot.tasks.empty()) return;
        const int top=notice?34:0;
        for (int i=0;i<static_cast<int>(snapshot.tasks.size());++i) {
            const auto& task=snapshot.tasks[i];
            const int mid=top+i*row+row/2;
            const auto percent=task.percent();
            const auto progress=percent<0 ? std::wstring(mrText(L"正在粘贴…")) : std::to_wstring(percent)+L"%";
            if (!expanded) {
                auto title=percent<0 ? progress : std::wstring(mrText(L"正在粘贴…"))+L"  "+progress;
                if (snapshot.tasks.size()>1) title+=L"  ×"+std::to_wstring(snapshot.tasks.size());
                label(dc,title,8,width-8,mid,13,blue,true);
                break;
            }
            auto name=historyPaths(task.name);
            if (task.count>1) name=(name.empty()?L"":name+L"  ·  ")+mrText(L"{0} 项",std::to_wstring(task.count));
            if (name.empty()) name=mrText(L"文件");
            label(dc,name,14,width-143,mid-10,13,ink);
            label(dc,progress,width-143,width-42,mid-10,13,blue,true);
            label(dc,details(task),14,width-42,mid+10,12,dim);
            if (requests.contains(task.id)) label(dc,L"…",width-40,width-8,mid,14,dim,true);
        }
    }
    void paint(HWND window) const {
        PAINTSTRUCT paint{};
        const auto target=BeginPaint(window,&paint);
        if (window==frame) {
            const auto dc=CreateCompatibleDC(target);
            const auto bitmap=CreateCompatibleBitmap(target,px(width),px(height));
            if (dc && bitmap) {
                const auto old=SelectObject(dc,bitmap);
                draw(dc);
                BitBlt(target,0,0,px(width),px(height),dc,0,0,SRCCOPY);
                SelectObject(dc,old);
            }
            if (bitmap) DeleteObject(bitmap);
            if (dc) DeleteDC(dc);
        } else {
            RECT area{};
            GetClientRect(window,&area);
            FillRect(target,&area,static_cast<HBRUSH>(GetStockObject(WHITE_BRUSH)));
            label(target,L"×",0,30,15,20,RGB(89,95,120),true);
        }
        EndPaint(window,&paint);
    }
    void cancel(const std::string& id) {
        if (id.empty() || requests.contains(id) || confirmed.contains(id)) return;
        const auto space=snapshot.space;
        {
            const std::scoped_lock lock(pending->mutex);
            if (!pending->paste.contains(space,id) || GetTickCount64()>pending->pasteSample+1600) return;
        }
        try {
            requests.emplace(id,explorer_paste::background([port=port,id,space] {
                return dropCommand(port,L"/cancel-paste",id,{},"path",std::nullopt,space);
            }));
            InvalidateRect(frame,nullptr,FALSE);
        } catch (...) { /* The original job remains visible and cancellable. */ }
    }
    static LRESULT CALLBACK procedure(HWND window,UINT msg,WPARAM arg,LPARAM value) {
        if (msg==WM_NCCREATE) SetWindowLongPtrW(window,GWLP_USERDATA,
            reinterpret_cast<LONG_PTR>(reinterpret_cast<CREATESTRUCTW*>(value)->lpCreateParams));
        auto self=reinterpret_cast<PastePanel*>(GetWindowLongPtrW(window,GWLP_USERDATA));
        if (!self) return DefWindowProcW(window,msg,arg,value);
        if (msg==WM_MOUSEACTIVATE) return MA_NOACTIVATE;
        if (msg==WM_ERASEBKGND) return 1;
        if (msg==WM_PAINT) { self->paint(window); return 0; }
        if (msg==WM_CLOSE) return 0;
        if (window==self->frame) return panelProcedure(window,msg,arg,value);
        if (msg==WM_CANCELMODE || msg==WM_CAPTURECHANGED) {
            self->pressed.clear();
            if (msg==WM_CANCELMODE && GetCapture()==window) ReleaseCapture();
        }
        if (msg==WM_LBUTTONDOWN || msg==WM_LBUTTONUP) {
            for (const auto& button:self->buttons) if (button.handle==window) {
                if (msg==WM_LBUTTONDOWN) {
                    self->pressed=button.id;
                    SetCapture(window);
                } else {
                    const auto id=std::exchange(self->pressed,std::string{});
                    RECT area{};
                    const bool same=GetCapture()==window && id==button.id && IsWindowVisible(window) &&
                        GetClientRect(window,&area) && PtInRect(&area,{GET_X_LPARAM(value),GET_Y_LPARAM(value)});
                    if (GetCapture()==window) ReleaseCapture();
                    if (same && ordinaryInputDesktop()) self->cancel(id);
                }
                break;
            }
            return 0;
        }
        return DefWindowProcW(window,msg,arg,value);
    }
    static void hideButton(Button& button) {
        if (button.handle && IsWindowVisible(button.handle)) {
            if (GetCapture()==button.handle) ReleaseCapture();
            ShowWindow(button.handle,SW_HIDE);
        }
    }
    void hide() {
        hoverUntil=0;
        pressed.clear();
        for (auto& button:buttons) hideButton(button);
        if (frame && IsWindowVisible(frame)) ShowWindow(frame,SW_HIDE);
    }
    void layoutButtons(POINT pt,LONG x,LONG y) {
        for (size_t i=0;i<buttons.size();++i) {
            auto& button=buttons[i];
            if (!expanded || i>=snapshot.tasks.size() || requests.contains(snapshot.tasks[i].id)) {
                hideButton(button);
                button.id.clear();
                continue;
            }
            if (!button.handle) button.handle=CreateWindowExW(WS_EX_TOPMOST|WS_EX_NOACTIVATE|WS_EX_TOOLWINDOW,
                L"MouseRoamPasteProgress",mrText(L"取消"),WS_POPUP,0,0,1,1,frame,nullptr,instance,this);
            if (!button.handle) continue;
            const LONG left=x+px(width-39),top=y+px((notice?34:0)+static_cast<int>(i)*row+(row-30)/2);
            const RECT next{left,top,left+px(30),top+px(30)};
            RECT old{};
            const bool moved=!GetWindowRect(button.handle,&old) || !EqualRect(&old,&next);
            if (moved || button.id!=snapshot.tasks[i].id) {
                hideButton(button);
                button.id=snapshot.tasks[i].id;
                button.waitForExit=PtInRect(&next,pt);
            }
            // A new task sliding under a stationary pointer must not inherit
            // the previous click, even if the user double-clicked.
            if (button.waitForExit && PtInRect(&next,pt)) continue;
            button.waitForExit=false;
            if (!IsWindowVisible(button.handle)) SetWindowPos(button.handle,HWND_TOPMOST,
                left,top,px(30),px(30),SWP_NOACTIVATE|SWP_SHOWWINDOW);
        }
    }
public:
    void init(HINSTANCE module,HWND owner,INTERNET_PORT endpoint,PendingDrop& data) {
        instance=module;
        port=endpoint;
        pending=&data;
        WNDCLASSW wc{};
        wc.hInstance=module;
        wc.lpfnWndProc=procedure;
        wc.hCursor=LoadCursorW(nullptr,IDC_HAND);
        wc.lpszClassName=L"MouseRoamPasteProgress";
        if (!RegisterClassW(&wc)) return;
        frame=CreateWindowExW(WS_EX_LAYERED|WS_EX_TRANSPARENT|WS_EX_TOPMOST|WS_EX_TOOLWINDOW|WS_EX_NOACTIVATE,
            wc.lpszClassName,L"MouseRoam",WS_POPUP,0,0,1,1,owner,nullptr,module,this);
        if (frame && !SetLayeredWindowAttributes(frame,0,255,LWA_ALPHA))
            DestroyWindow(std::exchange(frame,nullptr));
    }
    bool active() const {
        return frame && (revision!=pending->pasteRevision.load() || !snapshot.tasks.empty() ||
                         !requests.empty() || !confirmed.empty());
    }
    void sync(const RECT* pet,const RECT& relay,bool busy,bool managed) {
        if (!frame) return;
        const auto now=GetTickCount64();
        bool dirty=false;
        if (revision!=pending->pasteRevision.load()) {
            const std::scoped_lock lock(pending->mutex);
            if (snapshot.space!=pending->paste.space) {
                pressed.clear();
                requests.clear();
                confirmed.clear();
                hoverUntil=0;
            }
            snapshot=pending->paste;
            revision=pending->pasteRevision.load();
            sampled=pending->pasteSample;
            dirty=true;
        }
        if (managed && snapshot.space.empty()) snapshot.tasks.clear();
        if (now>sampled+1600) snapshot.tasks.clear();
        for (auto it=requests.begin();it!=requests.end();) {
            if (it->second.wait_for(std::chrono::milliseconds(0))!=std::future_status::ready) { ++it; continue; }
            try {
                if (it->second.get()==202) confirmed[it->first]=now+1250;
            } catch (...) { /* No acknowledgement. Permit another attempt. */ }
            it=requests.erase(it);
            dirty=true;
        }
        if (!confirmed.empty()) {
            std::erase_if(snapshot.tasks,[&](const auto& t){return confirmed.contains(t.id);});
            if (std::erase_if(confirmed,[&](const auto& entry){return entry.second<=now;})) dirty=true;
        }
        notice=!confirmed.empty();
        if (!notice && snapshot.tasks.empty()) {
            if (IsWindowVisible(frame)) hide();
            return;
        }
        POINT pt{};
        if (busy || !ordinaryInputDesktop() || !GetCursorPos(&pt)) { hide(); return; }
        auto monitor=MonitorFromPoint(pt,MONITOR_DEFAULTTONEAREST);
        MONITORINFO info{};
        info.cbSize=sizeof(info);
        if (!GetMonitorInfoW(monitor,&info)) { hide(); return; }
        const auto area=info.rcWork;
        const bool byPet=pet && MonitorFromRect(pet,MONITOR_DEFAULTTONULL)==monitor;
        RECT old{};
        GetWindowRect(frame,&old);
        const bool shown=IsWindowVisible(frame);
        if ((byPet && PtInRect(pet,pt)) || (shown && PtInRect(&old,pt)) || !pressed.empty()) hoverUntil=now+360;
        expanded=hoverUntil>now && !snapshot.tasks.empty();
        if (byPet && !expanded && !notice) {
            if (shown) hide();
            return;
        }
        dpi=std::max(96u,GetDpiForWindow(frame));
        const int count=static_cast<int>(snapshot.tasks.size());
        const int available=MulDiv(area.bottom-area.top,96,dpi)-(notice?34:0)-8;
        row=expanded?std::clamp(available/count,40,54):34;
        height=(notice?34:0)+(expanded?count:std::min(count,1))*row;
        width=std::min(expanded?410:180,MulDiv(area.right-area.left,96,dpi));
        const LONG w=px(width), h=px(height);
        const LONG center=byPet?(pet->left+pet->right)/2:(area.left+area.right)/2;
        LONG x=std::clamp(center-w/2,area.left,std::max(area.left,area.right-w));
        LONG y=area.top+px(12);
        if (byPet) y=pet->top-h>=area.top ? pet->top-h : pet->bottom;
        y=std::clamp(y,area.top,std::max(area.top,area.bottom-h));
        const RECT proposed{x,y,x+w,y+h};
        RECT overlap{};
        if (IntersectRect(&overlap,&relay,&proposed)) {
            const int gap=px(6);
            if (relay.bottom+gap+h<=area.bottom) y=relay.bottom+gap;
            else if (relay.top-gap-h>=area.top) y=relay.top-gap-h;
            else if (relay.right+gap+w<=area.right) x=relay.right+gap;
            else if (relay.left-gap-w>=area.left) x=relay.left-gap-w;
            else { hide(); return; }
        }
        const RECT next{x,y,x+w,y+h};
        if (!shown || !EqualRect(&next,&old)) {
            if (!SetWindowPos(frame,HWND_TOPMOST,x,y,w,h,SWP_SHOWWINDOW|SWP_NOACTIVATE)) { hide(); return; }
            auto region=CreateRoundRectRgn(0,0,w+1,h+1,px(24),px(24));
            if (region && !SetWindowRgn(frame,region,TRUE)) DeleteObject(region);
            dirty=true;
        }
        if (dirty) InvalidateRect(frame,nullptr,FALSE);
        layoutButtons(pt,x,y);
    }
};

class App {
    HINSTANCE instance;
    INTERNET_PORT port;
    HWND owner = nullptr, panel = nullptr, petHandle = nullptr;
    HWND feeding = nullptr, feedback = nullptr;
    HWND incomingWindow = nullptr;
    HWND attachmentHint = nullptr;
    ULONGLONG hintDeadline = 0;
    DWORD hintSequence = 0;
    POINT hintPointer{};
    bool hintByPet = false;
    HintStyle hintStyle;
    attachment::PasteReceipt pasteReceipt;
    std::vector<HWND> handoffWindows;
    std::optional<IncomingFile> incoming;
    std::wstring incomingSpace;
    std::string armedIncoming;
    bool draggingIncoming = false;
    HWND edgeWindow = nullptr;
    ULONGLONG edgeLeaveAfter = 0;
    std::optional<Edge> startingEdge;
    HICON icon = nullptr;
    HANDLE stop = nullptr;
    UINT taskbarCreated = 0;
    bool trayReady = false, trayModern = false, trayByPet = false;
    ULONGLONG trayRetryAt = 0;
    Status status;
    bool hidden = false, onLeft = false;
    struct Placement { double x, y; };
    std::optional<Placement> customPosition;
    std::optional<POINT> dragOffset;
    POINT lastDragPoint{};
    std::optional<POINT> lastPanelCursor;
    Appearance current = Appearance::Hidden;
    RECT currentFrame{};
    BYTE currentOpacity = 0;
    ULONGLONG arrivalStarted = 0;
    PendingDrop pending;
    PetFrames petFrames;
    std::string visualFrame;
    bool visualRingOnly = false;
    DWORD visualScale = 100;
    bool submitting = false;
    bool pastingClipboard = false;
    std::wstring pasteSpace;
    HWND historyTarget = nullptr, historyFocus = nullptr;
    DWORD historyThread = 0;
    ULONGLONG historyDeadline = 0;
    std::string historyPayload, historyKind;
    std::wstring historyGeneration;
    HWND lastExternalForeground = nullptr;
    std::unique_ptr<explorer_paste::Shortcut> explorerShortcut;
    struct Transfer {
        std::future<AttachmentResult> work;
        std::optional<AttachmentResult> result;
        std::shared_ptr<std::atomic<bool>> cancelled;
    };
    PastePanel pastePanel;
    file_relay::List relays;
    file_relay::Panel relayPanel{relays};
    std::map<std::string,Transfer> transfers;
    DWORD publishedSequence = 0;
    std::wstring publishedSpace;
    bool publishedFromDrag=false;
    bool revokePublished=false;
    std::string newestDrag;
    ULONGLONG lastSample = 0;
    POINT petStart{};

    static LRESULT CALLBACK ownerProcedure(HWND handle, UINT message, WPARAM first, LPARAM second) {
        if (message == WM_NCCREATE) {
            const auto app = static_cast<App*>(reinterpret_cast<CREATESTRUCTW*>(second)->lpCreateParams);
            app->owner = handle;
            SetWindowLongPtrW(handle, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(app));
        }
        const auto app = reinterpret_cast<App*>(GetWindowLongPtrW(handle, GWLP_USERDATA));
        return app ? app->onMessage(message, first, second) : DefWindowProcW(handle, message, first, second);
    }

    static LRESULT CALLBACK petHandleProcedure(HWND handle, UINT message, WPARAM first, LPARAM second) {
        if (message == WM_NCCREATE) SetWindowLongPtrW(handle, GWLP_USERDATA,
            reinterpret_cast<LONG_PTR>(reinterpret_cast<CREATESTRUCTW*>(second)->lpCreateParams));
        const auto app = reinterpret_cast<App*>(GetWindowLongPtrW(handle, GWLP_USERDATA));
        if (!app) return DefWindowProcW(handle, message, first, second);
        switch (message) {
            case WM_MOUSEACTIVATE: return MA_NOACTIVATE;
            case WM_LBUTTONDOWN:
                app->beginPetDrag();
                return 0;
            case WM_LBUTTONUP:
                if (app->dragOffset && !app->relays.tasks.empty()) {
                    POINT point{};
                    if (GetCursorPos(&point) && std::abs(point.x-app->petStart.x)<5 && std::abs(point.y-app->petStart.y)<5)
                        app->relayPanel.reopen(point);
                }
                app->refreshPanel(false, false);
                app->endPetDrag();
                return 0;
            case WM_CANCELMODE:
            case WM_CAPTURECHANGED:
                app->endPetDrag();
                return 0;
            case WM_PAINT: {
                PAINTSTRUCT paint{};
                auto dc = BeginPaint(handle, &paint);
                RECT bounds{};
                GetClientRect(handle, &bounds);
                FillRect(dc, &bounds, GetSysColorBrush(COLOR_WINDOW));
                FrameRect(dc, &bounds, GetSysColorBrush(COLOR_3DSHADOW));
                const auto brush = SelectObject(dc, GetSysColorBrush(COLOR_GRAYTEXT));
                const auto pen = SelectObject(dc, GetStockObject(NULL_PEN));
                const int step = MulDiv(5, GetDpiForWindow(handle), 96);
                const int radius = std::max(1, MulDiv(1, GetDpiForWindow(handle), 96));
                for (int offset : {-step, 0, step}) {
                    const int x = bounds.right / 2 + offset, y = bounds.bottom / 2;
                    Ellipse(dc, x - radius, y - radius, x + radius + 1, y + radius + 1);
                }
                SelectObject(dc, pen);
                SelectObject(dc, brush);
                EndPaint(handle, &paint);
                return 0;
            }
            default: return DefWindowProcW(handle, message, first, second);
        }
    }

    static LRESULT CALLBACK feedingProcedure(HWND handle, UINT message, WPARAM first, LPARAM second) {
        if (message == WM_NCCREATE) {
            const auto app = static_cast<App*>(reinterpret_cast<CREATESTRUCTW*>(second)->lpCreateParams);
            SetWindowLongPtrW(handle, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(app));
        }
        const auto app = reinterpret_cast<App*>(GetWindowLongPtrW(handle, GWLP_USERDATA));
        if (!app) return DefWindowProcW(handle, message, first, second);
        if (message == WM_CLOSE) {
            ShowWindow(handle, SW_HIDE);
            return 0;
        }
        if (message == WM_DROPFILES) {
            app->receiveDrop(reinterpret_cast<HDROP>(first));
            return 0;
        }
        if (message == WM_COMMAND && LOWORD(first) == OpenStatus) {
            app->openStatusPage();
            return 0;
        }
        return DefWindowProcW(handle, message, first, second);
    }

    static LRESULT CALLBACK incomingProcedure(HWND handle, UINT message, WPARAM first, LPARAM second) {
        if (message == WM_NCCREATE) SetWindowLongPtrW(handle, GWLP_USERDATA,
            reinterpret_cast<LONG_PTR>(reinterpret_cast<CREATESTRUCTW*>(second)->lpCreateParams));
        const auto app = reinterpret_cast<App*>(GetWindowLongPtrW(handle, GWLP_USERDATA));
        if (app && message == WM_LBUTTONDOWN) {
            app->startIncoming(handle,static_cast<std::uintptr_t>(GetMessageExtraInfo()));
            return 0;
        }
        if (message == WM_CLOSE) { ShowWindow(handle, SW_HIDE); return 0; }
        if (app && !app->isHandoffWindow(handle) && message == WM_PAINT) {
            PAINTSTRUCT paint{};
            const HDC context = BeginPaint(handle, &paint);
            RECT area{};
            GetClientRect(handle, &area);
            InflateRect(&area, -15, -15);
            auto previous = SelectObject(context, GetStockObject(DEFAULT_GUI_FONT));
            SetBkMode(context, TRANSPARENT);
            const auto label = app->incoming ? mrText(L"按住此处拖到资源管理器：\n{0}", app->incoming->name) : mrText(L"等待来自 Mac 的拖拽描述。");
            DrawTextW(context, label.c_str(), -1, &area, DT_WORDBREAK | DT_NOPREFIX);
            SelectObject(context, previous);
            EndPaint(handle, &paint);
            return 0;
        }
        return DefWindowProcW(handle, message, first, second);
    }

    LRESULT onMessage(UINT message, WPARAM first, LPARAM second) {
        if (taskbarCreated && message == taskbarCreated) { trayReady = false; updateTray(); return 0; }
        switch (message) {
            case petFrameMessage: {
                {
                    const std::scoped_lock lock(petFrames.mutex);
                    visualFrame=petFrames.png;
                    visualRingOnly=petFrames.ringOnly;
                    visualScale=petFrames.scale;
                    hidden = !petFrames.visible;
                }
                refreshPanel(true);
                return 0;
            }
            case statusMessage: {
                const auto before = status;
                status = {static_cast<Connection>(first & 7), static_cast<Focus>(second & 3), (second & 4) != 0,
                    (second & 8) != 0, (second & 16) != 0, (second & 32) != 0, (second & 64) != 0,
                    static_cast<LayoutEdge>((second >> 7) & 7), static_cast<TransferNotice>((second >> 10) & 7),
                    static_cast<InputNotice>((second >> 13) & 7), first >> 3};
                if (!relayAvailable()) refreshRelays();
                if (before.edge != status.edge) {
                    stopArrival();
                    if (edgeWindow) ShowWindow(edgeWindow, SW_HIDE);
                    hideHandoff();
                    publishEdge({}, true);
                    armedIncoming.clear();
                }
                if (!startingEdge && current == Appearance::Hidden && !hidden && shouldAnimateArrival(before, status, clientAnimations())
                    && SetTimer(owner, arrivalTimer, 16, nullptr)) arrivalStarted = GetTickCount64();
                if (before.connection!=status.connection || before.focus!=status.focus ||
                    before.paused!=status.paused || before.peerPaused!=status.peerPaused ||
                    before.switching!=status.switching) refreshExplorerPaste();
                if (before.connection != status.connection || before.paused != status.paused ||
                    before.peerPaused != status.peerPaused) native_language::reload();
                refreshPanel();
                updateTray();
                prepareHandoff();
                if (hintStyle.reason == "input" && status.input != before.input) clearAttachmentHint();
                refreshInputHint();
                return 0;
            }
            case fileSubmittedMessage:
                submitting = false;
                if (feedback) SetWindowTextW(feedback, first == 202 ? mrText(L"任务已提交。在状态页查看是否送达。")
                    : first == 409 ? mrText(L"已有文件在传输。")
                    : first == 503 ? mrText(L"Mac 离线，连接后可发送。") : mrText(L"无法提交该文件，请重试。"));
                return 0;
            case settingsResultMessage:
                if (first == 202) openStatusPage(L"settings");
                else MessageBoxW(owner, mrText(L"请选择本机可写的目录，并确认MouseRoam后台正在运行。"),
                    mrText(L"无法保存收件目录"), MB_OK | MB_ICONWARNING);
                return 0;
            case incomingMessage: {
                {
                    const std::scoped_lock lock(pending.mutex);
                    incoming = pending.incoming;
                    incomingSpace = pending.incomingSpace;
                }
                if (incomingWindow) InvalidateRect(incomingWindow, nullptr, TRUE);
                prepareHandoff();
                return 0;
            }
            case copyFailureMessage: {
                std::wstring space;
                {
                    const std::scoped_lock lock(pending.mutex);
                    space=pending.copyFailureSpace;
                }
                reportPasteFailure(first==413?"limit":"source",static_cast<DWORD>(second),space);
                return 0;
            }
            case clipboardResultMessage:
                pastingClipboard = false;
                if (explorerShortcut) explorerShortcut->setFolderTask(nullptr);
                refreshExplorerPaste();
                if (pasteSpace!=clipboardGeneration()) return 0;
                if (first==507) {
                    reportPasteFailure("space",GetClipboardSequenceNumber(),pasteSpace);
                    return 0;
                }
                if (first != 202 && first != 204) MessageBoxW(owner, mrText(L"文件未保存。请确认对侧仍在线、文件未更改，并检查目标目录权限。"),
                    mrText(L"跨屏文件剪贴板"), MB_OK | MB_ICONWARNING);
                return 0;
            case clipboardHistoryMessage: applyClipboardHistory(); return 0;
            case explorerPasteMessage:
                if (first==4) return confirmFolderRepeat();
                if (first==3) {
                    if (hintStyle.reason != "input") clearAttachmentHint();
                }
                else if (first==2) refreshExplorerPaste();
                else if (first==1 && explorerShortcut) {
                    if (auto space=explorerShortcut->takeExclusion()) recordPaste("excluded",*space);
                } else dispatchPaste();
                return 0;
            case trayMessage: {
                const auto event = LOWORD(second);
                static_assert(trayAction(true, NIN_SELECT) == TrayAction::Open
                    && trayAction(true, NIN_KEYSELECT) == TrayAction::Open
                    && trayAction(true, WM_CONTEXTMENU) == TrayAction::Menu
                    && trayAction(false, WM_RBUTTONUP) == TrayAction::Menu
                    && trayAction(false, WM_LBUTTONUP) == TrayAction::Open);
                const auto action = trayAction(trayModern, event);
                if (action == TrayAction::Menu) showMenu();
                if (action == TrayAction::Open) openStatusPage();
                return 0;
            }
            case WM_TIMER:
                if (first == historyTimer) { finishHistoryPaste(); return 0; }
                if (first == petInteractionTimer) {
                    refreshRelays();
                    RECT pet{};
                    if (pastePanel.active()) pastePanel.sync(visiblePetRect(pet) && !relayPanel.shown() && !attachmentHint ? &pet : nullptr,
                        relayPanel.bounds(),draggingIncoming || relayPanel.inDrag() || dragOffset.has_value(),managedWindow());
                }
                if (first == activityTimer) {
                    refreshPanel();
                    if ((!trayReady && GetTickCount64() >= trayRetryAt) || trayByPet != usePetVoice()) updateTray();
                    refreshInputHint();
                    if (hintStyle.reason != "input") positionAttachmentHint();
                    refreshExplorerPaste();
                }
                if (first == dragEdgeTimer) refreshEdge();
                if (first == arrivalTimer || (first == petInteractionTimer && current != Appearance::Hidden)) {
                    refreshPanel(false, false);
                }
                if (first == petInteractionTimer && hintStyle.reason == "input") positionAttachmentHint();
                return 0;
            case WM_DISPLAYCHANGE:
            case WM_SETTINGCHANGE:
                if (arrivalStarted && !clientAnimations()) stopArrival();
                refreshPanel();
                return 0;
            case WM_CLOSE: PostQuitMessage(0); return 0;
            default: return DefWindowProcW(owner, message, first, second);
        }
    }

    NOTIFYICONDATAW trayData() const {
        NOTIFYICONDATAW item{};
        item.cbSize = sizeof(item);
        item.hWnd = owner;
        item.uID = 1;
        item.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP;
        item.uCallbackMessage = trayMessage;
        item.hIcon = icon ? icon : LoadIconW(nullptr, IDI_APPLICATION);
        std::wstring title = std::wstring(L"MouseRoam：") + trayLabel(status,trayByPet).data();
        if (const auto transfer = transferLabel(status.transfer); !transfer.empty()) title.append(L" · ").append(transfer);
        title.copy(item.szTip, std::size(item.szTip) - 1);
        return item;
    }

    bool usePetVoice() const {
        if (!status.paused && status.connection != Connection::Disconnected) return false;
        RECT rect{};
        if (!visiblePetRect(rect)) return false;
        POINT pointer{};
        return !GetCursorPos(&pointer) ||
            MonitorFromPoint(pointer,MONITOR_DEFAULTTONULL) == MonitorFromWindow(panel,MONITOR_DEFAULTTONULL);
    }

    void updateTray() {
        trayByPet = usePetVoice();
        auto item = trayData();
        if (trayReady && !Shell_NotifyIconW(NIM_MODIFY, &item)) trayReady = false;
        if (!trayReady) {
            trayReady = Shell_NotifyIconW(NIM_ADD, &item) == TRUE;
            if (!trayReady) trayRetryAt = GetTickCount64()+2000;
            item.uVersion = NOTIFYICON_VERSION_4;
            trayModern = trayReady && Shell_NotifyIconW(NIM_SETVERSION, &item) == TRUE;
        }
    }

    void showMenu() {
        if (native_language::reload() || trayByPet != usePetVoice()) updateTray();
        const auto menu = CreatePopupMenu();
        if (!menu) return;
        AppendMenuW(menu, MF_STRING | MF_GRAYED, 0, trayLabel(status,trayByPet).data());
        AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
        const bool canSetPause = status.connection != Connection::Starting && status.connection != Connection::Stopped;
        AppendMenuW(menu, MF_STRING | (canSetPause ? 0 : MF_GRAYED), PauseInput, status.paused ? mrText(L"恢复键鼠共享") : mrText(L"暂停键鼠共享"));
        AppendMenuW(menu, MF_STRING | (canSetPause ? 0 : MF_GRAYED), RecoverInput, mrText(L"恢复键鼠控制"));
        AppendMenuW(menu, MF_STRING | (status.connection == Connection::Online ? 0 : MF_GRAYED), ReturnInput, mrText(L"回到主控"));
        AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
        AppendMenuW(menu, MF_STRING, OpenStatus, managedWindow() ? mrText(L"打开主窗口") : mrText(L"打开状态页"));
        std::wstring transferTitle = mrText(L"文件传输");
        if (const auto transfer = transferLabel(status.transfer); !transfer.empty()) transferTitle.append(L" · ").append(transfer);
        AppendMenuW(menu, MF_STRING, OpenTransfers, transferTitle.c_str());
        AppendMenuW(menu, MF_STRING, OpenSettings, mrText(L"共享设置…"));
        AppendMenuW(menu, MF_STRING, SelectReceiveDirectory, mrText(L"选择收件目录…"));
        AppendMenuW(menu, MF_STRING, OpenDiagnostics, mrText(L"连接自检"));
        AppendMenuW(menu, MF_STRING, OpenFeeding, mrText(L"发送文件…"));
        if (startingEdge) AppendMenuW(menu, MF_STRING, OpenIncoming, mrText(L"查看跨屏来件"));
        bool clipboardEnabled, textClipboardEnabled, imageClipboardEnabled, hasFile;
        {
            const std::scoped_lock lock(pending.mutex);
            clipboardEnabled = pending.clipboardEnabled;
            textClipboardEnabled = pending.textClipboardEnabled;
            imageClipboardEnabled = pending.imageClipboardEnabled;
            hasFile = pending.clipboardFile.has_value();
        }
        AppendMenuW(menu, MF_STRING | (textClipboardEnabled ? MF_CHECKED : 0), ToggleTextClipboard, mrText(L"同步文本剪贴板"));
        AppendMenuW(menu, MF_STRING | (imageClipboardEnabled ? MF_CHECKED : 0), ToggleImageClipboard, mrText(L"同步截图剪贴板"));
        AppendMenuW(menu, MF_STRING | (clipboardEnabled ? MF_CHECKED : 0), ToggleClipboard, mrText(L"同步文件剪贴板"));
        AppendMenuW(menu, MF_STRING, OpenClipboardHistory, mrText(L"剪贴板历史"));
        const auto ticket = currentAttachment();
        const auto relayTitle=std::wstring(mrText(L"文件接力"))+L"  "+std::to_wstring(relays.tasks.size());
        AppendMenuW(menu, MF_STRING | (relays.tasks.empty()?MF_GRAYED:0), OpenRelay, relayTitle.c_str());
        AppendMenuW(menu, MF_STRING | (ticket && !pastingClipboard ? 0 : MF_GRAYED), PrepareAttachment,
            mrText(L"准备聊天附件"));
        AppendMenuW(menu, MF_STRING | (hasFile && !pastingClipboard ? 0 : MF_GRAYED), PasteClipboard, mrText(L"粘贴对侧文件到…"));
        AppendMenuW(menu, MF_STRING, TogglePet, hidden ? mrText(L"显示桌宠") : mrText(L"隐藏桌宠"));
        AppendMenuW(menu, MF_STRING | (onLeft ? MF_CHECKED : 0), PlaceLeft, mrText(L"左下角"));
        AppendMenuW(menu, MF_STRING | (!onLeft ? MF_CHECKED : 0), PlaceRight, mrText(L"右下角"));
        AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
        AppendMenuW(menu, MF_STRING, Quit, managedWindow() ? mrText(L"退出 MouseRoam") : mrText(L"退出桌宠"));
        POINT here{};
        GetCursorPos(&here);
        NOTIFYICONIDENTIFIER id{};
        id.cbSize = sizeof(id);
        id.hWnd = owner;
        id.uID = 1;
        RECT tray{};
        if (SUCCEEDED(Shell_NotifyIconGetRect(&id, &tray))) here = {tray.right, tray.top};
        trackForeground();
        SetForegroundWindow(owner);
        const UINT selected = TrackPopupMenu(menu,
            TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY | TPM_RIGHTALIGN | TPM_BOTTOMALIGN, here.x, here.y, 0, owner, nullptr);
        DestroyMenu(menu);
        PostMessageW(owner, WM_NULL, 0, 0);
        switch (selected) {
            case PauseInput: sendInputControl(status.paused ? "resume" : "pause"); break;
            case RecoverInput: sendInputControl("recover"); break;
            case ReturnInput: sendInputControl("return"); break;
            case OpenStatus: openStatusPage(); break;
            case OpenTransfers: openStatusPage(L"transfer"); break;
            case OpenClipboardHistory: showClipboardHistory(); break;
            case OpenDiagnostics: openStatusPage(L"diagnostics"); break;
            case OpenSettings: openStatusPage(L"settings"); break;
            case SelectReceiveDirectory: selectReceiveDirectory(); break;
            case OpenFeeding: openFeeding(); break;
            case OpenIncoming: showIncoming(); break;
            case ToggleTextClipboard: toggleMediaClipboard(false, !textClipboardEnabled); break;
            case ToggleImageClipboard: toggleMediaClipboard(true, !imageClipboardEnabled); break;
            case ToggleClipboard: toggleClipboard(!clipboardEnabled); break;
            case PasteClipboard: pasteClipboard(); break;
            case OpenRelay: {
                POINT at{};
                GetCursorPos(&at);
                relayPanel.reopen(at);
                relays.expanded=relays.tasks.size()>1;
                break;
            }
            case PrepareAttachment:
                if (ticket) beginAttachment(*ticket);
                break;
            case TogglePet:
                if (startingEdge) petFrames.visibilityRequest = static_cast<int>(hidden);
                else hidden = !hidden;
                break;
            case PlaceLeft: onLeft = true; customPosition.reset(); break;
            case PlaceRight: onLeft = false; customPosition.reset(); break;
            case Quit:
                if (managedWindow()) sendWindowPage(L"quit");
                else PostQuitMessage(0);
                return;
            default: break;
        }
        refreshPanel();
    }

    static bool managedWindow() {
        wchar_t enabled[2]{};
        return GetEnvironmentVariableW(L"CROSSSCREEN_MAIN_WINDOW", enabled, 2) == 1 && enabled[0] == L'1';
    }

    void sendWindowPage(std::wstring_view section) const {
        const auto main = FindWindowW(L"CrossScreen.MainWindow", nullptr);
        if (!main) return;
        const std::wstring page(section);
        COPYDATASTRUCT request{0, static_cast<DWORD>((page.size() + 1) * sizeof(wchar_t)),
            const_cast<wchar_t*>(page.c_str())};
        DWORD mainProcess{};
        if (GetWindowThreadProcessId(main,&mainProcess)) AllowSetForegroundWindow(mainProcess);
        SendMessageTimeoutW(main, WM_COPYDATA, reinterpret_cast<WPARAM>(owner), reinterpret_cast<LPARAM>(&request),
            SMTO_ABORTIFHUNG, 1000, nullptr);
    }

    void openStatusPage(std::wstring_view section = {}) const {
        if (managedWindow()) { sendWindowPage(section); return; }
        auto url = L"http://127.0.0.1:" + std::to_wstring(port) + L"/";
        if (!section.empty()) {
            url += L'#';
            url += section;
        }
        ShellExecuteW(owner, L"open", url.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
    }

    void trackForeground() {
        const auto front = GetForegroundWindow();
        const auto main = FindWindowW(L"CrossScreen.MainWindow", nullptr);
        wchar_t name[128]{};
        if (!front || !GetClassNameW(front,name,128)) return;
        const std::wstring_view type(name);
        if (type == history_popup::windowClass || type == L"Shell_TrayWnd" || type == L"Shell_SecondaryTrayWnd"
            || type == L"NotifyIconOverflowWindow" || type == L"#32768") return;
        if (front != owner && front != main && front != feeding && front != incomingWindow) {
            if (front != lastExternalForeground) historyTarget = nullptr;
            lastExternalForeground = front;
        }
    }

    void showClipboardHistory() {
        trackForeground();
        cancelHistoryPaste();
        historyTarget = lastExternalForeground;
        historyThread = historyTarget ? GetWindowThreadProcessId(historyTarget,nullptr) : 0;
        GUITHREADINFO info{sizeof(info)};
        historyFocus = historyThread && GetGUIThreadInfo(historyThread,&info) ? info.hwndFocus : nullptr;
        openStatusPage(L"clipboard-history");
    }

    void applyClipboardHistory() {
        std::string selection;
        std::wstring generation;
        {
            const std::scoped_lock lock(pending.mutex);
            selection.swap(pending.historySelection);
            generation.swap(pending.historyGeneration);
        }
        const auto separator = selection.find('\n');
        if (separator == std::string::npos) return;
        const std::string_view payload(selection.data() + separator + 1, selection.size() - separator - 1);
        const auto header = std::string_view(selection).substr(0,separator);
        if (header == "open") { showClipboardHistory(); return; }
        if (payload.empty()) return;
        const auto split = header.find(':');
        const auto kind = header.substr(0,split);
        if (managedWindow()) {
            const auto popup = FindWindowW(history_popup::windowClass,nullptr);
            if (!popup || split==header.npos || GetForegroundWindow()!=popup) return;
            const auto ticket = reinterpret_cast<ULONG_PTR>(GetPropW(popup,history_popup::ticketKey));
            if (!history_popup::matches(header.substr(split+1),static_cast<unsigned>(ticket))) return;
            if (!IsWindow(historyTarget) || !canPasteFile(status, false)) {
                historyFailed();
                PostMessageW(popup,WM_CLOSE,0,0);
                return;
            }
            DWORD_PTR result{};
            if (!SendMessageTimeoutW(popup,history_popup::restoreMessage,ticket,
                    reinterpret_cast<LPARAM>(historyTarget),SMTO_ABORTIFHUNG,600,&result)) return;
        } else {
            if (!historyTarget) historyTarget = lastExternalForeground;
            if (!IsWindow(historyTarget)) return;
            historyThread = GetWindowThreadProcessId(historyTarget,nullptr);
            SetForegroundWindow(historyTarget);
        }
        historyKind.assign(kind);
        historyPayload.assign(payload);
        historyGeneration = std::move(generation);
        historyDeadline=GetTickCount64()+850;
        if (!SetTimer(owner,historyTimer,16,nullptr)) cancelHistoryPaste();
    }

    void historyFailed() {
        auto note=trayData();
        note.uFlags=NIF_INFO;
        note.dwInfoFlags=NIIF_INFO | NIIF_NOSOUND;
        lstrcpynW(note.szInfoTitle,mrText(L"MouseRoam · 未能粘贴"),std::size(note.szInfoTitle));
        lstrcpynW(note.szInfo,mrText(L"请点回原输入框或文件夹，再打开剪贴板历史。"),std::size(note.szInfo));
        Shell_NotifyIconW(NIM_MODIFY,&note);
    }

    void cancelHistoryPaste() {
        KillTimer(owner,historyTimer);
        historyPayload.clear();
        historyKind.clear();
        historyGeneration.clear();
        historyDeadline=0;
    }

    bool historyFocused() const {
        if (!historyThread || GetForegroundWindow()!=historyTarget ||
            GetWindowThreadProcessId(historyTarget,nullptr)!=historyThread) return false;
        GUITHREADINFO info{sizeof(info)};
        return GetGUIThreadInfo(historyThread,&info) && info.hwndActive==historyTarget &&
            (!historyFocus || info.hwndFocus==historyFocus);
    }

    void finishHistoryPaste() {
        if (!historyDeadline) return;
        if (!historyTarget || !canPasteFile(status,false) || GetTickCount64()>=historyDeadline) {
            historyFailed();
            cancelHistoryPaste(); return;
        }
        // Foreground activation and restoration of a child edit control are asynchronous.
        if (!historyFocused()) return;
        for (const auto key : {VK_CONTROL,VK_MENU,VK_SHIFT,VK_LWIN,VK_RWIN,static_cast<int>('V')})
            if (GetAsyncKeyState(key)<0) return;
        if (!clipboardCurrent(port, historyGeneration) || !historyFocused()) { cancelHistoryPaste(); return; }
        const auto& payload = historyPayload;
        const auto& kind = historyKind;
        if (kind == "remote-file") {
            if (pastingClipboard) return;
            KillTimer(owner,historyTimer);
            const auto focus = explorer_paste::currentFocus();
            if (focus) {
                const auto folder = explorer_paste::resolve(*focus);
                if (folder && historyFocused()) receiveClipboard(std::string(payload), folder->directory, historyGeneration);
                else if (const auto ticket = currentAttachment(); ticket && ticket->id == payload &&
                        ticket->space == historyGeneration && historyFocused()) beginAttachment(*ticket);
                else historyFailed();
            }
            cancelHistoryPaste();
            return;
        }
        bool ready = false;
        const auto sequence = GetClipboardSequenceNumber();
        if (kind == "text") ready = writeClipboardText(owner, sequence, payload).has_value();
        else if (kind == "image") ready = writeClipboardImage(owner, sequence, payload).has_value();
        else if (kind == "local-file") ready = writeHistoryFiles(owner, payload, sequence);
        if (!ready) return; // The clipboard may briefly be held by another reader.
        cancelHistoryPaste();
        if (!historyFocused()) return;
        if (!pasteHistorySelection()) historyFailed();
    }

    void sendInputControl(std::string_view action) const {
        const auto body = "{\"action\":\"" + std::string(action) + "\"}";
        if (localCommand(port, L"/input-control", body) != 202) {
            MessageBoxW(owner, mrText(L"键鼠命令未提交，请检查后台。"), L"MouseRoam", MB_OK | MB_ICONWARNING);
        }
    }

    std::wstring clipboardGeneration() {
        const std::scoped_lock lock(pending.mutex);
        return pending.clipboardGeneration;
    }

    void toggleClipboard(bool enabled) {
        const auto generation = clipboardGeneration();
        const auto baseline = enabled ? GetClipboardSequenceNumber() : 0;
        if (localCommand(port, L"/file-clipboard-setting", enabled ? "{\"enabled\":true}" : "{\"enabled\":false}",
                         1000, NativeBody::JSON, generation) == 202) {
            const std::scoped_lock lock(pending.mutex);
            if (pending.clipboardGeneration != generation) return;
            pending.clipboardEnabled = enabled;
            if (baseline) pending.clipboardStart = baseline;
            if (!enabled) {
                pending.clipboardFile.reset();
                pending.nativePasteSequence.reset();
            }
        } else {
            MessageBoxW(owner, mrText(L"无法更新文件剪贴板设置。"), mrText(L"跨屏文件剪贴板"), MB_OK | MB_ICONWARNING);
        }
    }

    void toggleMediaClipboard(bool image, bool enabled) {
        const auto generation = clipboardGeneration();
        const auto baseline = enabled ? GetClipboardSequenceNumber() : 0;
        {
            const std::scoped_lock lock(pending.mutex);
            pending.changingTextClipboard = true;
            ++pending.textClipboardRevision;
        }
        const auto route = image ? L"/native-image-clipboard-setting" : L"/native-text-clipboard-setting";
        const bool saved = localCommand(port, route, enabled ? "1" : "0", 1000, NativeBody::Text, generation) == 202;
        {
            const std::scoped_lock lock(pending.mutex);
            pending.changingTextClipboard = false;
            ++pending.textClipboardRevision;
            if (saved && pending.clipboardGeneration == generation) {
                if (image) pending.imageClipboardEnabled = enabled;
                else pending.textClipboardEnabled = enabled;
                if (baseline) pending.clipboardStart = baseline;
            }
        }
        if (!saved) {
            MessageBoxW(owner, mrText(L"无法更新剪贴板设置。"), L"MouseRoam", MB_OK | MB_ICONWARNING);
        }
    }

    void pasteClipboard() {
        if (pastingClipboard) return;
        std::optional<IncomingFile> selection;
        std::wstring generation;
        {
            const std::scoped_lock lock(pending.mutex);
            selection = pending.clipboardFile;
            generation = pending.clipboardGeneration;
        }
        if (!selection) return;
        const auto title = mrText(L"选择保存位置：{0}", selection->name);
        auto directory = chooseDirectory(title.c_str(), mrText(L"粘贴"));
        if (!directory.empty()) receiveClipboard(selection->id, std::move(directory), generation);
    }

    std::wstring chooseDirectory(const wchar_t* title, const wchar_t* confirm) {
        IFileOpenDialog* picker = nullptr;
        if (FAILED(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&picker)))) return {};
        const auto release = [](auto* object) { object->Release(); };
        const std::unique_ptr<IFileOpenDialog, decltype(release)> dialog(picker, release);
        if (FAILED(picker->SetOptions(FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST))) return {};
        picker->SetTitle(title);
        picker->SetOkButtonLabel(confirm);
        if (FAILED(picker->Show(owner))) return {};
        IShellItem* chosen = nullptr;
        if (FAILED(picker->GetResult(&chosen))) return {};
        const std::unique_ptr<IShellItem, decltype(release)> item(chosen, release);
        PWSTR path = nullptr;
        if (FAILED(chosen->GetDisplayName(SIGDN_FILESYSPATH, &path))) return {};
        const std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> chosenPath(path, CoTaskMemFree);
        return path;
    }

    void selectReceiveDirectory() {
        const auto value = pathValue(chooseDirectory(mrText(L"选择默认收件目录"), mrText(L"设为收件目录")));
        if (value.empty()) return;
        std::thread([owner = owner, port = port, value] {
            const auto code = localCommand(port, L"/settings", "{\"key\":\"receiveDirectory\",\"value\":" + value + "}", 12000);
            PostMessageW(owner, settingsResultMessage, code, 0);
        }).detach();
    }

    void receiveClipboard(std::string id, std::wstring directory, std::wstring generation) {
        pastingClipboard = true;
        pasteSpace=generation;
        std::thread([owner = owner, port = port, id = std::move(id), directory = std::move(directory), generation = std::move(generation)] {
            const auto code = dropCommand(port, L"/paste-file-clipboard", id, directory, "directory", std::nullopt, generation);
            PostMessageW(owner, clipboardResultMessage, code, 0);
        }).detach();
    }

    std::optional<attachment::Selection> currentAttachment(bool needsFocus = true) {
        if (status.connection != Connection::Online || (needsFocus && !canPasteFile(status,false)) ||
            status.paused || status.peerPaused) return {};
        const std::scoped_lock lock(pending.mutex);
        if (!pending.clipboardEnabled || !pending.clipboardFile ||
            !pending.nativePasteSequence || *pending.nativePasteSequence != GetClipboardSequenceNumber() ||
            (managedWindow() && pending.clipboardGeneration.empty())) return {};
        return attachment::Selection{pending.clipboardFile->id,pending.clipboardGeneration,*pending.nativePasteSequence};
    }

    void recordPaste(const std::string& reason, const std::wstring& generation, const std::string& hint = {}) {
        const std::scoped_lock lock(pending.mutex);
        if (generation!=pending.clipboardGeneration) return;
        pasteReceipt.begin(reason,generation,hint,GetTickCount64());
        pending.pasteCheck.emplace(pasteReceipt.json(),generation);
    }

    void reportPasteFailure(const std::string& reason,DWORD sequence,const std::wstring& space) {
        if (!relayAvailable() || !sequence || sequence!=GetClipboardSequenceNumber() ||
            (managedWindow() && space.empty()) || space!=clipboardGeneration() || !ordinaryInputDesktop()) return;
        recordPaste(reason,space);
        showBubble(sequence,reason);
    }

    void movedPasteHint(const std::string& reason, std::string_view anchor) {
        const std::scoped_lock lock(pending.mutex);
        if (pasteReceipt.relocate(reason,pending.clipboardGeneration,anchor))
            pending.pasteCheck.emplace(pasteReceipt.json(),pending.clipboardGeneration);
    }

    void clearAttachmentHint() {
        if (attachmentHint) DestroyWindow(attachmentHint);
        attachmentHint = nullptr;
        if (hintStyle.font) DeleteObject(hintStyle.font);
        hintStyle = {};
    }

    void recordInputHint(HintResult result) {
        if (!status.inputAt) return; // v6 has no notice identity.
        const std::scoped_lock lock(pending.mutex);
        pending.inputHint = HintReceipt{status.inputAt,result};
    }

    bool visiblePetRect(RECT& rect) const {
        return !hidden && !visualRingOnly && current != Appearance::Hidden && currentOpacity != 0 &&
            IsWindowVisible(panel) && !IsIconic(panel) && GetWindowRect(panel,&rect) &&
            rect.left < rect.right && rect.top < rect.bottom;
    }

    bool hintAnchor(POINT& point, bool input) const {
        if (input && !ordinaryInputDesktop()) return false;
        if (GetCursorPos(&point)) return true;
        RECT rect{};
        if (!input || !visiblePetRect(rect)) return false;
        point = {(rect.left+rect.right)/2,(rect.top+rect.bottom)/2};
        return MonitorFromPoint(point,MONITOR_DEFAULTTONULL) != nullptr;
    }

    bool hintCovered(const RECT& frame) const {
        if (!(GetWindowLongPtrW(attachmentHint,GWL_EXSTYLE) & WS_EX_TOPMOST)) return true;
        const auto foreground = GetForegroundWindow();
        RECT front{}, overlap{};
        if (!foreground || foreground == attachmentHint || !IsWindowVisible(foreground) || IsIconic(foreground) ||
            !GetWindowRect(foreground,&front) || !IntersectRect(&overlap,&front,&frame)) return false;
        auto window = attachmentHint;
        for (unsigned i = 0; i < 32; ++i) {
            const auto above = GetWindow(window,GW_HWNDPREV);
            if (!above || above == window || above == attachmentHint) break;
            if (above == foreground) return true;
            window = above;
        }
        return false;
    }

    void refreshInputHint() {
        const bool showing = hintStyle.reason == "input";
        if (!showing && status.input == InputNotice::None) return;
        const bool busy = (attachmentHint && !showing) || pastingClipboard || draggingIncoming || submitting;
        if (busy || status.transfer == TransferNotice::Pending) recordInputHint(HintResult::Busy);
        switch (inputHintAction(status,GetTickCount64(),pending.inputUntil.load(),showing,busy)) {
            case HintAction::Clear: clearAttachmentHint(); break;
            case HintAction::Show:
                if (showBubble(0,"input") == "missed") recordInputHint(HintResult::Missed);
                break;
            case HintAction::Keep:
            case HintAction::Idle: break;
        }
    }

    bool updateHintText(bool byPet, LONG maxWidth) {
        return measureHint(attachmentHint,hintStyle,hintLabel(hintStyle.reason,status,byPet),maxWidth);
    }

    void positionAttachmentHint() {
        if (!attachmentHint) return;
        const bool input = hintStyle.reason == "input";
        if (!ordinaryInputDesktop() || GetTickCount64() >= (input ? pending.inputUntil.load() : hintDeadline) || (!input && GetClipboardSequenceNumber() != hintSequence) ||
            status.connection != Connection::Online) { clearAttachmentHint(); return; }
        const auto missed = [&] {
            if (input) recordInputHint(HintResult::Missed);
            clearAttachmentHint();
        };
        // Refresh the native window on a monitor change for the new DPI.
        // Keep the original deadline and pin a pointer bubble within that screen.
        const auto monitor = MonitorFromPoint(hintPointer,MONITOR_DEFAULTTONULL);
        POINT pointer = hintPointer;
        const bool visible = IsWindowVisible(attachmentHint);
        const bool moved = visible && hintAnchor(pointer,input);
        if (input && visible && !moved) return missed();
        if (moved && MonitorFromPoint(pointer,MONITOR_DEFAULTTONULL) != monitor) {
            const auto deadline = hintDeadline;
            const auto reason = hintStyle.reason;
            const auto anchor = showBubble(hintSequence,reason);
            hintDeadline = deadline;
            if (input && anchor == "missed") recordInputHint(HintResult::Missed);
            if (!input) movedPasteHint(reason,anchor);
            return;
        }
        MONITORINFO info{sizeof(MONITORINFO)};
        if (!monitor || !GetMonitorInfoW(monitor,&info)) return missed();
        // A transfer ring, a late pet frame or a display change can move the
        // bubble. Relabel in place so neither the expiry nor the receipt resets.
        RECT petRect{};
        const bool byPet = visiblePetRect(petRect) && MonitorFromWindow(panel,MONITOR_DEFAULTTONULL) == monitor;
        InflateRect(&info.rcWork,-hintStyle.px(5),-hintStyle.px(5));
        const bool relabel = !visible || byPet != hintByPet || hintStyle.language != native_language::language().load();
        if (relabel && !updateHintText(byPet,info.rcWork.right-info.rcWork.left)) return missed();
        if ((input || hintByPet) && !byPet) hintPointer = pointer;
        hintByPet = byPet;
        const auto pos = hintGeometry(info.rcWork,hintPointer,hintByPet ? &petRect : nullptr,hintStyle.size,hintStyle.dpi);
        const bool reshape = relabel || pos.tip != hintStyle.tip || pos.above != hintStyle.above;
        if (reshape && !shapeHint(attachmentHint,hintStyle,pos)) return missed();
        RECT frame{};
        if (!GetWindowRect(attachmentHint,&frame)) return missed();
        if (reshape || !visible || pos.x != frame.left || pos.y != frame.top) {
            if (!SetWindowPos(attachmentHint,HWND_TOPMOST,pos.x,pos.y,hintStyle.size.cx,hintStyle.size.cy,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW | (input && visible ? SWP_NOZORDER : 0))) return missed();
            if (reshape) InvalidateRect(attachmentHint,nullptr,FALSE);
        }
        if (!input) {
            if (visible && relabel && IsWindowVisible(attachmentHint) && !IsIconic(attachmentHint))
                movedPasteHint(hintStyle.reason,hintByPet ? "pet" : "pointer");
            return;
        }
        if (!IsWindowVisible(attachmentHint) || IsIconic(attachmentHint) || !GetWindowRect(attachmentHint,&frame) ||
            frame.left != pos.x || frame.top != pos.y || frame.right-frame.left != hintStyle.size.cx ||
            frame.bottom-frame.top != hintStyle.size.cy) return missed();
        bool covered = hintCovered(frame);
        if (covered && hintStyle.repairs < 2) {
            ++hintStyle.repairs;
            if (SetWindowPos(attachmentHint,HWND_TOPMOST,pos.x,pos.y,hintStyle.size.cx,hintStyle.size.cy,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW)) covered = hintCovered(frame);
        }
        if (!visible || reshape || !hintStyle.painted) {
            hintStyle.painted = false;
            RedrawWindow(attachmentHint,nullptr,nullptr,RDW_INVALIDATE | RDW_UPDATENOW | RDW_NOCHILDREN);
        }
        recordInputHint(!hintStyle.painted ? HintResult::Missed : covered ? HintResult::Covered :
            hintByPet ? HintResult::Pet : HintResult::Pointer);
    }

    std::string showBubble(DWORD published, const std::string& reason) {
        clearAttachmentHint();
        if (reason != "input" && (!published || published != GetClipboardSequenceNumber() ||
            (reason == "ready" && GetClipboardOwner() != owner))) return "missed";
        if (!hintAnchor(hintPointer,reason == "input")) return "missed";
        // Language changes in the main window need not open the tray menu.
        // Read preferences when creating a hint, never on a positioning tick.
        if (native_language::reload()) updateTray();
        attachmentHint = CreateWindowExW(WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            attachmentHintClass,L"",WS_POPUP,hintPointer.x,hintPointer.y,1,1,nullptr,nullptr,instance,nullptr);
        if (!attachmentHint) return "missed";
        SetWindowLongPtrW(attachmentHint,GWLP_USERDATA,reinterpret_cast<LONG_PTR>(&hintStyle));
        hintStyle.dpi = GetDpiForWindow(attachmentHint);
        hintStyle.font = CreateFontW(-hintStyle.px(14),0,0,0,FW_SEMIBOLD,FALSE,FALSE,FALSE,
            DEFAULT_CHARSET,OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,ANTIALIASED_QUALITY,DEFAULT_PITCH,L"Segoe UI");
        if (!hintStyle.font || !SetLayeredWindowAttributes(attachmentHint,0,250,LWA_ALPHA)) {
            clearAttachmentHint(); return "missed";
        }
        hintDeadline = GetTickCount64()+(reason == "preparing" ? 310000 : 5000);
        hintSequence = published;
        hintStyle.reason = reason;
        hintByPet = false;
        positionAttachmentHint();
        return attachmentHint && IsWindowVisible(attachmentHint) ? (hintByPet ? "pet" : "pointer") : "missed";
    }

    bool relayAvailable() const {
        return status.connection==Connection::Online && !status.paused && !status.peerPaused;
    }

    void recordDrag(const char* reason, const std::wstring& space) {
        if (managedWindow() && space.empty()) return;
        const std::scoped_lock lock(pending.mutex);
        pending.dragCheck.emplace(std::string("{\"reason\":\"")+reason+"\"}",space);
    }

    void releaseRelay(const std::string& id, const std::wstring& space) {
        try {
            explorer_paste::background([port=port,id,space] {
                dropCommand(port,L"/cancel-relay",id,{},"path",std::nullopt,space);
            });
        } catch (...) { /* The source and server also enforce expiry. */ }
    }

    void removeRelay(std::string id, bool expired=false) {
        const auto task=relays.find(id);
        if (task==relays.tasks.end()) return;
        if (expired && task->published && task->published==publishedSequence) revokePublished=true;
        if (auto job=transfers.find(id); job!=transfers.end()) job->second.cancelled->store(true);
        releaseRelay(id,task->selection.space);
        transfers.erase(id);
        relays.erase(id);
        pending.hasRelay=!relays.tasks.empty();
    }

    void startRelay(file_relay::Batch& task) {
        using file_relay::Phase;
        task.phase=Phase::Preparing;
        task.progress=-1;
        task.seen=GetTickCount64();
        task.paths.clear();
        task.receipt.reset();
        relays.reopen();
        pending.hasRelay=true;
        try {
            auto cancelled=std::make_shared<std::atomic<bool>>(false);
            transfers.emplace(task.id(),Transfer{explorer_paste::background([port=port,task,cancelled]{
                return prepareAttachment(port,task,*cancelled);
            }),std::nullopt,cancelled});
            if (!task.drag) recordPaste("preparing",task.selection.space);
        } catch (...) {
            task.phase=Phase::Failed;
            if (!task.drag) recordPaste("failed",task.selection.space);
        }
    }

    bool addRelay(file_relay::Batch task, POINT at) {
        using file_relay::Admission;
        const auto admission=relays.add(std::move(task));
        relayPanel.reopen(at);
        if (admission==Admission::Full) {
            relays.expanded=true;
            relayPanel.notify(mrText(L"已保留 10 批，请先取走或移除一批"));
        }
        return admission==Admission::Added;
    }

    void beginAttachment(const attachment::Selection& ticket) {
        if (pastingClipboard || !relayAvailable()) return;
        const auto current=currentAttachment();
        if (!current || !attachment::allowed(ticket,*current,true)) return;
        file_relay::Batch task;
        task.selection=ticket;
        {
            const std::scoped_lock lock(pending.mutex);
            if (!pending.clipboardFile || !pending.clipboardEnabled || pending.clipboardFile->id!=ticket.id ||
                pending.clipboardGeneration!=ticket.space || pending.nativePasteSequence!=ticket.sequence) return;
            task.count=pending.clipboardFile->count;
            task.name=pending.clipboardFile->name;
            task.folder=pending.clipboardFile->folder;
            task.bytes=pending.clipboardFile->size;
        }
        if (attachment::attachmentLimit(task.bytes,task.count)) {
            reportPasteFailure("attachment-limit",ticket.sequence,ticket.space);
            return;
        }
        POINT pt{};
        const auto focus=GetForegroundWindow();
        RECT frame{};
        if (focus && GetWindowRect(focus,&frame))
            pt={(frame.left+frame.right)/2,(frame.top+frame.bottom)/2};
        else GetCursorPos(&pt);
        if (addRelay(std::move(task),pt)) startRelay(relays.tasks.back());
    }

    bool prepareDragRelay(const IncomingFile& descriptor, POINT pt, const std::wstring& space) {
        if (!relayAvailable() || (managedWindow() && space.empty()) || space!=clipboardGeneration()) return false;
        if (attachment::attachmentLimit(descriptor.size,descriptor.count)) {
            reportPasteFailure("attachment-limit",GetClipboardSequenceNumber(),space);
            return false;
        }
        file_relay::Batch task;
        task.selection={descriptor.id,space,GetClipboardSequenceNumber()};
        task.name=descriptor.name;
        task.folder=descriptor.folder;
        task.count=descriptor.count;
        task.bytes=descriptor.size;
        task.drag=true;
        // Dragging never claims an existing user clipboard. Only a vacant
        // clipboard or our previous drag publication is replaceable.
        if (CountClipboardFormats()!=0 && !(publishedFromDrag && publishedSequence &&
            task.selection.sequence==publishedSequence && GetClipboardOwner()==owner)) task.selection.sequence=0;
        if (!addRelay(std::move(task),pt)) return false;
        if (relays.tasks.size()>1) relays.expanded=true;
        newestDrag=descriptor.id;
        startRelay(relays.tasks.back());
        return true;
    }

    bool canUseRelay(const file_relay::Batch& task) {
        if (!relayAvailable()) return false;
        const std::scoped_lock lock(pending.mutex);
        return pending.clipboardGeneration==task.selection.space && (task.drag || pending.clipboardEnabled);
    }

    void dragRelay(const file_relay::Ids& ids) {
        if (ids.empty() || draggingIncoming || !ordinaryInputDesktop()) return;
        bool folder=false;
        for (const auto& id:ids) {
            const auto task=relays.find(id);
            if (task==relays.tasks.end() || !task->ready() || !canUseRelay(*task)) return;
            folder|=task->folder;
        }
        auto paths=relays.collect(ids);
        if (paths.empty()) return;
        const auto space=relays.find(ids.front())->selection.space;
        const auto file=new IncomingDataObject(std::move(paths));
        const auto source=new IncomingDropSource(file->currentPhase(),[this,ids] {
            if (!ordinaryInputDesktop()) return true;
            for (const auto& id:ids) {
                const auto task=relays.find(id);
                if (task==relays.tasks.end() || !task->ready() || !canUseRelay(*task)) return true;
            }
            return false;
        });
        DWORD effect=DROPEFFECT_NONE;
        const auto result=DoDragDrop(file,source,DROPEFFECT_COPY,&effect);
        const bool released=file->currentPhase()==DropPhase::Released;
        const bool accepted=released && result==DRAGDROP_S_DROP && file->accepted(effect);
        recordDrag(accepted?"accepted":released?"rejected":"cancelled",space);
        source->Release();
        file->Release();
        if (accepted) {
            for (const auto& id:ids) removeRelay(id);
        } else if (released && !relays.tasks.empty()) relayPanel.notify(folder ?
            mrText(L"若不支持文件夹，请拖到桌面或文件夹") : mrText(L"未接收，可换个位置重试"));
    }

    void handleRelay(file_relay::Intent action) {
        using namespace file_relay;
        if (action.kind==Action::Drag) return dragRelay(action.ids);
        if (action.ids.size()!=1) return;
        const auto& id=action.ids.front();
        const auto task=relays.find(id);
        if (task==relays.tasks.end()) return;
        if (action.kind==Action::Changed) {
            if (task->published && task->published==publishedSequence) revokePublished=true;
            task->phase=Phase::Failed;
            task->receipt.reset();
            task->paths.clear();
            task->published=0;
            return;
        }
        if (action.kind==Action::Remove) return removeRelay(id);
        if (!canUseRelay(*task) || !ordinaryInputDesktop()) return;
        if (action.kind==Action::Retry && task->phase==Phase::Failed) startRelay(*task);
    }

    void finishRelay(file_relay::Batch& task, ULONGLONG now) {
        const auto item=transfers.find(task.id());
        if (item==transfers.end()) return;
        auto& transfer=item->second;
        if (!transfer.result) {
            if (transfer.work.wait_for(std::chrono::milliseconds(0))!=std::future_status::ready) return;
            try { transfer.result=transfer.work.get(); } catch (...) { transfer.result.emplace(); }
        }
        auto& result=*transfer.result;
        if (result.overLimit) {
            task.phase=file_relay::Phase::Expired;
            transfers.erase(item);
            reportPasteFailure("attachment-limit",task.drag?GetClipboardSequenceNumber():task.selection.sequence,task.selection.space);
            return;
        }
        DWORD published=0;
        if (!result.paths.empty() && result.publish && now-result.checked<1500 &&
            (task.drag ? task.id()==newestDrag : currentAttachment(false)==task.selection)) {
            // Never republish an earlier task after a new copy, even when
            // HTTP responses arrive out of order. Retry only OpenClipboard.
            const std::scoped_lock lock(pending.mutex);
            const auto selected=pending.clipboardFile ? pending.clipboardFile->id : std::string{};
            if (task.eligibleForPaste(GetClipboardSequenceNumber(),pending.clipboardGeneration,selected,newestDrag,
                    pending.clipboardBlocked || (!task.drag && !pending.clipboardEnabled))) {
                if (!writeHistoryFiles(owner,result.files,task.selection.sequence,&published) &&
                    now-result.checked<640) return;
                if (published && GetClipboardSequenceNumber()==published && GetClipboardOwner()==owner) {
                    task.published=published;
                    pending.relaySequence=published;
                    pending.nativePasteSequence.reset();
                    publishedSequence=published;
                    publishedSpace=task.selection.space;
                    publishedFromDrag=task.drag;
                    revokePublished=false;
                }
            }
        }
        task.paths=std::move(result.paths);
        task.receipt=std::move(result.receipt);
        task.phase=task.paths.empty()?file_relay::Phase::Failed:file_relay::Phase::Ready;
        task.seen=now;
        transfers.erase(item);
        relays.remaining=file_relay::lifetime;
        if (task.published && explorerShortcut) {
            explorerShortcut->setCandidate(std::nullopt);
            explorerShortcut->set(nullptr);
        }
        if (!task.drag) {
            const auto anchor=relayPanel.shown()?(relayPanel.atPet()?"pet":"pointer"):"missed";
            if (task.published) recordPaste("ready",task.selection.space,anchor);
            else if (!task.ready()) recordPaste("failed",task.selection.space,anchor);
            else recordPaste("changed",task.selection.space);
        }
    }

    void refreshPublication() {
        if (!publishedSequence) return;
        if (GetClipboardSequenceNumber()!=publishedSequence || GetClipboardOwner()!=owner) {
            publishedSequence=0;
            return;
        }
        {
            const std::scoped_lock lock(pending.mutex);
            if (!relayAvailable() || publishedSpace!=pending.clipboardGeneration ||
                (!publishedFromDrag && !pending.clipboardEnabled)) revokePublished=true;
        }
        if (revokePublished && OpenClipboard(owner)) {
            if (GetClipboardSequenceNumber()==publishedSequence && GetClipboardOwner()==owner &&
                IsClipboardFormatAvailable(excludedClipboardFormat()) && EmptyClipboard()) publishedSequence=0;
            CloseClipboard();
        }
    }

    void refreshRelays() {
        using namespace file_relay;
        refreshPublication();
        if (relays.tasks.empty() && !relayPanel.shown()) return;
        const auto now=GetTickCount64();
        {
            const std::scoped_lock lock(pending.mutex);
            if (pending.sampled>lastSample && pending.relaySpace==pending.clipboardGeneration) {
                lastSample=pending.sampled;
                for (auto& task:relays.tasks) {
                    if (task.selection.space!=pending.relaySpace) continue;
                    const auto state=std::find_if(pending.states.begin(),pending.states.end(),
                        [&](const auto& state){return state.id==task.id();});
                    if (state!=pending.states.end()) task.observe(*state,lastSample);
                    else if (task.ready() && lastSample>task.seen+3000) task.phase=Phase::Expired;
                }
            }
        }
        Ids expired;
        for (auto& task:relays.tasks) {
            if (!canUseRelay(task) || task.phase==Phase::Expired) {
                expired.push_back(task.id());
                continue;
            }
            if (task.busy()) finishRelay(task,now);
        }
        for (const auto& id:expired) removeRelay(id,true);
        if (!expired.empty()) refreshPublication();
        RECT pet{};
        relayPanel.sync(visiblePetRect(pet)?&pet:nullptr,draggingIncoming ||
            (attachmentHint && hintStyle.reason=="input") || !ordinaryInputDesktop());
    }

    std::optional<std::pair<std::string, DWORD>> shortcutSelection() {
        if (!canPasteFile(status, pastingClipboard) || status.paused || status.peerPaused) return {};
        const std::scoped_lock lock(pending.mutex);
        if (!pending.clipboardEnabled || !pending.clipboardFile || !pending.nativePasteSequence ||
            *pending.nativePasteSequence != GetClipboardSequenceNumber()) return {};
        return std::pair{pending.clipboardFile->id, *pending.nativePasteSequence};
    }

    bool confirmFolderRepeat() {
        if (!explorerShortcut || !pastingClipboard || !ordinaryInputDesktop()) return false;
        const auto task=explorerShortcut->currentFolderTask();
        if (!task || task->generation!=pasteSpace || explorer_paste::currentFocus()!=task->target.focus) return false;
        const auto target=explorer_paste::resolve(task->target.focus);
        if (explorer_paste::currentFocus()!=task->target.focus || explorerShortcut->currentFolderTask()!=task) return false;
        const auto sequence=GetClipboardSequenceNumber();
        const std::unique_lock lock(pending.mutex,std::try_to_lock);
        if (!lock || !pending.clipboardFile || !pending.nativePasteSequence || !pending.clipboardEnabled ||
            pending.clipboardBlocked) return false;
        return attachment::sameFolderPaste(task->ticket(),task->target,
            target,attachment::Selection{pending.clipboardFile->id,pending.clipboardGeneration,*pending.nativePasteSequence},
            sequence,pending.clipboardSample,GetTickCount64(),pastingClipboard && canPasteFile(status,false) && relayAvailable());
    }

    void refreshExplorerPaste() {
        auto ticket = currentAttachment();
        if (pastingClipboard) {
            if (explorerShortcut) {
                const auto task=explorerShortcut->currentFolderTask();
                if (task && ticket!=task->ticket())
                    explorerShortcut->setFolderTask(nullptr);
            }
            ticket.reset();
        }
        if (!ticket && canPasteFile(status,false) && relayAvailable()) {
            const std::scoped_lock lock(pending.mutex);
            if (pending.clipboardEnabled && !pending.clipboardBlocked && (!managedWindow() || !pending.clipboardGeneration.empty()))
                ticket=pending.failedCopy.current(GetClipboardSequenceNumber(),GetTickCount64());
        }
        if (ticket && !explorerShortcut)
            explorerShortcut=std::make_unique<explorer_paste::Shortcut>(owner,explorerPasteMessage);
        if (explorerShortcut) explorerShortcut->setCandidate(ticket);
        const auto focus = ticket ? explorer_paste::currentFocus(true) : std::nullopt;
        const auto target = focus && focus->control ? explorer_paste::resolve(*focus) : std::nullopt;
        if (!ticket || !target || GetClipboardSequenceNumber() != ticket->sequence) {
            if (explorerShortcut) explorerShortcut->set(nullptr);
            return;
        }
        explorerShortcut->set(std::make_shared<explorer_paste::ArmedPaste>(explorer_paste::ArmedPaste{
            *target, ticket->sequence, ticket->id, GetTickCount64(), ticket->space}));
    }

    void dispatchPaste() {
        if (!explorerShortcut) return;
        const auto request = explorerShortcut->take();
        if (!request) return;
        if (request->route==attachment::Route::Warning) {
            std::string reason;
            {
                const std::scoped_lock lock(pending.mutex);
                const auto ticket=pending.failedCopy.current(GetClipboardSequenceNumber(),GetTickCount64());
                if (!ticket || ticket->id!=request->selection || ticket->space!=request->generation ||
                    ticket->sequence!=request->clipboardSequence || !pending.clipboardEnabled) return;
                reason=pending.failedCopy.reason;
                pending.failedCopy.ticket.reset();
            }
            refreshExplorerPaste();
            reportPasteFailure(reason,request->clipboardSequence,request->generation);
            return;
        }
        if (request->route==attachment::Route::Prepare) {
            if (!pastingClipboard)
                beginAttachment({request->selection,request->generation,request->clipboardSequence});
            return;
        }
        const auto generation = clipboardGeneration();
        const auto selection = shortcutSelection();
        const auto focus = explorer_paste::currentFocus();
        const bool canPaste = selection && generation == request->generation &&
            selection->first == request->selection && selection->second == request->clipboardSequence
            && GetClipboardSequenceNumber() == request->clipboardSequence && focus == request->target.focus;
        const auto target = canPaste ? explorer_paste::resolve(*focus) : std::nullopt;
        if (!target || *target != request->target || explorer_paste::currentFocus() != request->target.focus
            || GetClipboardSequenceNumber() != request->clipboardSequence || shortcutSelection() != selection) {
            MessageBoxW(owner, mrText(L"接收目录或剪贴板刚刚发生变化。请重新粘贴。"), mrText(L"跨屏文件剪贴板"), MB_OK | MB_ICONINFORMATION);
            return;
        }
        explorerShortcut->setFolderTask(request);
        receiveClipboard(request->selection, target->directory, generation);
    }

    void showIncoming() {
        if (!incomingWindow) incomingWindow = CreateWindowExW(WS_EX_TOOLWINDOW, L"CrossScreenIncoming", mrText(L"跨屏来件"),
            WS_CAPTION | WS_SYSMENU, CW_USEDEFAULT, CW_USEDEFAULT, 385, 130, owner, nullptr, instance, this);
        if (incomingWindow) ShowWindow(incomingWindow, SW_SHOWNORMAL);
    }

    std::optional<Edge> currentDragEdge() const {
        if (!startingEdge) return {};
        switch (status.edge) {
            case LayoutEdge::Legacy: return startingEdge;
            case LayoutEdge::Blocked: return {};
            case LayoutEdge::Left: return Edge::Left;
            case LayoutEdge::Right: return Edge::Right;
            case LayoutEdge::Up: return Edge::Up;
            case LayoutEdge::Down: return Edge::Down;
        }
        return {};
    }

    static std::optional<screen_edge::Bounds> dragWorkArea(HMONITOR display) {
        MONITORINFO monitor{};
        monitor.cbSize = sizeof(monitor);
        if (!GetMonitorInfoW(display, &monitor)) return {};
        const auto& work = monitor.rcWork;
        return screen_edge::Bounds{work.left, work.top, work.right, work.bottom};
    }

    bool isHandoffWindow(HWND window) const {
        return std::find(handoffWindows.begin(), handoffWindows.end(), window) != handoffWindows.end();
    }

    void hideHandoff() {
        for (auto window : handoffWindows) ShowWindow(window, SW_HIDE);
    }

    void prepareHandoff() {
        const auto edge = currentDragEdge();
        if (!edge || !incoming || !incoming->handoff || status.connection != Connection::Online || status.paused || status.peerPaused) {
            hideHandoff();
            armedIncoming.clear();
            return;
        }
        if (incoming->id == armedIncoming || draggingIncoming) return;
        std::vector<HMONITOR> monitors;
        EnumDisplayMonitors(nullptr, nullptr, [](HMONITOR monitor, HDC, LPRECT, LPARAM user) -> BOOL {
            reinterpret_cast<std::vector<HMONITOR>*>(user)->push_back(monitor);
            return TRUE;
        }, reinterpret_cast<LPARAM>(&monitors));
        while (handoffWindows.size() < monitors.size()) {
            const auto window = CreateWindowExW(WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_LAYERED,
                L"CrossScreenIncoming", L"", WS_POPUP, 0, 0, 0, 0, owner, nullptr, instance, this);
            if (!window) break;
            handoffWindows.push_back(window);
            SetLayeredWindowAttributes(window, 0, 18, LWA_ALPHA);
        }
        hideHandoff();
        bool shown = false;
        for (std::size_t index = 0; index < std::min(monitors.size(), handoffWindows.size()); ++index) {
            const auto area = dragWorkArea(monitors[index]);
            if (!area) continue;
            const auto strip = screen_edge::strip(*edge, *area, 34);
            if (SetWindowPos(handoffWindows[index], HWND_TOPMOST, strip.left, strip.top, strip.right - strip.left, strip.bottom - strip.top,
                            SWP_NOACTIVATE | SWP_SHOWWINDOW)) shown = true;
        }
        if (shown && dropCommand(port, L"/arm-drag", incoming->id) == 202) armedIncoming = incoming->id;
        else hideHandoff();
    }

    void startIncoming(HWND window, std::uintptr_t buttonTag) {
        using namespace file_relay;
        if (!incoming || draggingIncoming || relayPanel.inDrag() ||
            relays.find(incoming->id)!=relays.tasks.end() || !relayAvailable()) return;
        const auto descriptor=*incoming;
        const auto space=incomingSpace;
        const auto bridged=isHandoffWindow(window);
        const auto origin=bridged?originFor(buttonTag,descriptor.id):Origin::Unknown;
        if (bridged) {
            if (armedIncoming!=descriptor.id || origin==Origin::Unknown || !descriptor.handoff) return;
            hideHandoff();
        }
        const auto notice=status.inputAt;
        const auto current=[&] {
            if (!relayAvailable() || !incoming || *incoming!=descriptor || incomingSpace!=space ||
                (bridged && armedIncoming!=descriptor.id) || !ordinaryInputDesktop() ||
                (status.inputAt && notice!=status.inputAt)) return false;
            const std::scoped_lock lock(pending.mutex);
            return pending.incoming==descriptor && pending.incomingSpace==space;
        };
        const auto file=new IncomingDataObject(descriptor,[port=port,space](const auto& id,const auto& path,auto index) {
            return dropCommand(port,L"/stage-shell-drop",id,path,"path",index,space)==202;
        });
        draggingIncoming=true;
        Gesture gesture{origin,screen_edge::dragTag(screen_edge::DragButton::Release,descriptor.id)};
        DragHint hint(instance);
        const auto overLimit=attachment::attachmentLimit(descriptor.size,descriptor.count);
        ReleaseWitness witness(gesture);
        const auto target=[&]() -> std::optional<Client> {
            const auto pt=witness.release();
            if (!gesture.shown || !pt || !current() || (GetAsyncKeyState(VK_ESCAPE)&0x8000)) return {};
            return ordinaryClient(*pt);
        };
        const auto source=new IncomingDropSource(file->currentPhase(),[&] {
            return !current() || (GetAsyncKeyState(VK_ESCAPE)&0x8000);
        },[&](DWORD effect) {
            // Never advertise a replacement for a direct drop, and never
            // change OLE's effect. The pointer is ours only with a visible hint.
            POINT pt{};
            if (effect==DROPEFFECT_NONE && gesture.canShow() && (GetAsyncKeyState(VK_LBUTTON)&0x8000) &&
                !file->attempted() && !file->reportedEffect() && current() &&
                (!managedWindow() || !space.empty()) && space==clipboardGeneration() && GetCursorPos(&pt)) {
                if (const auto client=ordinaryClient(pt); client && hint.show(pt,overLimit) && gesture.canShow()) {
                    gesture.present(client);
                    SetCursor(LoadCursorW(nullptr,overLimit?IDC_NO:IDC_HAND));
                    return true;
                }
            }
            gesture.present({});
            hint.hide();
            return false;
        },[&] {
            gesture.requestDrop(target());
            hint.hide();
        });
        DWORD effect=DROPEFFECT_NONE;
        const auto result=DoDragDrop(file,source,DROPEFFECT_COPY,&effect);
        witness.stop();
        hint.hide();
        const auto end=result==DRAGDROP_S_DROP?End::Dropped:result==DRAGDROP_S_CANCEL?End::Cancelled:End::Error;
        const bool staged=file->anyReady();
        const bool delivered=end==End::Dropped && file->ready() && file->accepted(effect);
        const bool cancelled=file->currentPhase()==DropPhase::Cancelled;
        // A rejected target may retain IDataObject. Close its staging gate
        // before allowing an independent preparation of that same selection.
        if (!staged) file->currentPhase()=DropPhase::Cancelled;
        const auto reason=gesture.outcome(end,cancelled,file->attempted(),
            effect!=DROPEFFECT_NONE || file->reportedEffect(),delivered,current(),target());
        source->Release();
        file->Release();
        draggingIncoming=false;
        if (std::string_view(reason)=="preparing" && witness.release()) {
            if (prepareDragRelay(descriptor,*witness.release(),space)) {
                recordDrag("preparing",space);
                return;
            }
            recordDrag(relays.tasks.size()>=capacity?"full":"unavailable",space);
        } else recordDrag(reason,space);
        const auto route=staged?(delivered?L"/finish-shell-drop":L"/fail-shell-drop"):L"/cancel-drag";
        dropCommand(port,route,descriptor.id,{},"path",std::nullopt,space);
    }

    void publishEdge(std::string body, bool immediate = false) {
        if (body.empty() && !immediate) {
            if (!edgeLeaveAfter) edgeLeaveAfter = GetTickCount64() + 40;
            return;
        }
        edgeLeaveAfter = 0;
        const std::scoped_lock lock(pending.mutex);
        if (pending.edgeBody == body) return;
        pending.edgeBody = std::move(body);
        ++pending.edgeRevision;
        if (pending.edgeChanged) SetEvent(pending.edgeChanged);
    }

    void refreshEdge() {
        const auto edge = currentDragEdge();
        if (!edgeWindow) return;
        if (edgeLeaveAfter && GetTickCount64() >= edgeLeaveAfter) publishEdge({}, true);
        const bool held = (GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0;
        const bool eligible = edge && held && !relayPanel.inDrag() && status.connection == Connection::Online && status.focus == Focus::Local
            && !status.paused && !status.peerPaused;
        POINT point{};
        const auto area = eligible && GetCursorPos(&point) ? dragWorkArea(MonitorFromPoint(point, MONITOR_DEFAULTTONEAREST)) : std::nullopt;
        const bool active = area.has_value();
        const auto strip = active ? screen_edge::strip(*edge, *area, 18) : screen_edge::Bounds{};
        const auto reach = active ? screen_edge::strip(*edge, *area, 48) : screen_edge::Bounds{};
        if (!active || !reach.contains({point.x, point.y})) {
            if (IsWindowVisible(edgeWindow)) { ShowWindow(edgeWindow, SW_HIDE); publishEdge({}); }
            return;
        }
        RECT previous{};
        GetWindowRect(edgeWindow, &previous);
        if (!IsWindowVisible(edgeWindow) || previous.left != strip.left || previous.top != strip.top) {
            SetWindowPos(edgeWindow, HWND_TOPMOST, strip.left, strip.top, strip.right - strip.left,
                strip.bottom - strip.top, SWP_NOACTIVATE | SWP_SHOWWINDOW);
        }
    }

    void openFeeding() {
        if (!feeding) {
            const wchar_t name[] = L"CrossScreenPetFeeding";
            WNDCLASSW type{};
            type.hInstance = instance;
            type.lpszClassName = name;
            type.lpfnWndProc = feedingProcedure;
            type.hCursor = LoadCursorW(nullptr, IDC_ARROW);
            type.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
            if (!RegisterClassW(&type) && GetLastError() != ERROR_CLASS_ALREADY_EXISTS) return;
            feeding = CreateWindowExW(WS_EX_TOOLWINDOW, name, mrText(L"向 Mac 发送文件"), WS_CAPTION | WS_SYSMENU,
                CW_USEDEFAULT, CW_USEDEFAULT, 390, 170, owner, nullptr, instance, this);
            if (!feeding) return;
            const int dpi = static_cast<int>(GetDpiForWindow(feeding));
            const auto px = [dpi](int n) { return MulDiv(n, dpi ? dpi : 96, 96); };
            SetWindowPos(feeding, nullptr, 0, 0, px(390), px(170), SWP_NOMOVE | SWP_NOZORDER);
            feedback = CreateWindowExW(0, L"STATIC", mrText(L"将文件拖到这里，最多 64 个。"), WS_VISIBLE | WS_CHILD,
                px(18), px(22), px(345), px(58), feeding, nullptr, instance, nullptr);
            const auto button = CreateWindowExW(0, L"BUTTON", mrText(L"查看传输状态"), WS_VISIBLE | WS_CHILD | WS_TABSTOP,
                px(18), px(83), px(122), px(28), feeding, reinterpret_cast<HMENU>(OpenStatus), instance, nullptr);
            const auto font = reinterpret_cast<WPARAM>(GetStockObject(DEFAULT_GUI_FONT));
            SendMessageW(feedback, WM_SETFONT, font, TRUE);
            SendMessageW(button, WM_SETFONT, font, TRUE);
            DragAcceptFiles(feeding, TRUE);
        }
        ShowWindow(feeding, SW_SHOWNORMAL);
    }

    void receiveDrop(HDROP drop) {
        auto body = encodeDroppedPaths(drop);
        DragFinish(drop);
        if (submitting) return;
        if (body.empty()) { SetWindowTextW(feedback, mrText(L"请选择 1 至 64 个普通文件。")); return; }
        if (status.connection != Connection::Online) { SetWindowTextW(feedback, mrText(L"Mac 离线，连接后可发送。")); return; }
        {
            const std::scoped_lock lock(pending.mutex);
            pending.feedingBody = std::move(body);
        }
        submitting = true;
        SetWindowTextW(feedback, mrText(L"正在提交…"));
    }

    void beginPetDrag() {
        POINT point{};
        if (visualRingOnly || dragOffset || current == Appearance::Hidden || !GetCursorPos(&point)) return;
        dragOffset = POINT{point.x - currentFrame.left, point.y - currentFrame.top};
        petStart=point;
        lastDragPoint = point;
        petFrames.gazeX = 0;
        petFrames.gazeY = 0;
        petFrames.lifted = true;
        SetCapture(petHandle);
        stopArrival();
        refreshPanel(false, false);
    }

    void endPetDrag() {
        if (!dragOffset) return;
        dragOffset.reset();
        petFrames.lifted = false;
        if (GetCapture() == petHandle) ReleaseCapture();
    }

    void showPetHandle(const RECT& grip, bool show) {
        if (!petHandle) return;
        const bool visible = IsWindowVisible(petHandle);
        if (!show) {
            if (visible) ShowWindow(petHandle, SW_HIDE);
            return;
        }
        RECT old{};
        GetWindowRect(petHandle, &old);
        if (visible && EqualRect(&old, &grip)) return;
        const int width = grip.right - grip.left, height = grip.bottom - grip.top;
        if (old.right - old.left != width || old.bottom - old.top != height) {
            if (const auto region = CreateRoundRectRgn(0, 0, width + 1, height + 1, height, height)) {
                if (!SetWindowRgn(petHandle, region, FALSE)) DeleteObject(region);
            }
        }
        SetWindowPos(petHandle, HWND_TOPMOST, grip.left, grip.top, width, height, SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }

    void hidePanel() {
        stopArrival();
        endPetDrag();
        showPetHandle({}, false);
        if (current != Appearance::Hidden) ShowWindow(panel, SW_HIDE);
        current = Appearance::Hidden;
    }

    bool clientAnimations() const {
        BOOL enabled = FALSE;
        return SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &enabled, 0) && enabled;
    }

    void stopArrival() {
        if (!arrivalStarted) return;
        KillTimer(owner, arrivalTimer);
        arrivalStarted = 0;
    }

    void refreshPanel(bool redraw = false, bool updateForeground = true) {
        if (!redraw && updateForeground) trackForeground();
        if (!panel) return;
        if (visualRingOnly) endPetDrag();
        if (hidden || (startingEdge ? visualFrame.empty() : appearance(status, false, false) == Appearance::Hidden)) {
            hidePanel();
            return;
        }
        POINT point{};
        // A failed cursor query must not move the visible pet to the monitor
        // containing (0,0) just before a notice uses the pet as its anchor.
        if (!GetCursorPos(&point)) return;
        // The interaction timer only tracks hover and drag. Frame, display,
        // foreground and arrival updates must still run with a stationary cursor.
        if (!redraw && !updateForeground && !dragOffset && !arrivalStarted &&
            current != Appearance::Hidden && lastPanelCursor &&
            point.x == lastPanelCursor->x && point.y == lastPanelCursor->y) return;
        lastPanelCursor = point;
        const auto monitor = MonitorFromPoint(point, MONITOR_DEFAULTTONEAREST);
        MONITORINFO info{};
        info.cbSize = sizeof(info);
        if (!GetMonitorInfoW(monitor, &info)) { hidePanel(); return; }
        const UINT dpi = GetDpiForWindow(panel);
        const int inset = MulDiv(15, dpi, 96);
        const auto area = info.rcWork;
        const int percent = startingEdge ? static_cast<int>(visualScale) : 100;
        const auto preferredWidth = MulDiv(startingEdge ? 130 : 78, dpi * percent, 9600);
        const auto preferredHeight = MulDiv(startingEdge ? 120 : 72, dpi * percent, 9600);
        const auto fit = std::min({1.0, (area.right - area.left - 2.0 * inset) / preferredWidth,
            (area.bottom - area.top - 2.0 * inset) / preferredHeight});
        const SIZE size{std::max(1L, std::lround(preferredWidth * fit)),
            std::max(1L, std::lround(preferredHeight * fit))};
        const POINT low{area.left + inset, area.top + inset};
        const SIZE span{std::max(0L, area.right - inset - size.cx - low.x),
            std::max(0L, area.bottom - inset - size.cy - low.y)};
        POINT position{};
        if (dragOffset) {
            position = {std::clamp(point.x - dragOffset->x, low.x, low.x + span.cx),
                std::clamp(point.y - dragOffset->y, low.y, low.y + span.cy)};
            customPosition = Placement{span.cx ? double(position.x - low.x) / span.cx : 0,
                span.cy ? double(position.y - low.y) / span.cy : 0};
            petFrames.gazeX = std::clamp((point.x - lastDragPoint.x) * 5L, -100L, 100L);
            petFrames.gazeY = std::clamp((point.y - lastDragPoint.y) * 5L, -100L, 100L);
            lastDragPoint = point;
            if (!(GetAsyncKeyState(VK_LBUTTON) & 0x8000)) endPetDrag();
        } else {
            const auto fraction = customPosition.value_or(Placement{onLeft ? 0.0 : 1.0, 1.0});
            position = {low.x + std::lround(span.cx * fraction.x), low.y + std::lround(span.cy * fraction.y)};
        }
        const int gripWidth = MulDiv(34, dpi, 96), gripHeight = MulDiv(14, dpi, 96);
        const LONG gripLeft = position.x + (size.cx - gripWidth) / 2;
        const LONG gripTop = position.y + MulDiv(size.cy, 16, 100) - gripHeight / 2;
        const RECT grip{gripLeft, gripTop, gripLeft + gripWidth, gripTop + gripHeight};
        const RECT body{position.x + MulDiv(size.cx, 16, 100), position.y + MulDiv(size.cy, 19, 100),
            position.x + MulDiv(size.cx, 84, 100), position.y + MulDiv(size.cy, 92, 100)};
        const RECT bridge{grip.left, grip.bottom, grip.right, body.top};
        const bool hovering = !visualRingOnly && (PtInRect(&body, point) || PtInRect(&grip, point) || PtInRect(&bridge, point));
        const auto next = hovering && !dragOffset ? Appearance::Dimmed : Appearance::Visible;
        showPetHandle(grip, hovering || dragOffset.has_value());
        BYTE opacity = next == Appearance::Dimmed ? 140 : 255;
        if (!startingEdge && arrivalStarted) {
            const auto elapsed = GetTickCount64() - arrivalStarted;
            if (elapsed >= arrivalDuration || next != Appearance::Visible || status.paused || status.peerPaused) {
                stopArrival();
            } else {
                const double remaining = 1.0 - static_cast<double>(elapsed) / arrivalDuration;
                const auto offset = arrivalOffset(status.edge, static_cast<int>(std::lround(MulDiv(7, dpi, 96) * remaining * remaining)));
                position.x += offset.x;
                position.y += offset.y;
                opacity = static_cast<BYTE>(255 - std::lround(100 * remaining * remaining));
            }
        }
        RECT frame{position.x, position.y, position.x + size.cx, position.y + size.cy};
        if (!dragOffset) {
            petFrames.gazeX=std::clamp(MulDiv(point.x-position.x-size.cx/2,100,size.cx*2),-100,100);
            petFrames.gazeY=std::clamp(MulDiv(point.y-position.y-size.cy/2,100,size.cy*2),-100,100);
        }
        if (!redraw && next == current && opacity == currentOpacity && EqualRect(&frame, &currentFrame)) return;

        const auto dib = drawPet(size.cx, size.cy,visualFrame);
        const auto source = CreateCompatibleDC(nullptr);
        if (!dib || !source) {
            if (dib) DeleteObject(dib);
            if (source) DeleteDC(source);
            return;
        }
        const auto previous = SelectObject(source, dib);
        BLENDFUNCTION blend{AC_SRC_OVER, 0, opacity, AC_SRC_ALPHA};
        POINT origin{};
        auto bitmapSize = size;
        const bool updated = UpdateLayeredWindow(panel, nullptr, &position, &bitmapSize, source, &origin, 0, &blend, ULW_ALPHA) != FALSE;
        SelectObject(source, previous);
        DeleteDC(source);
        DeleteObject(dib);
        if (!updated) return;

        if (current == Appearance::Hidden) {
            SetWindowPos(panel, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
        }
        current = next;
        currentFrame = frame;
        currentOpacity = opacity;
    }

public:
    App(HINSTANCE instance, INTERNET_PORT port, std::optional<Edge> startingEdge)
        : instance(instance), port(port), startingEdge(startingEdge) {}

    ~App() {
        clearAttachmentHint();
        explorerShortcut.reset();
        if (trayReady) {
            auto item = trayData();
            Shell_NotifyIconW(NIM_DELETE, &item);
        }
        if (petHandle) DestroyWindow(petHandle);
        if (panel) DestroyWindow(panel);
        if (edgeWindow) { RevokeDragDrop(edgeWindow); DestroyWindow(edgeWindow); }
        if (feeding) DestroyWindow(feeding);
        if (incomingWindow) DestroyWindow(incomingWindow);
        for (auto window : handoffWindows) DestroyWindow(window);
        if (owner) DestroyWindow(owner);
        if (stop) CloseHandle(stop);
        if (pending.edgeChanged) CloseHandle(pending.edgeChanged);
        if (icon) DestroyIcon(icon);
    }

    int run() {
        const wchar_t ownerName[] = L"CrossScreenPetOwner";
        const wchar_t panelName[] = L"CrossScreenPetPanel";
        WNDCLASSW ownerClass{};
        ownerClass.hInstance = instance;
        ownerClass.lpszClassName = ownerName;
        ownerClass.lpfnWndProc = ownerProcedure;
        WNDCLASSW panelClass{};
        panelClass.hInstance = instance;
        panelClass.lpszClassName = panelName;
        panelClass.lpfnWndProc = panelProcedure;
        WNDCLASSW handleClass{};
        handleClass.hInstance = instance;
        handleClass.lpszClassName = L"CrossScreenPetHandle";
        handleClass.lpfnWndProc = petHandleProcedure;
        handleClass.hCursor = LoadCursorW(nullptr, IDC_SIZEALL);
        WNDCLASSW hintClass{};
        hintClass.hInstance = instance;
        hintClass.lpszClassName = attachmentHintClass;
        hintClass.lpfnWndProc = attachmentHintProcedure;
        RegisterClassW(&hintClass); // An optional hint must not prevent the tray app from starting.
        if (!RegisterClassW(&ownerClass) || !RegisterClassW(&panelClass) || !RegisterClassW(&handleClass)) return 2;

        taskbarCreated = RegisterWindowMessageW(L"TaskbarCreated");
        owner = CreateWindowExW(WS_EX_TOOLWINDOW, ownerName, L"MouseRoam", WS_POPUP, 0, 0, 0, 0, nullptr, nullptr, instance, this);
        panel = CreateWindowExW(WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            panelName, mrText(L"MouseRoam桌宠"), WS_POPUP, 0, 0, 78, 72, nullptr, nullptr, instance, nullptr);
        petHandle = CreateWindowExW(WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            handleClass.lpszClassName, mrText(L"拖动桌宠"), WS_POPUP, 0, 0, 1, 1, panel, nullptr, instance, this);
        stop = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!owner || !panel || !petHandle || !stop) return 2;
        if (startingEdge) {
            pending.edgeChanged = CreateEventW(nullptr, FALSE, FALSE, nullptr);
            if (!pending.edgeChanged || !SetTimer(owner, dragEdgeTimer, 20, nullptr)) return 2;
            WNDCLASSW incomingClass{};
            incomingClass.hInstance = instance;
            incomingClass.lpszClassName = L"CrossScreenIncoming";
            incomingClass.lpfnWndProc = incomingProcedure;
            incomingClass.hCursor = LoadCursorW(nullptr, IDC_ARROW);
            incomingClass.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
            if (!RegisterClassW(&incomingClass)) return 2;
            const wchar_t name[] = L"CrossScreenEdgeDrop";
            WNDCLASSW edgeClass{};
            edgeClass.hInstance = instance;
            edgeClass.lpszClassName = name;
            edgeClass.lpfnWndProc = DefWindowProcW;
            edgeClass.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_HIGHLIGHT + 1);
            if (!RegisterClassW(&edgeClass)) return 2;
            edgeWindow = CreateWindowExW(WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_LAYERED,
                name, mrText(L"跨屏拖拽边缘"), WS_POPUP, 0, 0, 8, 8, nullptr, nullptr, instance, nullptr);
            if (!edgeWindow) return 2;
            SetLayeredWindowAttributes(edgeWindow, 0, 50, LWA_ALPHA);
            const auto target = new EdgeDropTarget([this](HDROP drop) { publishEdge(encodeDroppedPaths(drop)); });
            const auto registered = RegisterDragDrop(edgeWindow, target);
            target->Release();
            if (FAILED(registered)) return 2;
        }
        pastePanel.init(instance,owner,port,pending);
        relayPanel.init(instance,owner,[this](auto action){ handleRelay(std::move(action)); });
        icon = makeTrayIcon();
        updateTray();
        if (!SetTimer(owner, activityTimer, 120, nullptr) || !SetTimer(owner, petInteractionTimer, 32, nullptr)) return 2;
        std::thread worker(pollStatus, owner, stop, port, std::ref(pending), startingEdge.has_value());
        std::thread sprite;
        if (startingEdge) sprite=std::thread(pollPetFrames,owner,stop,port,std::ref(petFrames));
        MSG message{};
        int code;
        while ((code = GetMessageW(&message, nullptr, 0, 0)) > 0) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        SetEvent(stop);
        worker.join();
        if (sprite.joinable()) sprite.join();
        return code < 0 ? 2 : static_cast<int>(message.wParam);
    }
};

struct Options {
    INTERNET_PORT port = 43872;
    std::optional<Edge> startingEdge;
};

std::optional<Options> readOptions() {
    int count = 0;
    auto argv = CommandLineToArgvW(GetCommandLineW(), &count);
    if (!argv) return std::nullopt;
    const auto release = std::unique_ptr<void, decltype(&LocalFree)>(argv, LocalFree);
    if (count % 2 == 0) return std::nullopt;
    Options options;
    for (int index = 1; index < count; index += 2) {
        const std::wstring_view key = argv[index];
        const std::wstring_view value = argv[index + 1];
        if (key == L"--native-drag-preview") {
            options.startingEdge = screen_edge::parse(std::string(value.begin(), value.end()));
            if (!options.startingEdge) return std::nullopt;
        } else if (key == L"--status-port" && !value.empty() && value.size() <= 5
                   && value.find_first_not_of(L"0123456789") == value.npos) {
            const auto number = std::wcstoul(argv[index + 1], nullptr, 10);
            if (number < 1 || number > 65535) return std::nullopt;
            options.port = static_cast<INTERNET_PORT>(number);
        } else return std::nullopt;
    }
    return options;
}
} // namespace

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR, int) {
    const auto options = readOptions();
    if (!options) {
        MessageBoxW(nullptr, mrText(L"可用参数：--status-port PORT 和 --native-drag-preview left|right|up|down。"), L"MouseRoam", MB_OK | MB_ICONERROR);
        return 2;
    }
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    Gdiplus::GdiplusStartupInput input;
    ULONG_PTR token = 0;
    if (Gdiplus::GdiplusStartup(&token, &input, nullptr) != Gdiplus::Ok) return 2;
    int code = 2;
    if (SUCCEEDED(OleInitialize(nullptr))) {
        code = App(instance, options->port, options->startingEdge).run();
        OleUninitialize();
    }
    Gdiplus::GdiplusShutdown(token);
    return code;
}
