@echo off
setlocal
cd /d "%~dp0"

echo ==================================================
echo   makesth Local Install and Discord Check
echo ==================================================
echo.

set "PY_CMD="
where python >nul 2>&1
if not errorlevel 1 set "PY_CMD=python"
if "%PY_CMD%"=="" (
    where py >nul 2>&1
    if not errorlevel 1 set "PY_CMD=py -3"
)

if "%PY_CMD%"=="" (
    echo [ERROR] Python 3.10+ not found. Please install Python first.
    pause
    exit /b 1
)

echo [1/4] Creating virtual environment (.venv)...
if not exist ".venv\Scripts\python.exe" (
    %PY_CMD% -m venv .venv
    if errorlevel 1 (
        echo [ERROR] Failed to create .venv.
        pause
        exit /b 1
    )
)

echo [2/4] Installing packages (mcp, httpx, pydantic, pytest)...
".venv\Scripts\python.exe" -m pip install --upgrade pip >nul
".venv\Scripts\python.exe" -m pip install -e ".[dev]"
if errorlevel 1 (
    echo [ERROR] Package installation failed. Check internet connection.
    pause
    exit /b 1
)

echo.
echo [3/4] Running unit tests...
".venv\Scripts\pytest.exe"
if errorlevel 1 (
    echo [WARN] Some tests failed. Please check the output above.
    pause
    exit /b 1
)

echo.
echo [4/4] Checking Discord connection (env.local)...
chcp 65001 >nul
".venv\Scripts\python.exe" scripts\check_discord.py

echo.
echo ==================================================
echo   Done! Use this path in your MCP config:
echo   command: %cd%\.venv\Scripts\python.exe
echo   args:    ["-m", "makesth.server"]
echo ==================================================
pause
