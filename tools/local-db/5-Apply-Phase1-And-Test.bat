@echo off
title BCB local tests - customer refund Phase 1 (DO NOT RUN until approved)
cd /d "%~dp0"
call _prereq.bat
if errorlevel 1 exit /b 1
echo DO NOT RUN THIS until Claude has told you the baseline results were reviewed and approved.
echo Close this window now if you were not told to run it.
pause
node run-tests.mjs --stage phase1
echo.
pause
