@echo off
setlocal
cd /d "%~dp0"

echo ==================================================
echo   makesth GitHub Publisher (env.local excluded)
echo ==================================================
echo.

where git >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Git is not installed. Please install Git for Windows first.
    pause
    exit /b 1
)

if not exist ".git" (
    git init -b main
)

:: Auto-configure git user.name / user.email if missing
set "GIT_NAME="
for /f "delims=" %%i in ('git config user.name 2^>nul') do set "GIT_NAME=%%i"
set "GIT_EMAIL="
for /f "delims=" %%i in ('git config user.email 2^>nul') do set "GIT_EMAIL=%%i"

if "%GIT_NAME%"=="" (
    where gh >nul 2>&1
    if not errorlevel 1 (
        for /f "delims=" %%i in ('gh api user --jq .login 2^>nul') do set "GIT_NAME=%%i"
    )
)
if "%GIT_NAME%"=="" (
    set /p "GIT_NAME=Enter Git author name (e.g. your GitHub username): "
)
if not "%GIT_NAME%"=="" git config user.name "%GIT_NAME%"

if "%GIT_EMAIL%"=="" (
    if not "%GIT_NAME%"=="" (
        set "GIT_EMAIL=%GIT_NAME%@users.noreply.github.com"
    ) else (
        set /p "GIT_EMAIL=Enter Git author email: "
    )
)
if not "%GIT_EMAIL%"=="" git config user.email "%GIT_EMAIL%"

git rm --cached env.local >nul 2>&1
git add .

echo [Check] Files to commit (env.local must NOT appear):
git status --short
echo.

git diff --cached --quiet
if errorlevel 1 (
    git commit -m "feat: initial makesth Discord MCP plugin and Agent Skill"
    if errorlevel 1 (
        echo [ERROR] git commit failed.
        pause
        exit /b 1
    )
) else (
    echo [Info] No new changes to commit.
)

where gh >nul 2>&1
if errorlevel 1 goto :manual_remote

gh auth status >nul 2>&1
if errorlevel 1 goto :manual_remote

git remote get-url origin >nul 2>&1
if errorlevel 1 (
    echo [Info] Creating public GitHub repo 'makesth' via gh CLI...
    gh repo create makesth --public --source=. --remote=origin --push
    goto :done
)
git push -u origin main
goto :done

:manual_remote
git remote get-url origin >nul 2>&1
if not errorlevel 1 goto :do_push

echo Create an empty 'makesth' repository on GitHub and paste its HTTPS URL below.
set /p "REPO_URL=GitHub repo URL: "
if "%REPO_URL%"=="" (
    echo [Canceled] No URL entered.
    pause
    exit /b 1
)
git remote add origin "%REPO_URL%"

:do_push
git push -u origin main

:done
echo.
echo ==================================================
echo   GitHub upload finished!
echo ==================================================
pause
