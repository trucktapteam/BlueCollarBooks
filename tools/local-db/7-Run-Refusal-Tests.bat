@echo off
title BCB local tests - migration refusal tests (reset first; see docs)
cd /d "%~dp0"
call _prereq.bat
if errorlevel 1 exit /b 1
echo Reset the database first with 3-Reset-Database.bat. Do not run until Claude has told you to.
pause
node run-tests.mjs --stage refusals
echo.
pause
