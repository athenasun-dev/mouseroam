; SPDX-License-Identifier: MPL-2.0
; Run makensis only through the release packaging script. The runtime tree
; and DeletePayload are generated from the same checked ZIP.
Unicode true
RequestExecutionLevel user
ManifestDPIAware true
CRCCheck force
AllowSkipFiles off
SetCompressor /FINAL /SOLID lzma
SetCompressorDictSize 32
SetOverwrite on
Name "MouseRoam"
BrandingText "MouseRoam"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\MouseRoam"
VIProductVersion "${VERSION_NUM}"
VIAddVersionKey /LANG=1033 "ProductName" "MouseRoam"
VIAddVersionKey /LANG=1033 "FileDescription" "MouseRoam Setup"
VIAddVersionKey /LANG=1033 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1033 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=1033 "LegalCopyright" "© MouseRoam"

!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"
!include "${PAYLOAD_INCLUDE}"
!define RegPath "Software\Microsoft\Windows\CurrentVersion\Uninstall\MouseRoam"
!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_RIGHT
!define MUI_HEADERIMAGE_BITMAP "${HEADERBMP}"
!define MUI_WELCOMEFINISHPAGE_BITMAP "${SIDEBMP}"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "${SIDEBMP}"
!define MUI_ABORTWARNING
Var PathBox
Var ModeText
Var Installed
Var Stage
Var Backup
Var Previous
Var CleanupRoot
Var Result
Page custom InstallPage ValidatePage
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\MouseRoam.exe"
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "$(KeepOnRemove)"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "TradChinese"
!insertmacro MUI_LANGUAGE "Japanese"
!insertmacro MUI_LANGUAGE "Korean"
!insertmacro MUI_LANGUAGE "German"
!insertmacro MUI_LANGUAGE "French"
!insertmacro MUI_LANGUAGE "Spanish"
!insertmacro MUI_LANGUAGE "PortugueseBR"
!include "InstallerStrings.nsh"

!macro RunHelper Action Root
    ClearErrors
    ExecWait '"$PLUGINSDIR\MouseRoam-Installer.exe" ${Action} "${Root}"' $Result
    ${If} ${Errors}
        StrCpy $Result -1
    ${EndIf}
!macroend

!macro Stop Text
    MessageBox MB_ICONSTOP|MB_OK "${Text}" /SD IDOK
    SetErrorLevel 2
    Abort
!macroend

!macro Prepare
    SetShellVarContext current
    ${IfNot} ${RunningX64}
        !insertmacro Stop "$(^Name) • Windows x64"
    ${EndIf}
    SetRegView 64
    System::Call 'kernel32::SetLastError(i 0)'
    System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\MouseRoam.Setup") p.r0 ?e'
    Pop $1
    ${If} $0 == 0
    ${OrIf} $1 == 183
        !insertmacro Stop "$(SetupBusy)"
    ${EndIf}
    InitPluginsDir
    File "/oname=$PLUGINSDIR\MouseRoam-Installer.exe" "${HELPER}"
!macroend

; A command line /D parameter must not redirect an upgrade. The uninstaller
; also verifies both registry ownership and the files at its actual path.
!macro ReadRegistration Missing
    System::Call 'advapi32::RegOpenKeyExW(p 0x80000001, w "${RegPath}", i 0, i 0x20119, *p .r7) i.r8'
    ${If} $8 == 2
        Goto ${Missing}
    ${EndIf}
    StrCmp $8 0 0 bad
    System::Call 'advapi32::RegCloseKey(p r7)'
    ClearErrors
    ReadRegStr $0 HKCU "${RegPath}" "InstallLocation"
    ReadRegStr $1 HKCU "${RegPath}" "UninstallString"
    ReadRegStr $2 HKCU "${RegPath}" "DisplayName"
    ReadRegStr $Previous HKCU "${RegPath}" "DisplayVersion"
    IfErrors bad
    StrCmp $0 "" bad
    StrCmp $Previous "" bad
    StrCmp $1 '"$0\Uninstall.exe"' 0 bad
    StrCmp $2 "MouseRoam" 0 bad
