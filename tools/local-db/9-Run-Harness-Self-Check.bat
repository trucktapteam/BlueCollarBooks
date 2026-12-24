@echo off
title BCB local tests - test harness self-check (changes nothing in the database)
cd /d "%~dp0"
call _prereq.bat
if errorlevel 1 exit /b 1
echo This checks the TEST HARNESS only. It runs two child runs that FAIL ON PURPOSE and verifies they are reported as failures.
echo Do not run until Claude has told you to. Close any other program connected to bcb_local_test first.
pause
node run-tests.mjs --stage rollback-concurrency-selfcheck
echo.
pause
