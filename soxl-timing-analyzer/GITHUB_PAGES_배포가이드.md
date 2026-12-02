# 📱 GitHub Pages 24시간 아이폰 PWA 무료 배포 가이드 (PC 꺼도 실행!)

이 프로젝트는 **GitHub Actions + GitHub Pages(무료 HTTPS)** 조합으로 PC를 꺼두어도 아이폰 홈 화면에서 앱(PWA)처럼 24시간 구동할 수 있도록 사전 구성되어 있습니다.

---

## 3분 배포 절차

### 1단계: GitHub 새 저장소(Repository) 만들기
1. [GitHub](https://github.com)에 로그인 후 우측 상단 **`+` → `New repository`** 클릭
2. Repository name 입력 (예: `soxl-timing-analyzer`) → **Public**(무료 GitHub Pages 지원) 선택 → **Create repository**

### 2단계: 현재 폴더 파일 올리기
현재 폴더(`soxl-timing-analyzer`)의 전체 파일(특히 `.github/workflows/refresh_data.yml`, `scripts/fetch_snapshot.py`, `web/` 폴더)을 GitHub 저장소에 Push합니다.

```powershell
cd c:\Users\경남교육청\soxl-timing-analyzer
git init
git add .
git commit -m "SOXL Timing Analyzer v3.0"
git branch -M main
git remote add origin https://github.com/<본인아이디>/soxl-timing-analyzer.git
git push -u origin main
```

### 3단계: GitHub Pages & Actions 권한 켜기 (딱 2번 클릭)
1. 저장소 상단 **`Settings` → `Pages`**:
   - **Build and deployment → Source**를 **`GitHub Actions`**로 선택!
2. 저장소 상단 **`Settings` → `Actions` → `General`**:
   - 하단 **Workflow permissions**를 **`Read and write permissions`**로 선택 → **Save**!
3. 저장소 상단 **`Actions` 탭 → `Update SOXL Data & Deploy iPhone PWA` → `Run workflow`** 클릭!

### 4단계: 아이폰에 네이티브 앱처럼 설치하기
1. 약 1분 뒤 Actions가 완료되면 발급되는 주소(`https://<본인아이디>.github.io/soxl-timing-analyzer/`)를 **아이폰 Safari**로 엽니다.
2. Safari 하단 **공유 버튼(↑)** → **"홈 화면에 추가"** 선택!
3. 이제 PC가 꺼져 있어도:
   - 미국 장중·장마감마다 GitHub Actions가 **일봉(`snapshot.json`), 15분봉(`intraday.json`), 뉴스(`news.json`)**를 자동 갱신합니다.
   - 오프라인(지하철·비행기)에서도 Service Worker 캐시로 마지막 데이터를 즉시 열람할 수 있습니다.
