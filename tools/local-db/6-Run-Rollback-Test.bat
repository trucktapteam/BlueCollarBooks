@echo off
title BCB local tests - rollback test (reset first; see docs)
cd /d "%~dp0"
call _prereq.bat
if errorlevel 1 exit /b 1
echo DO NOT RUN THIS until Claude has told you to. Reset the database first with 3-Reset-Database.bat.
pause
node run-tests.mjs --stage rollback
echo.
pause
