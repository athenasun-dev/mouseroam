// SPDX-License-Identifier: MPL-2.0
#pragma once

#include <shlobj.h>
#include <shlwapi.h>
#include <array>
#include <functional>
#include <filesystem>
#include <memory>
#include <new>
#include <optional>
#include <string>
#include <vector>

struct DragEntry {
    std::wstring name;
    ULONGLONG size = 0;
    bool folder = false;
    bool operator==(const DragEntry&) const = default;
};

struct IncomingFile {
    std::string id;
    std::wstring name;
    ULONGLONG size = 0;
    bool handoff = false;
    std::vector<DragEntry> entries;
    bool folder = false;
    unsigned count = 1;
    bool operator==(const IncomingFile&) const = default;
};

struct StagedDrop {
    std::wstring path;
    bool ready = false;
    ~StagedDrop() { if (ready) DeleteFileW(path.c_str()); }
};

inline std::wstring newDropPath() {
    wchar_t directory[MAX_PATH + 1]{}, unique[40]{};
    const DWORD length = GetTempPathW(static_cast<DWORD>(std::size(directory)), directory);
    GUID id{};
    if (!length || length >= std::size(directory) || FAILED(CoCreateGuid(&id))
        || !StringFromGUID2(id, unique, static_cast<int>(std::size(unique)))) return {};
    return std::wstring(directory) + L"MouseRoam-" + unique + L".part";
}

template <typename Interface>
class DropComObject : public Interface {
    ULONG references = 1;

protected:
    virtual ~DropComObject() = default;

public:
    ULONG STDMETHODCALLTYPE AddRef() override { return ++references; }
    ULONG STDMETHODCALLTYPE Release() override {
        const auto remaining = --references;
        if (!remaining) delete this;
        return remaining;
    }

    HRESULT query(REFIID id, REFIID supported, void** result) {
        if (!result) return E_POINTER;
        *result = nullptr;
        if (id != IID_IUnknown && id != supported) return E_NOINTERFACE;
        *result = static_cast<Interface*>(this);
        AddRef();
        return S_OK;
    }
};

class StagedStream final : public DropComObject<IStream> {
    std::shared_ptr<StagedDrop> file;
    IStream* stream;

public:
    StagedStream(std::shared_ptr<StagedDrop> file, IStream* stream) : file(std::move(file)), stream(stream) {}
    ~StagedStream() override { stream->Release(); }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** result) override {
        return query(id == IID_ISequentialStream ? IID_IStream : id, IID_IStream, result);
    }
    HRESULT STDMETHODCALLTYPE Read(void* bytes, ULONG size, ULONG* count) override { return stream->Read(bytes, size, count); }
    HRESULT STDMETHODCALLTYPE Seek(LARGE_INTEGER move, DWORD origin, ULARGE_INTEGER* position) override {
        return stream->Seek(move, origin, position);
    }
    HRESULT STDMETHODCALLTYPE CopyTo(IStream* target, ULARGE_INTEGER size, ULARGE_INTEGER* read, ULARGE_INTEGER* written) override {
        return stream->CopyTo(target, size, read, written);
    }
    HRESULT STDMETHODCALLTYPE Stat(STATSTG* stats, DWORD) override { return stream->Stat(stats, STATFLAG_NONAME); }
    HRESULT STDMETHODCALLTYPE Clone(IStream** result) override {
        if (!result) return E_POINTER;
        *result = nullptr;
        IStream* copy = nullptr;
        const HRESULT hr = stream->Clone(&copy);
        if (FAILED(hr)) return hr;
        *result = new (std::nothrow) StagedStream(file, copy);
        if (*result) return S_OK;
        copy->Release();
        return E_OUTOFMEMORY;
    }
    HRESULT STDMETHODCALLTYPE Write(const void*, ULONG, ULONG*) override { return STG_E_ACCESSDENIED; }
    HRESULT STDMETHODCALLTYPE SetSize(ULARGE_INTEGER) override { return STG_E_ACCESSDENIED; }
    HRESULT STDMETHODCALLTYPE Commit(DWORD) override { return STG_E_ACCESSDENIED; }
    HRESULT STDMETHODCALLTYPE Revert() override { return STG_E_ACCESSDENIED; }
    HRESULT STDMETHODCALLTYPE LockRegion(ULARGE_INTEGER, ULARGE_INTEGER, DWORD) override { return STG_E_INVALIDFUNCTION; }
    HRESULT STDMETHODCALLTYPE UnlockRegion(ULARGE_INTEGER, ULARGE_INTEGER, DWORD) override { return STG_E_INVALIDFUNCTION; }
};

enum class DropPhase { Dragging, Released, Cancelled };

