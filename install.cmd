@echo off
setlocal
rem ===========================================================================
rem  Tide - one-click installer launcher (double-click this file)
rem
rem  WHY THE FILENAME IS ASCII TOO:
rem    it was briefly named an-zhuang.cmd in Chinese. Double-click worked, but
rem    cmd.exe resolves a command line using the console code page, so
rem    "<chinese>.cmd" is unresolvable from a terminal running code page 65001.
rem    It would also have been the only non-ASCII filename in the whole package.
rem
rem  WHY THIS FILE IS PURE ASCII (decision #100):
rem    cmd.exe parses a .cmd using the *current console code page*. On a machine
rem    whose code page is not UTF-8 (936/GBK is the common Chinese default),
rem    any non-ASCII byte in here is decoded wrong and the script breaks in ways
rem    that look nothing like an encoding problem. So: every user-facing Chinese
rem    line lives in scripts\install.ps1, which PowerShell reads as UTF-8
rem    (that file carries a BOM, also required by decision #100).
rem
rem  WHY THIS FILE HAS NO BOM:
rem    cmd.exe would try to execute the three BOM bytes as a command and print
rem    something like "'..@echo' is not recognized" before doing anything.
rem
rem  WHY -NoProfile:
rem    a user profile that writes to stdout, or sets a strict ErrorActionPreference,
rem    can break the installer in ways that are very hard to diagnose.
rem ===========================================================================

set "TIDE_DIR=%~dp0"
set "PS1=%TIDE_DIR%scripts\install.ps1"

if not exist "%PS1%" (
    echo.
    echo   [X] Cannot find: %PS1%
    echo       Keep this file inside the Tide folder. Do not copy it out alone.
    echo.
    pause
    exit /b 70
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%" %*
set "CODE=%ERRORLEVEL%"

echo.
if not "%CODE%"=="0" echo   [X] Installer exited with code %CODE%
echo.
rem  Always pause: on a double-click the window would otherwise vanish and the
rem  user would never see whether it worked.
pause
exit /b %CODE%
