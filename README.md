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
- **매일 3단계 자동 수집 · 적재 파이프라인:**
  1. **Cloudflare Workers 일일 3배치 Cron (`03:00` / `03:10` / `03:20` KST):** [wrangler.jsonc](file:///c:/Users/nomar/OneDrive/Desktop/practice/mannual/wrangler.jsonc)의 `["0 18 * * *", "10 18 * * *", "20 18 * * *"]` 트리거가 6개 기관씩 3회 분할 실행되어 **매일 전국 18개 전체 기관**의 신규 공고·메타데이터와 `open.go.kr`를 자동 색인합니다.
  2. **GitHub Actions 일일 Python 본문 동기화 (`04:00` KST):** `.github/workflows/daily-bulk-crawl.yml`이 매일 KST 04:00(`0 19 * * *`) 또는 수동(`workflow_dispatch`) 실행 시 HWP/HWPX/PDF 원문 텍스트와 표까지 추출해 원격 D1에 적재하고, 기존 메타데이터 전용 문서도 자동 보강합니다(`CRAWL_ADMIN_TOKEN` 시크릿 필요).
  3. **국내 IP 전용 Windows 작업 스케줄러 (선택):** 전남(`jge.go.kr`)·충북(`cbe.go.kr`) 등 국내 IP에서만 안정 응답하는 교육청 및 향후 R2 바이너리 백필까지 자동화하려면 아래 스크립트로 PC 스케줄을 등록할 수 있습니다.
     ```powershell
     .\scripts\register-daily-crawl-task.ps1 -Time 08:30
     ```
- **수동 Python 대량 본문 수집:** `.\scripts\run-python-bulk-crawl.ps1` (`-Agencies`, `-MaxPages`, `-MaxDocsPerAgency`, `-MaxFileMb`, `-BackfillR2` 지원).
- **기본 무료 저장/서빙 모드 (R2 미사용):** 별도 카드 등록이나 Cloudflare R2 활성화 없이도 **D1 풀텍스트 저장 · 기관 원본 스트리밍 프록시 · 해외 차단 기관 7초 타임아웃 본문 텍스트 폴백**으로 모든 검색·미리보기·다운로드·일일 자동 수집 기능이 오류 없이 동작합니다.
- **Cloudflare R2 원본 바이너리 캐시 (선택 활성화):** 추후 R2를 활성화(결제 수단 등록 후 월 10GB 무료 구간)해 사용하려는 경우에만 `.\scripts\setup-r2-storage.ps1`을 실행하면 `eduguide-files` 버킷 생성, `wrangler.jsonc` 바인딩 활성화, Worker 배포 및 기존 문서 원본 R2 백필이 자동 진행됩니다(미활성 상태에서 실행 시 오류 없이 현재 D1 모드로 안전 종료).
- **D1 503(일시 과부하) 대응:** 6개 샤드가 동시에 Worker → D1 일괄 적재를 밀어넣으면 Cloudflare가 `HTTP 503`(HTML 오류 페이지)을 돌려줍니다. 이에 따라 매트릭스 잡은 `max-parallel: 3`(2개 물결)으로 동시 쓰기를 절반으로 줄이고, Python 쪽은 `429/500/502/503/504`·네트워크 오류에 대해 지수 백오프 + 지터로 최대 6회(2·4·8·16·30초, `Retry-After` 헤더 존중) 재시도합니다. 한 배치가 재시도를 모두 소진해도 나머지 배치는 계속 적재하고 종료 코드 1로 실패를 알리므로, 미적재 분은 다음 실행에서 자동 보완됩니다. 조정 옵션: `--retry-max-attempts`, `--retry-base-delay`, `--retry-max-delay`, `--write-start-jitter-seconds`. 실패 로그에는 상태 코드·`cf-ray`·`server`·`content-type`·HTML 본문 요약(Cloudflare 오류 코드 포함)이 한 줄로 남습니다.
- **배포 워크플로:** `.github/workflows/deploy.yml`
  - `main` 브랜치 `push` / `pull_request` / 수동(`workflow_dispatch`) 실행 시 `verify` 잡이 Worker/Web 타입체크·테스트·프로덕션 빌드 및 Wrangler 드라이런 번들 검증을 수행합니다.
  - `main` 브랜치 `push` 및 수동 실행 시 `deploy` 잡이 `CLOUDFLARE_API_TOKEN`·`CLOUDFLARE_ACCOUNT_ID` 시크릿으로 원격 D1 마이그레이션(`eduguide-db --remote`), Worker 배포, `/health` 라이브 점검까지 자동 실행합니다.

### GitHub Actions 배포 · 일일 수집 시크릿 등록 (최초 1회)

아래 스크립트를 실행해 Cloudflare API Token(최소 권한: `Account · Workers Scripts · Edit`, `Account · D1 · Edit`, `Account · Account Settings · Read`)과 일일 수집용 `CRAWL_ADMIN_TOKEN`을 터미널 마스킹 입력으로 등록하면 자동 배포 및 일일 크롤링이 모두 활성화됩니다(`CRAWL_ADMIN_TOKEN`만 단독 등록하려면 `-OnlyCrawlToken` 사용).

```powershell
.\scripts\set-github-deploy-secrets.ps1
```
