@echo off
title BCB local test database - reset
cd /d "%~dp0"
call _prereq.bat
if errorlevel 1 exit /b 1
node reset.mjs
echo.
pause
