@echo off
setlocal
cd /d "%~dp0"
"%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 /win32icon:src\Workspace.ico /out:Workspace.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll /r:Microsoft.Web.WebView2.Core.dll /r:Microsoft.Web.WebView2.WinForms.dll /lib:"%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\WPF" /r:WindowsFormsIntegration.dll /r:PresentationFramework.dll /r:PresentationCore.dll /r:WindowsBase.dll /r:System.Xaml.dll /r:Microsoft.Terminal.Wpf.dll src\Workspace.cs src\Embedded.cs src\VoicePreview.cs
exit /b %errorlevel%
