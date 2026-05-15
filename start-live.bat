@echo off
REM ============================================================
REM  APEX Bot — LIVE TRADING mode (UANG REAL)
REM  Web UI + Bot Scheduler aktif
REM ============================================================
setlocal
title APEX Bot [LIVE TRADING]
cd /d "%~dp0"

echo.
echo ==========================================
echo  !! APEX Bot - LIVE TRADING MODE !!
echo ==========================================
echo  Folder: %CD%
echo  Mode  : UANG REAL — order akan eksekusi ke Indodax
echo  Web   : http://localhost:3000
echo.
echo  Pastikan:
echo  - INDODAX_API_KEY dan INDODAX_API_SECRET sudah di .env
echo  - Saldo IDR cukup untuk minDeploymentIDR
echo  - Setting SL/TP/Ladder sudah benar
echo.

REM Konfirmasi user sebelum lanjut (safety untuk live)
set /p CONFIRM="Ketik 'LIVE' untuk konfirmasi mode uang real: "
if /I not "%CONFIRM%"=="LIVE" (
    echo.
    echo Dibatalkan. Tidak ada bot yang dijalankan.
    pause
    exit /b 0
)

REM Cegah double-start — kill node process lama bila ada
tasklist /FI "IMAGENAME eq node.exe" 2>NUL | find /I "node.exe" >NUL
if not errorlevel 1 (
    echo.
    echo [!] Ada proses node.exe berjalan — auto-kill dulu untuk cegah double bot
    taskkill /F /IM node.exe >NUL 2>&1
    timeout /t 2 /nobreak >NUL
    echo [OK] Process lama dibersihkan
    echo.
)

echo.
echo [*] Memulai bot LIVE...
echo     (Tekan Ctrl+C untuk berhenti dengan rapi)
echo.

call npm run web:bot

REM Kalau bot crash atau exit, biarkan window terbuka untuk lihat error
echo.
echo ==========================================
echo  Bot berhenti. Tekan tombol apa saja untuk tutup window.
echo ==========================================
pause >NUL
endlocal
