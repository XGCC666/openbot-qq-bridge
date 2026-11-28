@echo off
setlocal
set "root=%~dp0"
set "node=%ProgramFiles%\nodejs\node.exe"
set "npm=%ProgramFiles%\nodejs\npm.cmd"
set "csc=%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%node%" goto requirements
if not exist "%npm%" goto requirements
"%node%" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)"
if errorlevel 1 goto requirements
if exist "%root%qq-transport\node_modules\@tencent-connect\qqbot-nodejs\package.json" if exist "%root%qq-transport\node_modules\ws\package.json" goto build
call "%npm%" --prefix "%root%qq-transport" ci --omit=dev --ignore-scripts --no-audit --no-fund
if errorlevel 1 goto failed

:build
set "launcher=%root%launcher"
if exist "%launcher%\OpenBotQQLauncher.exe" goto shortcuts
if not exist "%csc%" goto requirements
"%csc%" /nologo /target:winexe /codepage:65001 /optimize+ /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:Microsoft.CSharp.dll "/out:%launcher%\OpenBotQQLauncher.exe" "%launcher%\Start-Bridge.cs" "%launcher%\ShortcutInstaller.cs"
if errorlevel 1 goto failed

:shortcuts
if /i "%~1"=="--prepare" exit /b 0
start "" /wait "%launcher%\OpenBotQQLauncher.exe" --install
if errorlevel 1 goto failed
exit /b 0

:requirements
echo Install Node.js 24 or later at the default location and use 64-bit Windows.
if /i not "%~1"=="--prepare" pause
exit /b 1

:failed
echo Setup did not finish. See the message above and the README.
if /i not "%~1"=="--prepare" pause
exit /b 1
