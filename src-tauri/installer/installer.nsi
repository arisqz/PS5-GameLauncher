; PS5 Game Launcher setup (the Rust build). Built by scripts/build-rust.js:
;   makensis /DVERSION=x.y.z /DSTAGE=<folder with the files> /DOUT=<setup.exe> installer.nsi
;
; It installs like the Electron version's setup did, so one replaces the other
; in place: per user, into %LOCALAPPDATA%\Programs\PS5 Game Launcher (or where
; the Electron version is), the same program name (shortcuts, "Start with
; Windows" and Windows' graphics setting keep pointing at it), the same
; uninstaller name (the in-app updater looks for it), the Extras page, and
; silent updates: Setup.exe /S --updated --force-run.

Unicode true
SetCompressor /SOLID lzma
RequestExecutionLevel user
ManifestDPIAware true

!include MUI2.nsh
!include nsDialogs.nsh
!include LogicLib.nsh
!include FileFunc.nsh

!define PRODUCT_NAME "PS5 Game Launcher"
!define PUBLISHER "Aris"
!define EXE "PS5 Game Launcher.exe"
!define UNINSTALLER "Uninstall PS5 Game Launcher.exe"
!define UNINST_ROOT "Software\Microsoft\Windows\CurrentVersion\Uninstall"
!define UNINST_KEY "${UNINST_ROOT}\PS5GameLauncher"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!ifndef VERSION
  !define VERSION "0.0.0"
!endif

Name "${PRODUCT_NAME}"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\${PRODUCT_NAME}"
BrandingText "${PRODUCT_NAME} ${VERSION}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT_NAME}"
VIAddVersionKey "CompanyName" "${PUBLISHER}"
VIAddVersionKey "LegalCopyright" "Copyright © 2026 ${PUBLISHER}"
VIAddVersionKey "FileDescription" "${PRODUCT_NAME} Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

!define MUI_ICON "${STAGE}\icons\icon.ico"
!define MUI_UNICON "${STAGE}\icons\icon.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Run ${PRODUCT_NAME}"
!define MUI_FINISHPAGE_RUN_FUNCTION RunApp

Var Updated
Var ForceRun
Var ExtraHidHide
Var ExtraViiper
Var ExtraObs
Var ExtraYtDlp
Var ExtraBoxHidHide
Var ExtraBoxViiper
Var ExtraBoxObs
Var ExtraBoxYtDlp

!insertmacro MUI_PAGE_DIRECTORY
Page custom ExtrasPageShow ExtrasPageLeave
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"

; ---- Helpers ----

!include "strings.nsh"
!insertmacro StrContainsFunction ""
!insertmacro StrContainsFunction "un."

; The Electron version's install folder, or "". electron-builder lists it in
; Apps under a GUID key named "PS5 Game Launcher <version>", with the folder
; only in its uninstall command (see UninstallerFolder in strings.nsh).
Function FindElectronInstall
  Push $0
  Push $1
  Push $2
  StrCpy $0 0
  StrCpy $2 ""
  ${Do}
    EnumRegKey $1 HKCU "${UNINST_ROOT}" $0
    ${If} $1 == ""
      ${Break}
    ${EndIf}
    IntOp $0 $0 + 1
    ${If} $1 == "PS5GameLauncher"
      ${Continue}
    ${EndIf}
    ReadRegStr $R9 HKCU "${UNINST_ROOT}\$1" "DisplayName"
    StrCpy $R9 $R9 17
    ${If} $R9 != "${PRODUCT_NAME}"
      ${Continue}
    ${EndIf}
    ReadRegStr $R8 HKCU "${UNINST_ROOT}\$1" "UninstallString"
    ${UninstallerFolder} $2 $R8
    ${If} $2 != ""
      ${Break}
    ${EndIf}
  ${Loop}
  StrCpy $R6 $2
  Pop $2
  Pop $1
  Pop $0
  Push $R6
FunctionEnd

; Removes the Electron version's Apps entry (see FindElectronInstall).
Function RemoveElectronEntry
  StrCpy $0 0
  ${Do}
    EnumRegKey $1 HKCU "${UNINST_ROOT}" $0
    ${If} $1 == ""
      ${Break}
    ${EndIf}
    ReadRegStr $R9 HKCU "${UNINST_ROOT}\$1" "DisplayName"
    StrCpy $R9 $R9 17
    ReadRegStr $R8 HKCU "${UNINST_ROOT}\$1" "UninstallString"
    ${StrContains} $R7 "${UNINSTALLER}" $R8
    ${If} $1 != "PS5GameLauncher"
    ${AndIf} $R9 == "${PRODUCT_NAME}"
    ${AndIf} $R7 != ""
      ; electron-builder also keeps the folder under Software\<its GUID>.
      ReadRegStr $R6 HKCU "Software\$1" "InstallLocation"
      ${If} $R6 == $INSTDIR
        DeleteRegKey HKCU "Software\$1"
      ${EndIf}
      DeleteRegKey HKCU "${UNINST_ROOT}\$1"
      ${Continue}
    ${EndIf}
    IntOp $0 $0 + 1
  ${Loop}
FunctionEnd

Function .onInit
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "--updated" $R1
  ${IfNot} ${Errors}
    StrCpy $Updated 1
  ${EndIf}
  ClearErrors
  ${GetOptions} $R0 "--force-run" $R1
  ${IfNot} ${Errors}
    StrCpy $ForceRun 1
  ${EndIf}
  ; Where it is installed already: this setup's own entry, else the Electron version's.
  ReadRegStr $R2 HKCU "${UNINST_KEY}" "InstallLocation"
  ${If} $R2 == ""
    Call FindElectronInstall
    Pop $R2
  ${EndIf}
  ${If} $R2 != ""
    StrCpy $INSTDIR $R2
  ${EndIf}
FunctionEnd

; ---- Extras: programs some features need (as the Electron setup) ----

Function ExtrasPageShow
  ${If} $Updated == 1
    Abort
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "Extras" "Programs that some features of ${PRODUCT_NAME} need."
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 20u "Tick what you'd like installed. Each one is downloaded from its official GitHub page at the end of setup, so an internet connection is needed."
  Pop $0

  ${NSD_CreateCheckbox} 0 22u 100% 11u "HidHide - hides your real controller from games"
  Pop $ExtraBoxHidHide
  ${NSD_CreateLabel} 13u 33u -13u 10u "For Controller in Games (no double input). Installs a driver."
  Pop $0

  ${NSD_CreateCheckbox} 0 46u 100% 11u "VIIPER - the virtual controller games see (with USBIP)"
  Pop $ExtraBoxViiper
  ${NSD_CreateLabel} 13u 57u -13u 10u "For Controller in Games. Starts with Windows. Installs a driver."
  Pop $0

  ${NSD_CreateCheckbox} 0 70u 100% 11u "OBS Studio - records clips, screenshots and gameplay"
  Pop $ExtraBoxObs
  ${NSD_CreateLabel} 13u 81u -13u 10u "For Settings > Captures. Runs hidden in the background while you play."
  Pop $0

  ${NSD_CreateCheckbox} 0 94u 100% 11u "yt-dlp - game theme music from YouTube"
  Pop $ExtraBoxYtDlp
  ${NSD_CreateLabel} 13u 105u -13u 10u "For Settings > Sound > Game Theme Music. A small program, no driver."
  Pop $0

  ${NSD_CreateLabel} 0 120u 100% 20u "Windows asks for permission to install drivers, and a restart may be needed afterwards. You can also install these later (User Guide > Controller in Games, Settings > Sound)."
  Pop $0

  ; Already installed: listed, but there is nothing to do.
  ReadRegStr $1 HKLM "SYSTEM\CurrentControlSet\Services\HidHide" "ImagePath"
  ${If} $1 != ""
    ${NSD_SetText} $ExtraBoxHidHide "HidHide - already installed"
    EnableWindow $ExtraBoxHidHide 0
  ${ElseIf} $ExtraHidHide == ${BST_CHECKED}
    ${NSD_Check} $ExtraBoxHidHide
  ${EndIf}

  ReadRegStr $1 HKCU "${UNINST_ROOT}\VIIPER" "DisplayVersion"
  ${If} $1 != ""
    ${NSD_SetText} $ExtraBoxViiper "VIIPER - already installed"
    EnableWindow $ExtraBoxViiper 0
  ${ElseIf} $ExtraViiper == ${BST_CHECKED}
    ${NSD_Check} $ExtraBoxViiper
  ${EndIf}

  ReadRegStr $1 HKLM "SOFTWARE\OBS Studio" ""
  ${If} $1 == ""
    SetRegView 32
    ReadRegStr $1 HKLM "${UNINST_ROOT}\OBS Studio" "DisplayVersion"
    SetRegView 64
  ${EndIf}
  ${If} $1 != ""
    ${NSD_SetText} $ExtraBoxObs "OBS Studio - already installed"
    EnableWindow $ExtraBoxObs 0
  ${ElseIf} $ExtraObs == ${BST_CHECKED}
    ${NSD_Check} $ExtraBoxObs
  ${EndIf}

  ; yt-dlp lives in the launcher's data folder (src-tauri/src/ytdlp.rs).
  ${If} ${FileExists} "$APPDATA\${PRODUCT_NAME}\tools\yt-dlp.exe"
    ${NSD_SetText} $ExtraBoxYtDlp "yt-dlp - already installed"
    EnableWindow $ExtraBoxYtDlp 0
  ${ElseIf} $ExtraYtDlp == ${BST_CHECKED}
    ${NSD_Check} $ExtraBoxYtDlp
  ${EndIf}

  nsDialogs::Show
FunctionEnd

Function ExtrasPageLeave
  ${NSD_GetState} $ExtraBoxHidHide $ExtraHidHide
  ${NSD_GetState} $ExtraBoxViiper $ExtraViiper
  ${NSD_GetState} $ExtraBoxObs $ExtraObs
  ${NSD_GetState} $ExtraBoxYtDlp $ExtraYtDlp
FunctionEnd

; ---- Closing a running launcher ----

!macro CloseLauncher UN
Function ${UN}CloseLauncher
  ; find exits 0 when tasklist lists the launcher.
  nsExec::Exec 'cmd /c tasklist /FI "IMAGENAME eq ${EXE}" /NH | find /I "${EXE}"'
  Pop $0
  ${If} $0 == 0
    ${If} $Updated != 1
      MessageBox MB_OKCANCEL|MB_ICONINFORMATION "${PRODUCT_NAME} is running. Select OK to close it." /SD IDOK IDOK +2
      Quit
    ${EndIf}
    nsExec::Exec 'taskkill /IM "${EXE}" /T'
    Sleep 2500
    nsExec::Exec 'taskkill /IM "${EXE}" /T /F'
  ${EndIf}
  ; The helper resumes a paused game and ends by itself once the launcher is gone.
  nsExec::Exec 'taskkill /IM "syshelper.exe" /T'
  Sleep 500
FunctionEnd
!macroend
!insertmacro CloseLauncher ""
!insertmacro CloseLauncher "un."

; ---- Install ----

Section "Install"
  SetOutPath "$INSTDIR"
  Call CloseLauncher

  ; Replacing the Electron version in the same folder: its files and its
  ; Apps entry go (settings, library and artwork are in %APPDATA% and stay).
  ${If} ${FileExists} "$INSTDIR\resources\app.asar"
    DetailPrint "Removing the previous version's files..."
    RMDir /r "$INSTDIR\resources"
    RMDir /r "$INSTDIR\locales"
    Delete "$INSTDIR\*.pak"
    Delete "$INSTDIR\*.dll"
    Delete "$INSTDIR\*.bin"
    Delete "$INSTDIR\*.dat"
    Delete "$INSTDIR\*.json"
    Delete "$INSTDIR\LICENSE*"
    Call RemoveElectronEntry
  ${EndIf}

  File "${STAGE}\${EXE}"
  File "${STAGE}\syshelper.exe"
  File /nonfatal "${STAGE}\libVIIPER.dll"
  File /nonfatal "${STAGE}\Concentus.dll"
  SetOutPath "$INSTDIR\licenses"
  File /nonfatal "${STAGE}\licenses\*.txt"
  SetOutPath "$INSTDIR\icons"
  File "${STAGE}\icons\icon.ico"
  ; The PS5 files (scripts/build-rust.js stages them): this version's set
  ; whole, so none of an older one's are left over.
  RMDir /r "$INSTDIR\ps5assets"
  SetOutPath "$INSTDIR\ps5assets"
  File /nonfatal /r "${STAGE}\ps5assets\*.*"
  ; (back to the install folder: shortcuts take $OUTDIR as their working folder)
  SetOutPath "$INSTDIR"
  ; The first Rust builds kept these next to the exe.
  Delete "$INSTDIR\libVIIPER-licenses.txt"
  Delete "$INSTDIR\Concentus-license.txt"
  Delete "$INSTDIR\icon.ico"

  WriteUninstaller "$INSTDIR\${UNINSTALLER}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${EXE},0"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\${UNINSTALLER}"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\${UNINSTALLER}" /S'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" "$0"

  ; Shortcuts: made on a new install; an update only refreshes the ones there.
  ${If} $Updated != 1
  ${OrIf} ${FileExists} "$DESKTOP\${PRODUCT_NAME}.lnk"
    CreateShortCut "$DESKTOP\${PRODUCT_NAME}.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\${EXE}" 0
  ${EndIf}
  ${If} $Updated != 1
  ${OrIf} ${FileExists} "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
    CreateShortCut "$SMPROGRAMS\${PRODUCT_NAME}.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\${EXE}" 0
  ${EndIf}

  ; WebView2 (part of Windows 11; an old Windows 10 may lack it) and the ticked extras.
  StrCpy $R0 ""
  ReadRegStr $1 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ReadRegStr $2 HKCU "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ${If} $1 == ""
  ${OrIf} $1 == "0.0.0.0"
    ${If} $2 == ""
    ${OrIf} $2 == "0.0.0.0"
      StrCpy $R0 "$R0 -WebView2"
    ${EndIf}
  ${EndIf}
  ${If} $ExtraHidHide == ${BST_CHECKED}
    StrCpy $R0 "$R0 -HidHide"
  ${EndIf}
  ${If} $ExtraViiper == ${BST_CHECKED}
    StrCpy $R0 "$R0 -Viiper"
  ${EndIf}
  ${If} $ExtraObs == ${BST_CHECKED}
    StrCpy $R0 "$R0 -Obs"
  ${EndIf}
  ${If} $ExtraYtDlp == ${BST_CHECKED}
    StrCpy $R0 '$R0 -YtDlp -ToolsDir "$APPDATA\${PRODUCT_NAME}\tools"'
  ${EndIf}
  ${If} $R0 != ""
    InitPluginsDir
    File "/oname=$PLUGINSDIR\deps.ps1" "${__FILEDIR__}\..\..\build\deps.ps1"
    DetailPrint "Installing extras..."
    ; 64-bit PowerShell (this setup program itself is 32-bit).
    StrCpy $R1 "$WINDIR\SysNative\WindowsPowerShell\v1.0\powershell.exe"
    ${IfNot} ${FileExists} "$R1"
      StrCpy $R1 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    ${EndIf}
    nsExec::ExecToLog '"$R1" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\deps.ps1"$R0'
    Pop $R2
    ; deps.ps1 exit code: bit 1 = something failed, bit 2 = restart needed
    ${If} $R2 == "error"
    ${OrIf} $R2 == "timeout"
      StrCpy $R2 1
    ${EndIf}
    IntOp $R3 $R2 & 1
    ${If} $R3 <> 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "Some extras couldn't be installed (Show details lists why). You can install them later: User Guide > Controller in Games, or Settings > Sound for yt-dlp." /SD IDOK
    ${EndIf}
    IntOp $R3 $R2 & 2
    ${If} $R3 <> 0
      MessageBox MB_YESNO|MB_ICONQUESTION "Windows needs a restart to finish installing the controller drivers.$\r$\n$\r$\nRestart now?" /SD IDNO IDNO +2
      Reboot
    ${EndIf}
  ${EndIf}

  ; A silent update starts the launcher again when it's done.
  ${If} $ForceRun == 1
    Exec '"$INSTDIR\${EXE}"'
  ${EndIf}
SectionEnd

Function RunApp
  Exec '"$INSTDIR\${EXE}"'
FunctionEnd

; ---- Uninstall (the settings, library and artwork in %APPDATA% stay) ----

Section "Uninstall"
  Call un.CloseLauncher
  Delete "$INSTDIR\${EXE}"
  Delete "$INSTDIR\syshelper.exe"
  Delete "$INSTDIR\libVIIPER.dll"
  Delete "$INSTDIR\Concentus.dll"
  Delete "$INSTDIR\licenses\libVIIPER-licenses.txt"
  Delete "$INSTDIR\licenses\Concentus-license.txt"
  RMDir "$INSTDIR\licenses"
  Delete "$INSTDIR\icons\icon.ico"
  RMDir "$INSTDIR\icons"
  RMDir /r "$INSTDIR\ps5assets"
  Delete "$INSTDIR\libVIIPER-licenses.txt"
  Delete "$INSTDIR\Concentus-license.txt"
  Delete "$INSTDIR\icon.ico"
  Delete "$INSTDIR\${UNINSTALLER}"
  RMDir "$INSTDIR"
  Delete "$DESKTOP\${PRODUCT_NAME}.lnk"
  Delete "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
  DeleteRegKey HKCU "${UNINST_KEY}"
  ; "Start with Windows" (this version's entry, or one the Electron version made).
  StrCpy $0 0
  ${Do}
    EnumRegValue $1 HKCU "${RUN_KEY}" $0
    ${If} $1 == ""
      ${Break}
    ${EndIf}
    ReadRegStr $2 HKCU "${RUN_KEY}" $1
    ${un.StrContains} $3 "$INSTDIR\${EXE}" $2
    ${If} $3 != ""
      DeleteRegValue HKCU "${RUN_KEY}" $1
      ${Continue}
    ${EndIf}
    IntOp $0 $0 + 1
  ${Loop}
SectionEnd