!macroend

Function .onInit
    !insertmacro Prepare
    StrCpy $Installed 0
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\MouseRoam"
    !insertmacro ReadRegistration ready
    StrCpy $INSTDIR "$0"
    !insertmacro RunHelper owned "$INSTDIR"
    StrCmp $Result 0 0 bad
    StrCpy $Installed 1
ready:
    Return
bad:
    !insertmacro Stop "$(BadLocation)"
FunctionEnd

Function un.onInit
    !insertmacro Prepare
    !insertmacro ReadRegistration bad
    StrCmp $0 "$INSTDIR" 0 bad
    !insertmacro RunHelper owned "$INSTDIR"
    StrCmp $Result 0 0 bad
    Return
bad:
    !insertmacro Stop "$(BadLocation)"
FunctionEnd

Function UpdatePage
    ${NSD_SetText} $PathBox "$INSTDIR"
    GetDlgItem $0 $HWNDPARENT 1
    ${If} ${FileExists} "$INSTDIR\MouseRoam.exe"
        ${NSD_SetText} $0 "$(Update)"
        ${NSD_SetText} $ModeText "$(UpgradeForMe)"
    ${Else}
        ${NSD_SetText} $0 "$(^InstallBtn)"
        ${NSD_SetText} $ModeText "$(InstallForMe)"
    ${EndIf}
FunctionEnd

Function ChooseFolder
    Pop $0
    nsDialogs::SelectFolderDialog "$(Location)" "$INSTDIR"
    Pop $0
    StrCmp $0 error done
    StrCmp $0 "" done
    ${GetFileName} "$0" $1
    ${If} $1 != "MouseRoam"
    ${AndIfNot} ${FileExists} "$0\MouseRoam.exe"
        ${GetRoot} "$0" $1
        ${If} "$0" == "$1\"
            StrCpy $0 "$1"
        ${EndIf}
        StrCpy $0 "$0\MouseRoam"
    ${EndIf}
    StrCpy $INSTDIR "$0"
    Call UpdatePage
done:
FunctionEnd

Function InstallPage
    !insertmacro MUI_HEADER_TEXT "MouseRoam" "$(Tagline)"
    nsDialogs::Create 1018
    Pop $0
    StrCmp $0 error 0 +2
        Abort
    ${NSD_CreateLabel} 0 9u 100% 44u ""
    Pop $ModeText
    ${NSD_CreateLabel} 0 61u 100% 12u "$(Location)"
    Pop $0
    ${NSD_CreateText} 0 76u 100% 14u ""
    Pop $PathBox
    ${NSD_Edit_SetReadOnly} $PathBox 1
    ${If} $Installed == 0
        ${NSD_CreateBrowseButton} -86u 96u 86u 16u "$(^BrowseBtn)"
        Pop $0
        ${NSD_OnClick} $0 ChooseFolder
    ${EndIf}
    Call UpdatePage
    nsDialogs::Show
FunctionEnd

Function ValidatePage
    !insertmacro RunHelper validate "$INSTDIR"
    ${If} $Result != 0
        MessageBox MB_ICONEXCLAMATION|MB_OK "$(BadLocation)"
        Abort
    ${EndIf}
FunctionEnd

; Never force a running instance to quit. Silent installs fail closed.
!macro CloseRunning
    !insertmacro RunHelper check "$INSTDIR"
    ${If} $Result == 10
        MessageBox MB_ICONQUESTION|MB_YESNO|MB_DEFBUTTON2 "$(QuitApp)" /SD IDNO IDYES closeNow
        SetErrorLevel 1
        Abort
closeNow:
        !insertmacro RunHelper quit "$INSTDIR"
    ${EndIf}
    ${If} $Result != 0
        !insertmacro Stop "$(StillOpen)"
    ${EndIf}
