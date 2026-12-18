@echo off
rem Builds syshelper.exe with the C# compiler that ships with Windows (.NET Framework 4.x).
setlocal
set FW=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319
set WM=%WINDIR%\System32\WinMetadata
cd /d "%~dp0"
rem Concentus.dll (scripts/fetch-concentus.js): the Opus encoder for a DualSense speaker on Bluetooth.
set OPUS=
if exist Concentus.dll set OPUS=/r:Concentus.dll /define:OPUS
set OUTPUT=/out:syshelper.exe
if "%~1"=="test-layout" set OUTPUT=/out:..\..\dist\PadLayoutTests.exe /main:PS5GameLauncher.PadLayoutTests ..\..\tests\PadLayoutTests.cs
"%FW%\csc.exe" /nologo /codepage:65001 /optimize+ /target:exe /platform:x64 %OUTPUT% ^
  /r:"%WM%\Windows.Foundation.winmd" /r:"%WM%\Windows.Media.winmd" /r:"%WM%\Windows.Storage.winmd" /r:"%WM%\Windows.Devices.winmd" ^
  /r:"%WM%\Windows.Graphics.winmd" /r:"%WM%\Windows.Security.winmd" ^
  /r:"%WM%\Windows.ApplicationModel.winmd" /r:"%WM%\Windows.Management.winmd" /r:"%WM%\Windows.System.winmd" ^
  /r:"%FW%\System.Runtime.dll" /r:"%FW%\System.Runtime.InteropServices.WindowsRuntime.dll" ^
  /r:System.Web.Extensions.dll /r:System.Management.dll %OPUS% ^
  syshelper.cs PadLayout.cs
