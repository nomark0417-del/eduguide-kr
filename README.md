# 전국 시도교육청·교육부 지침·매뉴얼 통합 검색 웹앱

교육부 및 17개 시도교육청 공개 자료실·정보공개포털(`open.go.kr`) 지침·매뉴얼과 국가법령정보센터(`open.law.go.kr`) 3단 비교 데이터를 통합 검색하고, 원문 미리보기(웹 뷰어 / PDF 변환본), 일괄수집 파일함, 시도별 비교, 현장 텔레그램 봇 응답을 제공하는 풀스택 웹앱입니다.

> **보안 원칙:** 교육부 및 17개 시도교육청 누리집(알림마당·자료실·업무매뉴얼) 및 정보공개포털 공개 문서만 대상으로 하며, 비공개 내부망(K-에듀파인·업무포털·NEIS·사설 IP) 문서는 수집·업로드하지 않습니다.

---

## 프로젝트 구조 (Cloudflare Workers + D1 통합 배포)

```text
.
├── package.json              # 루트 Cloudflare Workers 빌드/테스트/배포 스크립트
├── wrangler.jsonc            # Cloudflare Workers + Static Assets + D1 + Cron Triggers 설정
├── migrations/               # Cloudflare D1 SQL 마이그레이션 (0001_init.sql)
├── scripts/
│   ├── set-cloudflare-secrets.ps1      # 터미널 마스킹 입력으로 Worker 시크릿(.dev.vars/원격) 등록
│   └── set-github-deploy-secrets.ps1   # 터미널 마스킹 입력으로 GitHub Actions 배포 시크릿 등록
├── .github/
│   └── workflows/
│       └── deploy.yml                  # main 푸시 시 자동 검증 + D1 마이그레이션 + Worker 배포
├── worker/                   # Cloudflare Workers TypeScript 백엔드
│   └── src/
│       ├── index.ts          # fetch + scheduled(Cron) 핸들러 & API 라우터
│       ├── crawler.ts        # 4대 한국 교육청 CMS 크롤러 & open.go.kr 연동
│       ├── repository.ts     # Cloudflare D1 저장소 & 자동 시딩·시효 폐지
│       ├── security.ts       # 공개 도메인 허용목록 + Web Crypto HMAC/타이밍 안전 검증
│       ├── services.ts       # Gemini REST RAG, open.law.go.kr 프록시(D1 캐시), 텔레그램 웹훅
│       └── worker.test.ts    # Worker 라우터·파서·보안 단위 테스트
├── web/                      # 프론트엔드: React + TypeScript + Vite + Tailwind CSS v4
└── backend/                  # Python FastAPI 참고 백엔드 (로컬 HWP/LibreOffice 변환 등)
```

---

## Cloudflare Workers 실행 및 배포

### 1) 초기 설치 및 로컬 실행 (`npm run dev`)

```powershell
# 루트 의존성 설치 및 D1 로컬 마이그레이션
npm install
npm --prefix web install
npm run db:migrate:local

# 프론트엔드 빌드 + Cloudflare Workers 로컬 실행 (http://127.0.0.1:8787)
npm run dev
```

### 2) 터미널에서 발급 키(API Key) 바로 등록하기

채팅창에 키를 노출하지 않고 PowerShell 터미널에서 마스킹(`Read-Host -AsSecureString`) 입력으로 `.dev.vars` 및 원격 Cloudflare Worker 시크릿을 한 번에 등록할 수 있습니다.

```powershell
# 대화형 마스킹 입력으로 로컬(.dev.vars) + 원격 Worker 시크릿 동시 등록
.\scripts\set-cloudflare-secrets.ps1

# 또는 개별 키만 원격 Worker에 직접 등록
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put LAW_API_OC
npx wrangler secret put OPEN_GO_KR_API_KEY
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put CRAWL_ADMIN_TOKEN
```

### 3) 원격 D1 마이그레이션 및 프로덕션 배포

```powershell
npm run db:migrate:remote
npm run deploy
```

### 4) 전체 검증 명령

```powershell
npm run cf:types          # worker-configuration.d.ts 생성
npm run typecheck:worker  # Worker TypeScript 검사
npm run test:worker       # Worker 단위·라우터 테스트
npm --prefix web run typecheck
npm --prefix web run test
npm --prefix web run build
```

---

## GitHub 저장소 & GitHub Actions 자동 배포

- **GitHub 저장소:** `https://github.com/nomark0417-del/eduguide-kr` (비공개 저장소)
- **프로덕션 URL:** `https://eduguide-kr.nomark0417.workers.dev`
- **자동 정기 수집:** [wrangler.jsonc](file:///c:/Users/nomar/OneDrive/Desktop/practice/mannual/wrangler.jsonc)의 Cloudflare Cron Trigger(`0 18 * * *`, 매일 KST 03:00)로 하루 6개 기관씩 순환 수집해 3일마다 전국 18개 기관을 자동 갱신하며, 웹앱 `일괄수집 파일함` 탭의 **지금 수집 실행** 패널에서 `CRAWL_ADMIN_TOKEN` 인증 후 즉시 수동 수집도 가능합니다.
- **대량 본문 수집·D1 일괄 동기화 (Python):** 국내 PC에서 게시판 다중 페이지와 HWP/HWPX/PDF 본문 텍스트·표까지 추출해 원격 D1에 적재하려면 `.\scripts\run-python-bulk-crawl.ps1`을 실행하세요(`-Agencies`, `-MaxPages`, `-MaxDocsPerAgency` 옵션 지원).
- **워크플로:** `.github/workflows/deploy.yml`
  - `main` 브랜치 `push` / `pull_request` / 수동(`workflow_dispatch`) 실행 시 `verify` 잡이 Worker/Web 타입체크·테스트·프로덕션 빌드 및 Wrangler 드라이런 번들 검증을 수행합니다.
  - `main` 브랜치 `push` 및 수동 실행 시 `deploy` 잡이 `CLOUDFLARE_API_TOKEN`·`CLOUDFLARE_ACCOUNT_ID` 시크릿으로 원격 D1 마이그레이션(`eduguide-db --remote`), Worker 배포, `/health` 라이브 점검까지 자동 실행합니다.

### GitHub Actions 배포 시크릿 등록 (최초 1회)

아래 스크립트를 실행해 Cloudflare API Token(최소 권한: `Account · Workers Scripts · Edit`, `Account · D1 · Edit`, `Account · Account Settings · Read`)을 터미널 마스킹 입력으로 등록하면 즉시 자동 배포가 활성화됩니다.

```powershell
.\scripts\set-github-deploy-secrets.ps1
```
