@echo off
chcp 65001 >nul
title SOXL 분석기 - 아이폰 외부망(LTE/5G) HTTPS 터널 실행
cd /d "%~dp0"

echo ====================================================================
echo   SOXL 타이밍 분석기 - 아이폰 보안 HTTPS 외부접속 모드
echo   - 사내/기관 Wi-Fi(AP 격리), 방화벽, 아이폰 LTE/5G 어디서나 접속 가능!
echo   - HTTPS 주소로 열리므로 Safari "홈 화면에 추가" PWA 오프라인 앱 지원!
echo ====================================================================
echo.

where cloudflared >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    echo [안내] Cloudflare 무료 보안 터널 도구(cloudflared)가 설치되어 있지 않습니다.
    echo 아래 명령어로 1회만 자동 설치할 수 있습니다:
    echo   winget install --id Cloudflare.cloudflared -e --accept-source-agreements --accept-package-agreements
    echo.
    set /p INSTALL_CF="지금 cloudflared를 자동 설치할까요? (Y/N): "
    if /I "%INSTALL_CF%"=="Y" (
        winget install --id Cloudflare.cloudflared -e --accept-source-agreements --accept-package-agreements
        echo.
        echo 설치가 완료되면 이 배치 파일을 다시 실행해 주세요!
        pause
        exit /b
    ) else (
        echo 취소되었습니다.
        pause
        exit /b
    )
)

echo [1/2] 로컬 SOXL 분석기 서버를 백그라운드에서 시작합니다...
start "SOXL Local Server (8765)" /min powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0server.ps1"
timeout /t 2 /nobreak >nul

echo [2/2] 아이폰용 보안 HTTPS 주소(trycloudflare.com)를 생성합니다...
echo 아래 출력되는 https://xxxx.trycloudflare.com 주소를 아이폰 Safari에 입력하거나
echo PC 브라우저에서 열어 [아이폰] 버튼의 QR 코드를 스캔하세요!
echo (종료하려면 Ctrl+C 를 누르세요)
echo.
cloudflared tunnel --url http://127.0.0.1:8765
pause
