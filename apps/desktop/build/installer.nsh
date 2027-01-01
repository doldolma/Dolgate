; 앱을 지울 때 앱이 내려받은 Codex 도 지운다(src/main/ai/codex-runtime.ts 의 downloadsDirectory).
; 업데이트도 옛 버전을 이 제거 프로그램으로 지우므로, 그때는 남긴다.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    RMDir /r "$LOCALAPPDATA\dolgate-codex"
  ${endIf}
!macroend
