@echo off
rem Shared start-up check used by the other .bat files. Installs the one helper package (pg) the first time.
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. It is the same Node.js the BCB app already needs - install it from nodejs.org and run this again.
  pause
  exit /b 1
)
cd /d "%~dp0"
if not exist node_modules\pg\package.json (
  echo First run: installing the one helper package these tools need ^(pg, the PostgreSQL driver^)...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo The helper package could not be installed. Check your internet connection and try again.
    pause
    exit /b 1
  )
)
exit /b 0
