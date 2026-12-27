// SPDX-License-Identifier: MPL-2.0
#pragma once

#include <ole2.h>
#include <shellapi.h>
#include <functional>
#include <string>
#include <utility>

inline std::wstring droppedFilePath(HDROP files, UINT index) {
    const auto length = DragQueryFileW(files, index, nullptr, 0);
    if (!length || length > 32767) return {};
    std::wstring path(length + 1, L'\0');
    if (DragQueryFileW(files, index, path.data(), length + 1) != length) return {};
    path.resize(length);
    return path;
}

class EdgeDropTarget final : public IDropTarget {
    ULONG references = 1;
    std::function<void(HDROP)> publish;

public:
    explicit EdgeDropTarget(std::function<void(HDROP)> publish) : publish(std::move(publish)) {}

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** result) override {
        if (!result) return E_POINTER;
        *result = nullptr;
        if (id != IID_IUnknown && id != IID_IDropTarget) return E_NOINTERFACE;
        *result = static_cast<IDropTarget*>(this);
        AddRef();
        return S_OK;
    }

    ULONG STDMETHODCALLTYPE AddRef() override { return ++references; }

    ULONG STDMETHODCALLTYPE Release() override {
        const auto remaining = --references;
        if (!remaining) delete this;
        return remaining;
    }

    HRESULT STDMETHODCALLTYPE DragEnter(IDataObject* object, DWORD, POINTL, DWORD* effect) override {
        *effect = DROPEFFECT_NONE;
        FORMATETC format{CF_HDROP, nullptr, DVASPECT_CONTENT, -1, TYMED_HGLOBAL};
        STGMEDIUM data{};
        if (!object || object->QueryGetData(&format) != S_OK || object->GetData(&format, &data) != S_OK) return S_OK;
        if (data.tymed == TYMED_HGLOBAL) publish(static_cast<HDROP>(data.hGlobal));
        ReleaseStgMedium(&data);
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE DragOver(DWORD, POINTL, DWORD* effect) override {
        *effect = DROPEFFECT_NONE;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE DragLeave() override { publish({}); return S_OK; }

    HRESULT STDMETHODCALLTYPE Drop(IDataObject*, DWORD, POINTL, DWORD* effect) override {
        *effect = DROPEFFECT_NONE;
        publish({});
        return S_OK;
    }
};
