; AI 앱이 연결 프로그램(vt-mcp.exe)을 켜 둔 동안에는 덮어쓰거나 지울 수 없어 업데이트가 실패한다.
; Windows는 실행 중인 파일의 이름을 바꾸는 것은 허락하므로, 옆으로 치워 두고 다음번에 지운다.
!macro MoveRunningBridge
  Delete "$INSTDIR\vt-mcp-old-*.exe"
  ${If} ${FileExists} "$INSTDIR\vt-mcp.exe"
    System::Call 'kernel32::GetTickCount()i.r0'
    Rename "$INSTDIR\vt-mcp.exe" "$INSTDIR\vt-mcp-old-$0.exe"
    Delete "$INSTDIR\vt-mcp-old-$0.exe"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro MoveRunningBridge
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro MoveRunningBridge
!macroend