!macroend

!macro RemoveFiles
    !insertmacro DeletePayload
    Delete "$CleanupRoot\Uninstall.exe"
    RMDir "$CleanupRoot"
!macroend

!macro Registration
    WriteRegStr HKCU "${RegPath}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${RegPath}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegStr HKCU "${RegPath}" "DisplayIcon" "$INSTDIR\MouseRoam.exe"
    WriteRegStr HKCU "${RegPath}" "DisplayName" "MouseRoam"
    WriteRegStr HKCU "${RegPath}" "Publisher" "MouseRoam"
    WriteRegDWORD HKCU "${RegPath}" "NoModify" 1
    WriteRegDWORD HKCU "${RegPath}" "NoRepair" 1
!macroend

!macro RemoveRegistration
    DeleteRegValue HKCU "${RegPath}" "InstallLocation"
    DeleteRegValue HKCU "${RegPath}" "UninstallString"
    DeleteRegValue HKCU "${RegPath}" "DisplayIcon"
    DeleteRegValue HKCU "${RegPath}" "DisplayName"
    DeleteRegValue HKCU "${RegPath}" "Publisher"
    DeleteRegValue HKCU "${RegPath}" "NoModify"
    DeleteRegValue HKCU "${RegPath}" "NoRepair"
    DeleteRegValue HKCU "${RegPath}" "DisplayVersion"
    DeleteRegValue HKCU "${RegPath}" "StartLinkTime"
    DeleteRegKey /ifempty HKCU "${RegPath}"
!macroend

Section "MouseRoam"
    !insertmacro RunHelper validate "$INSTDIR"
    StrCmp $Result 0 0 bad
    !insertmacro CloseRunning

    ; Use fresh siblings on the destination volume. Only swap directories
    ; after the full runtime and the uninstaller are ready.
    System::Call 'kernel32::GetCurrentProcessId() i.r0'
    StrCpy $Stage "$INSTDIR.new-$0"
    StrCpy $Backup ""
    ${GetParent} "$INSTDIR" $1
    ClearErrors
    CreateDirectory "$1"
    IfErrors failed
    System::Call 'kernel32::CreateDirectoryW(w "$Stage", p 0) i.r1'
    StrCmp $1 0 failed
    System::Call 'kernel32::GetFileAttributesW(w "$Stage") i.r1'
    IntOp $1 $1 & 0x410
    IntCmp $1 16 +1 failed failed
    ClearErrors
    SetOutPath "$Stage"
    IfErrors failed
    File /r "${PAYLOAD}/*"
    IfErrors failed
    WriteUninstaller "$Stage\Uninstall.exe"
    IfErrors failed
    SetOutPath "$PLUGINSDIR"
    IfErrors failed
    !insertmacro RunHelper pristine "$Stage"
    StrCmp $Result 0 0 failed

    !insertmacro RunHelper check "$INSTDIR"
    StrCmp $Result 0 0 discardStage
    !insertmacro RunHelper validate "$INSTDIR"
    StrCmp $Result 0 0 discardStage
    ${If} ${FileExists} "$INSTDIR\*.*"
        System::Call 'kernel32::GetCurrentProcessId() i.r0'
        ClearErrors
        Rename "$INSTDIR" "$INSTDIR.old-$0"
        IfErrors discardStage
        StrCpy $Backup "$INSTDIR.old-$0"
    ${EndIf}
    ClearErrors
    Rename "$Stage" "$INSTDIR"
    IfErrors restore
    ClearErrors
    ${If} $Installed == 0
        !insertmacro Registration
        IfErrors undoRegistration
    ${EndIf}
    WriteRegStr HKCU "${RegPath}" "DisplayVersion" "${VERSION}"
    IfErrors undoRegistration

    ; Preserve an existing (possibly user-created) shortcut. Only mark a
    ; link for uninstall if setup successfully created it.
    SetOutPath "$INSTDIR"
    ${IfNot} ${FileExists} "$SMPROGRAMS\MouseRoam.lnk"
        ClearErrors
        CreateShortcut "$SMPROGRAMS\MouseRoam.lnk" "$INSTDIR\MouseRoam.exe"
        ${IfNot} ${Errors}
            GetFileTime "$SMPROGRAMS\MouseRoam.lnk" $0 $1
            ${IfNot} ${Errors}
                WriteRegStr HKCU "${RegPath}" "StartLinkTime" "$0-$1"
            ${EndIf}
        ${EndIf}
    ${EndIf}
    !insertmacro RunHelper upgrade "$INSTDIR"
    ${If} $Result != 0
        MessageBox MB_ICONEXCLAMATION|MB_OK "$(LoginWarning)" /SD IDOK
    ${EndIf}

    ; ZIP folders and directories with extra content remain untouched.
    ${If} $Backup != ""
        RMDir "$Backup"
        ${If} ${FileExists} "$Backup\*.*"
            !insertmacro RunHelper pristine "$Backup"
            ${If} $Result == 0
                StrCpy $CleanupRoot "$Backup"
                !insertmacro RemoveFiles
            ${EndIf}
            ${If} ${FileExists} "$Backup\*.*"
                MessageBox MB_ICONINFORMATION|MB_OK "$(BackupPath)$\r$\n$Backup" /SD IDOK
            ${EndIf}
        ${EndIf}
    ${EndIf}
    ClearErrors
    SetErrorLevel 0
    Goto done
