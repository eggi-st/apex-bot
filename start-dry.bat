@echo off
REM ============================================================
REM  APEX Bot — DRY-RUN mode (eksperimen, no real money)
REM  Web UI + Bot Scheduler aktif
REM ============================================================
setlocal
title APEX Bot [DRY-RUN]
cd /d "%~dp0"

echo.
echo ==========================================
echo  APEX Bot - DRY-RUN MODE
echo ==========================================
echo  Folder: %CD%
echo  Mode  : Simulasi (tidak pakai uang real)
echo  Web   : http://localhost:3000
echo.

REM Cegah double-start — kill node process lama bila ada
tasklist /FI "IMAGENAME eq node.exe" 2>NUL | find /I "node.exe" >NUL
if not errorlevel 1 (
    echo [!] Ada proses node.exe berjalan — auto-kill dulu untuk cegah double bot
    taskkill /F /IM node.exe >NUL 2>&1
    timeout /t 2 /nobreak >NUL
    echo [OK] Process lama dibersihkan
    echo.
)

echo [*] Memulai bot...
echo     (Tekan Ctrl+C untuk berhenti dengan rapi)
echo.

call npm run web:bot:dry

REM Kalau bot crash atau exit, biarkan window terbuka untuk lihat error
echo.
echo ==========================================
echo  Bot berhenti. Tekan tombol apa saja untuk tutup window.
echo ==========================================
pause >NUL
endlocal
