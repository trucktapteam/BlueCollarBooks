@echo off
title BCB local test database - setup
cd /d "%~dp0"
call _prereq.bat
if errorlevel 1 exit /b 1
node setup.mjs
echo.
pause
