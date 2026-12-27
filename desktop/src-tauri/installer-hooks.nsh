; Extra installer steps: offer to start SupportMain when the
; person signs in to Windows. The same switch is in the app (its window and tray menu); both
; use the "SupportMain" value under the user's Run key, so they stay in step.
;
; An update (the app updating itself, silently, with /UPDATE) must keep whatever the person
; chose: it never asks and never adds or removes the Run value.

!macro NSIS_HOOK_POSTINSTALL
  ${If} $UpdateMode = 1
    Goto supportmain_no_autostart
  ${EndIf}
  MessageBox MB_YESNO|MB_ICONQUESTION "Start SupportMain automatically when you sign in to Windows?" /SD IDNO IDNO supportmain_no_autostart
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "SupportMain" '"$INSTDIR\${MAINBINARYNAME}.exe" --autostart'
  supportmain_no_autostart:
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "SupportMain"
  ${EndIf}
!macroend
