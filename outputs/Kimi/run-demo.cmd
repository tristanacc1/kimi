@echo off
cd /d "%~dp0"
set "MODE=demo"
where node >nul 2>nul
if not errorlevel 1 (
  node app.mjs
) else (
  "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe" app.mjs
)
pause

