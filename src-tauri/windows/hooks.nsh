; AI 앱이 연결 프로그램(vt-mcp.exe)을 켜 둔 동안에는 덮어쓰거나 지울 수 없어 업데이트가 실패한다.
; Windows는 실행 중인 파일의 이름을 바꾸는 것은 허락하므로, 옆으로 치워 두고 설치한 뒤에 지운다.
; 아직 쓰고 있어 지우지 못한 것은 다음번에 지운다.

; 옆으로 치운 파일. 치우지 않았으면 비어 있다.
Var AsideBridge
Var AsideApp

!macro MoveAside name aside
  Delete "$INSTDIR\${name}-old-*.exe"
  StrCpy ${aside} ""
  ${If} ${FileExists} "$INSTDIR\${name}.exe"
    System::Call 'kernel32::GetTickCount()i.r0'
    ClearErrors
    Rename "$INSTDIR\${name}.exe" "$INSTDIR\${name}-old-$0.exe"
    ${IfNot} ${Errors}
      StrCpy ${aside} "$INSTDIR\${name}-old-$0.exe"
    ${EndIf}
  ${EndIf}
  ClearErrors
!macroend

!macro DeleteAside aside
  ${If} ${aside} != ""
    Delete "${aside}"
    ClearErrors
  ${EndIf}
!macroend

; 설치하지 못했으면 쓰던 파일을 제자리에 돌려놓는다.
!macro RestoreAside name aside
  ${If} ${aside} != ""
  ${AndIfNot} ${FileExists} "$INSTDIR\${name}.exe"
    Rename "${aside}" "$INSTDIR\${name}.exe"
  ${EndIf}
!macroend

; Tauri의 설치 프로그램은 앱 파일을 열고 있는 프로그램이 하나라도 있으면 앱이 켜진 것으로 본다.
; 백신이나 Windows 서비스가 잠깐 열고 있으면 끌 권한이 없다며 설치를 멈춘다.
; (https://github.com/tauri-apps/tauri/issues/16809)
; 그래서 앱이 정말 꺼져 있으면 앱 파일도 옆으로 치운다. 켜져 있으면 그대로 두어, 닫을지 묻게 한다.
!macro MoveClosedApp
  StrCpy $AsideApp ""
  StrCpy $1 0
  ${Do}
    nsis_tauri_utils::FindProcess "${MAINBINARYNAME}.exe"
    Pop $0
    ${If} $0 <> 0
      !insertmacro MoveAside "${MAINBINARYNAME}" $AsideApp
      ${ExitDo}
    ${EndIf}
    ; 앱 안에서 업데이트하면 앱이 꺼지는 중일 수 있다. 5초까지 기다린다.
    ${If} $UpdateMode <> 1
    ${OrIf} $1 >= 50
      ${ExitDo}
    ${EndIf}
    Sleep 100
    IntOp $1 $1 + 1
  ${Loop}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro MoveAside "vt-mcp" $AsideBridge
  !insertmacro MoveClosedApp
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro DeleteAside $AsideBridge
  !insertmacro DeleteAside $AsideApp
!macroend

Function .onInstFailed
  !insertmacro RestoreAside "vt-mcp" $AsideBridge
  ; MAINBINARYNAME은 이 파일을 읽은 뒤에 정해져 함수 안에서는 쓸 수 없다.
  !insertmacro RestoreAside "visual-terminal" $AsideApp
FunctionEnd

; 폴더까지 지워지도록 바로 지운다.
!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro MoveAside "vt-mcp" $AsideBridge
  !insertmacro DeleteAside $AsideBridge
  !insertmacro MoveClosedApp
  !insertmacro DeleteAside $AsideApp
!macroend
