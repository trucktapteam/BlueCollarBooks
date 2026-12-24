@echo off
title BCB local tests - rollback concurrency test (reset first; see docs)
cd /d "%~dp0"
call _prereq.bat
if errorlevel 1 exit /b 1
echo Reset the database first with 3-Reset-Database.bat. Do not run until Claude has told you to.
echo Close any other program that is connected to the bcb_local_test database (pgAdmin, psql) before you start.
pause
node run-tests.mjs --stage rollback-concurrency
echo.
pause
