Unicode true
!include "MUI2.nsh"
!include "x64.nsh"

Name "Workspace"
OutFile "${Stage}\Workspace-Setup-x64.exe"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\Workspace-Tauri"
Icon "icons\icon.ico"
SetCompressor /SOLID lzma
ShowInstDetails show

!define MUI_ABORTWARNING
!define MUI_ICON "icons\icon.ico"
!define MUI_WELCOMEPAGE_TITLE "安装 Workspace"
!define MUI_WELCOMEPAGE_TEXT "请先退出已打开的 Workspace。安装程序会在桌面创建“Workspace (Tauri)”快捷方式，保留旧版目录。原窗口布局不会自动导入。$\r$\n$\r$\n本地终端使用 PowerShell，直连聊天可沿用本机已配对的设备。WSL 仅用于兼容终端和语音。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\Workspace.exe"
!define MUI_FINISHPAGE_RUN_TEXT "打开 Workspace"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "需要 64 位 Windows。"
    Abort
  ${EndIf}
FunctionEnd

!include "${Stage}\payload.nsh"

Section
  !insertmacro InstallPayload
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\Workspace (Tauri).lnk" "$INSTDIR\Workspace.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\WorkspaceTauri" "DisplayName" "Workspace"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\WorkspaceTauri" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\WorkspaceTauri" "DisplayIcon" "$INSTDIR\Workspace.exe"
SectionEnd

Section "Uninstall"
  Delete "$DESKTOP\Workspace (Tauri).lnk"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\WorkspaceTauri"
  !insertmacro RemovePayload
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