undoRegistration:
    ${If} $Installed == 0
        !insertmacro RemoveRegistration
    ${Else}
        WriteRegStr HKCU "${RegPath}" "DisplayVersion" "$Previous"
    ${EndIf}
    ClearErrors
    Rename "$INSTDIR" "$Stage"
    IfErrors report
restore:
    StrCmp $Backup "" discardStage
    ClearErrors
    Rename "$Backup" "$INSTDIR"
    IfErrors report discardStage
discardStage:
    !insertmacro RunHelper pristine "$Stage"
    ${If} $Result == 0
        StrCpy $CleanupRoot "$Stage"
        !insertmacro RemoveFiles
    ${EndIf}
    Goto failed
report:
    StrCmp $Backup "" failed
    !insertmacro Stop "$(NotComplete)$\r$\n$(BackupPath)$\r$\n$Backup"
bad:
    !insertmacro Stop "$(BadLocation)"
failed:
    !insertmacro Stop "$(NotComplete)"
done:
SectionEnd

Section "Uninstall"
    !insertmacro CloseRunning
    !insertmacro RunHelper owned "$INSTDIR"
    ${If} $Result != 0
        !insertmacro Stop "$(BadLocation)"
    ${EndIf}
    !insertmacro RunHelper remove "$INSTDIR"
    ${If} $Result != 0
        !insertmacro Stop "$(LoginWarning)"
    ${EndIf}
    SetOutPath "$PLUGINSDIR"
    ; Handle an unexpected new instance or a lock before removing the
    ; dependencies and uninstaller. Never schedule reboot-time cleanup.
    Delete "$INSTDIR\MouseRoam.exe"
    ${If} ${FileExists} "$INSTDIR\MouseRoam.exe"
        !insertmacro Stop "$(NotComplete)"
    ${EndIf}
    ClearErrors
    ReadRegStr $2 HKCU "${RegPath}" "StartLinkTime"
    GetFileTime "$SMPROGRAMS\MouseRoam.lnk" $0 $1
    ${IfNot} ${Errors}
    ${AndIf} $2 == "$0-$1"
        Delete "$SMPROGRAMS\MouseRoam.lnk"
    ${EndIf}
    StrCpy $CleanupRoot "$INSTDIR"
    !insertmacro RemoveFiles
    !insertmacro RemoveRegistration
    ClearErrors
    SetErrorLevel 0
SectionEnd