class IncomingDropSource final : public DropComObject<IDropSource> {
    DropPhase& phase;
    std::function<bool()> cancelled;
    std::function<bool(DWORD)> feedback;
    std::function<void()> released;

public:
    IncomingDropSource(DropPhase& phase, std::function<bool()> cancelled,
                       std::function<bool(DWORD)> feedback={}, std::function<void()> released={})
        : phase(phase), cancelled(std::move(cancelled)), feedback(std::move(feedback)), released(std::move(released)) {}
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** result) override { return query(id, IID_IDropSource, result); }
    HRESULT STDMETHODCALLTYPE QueryContinueDrag(BOOL escape, DWORD keys) override {
        if (phase == DropPhase::Cancelled || escape || cancelled()) {
            phase = DropPhase::Cancelled;
            return DRAGDROP_S_CANCEL;
        }
        if (keys & MK_LBUTTON) return S_OK;
        phase = DropPhase::Released;
        if (released) released();
        return DRAGDROP_S_DROP;
    }
    HRESULT STDMETHODCALLTYPE GiveFeedback(DWORD effect) override {
        if (feedback && phase == DropPhase::Dragging && feedback(effect)) return S_OK;
        return DRAGDROP_S_USEDEFAULTCURSORS;
    }
};

class IncomingDataObject final : public DropComObject<IDataObject> {
public:
    using Commit = std::function<bool(const std::string&, const std::wstring&, std::optional<std::size_t>)>;

private:
    const IncomingFile descriptor;
    DropPhase phase = DropPhase::Dragging;
    const Commit commit;
    std::wstring stagedTree;
    // A second drag is a read-only snapshot of already verified local files.
    // It never enters the virtual-file staging or cleanup paths.
    std::vector<std::wstring> localFiles;
    const bool hasFolders;
    struct EntryStage {
        std::shared_ptr<StagedDrop> file;
        bool attempted = false;
    };
    std::vector<EntryStage> stages;
    bool contentRequested = false;
    std::optional<DWORD> shellEffect;
    bool everPerformed = false;
    const CLIPFORMAT descriptorFormat = static_cast<CLIPFORMAT>(RegisterClipboardFormatW(CFSTR_FILEDESCRIPTORW));
    const CLIPFORMAT contentsFormat = static_cast<CLIPFORMAT>(RegisterClipboardFormatW(CFSTR_FILECONTENTS));
    const CLIPFORMAT inDragFormat = static_cast<CLIPFORMAT>(RegisterClipboardFormatW(CFSTR_INDRAGLOOP));
    const CLIPFORMAT performedFormat = static_cast<CLIPFORMAT>(RegisterClipboardFormatW(CFSTR_PERFORMEDDROPEFFECT));
    const CLIPFORMAT logicalFormat = static_cast<CLIPFORMAT>(RegisterClipboardFormatW(CFSTR_LOGICALPERFORMEDDROPEFFECT));
    const std::array<FORMATETC, 3> formats{{
        {descriptorFormat, nullptr, DVASPECT_CONTENT, -1, TYMED_HGLOBAL},
        {contentsFormat, nullptr, DVASPECT_CONTENT, 0, TYMED_ISTREAM},
        {inDragFormat, nullptr, DVASPECT_CONTENT, -1, TYMED_HGLOBAL},
    }};

    HRESULT stageFolders(STGMEDIUM* result) {
        if (stagedTree.empty()) {
            auto directory = newDropPath();
            if (directory.empty() || !CreateDirectoryW(directory.c_str(), nullptr)) return STG_E_WRITEFAULT;
            stagedTree = std::move(directory);
        }
        std::vector<std::wstring> paths;
        for (std::size_t index = 0; index < stages.size(); ++index) {
            auto& stage = stages[index];
            if (!stage.attempted) {
                stage.attempted = true;
                stage.file = std::make_shared<StagedDrop>();
                const auto& name = descriptor.entries.empty() ? descriptor.name : descriptor.entries[index].name;
                if (name.empty() || name.find_first_of(L"\\/:") != std::wstring::npos || name == L"." || name == L"..")
                    return STG_E_READFAULT;
                const auto itemDirectory = stagedTree + L"\\" + std::to_wstring(index);
                if (!CreateDirectoryW(itemDirectory.c_str(), nullptr)) return STG_E_WRITEFAULT;
                stage.file->path = itemDirectory + L"\\" + name;
                stage.file->ready = commit(descriptor.id, stage.file->path,
                    descriptor.entries.empty() ? std::nullopt : std::optional<std::size_t>(index));
            }
            if (!stage.file->ready) return STG_E_READFAULT;
            paths.push_back(stage.file->path);
        }
        return localDrop(paths, result);
    }

