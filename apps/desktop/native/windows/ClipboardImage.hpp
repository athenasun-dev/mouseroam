// SPDX-License-Identifier: MPL-2.0
#pragma once

#include <cstring>
#include <cstdlib>
#include <memory>
#include <string>
#include <string_view>

namespace clipboard_image {
constexpr DWORD byteLimit = 8 * 1024 * 1024;

inline UINT pngFormat() {
    static const UINT format = RegisterClipboardFormatW(L"PNG");
    return format;
}

inline bool hasImage() {
    return IsClipboardFormatAvailable(pngFormat()) || IsClipboardFormatAvailable(CF_BITMAP);
}

inline bool validDimensions(ULONG width, ULONG height) {
    return width && height && width <= 8192 && height <= 8192
        && static_cast<ULONGLONG>(width) * height <= 32ULL * 1024 * 1024;
}

inline std::string pngData() {
    const auto data = static_cast<HGLOBAL>(GetClipboardData(pngFormat()));
    const auto length = data ? GlobalSize(data) : 0;
    if (!length || length > byteLimit) return {};
    const auto bytes = static_cast<const char*>(GlobalLock(data));
    if (!bytes) return {};
    std::string result(bytes, length);
    GlobalUnlock(data);
    return result;
}

inline std::unique_ptr<Gdiplus::Bitmap> copyClipboardBitmap() {
    const auto source = static_cast<HBITMAP>(GetClipboardData(CF_BITMAP));
    BITMAP info{};
    if (!source || GetObjectW(source, sizeof(info), &info) != sizeof(info) || info.bmWidth <= 0 || info.bmHeight <= 0
        || !validDimensions(info.bmWidth, info.bmHeight)) return {};
    return std::unique_ptr<Gdiplus::Bitmap>(Gdiplus::Bitmap::FromHBITMAP(source, nullptr));
}

inline bool pngEncoder(CLSID& id) {
    UINT count = 0, bytes = 0;
    if (Gdiplus::GetImageEncodersSize(&count, &bytes) != Gdiplus::Ok || !bytes) return false;
    const std::unique_ptr<void, decltype(&std::free)> buffer(std::malloc(bytes), std::free);
    auto encoders = static_cast<Gdiplus::ImageCodecInfo*>(buffer.get());
    if (!encoders || Gdiplus::GetImageEncoders(count, bytes, encoders) != Gdiplus::Ok) return false;
    for (UINT index = 0; index < count; ++index) {
        if (std::wstring_view(encoders[index].MimeType) == L"image/png") {
            id = encoders[index].Clsid;
            return true;
        }
    }
    return false;
}

inline std::string encode(Gdiplus::Bitmap& bitmap) {
    CLSID encoder{};
    if (bitmap.GetLastStatus() != Gdiplus::Ok || !pngEncoder(encoder)) return {};
    IStream* raw = nullptr;
    if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &raw))) return {};
    const auto release = [](IStream* stream) { stream->Release(); };
    const std::unique_ptr<IStream, decltype(release)> owned(raw, release);
    if (bitmap.Save(raw, &encoder, nullptr) != Gdiplus::Ok) return {};
    STATSTG info{};
    if (FAILED(raw->Stat(&info, STATFLAG_NONAME)) || !info.cbSize.QuadPart || info.cbSize.QuadPart > byteLimit) return {};
    HGLOBAL memory = nullptr;
    if (FAILED(GetHGlobalFromStream(raw, &memory))) return {};
    const auto data = static_cast<const char*>(GlobalLock(memory));
    if (!data) return {};
    std::string png(data, static_cast<std::size_t>(info.cbSize.QuadPart));
    GlobalUnlock(memory);
    return png;
}

inline HBITMAP decode(std::string_view png) {
    if (png.empty() || png.size() > byteLimit) return nullptr;
    IStream* raw = SHCreateMemStream(reinterpret_cast<const BYTE*>(png.data()), static_cast<UINT>(png.size()));
    if (!raw) return nullptr;
    const auto release = [](IStream* stream) { stream->Release(); };
    const std::unique_ptr<IStream, decltype(release)> stream(raw, release);
    Gdiplus::Bitmap bitmap(raw, FALSE);
    if (bitmap.GetLastStatus() != Gdiplus::Ok || !validDimensions(bitmap.GetWidth(), bitmap.GetHeight())) return nullptr;
    HBITMAP handle = nullptr;
    return bitmap.GetHBITMAP(Gdiplus::Color::White, &handle) == Gdiplus::Ok ? handle : nullptr;
}
}
