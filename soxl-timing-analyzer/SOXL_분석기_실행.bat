@echo off
chcp 65001 >nul
title SOXL ETF Timing Analyzer v2.0
cd /d "%~dp0"
echo ====================================================================
echo   SOXL ETF Timing Analyzer v2.0 - Multi-Thread Server Starting...
echo   PC 브라우저가 자동으로 열리며, 아이폰 Wi-Fi 접속도 동시 지원합니다.
echo   * 아이폰 Wi-Fi 접속이 안 되면: 아이폰_방화벽_허용.bat 1회 실행
echo   * 외부(LTE/5G) · 사내 Wi-Fi : 아이폰_외부접속_터널실행.bat 실행
echo   (사용 중에는 이 창을 닫지 마세요 / 종료: Ctrl+C)
echo ====================================================================
echo.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0server.ps1" -OpenBrowser
if %ERRORLEVEL% NEQ 0 (
    echo.
    echo [ERROR] Server stopped with exit code %ERRORLEVEL%.
    pause
)