    static HRESULT localDrop(const std::vector<std::wstring>& paths, STGMEDIUM* result) {
        size_t chars = 1;
        for (const auto& path : paths) chars += path.size() + 1;
        HGLOBAL memory = GlobalAlloc(GHND, sizeof(DROPFILES) + chars * sizeof(wchar_t));
        if (!memory) return E_OUTOFMEMORY;
        auto* header = static_cast<DROPFILES*>(GlobalLock(memory));
        if (!header) { GlobalFree(memory); return E_OUTOFMEMORY; }
        header->pFiles = sizeof(DROPFILES);
        header->fWide = TRUE;
        auto* tail = reinterpret_cast<wchar_t*>(header + 1);
        for (const auto& path : paths) {
            tail = std::copy(path.begin(), path.end(), tail);
            *tail++ = L'\0';
        }
        GlobalUnlock(memory);
        result->tymed = TYMED_HGLOBAL;
        result->hGlobal = memory;
        return S_OK;
    }

    HRESULT describe(STGMEDIUM* result) const {
        HGLOBAL memory = GlobalAlloc(GHND, sizeof(FILEGROUPDESCRIPTORW) + (stages.size() - 1) * sizeof(FILEDESCRIPTORW));
        if (!memory) return E_OUTOFMEMORY;
        auto* group = static_cast<FILEGROUPDESCRIPTORW*>(GlobalLock(memory));
        if (!group) { GlobalFree(memory); return E_OUTOFMEMORY; }
        group->cItems = static_cast<UINT>(stages.size());
        for (std::size_t index = 0; index < stages.size(); ++index) {
            const auto& name = descriptor.entries.empty() ? descriptor.name : descriptor.entries[index].name;
            const auto size = descriptor.entries.empty() ? descriptor.size : descriptor.entries[index].size;
            auto& description = group->fgd[index];
            description.dwFlags = FD_FILESIZE | FD_ATTRIBUTES | FD_PROGRESSUI | FD_UNICODE;
            description.dwFileAttributes = FILE_ATTRIBUTE_NORMAL;
            description.nFileSizeHigh = static_cast<DWORD>(size >> 32);
            description.nFileSizeLow = static_cast<DWORD>(size);
            name.copy(description.cFileName, std::size(description.cFileName) - 1);
        }
        GlobalUnlock(memory);
        result->tymed = TYMED_HGLOBAL;
        result->hGlobal = memory;
        return S_OK;
    }

public:
    explicit IncomingDataObject(std::vector<std::wstring> paths)
        : descriptor{}, commit{}, localFiles(std::move(paths)), hasFolders(true) {}
    IncomingDataObject(IncomingFile descriptor, Commit commit)
        : descriptor(std::move(descriptor)), commit(std::move(commit)),
          hasFolders(this->descriptor.folder || std::any_of(this->descriptor.entries.begin(), this->descriptor.entries.end(),
              [](const auto& entry) { return entry.folder; })),
          stages(this->descriptor.entries.empty() ? 1 : this->descriptor.entries.size()) {}
    ~IncomingDataObject() override {
        if (!stagedTree.empty()) {
            std::error_code ignored;
            std::filesystem::remove_all(stagedTree, ignored);
        }
    }
    DropPhase& currentPhase() { return phase; }
    bool ready() const {
        for (const auto& stage : stages) if (!stage.file || !stage.file->ready) return false;
        return true;
    }
    bool anyReady() const {
        for (const auto& stage : stages) if (stage.file && stage.file->ready) return true;
        return false;
    }
    bool attempted() const { return contentRequested; }
    bool reportedEffect() const { return everPerformed; }
    bool accepted(DWORD fallback) const { return (shellEffect.value_or(fallback) & DROPEFFECT_COPY) != 0; }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** result) override { return query(id, IID_IDataObject, result); }
    HRESULT STDMETHODCALLTYPE QueryGetData(FORMATETC* request) override {
        if (!request) return E_POINTER;
        if (hasFolders && request->cfFormat == CF_HDROP) {
            if (request->dwAspect != DVASPECT_CONTENT) return DV_E_DVASPECT;
            if (request->lindex != -1) return DV_E_LINDEX;
            return (request->tymed & TYMED_HGLOBAL) ? S_OK : DV_E_TYMED;
        }
        if (hasFolders && request->cfFormat != inDragFormat) return DV_E_FORMATETC;
        for (const auto& format : formats) {
            if (request->cfFormat != format.cfFormat) continue;
            if (request->dwAspect != format.dwAspect) return DV_E_DVASPECT;
            if (request->cfFormat == contentsFormat) {
                if (request->lindex < 0 || static_cast<std::size_t>(request->lindex) >= stages.size()) return DV_E_LINDEX;
            } else if (request->lindex != format.lindex) return DV_E_LINDEX;
            return (request->tymed & format.tymed) ? S_OK : DV_E_TYMED;
        }
        return DV_E_FORMATETC;
    }
    HRESULT STDMETHODCALLTYPE GetData(FORMATETC* request, STGMEDIUM* result) override {
        if (!result) return E_POINTER;
        *result = {};
        if (const auto hr = QueryGetData(request); FAILED(hr)) return hr;
        if (request->cfFormat == descriptorFormat) return describe(result);
        if (request->cfFormat == inDragFormat) {
            HGLOBAL memory = GlobalAlloc(GHND, sizeof(DWORD));
            if (!memory) return E_OUTOFMEMORY;
            const auto value = static_cast<DWORD*>(GlobalLock(memory));
            if (!value) { GlobalFree(memory); return E_OUTOFMEMORY; }
            *value = phase == DropPhase::Dragging ? 1 : 0;
            GlobalUnlock(memory);
            result->tymed = TYMED_HGLOBAL;
            result->hGlobal = memory;
            return S_OK;
        }
        if (phase == DropPhase::Cancelled) return E_ABORT;
        if (!localFiles.empty() && request->cfFormat == CF_HDROP) return localDrop(localFiles, result);
        if (phase != DropPhase::Released) return E_PENDING;
        // A failed temporary directory allocation is still a real request.
        // Unlike hover format probes it must never start a second delivery.
        contentRequested = true;
        if (request->cfFormat == CF_HDROP) return stageFolders(result);
        const auto index = static_cast<std::size_t>(request->lindex);
        auto& stage = stages[index];
        if (!stage.attempted) {
            stage.attempted = true;
            stage.file = std::make_shared<StagedDrop>();
            stage.file->path = newDropPath();
            stage.file->ready = !stage.file->path.empty() && commit(descriptor.id, stage.file->path,
                descriptor.entries.empty() ? std::nullopt : std::optional<std::size_t>(index));
        }
        const auto& file = stage.file;
        if (!file->ready) return STG_E_READFAULT;
        IStream* stream = nullptr;
        const HRESULT hr = SHCreateStreamOnFileEx(file->path.c_str(), STGM_READ | STGM_SHARE_DENY_NONE, 0,
            FALSE, nullptr, &stream);
        if (FAILED(hr)) return hr;
        result->pstm = new (std::nothrow) StagedStream(file, stream);
        if (!result->pstm) { stream->Release(); return E_OUTOFMEMORY; }
        result->tymed = TYMED_ISTREAM;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE EnumFormatEtc(DWORD direction, IEnumFORMATETC** result) override {
        if (direction != DATADIR_GET) return E_NOTIMPL;
        if (hasFolders) {
            std::array<FORMATETC, 2> drop{{{CF_HDROP, nullptr, DVASPECT_CONTENT, -1, TYMED_HGLOBAL}, formats[2]}};
            return SHCreateStdEnumFmtEtc(static_cast<UINT>(drop.size()), drop.data(), result);
        }
        auto copy = formats;
        return SHCreateStdEnumFmtEtc(static_cast<UINT>(copy.size()), copy.data(), result);
    }
    HRESULT STDMETHODCALLTYPE GetDataHere(FORMATETC*, STGMEDIUM*) override { return DATA_E_FORMATETC; }
    HRESULT STDMETHODCALLTYPE GetCanonicalFormatEtc(FORMATETC*, FORMATETC* result) override {
        if (!result) return E_POINTER;
        result->ptd = nullptr;
        return E_NOTIMPL;
    }
    HRESULT STDMETHODCALLTYPE SetData(FORMATETC* format, STGMEDIUM* medium, BOOL release) override {
        if (!format || !medium) return E_POINTER;
        if (format->cfFormat != performedFormat && format->cfFormat != logicalFormat) return DV_E_FORMATETC;
        if (medium->tymed != TYMED_HGLOBAL || GlobalSize(medium->hGlobal) < sizeof(DWORD)) return DV_E_TYMED;
        const auto value = static_cast<const DWORD*>(GlobalLock(medium->hGlobal));
        if (!value) return E_FAIL;
        everPerformed |= *value != DROPEFFECT_NONE;
        if (format->cfFormat == logicalFormat || !shellEffect) shellEffect = *value;
        GlobalUnlock(medium->hGlobal);
        if (release) ReleaseStgMedium(medium);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE DAdvise(FORMATETC*, DWORD, IAdviseSink*, DWORD*) override { return OLE_E_ADVISENOTSUPPORTED; }
    HRESULT STDMETHODCALLTYPE DUnadvise(DWORD) override { return OLE_E_ADVISENOTSUPPORTED; }
    HRESULT STDMETHODCALLTYPE EnumDAdvise(IEnumSTATDATA**) override { return OLE_E_ADVISENOTSUPPORTED; }
};
