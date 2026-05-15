@echo off
REM ============================================================
REM  APEX Bot | WEB UI ONLY (tanpa scheduler bot)
REM  Untuk lihat dashboard / history / manual control.
REM  Bot TIDAK akan auto-trade. Pakai start-dry.bat atau
REM  start-live.bat kalau mau bot aktif trading otomatis.
REM ============================================================
setlocal
title APEX Web UI
cd /d "%~dp0"

echo.
echo ==========================================
echo  APEX Bot - WEB UI ONLY
echo ==========================================
echo  Folder    : %CD%
echo  Mode      : Dashboard saja (bot tidak auto-trade)
echo  Web URL   : http://localhost:3000
echo.
echo  Untuk auto-trading, pakai:
echo    start-dry.bat   (dry-run, simulasi)
echo    start-live.bat  (uang real)
echo.

REM Cegah double-start | kill node process lama bila ada
tasklist /FI "IMAGENAME eq node.exe" 2>NUL | find /I "node.exe" >NUL
if not errorlevel 1 (
    echo [!] Ada proses node.exe berjalan | auto-kill dulu untuk cegah konflik
    taskkill /F /IM node.exe >NUL 2>&1
    timeout /t 2 /nobreak >NUL
    echo [OK] Process lama dibersihkan
    echo.
)

echo [*] Memulai web server...
echo     (Tekan Ctrl+C untuk berhenti dengan rapi)
echo.

call npm run web

REM Kalau server crash atau exit, biarkan window terbuka untuk lihat error
echo.
echo ==========================================
echo  Web server berhenti. Tekan tombol apa saja untuk tutup window.
echo ==========================================
pause >NUL
endlocal
