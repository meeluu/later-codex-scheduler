@echo off
cd /d "%~dp0"
if defined LATER_WORKBUDDY_CLI goto connect
if exist ".local\workbuddy-cli\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy" goto connect
call npm install --prefix ".local\workbuddy-cli" --no-save --no-package-lock --no-audit --no-fund @tencent-ai/codebuddy-code@2.176.0
if errorlevel 1 goto failed
:connect
node connect-workbuddy.mjs
if not errorlevel 1 exit /b 0
:failed
pause
exit /b 1
