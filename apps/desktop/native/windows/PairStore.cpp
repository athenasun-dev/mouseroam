// SPDX-License-Identifier: MPL-2.0
#include <windows.h>
#include <wincrypt.h>
#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <io.h>

// Recovery is opt-in and restricted to the V1 default-provider format.
// Never infer key loss from a locked profile, access failure or unknown blob.
static bool knownV1(const BYTE* data, size_t count) {
    constexpr DWORD version = 1;
    constexpr GUID provider = CRYPTPROTECT_DEFAULT_PROVIDER;
    return count > sizeof version + sizeof provider &&
        !memcmp(data, &version, sizeof version) &&
        !memcmp(data + sizeof version, &provider, sizeof provider);
}

int main(int argc,char** argv) {
    if (argc!=2) return 1;
    _setmode(_fileno(stdin),_O_BINARY);
    _setmode(_fileno(stdout),_O_BINARY);
    BYTE buffer[65536];
    auto n=fread(buffer,1,sizeof buffer,stdin);
    if (!n || n>=sizeof buffer || ferror(stdin)) return 1;
    DATA_BLOB in{static_cast<DWORD>(n),buffer},out{};
    BOOL ok=FALSE;
    if (!strcmp(argv[1],"seal")) ok=CryptProtectData(&in,nullptr,nullptr,nullptr,nullptr,CRYPTPROTECT_UI_FORBIDDEN,&out);
    bool invalidPair=false;
    if (!strcmp(argv[1],"open")) {
        ok=CryptUnprotectData(&in,nullptr,nullptr,nullptr,nullptr,CRYPTPROTECT_UI_FORBIDDEN,&out);
        invalidPair=!ok && GetLastError()==ERROR_INVALID_DATA && knownV1(buffer,n);
    }
    SecureZeroMemory(buffer,n);
    if (!ok) return invalidPair ? 42 : 1;
    auto written=fwrite(out.pbData,1,out.cbData,stdout);
    SecureZeroMemory(out.pbData,out.cbData);
    LocalFree(out.pbData);
    return written==out.cbData ? 0 : 1;
}
