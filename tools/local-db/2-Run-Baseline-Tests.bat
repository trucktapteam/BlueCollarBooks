@echo off
title BCB local tests - baseline (before the refund migration)
cd /d "%~dp0"
call _prereq.bat
if errorlevel 1 exit /b 1
node run-tests.mjs --stage baseline
echo The summary is also saved in the local-test-results folder ^(LATEST-SUMMARY.txt^).
echo.
pause
