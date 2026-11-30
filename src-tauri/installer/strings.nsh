; String helpers for installer.nsi (and installer-test.nsi, which checks them).
; Needs LogicLib.nsh and UNINSTALLER defined.

; ${StrContains} result needle haystack: the needle, or "" when it isn't there.
; The uninstaller has its own copy, ${un.StrContains}.
!macro StrContainsFunction UN
Function ${UN}StrContainsFn
  Exch $R1 ; needle
  Exch
  Exch $R2 ; haystack
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  StrLen $R3 $R1
  StrCpy $R4 0
  StrCpy $R5 ""
  ${Do}
    StrCpy $R6 $R2 $R3 $R4
    ${If} $R6 == ""
      ${Break}
    ${EndIf}
    ${If} $R6 == $R1
      StrCpy $R5 $R1
      ${Break}
    ${EndIf}
    IntOp $R4 $R4 + 1
  ${Loop}
  StrCpy $R1 $R5
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Exch $R1 ; the result on the stack, $R1 as it was
FunctionEnd
!macroend

!macro StrContainsCall UN OUT NEEDLE HAYSTACK
  Push "${HAYSTACK}"
  Push "${NEEDLE}"
  Call ${UN}StrContainsFn
  Pop "${OUT}"
!macroend
!define StrContains '!insertmacro StrContainsCall ""'
!define un.StrContains '!insertmacro StrContainsCall "un."'

; ${UninstallerFolder} result command: the folder of the uninstaller in an
; electron-builder uninstall command ("<folder>\Uninstall X.exe" /currentuser),
; or "" when the command doesn't run that uninstaller.
Function UninstallerFolderFn
  Exch $R8 ; the command
  Push $R4
  Push $R5
  Push $R6
  Push $R7
  StrCpy $R7 ""
  StrCpy $R6 $R8 1
  ${If} $R6 == '"'
    StrCpy $R8 $R8 "" 1
  ${EndIf}
  StrLen $R5 "${UNINSTALLER}"
  StrCpy $R4 0
  ${Do}
    StrCpy $R6 $R8 $R5 $R4
    ${If} $R6 == ""
      ${Break}
    ${EndIf}
    ${If} $R6 == "${UNINSTALLER}"
      IntOp $R4 $R4 - 1
      StrCpy $R7 $R8 $R4
      ${Break}
    ${EndIf}
    IntOp $R4 $R4 + 1
  ${Loop}
  StrCpy $R8 $R7
  Pop $R7
  Pop $R6
  Pop $R5
  Pop $R4
  Exch $R8 ; the folder on the stack, $R8 as it was
FunctionEnd
!macro UninstallerFolderCall OUT COMMAND
  Push "${COMMAND}"
  Call UninstallerFolderFn
  Pop "${OUT}"
!macroend
!define UninstallerFolder '!insertmacro UninstallerFolderCall'
