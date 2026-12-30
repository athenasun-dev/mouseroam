# SPDX-License-Identifier: MPL-2.0
$ErrorActionPreference = 'Stop'

Push-Location (Join-Path $PSScriptRoot '../..')
try {
    & node version.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Version mismatch' }
    $target = Join-Path (Get-Location) 'target/windows'
    New-Item -ItemType Directory -Path $target -Force | Out-Null
    & node native/cursor-locator.mjs windows
    if ($LASTEXITCODE -ne 0) { throw 'Cursor locator build failed' }
    $petSource = (Resolve-Path 'native/windows/Pet.cpp').Path
    $inputSource = (Resolve-Path '../../prototypes/dual-device-native/windows/Input.cpp').Path
    $desktopSource = (Resolve-Path 'native/windows/DesktopWindow.cpp').Path
    $icons = (Resolve-Path 'target/icon').Path
    $webView = if ($env:WEBVIEW2_SDK) { (Resolve-Path $env:WEBVIEW2_SDK).Path }
    Push-Location $target
    try {
        & cl.exe /nologo /std:c++20 /EHsc /utf-8 /O2 $petSource "$icons/MouseRoamPet.res" /Fe:MouseRoamPet.exe /link /SUBSYSTEM:WINDOWS gdiplus.lib winhttp.lib shell32.lib shlwapi.lib user32.lib gdi32.lib ole32.lib oleaut32.lib uuid.lib advapi32.lib
        if ($LASTEXITCODE -ne 0) { throw 'Windows pet build failed' }
        & cl.exe /nologo /std:c++20 /EHsc /utf-8 /O2 $inputSource "$icons/WinInput.res" /Fe:WinInput.exe /link wtsapi32.lib user32.lib gdi32.lib gdiplus.lib shcore.lib
        if ($LASTEXITCODE -ne 0) { throw 'Windows input adapter build failed' }
        & cl.exe /nologo /std:c++20 /EHsc /utf-8 /O2 ../../native/windows/PairStore.cpp "$icons/PairStore.res" /Fe:PairStore.exe /link crypt32.lib
        if ($LASTEXITCODE -ne 0) { throw 'Windows pairing helper build failed' }
        if ($webView) {
            $include = Join-Path $webView 'include'
            & cl.exe /nologo /std:c++20 /EHsc /utf-8 /O2 "/I$include" $desktopSource "$icons/MouseRoam.res" /Fe:MouseRoam.exe /link /SUBSYSTEM:WINDOWS ole32.lib shell32.lib user32.lib gdi32.lib dwmapi.lib advapi32.lib
            if ($LASTEXITCODE -ne 0) { throw 'Windows desktop window build failed' }
            Copy-Item (Join-Path $webView 'x64/WebView2Loader.dll') $target
        }
    } finally { Pop-Location }
} finally { Pop-Location }
