@echo off
chcp 65001 >nul
title SOXL 분석기 - 아이폰 Wi-Fi 방화벽 허용 설정
cd /d "%~dp0"

:: 관리자 권한 확인 및 자동 요청
net session >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    echo Windows 방화벽에서 8765 포트를 허용하기 위해 관리자 권한을 요청합니다...
    powershell.exe -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

echo ====================================================================
echo   SOXL 타이밍 분석기 - Windows 방화벽 인바운드 규칙 등록 (TCP 8765~8774)
echo   (개인/도메인 Wi-Fi 네트워크에서 아이폰 Safari 접속을 허용합니다)
echo ====================================================================
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -Command ^
  "Remove-NetFirewallRule -DisplayName 'SOXL Timing Analyzer*' -ErrorAction SilentlyContinue; " ^
  "New-NetFirewallRule -DisplayName 'SOXL Timing Analyzer (TCP 8765-8774)' -Direction Inbound -Protocol TCP -LocalPort 8765-8774 -Action Allow -Profile Private,Domain | Out-Null; " ^
  "Write-Host '[완료] 방화벽 허용 규칙이 정상 등록되었습니다!' -ForegroundColor Green; " ^
  "Write-Host '이제 SOXL_분석기_실행.bat을 실행하고 대시보드 우측 상단 [아이폰] 버튼의 QR 코드를 스캔하세요.' -ForegroundColor Cyan"

echo.
echo * 만약 교육청/회사/공용 Wi-Fi처럼 기기 간 통신(AP 격리)이 차단된 망이라면
echo   아이폰_외부접속_터널실행.bat (보안 HTTPS 링크)을 이용해 주세요.
echo.
pause
