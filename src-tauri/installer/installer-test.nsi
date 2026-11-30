; Checks the setup's string helpers (strings.nsh) on sample strings; writes
; the results to RESULT and changes nothing else. Built and run by hand:
;   makensis /DOUT=<test.exe> /DRESULT=<results.txt> installer-test.nsi
Unicode true
!include LogicLib.nsh
!define UNINSTALLER "Uninstall PS5 Game Launcher.exe"
!include "strings.nsh"
!insertmacro StrContainsFunction ""

Name "Setup string helpers test"
OutFile "${OUT}"
RequestExecutionLevel user
SilentInstall silent

!macro Check LABEL GOT WANT
  ${If} "${GOT}" == "${WANT}"
    FileWrite $9 "ok   ${LABEL}$\r$\n"
  ${Else}
    FileWrite $9 "FAIL ${LABEL}: [${GOT}] wanted [${WANT}]$\r$\n"
  ${EndIf}
!macroend

Section
  FileOpen $9 "${RESULT}" w
  StrCpy $R1 r1
  StrCpy $R2 r2
  StrCpy $R3 r3
  StrCpy $R4 r4
  StrCpy $R5 r5
  StrCpy $R6 r6
  StrCpy $R7 r7
  StrCpy $R8 r8

  ; (Samples go in through a register, as the setup reads them from the registry.)
  StrCpy $1 '"C:\Users\Someone\AppData\Local\Programs\PS5 Game Launcher\Uninstall PS5 Game Launcher.exe" /currentuser'
  ${UninstallerFolder} $0 $1
  !insertmacro Check "folder, quoted with /currentuser" $0 "C:\Users\Someone\AppData\Local\Programs\PS5 Game Launcher"
  StrCpy $1 'D:\Games\Launcher\Uninstall PS5 Game Launcher.exe'
  ${UninstallerFolder} $0 $1
  !insertmacro Check "folder, unquoted" $0 "D:\Games\Launcher"
  StrCpy $1 '"C:\Other App\Uninstall Other.exe" /S'
  ${UninstallerFolder} $0 $1
  !insertmacro Check "other program's uninstaller" $0 ""
  StrCpy $1 ''
  ${UninstallerFolder} $0 $1
  !insertmacro Check "empty command" $0 ""

  StrCpy $1 '"D:\x\Uninstall PS5 Game Launcher.exe" /currentuser'
  ${StrContains} $0 "${UNINSTALLER}" $1
  !insertmacro Check "contains" $0 "${UNINSTALLER}"
  StrCpy $1 'C:\Program Files\Other\uninstall.exe'
  ${StrContains} $0 "${UNINSTALLER}" $1
  !insertmacro Check "doesn't contain" $0 ""
  StrCpy $1 '"C:\Inst\PS5 Game Launcher.exe"'
  StrCpy $2 'C:\Inst\PS5 Game Launcher.exe'
  ${StrContains} $0 $2 $1
  !insertmacro Check "Run entry with quotes" $0 $2

  !insertmacro Check "R1 kept" $R1 r1
  !insertmacro Check "R2 kept" $R2 r2
  !insertmacro Check "R3 kept" $R3 r3
  !insertmacro Check "R4 kept" $R4 r4
  !insertmacro Check "R5 kept" $R5 r5
  !insertmacro Check "R6 kept" $R6 r6
  !insertmacro Check "R7 kept" $R7 r7
  !insertmacro Check "R8 kept" $R8 r8
  FileClose $9
SectionEnd
