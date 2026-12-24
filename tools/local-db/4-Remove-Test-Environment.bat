@echo off
title BCB local test environment - remove
cd /d "%~dp0"
call _prereq.bat
if errorlevel 1 exit /b 1
node uninstall.mjs
echo.
pause
