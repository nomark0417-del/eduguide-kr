# 부서별 자료실 전수 확장 및 시도교육청 자치법규 연동 설계서

- **작성일**: 2026-12-03
- **브랜치**: `feat/dept-boards-and-ordinances`
- **배경 및 범위**:
  - 기존 개선 후 D1 보유 건수는 273건(새벽 03:22 KST 기준)이며, 기관당 3~4개 대표 게시판만 연결되어 감사·인사·예산·유보통합·안전·교육과정 등 실무 부서 자료실과 시도교육청 자치법규(조례·규칙·훈령) 수집 범위 확장이 요구되었습니다.
  - 본 설계서는 **방안 A**에 따라 **(2) 18개 기관 부서별 자료실 대폭 확장**과 **(3) 17개 시도교육청 자치법규 수집·조회 통합**을 다룹니다.
  - `OPEN_GO_KR_API_KEY` 연동은 기존 `apis.data.go.kr/1741000/OrginlInfoListService/getOrginlInfoList` 엔드포인트 폐기(`NO_OPENAPI_SERVICE_ERROR`) 및 별도 유효 키·신규 API 명세 미확정으로 이번 범위에서 제외합니다.

## 1. 18개 기관 부서별 공개 자료실 게시판 확장 (2번)

### 1.1 검증된 부서 게시판 카탈로그 1:1 동기화
- 라이브 크롤러 프로빙으로 첨부파일(`HWP`/`HWPX`/`PDF`) 파싱이 검증된 **전국 18개 기관 총 211개 공개 게시판**을 [worker/src/data/agencyBoards.ts](file:///d:/codingtest/eduguide-kr/worker/src/data/agencyBoards.ts) 및 [backend/app/data/seed_catalog.py](file:///d:/codingtest/eduguide-kr/backend/app/data/seed_catalog.py)에 1:1로 반영합니다.
  - 포함 분야: 재정·예산·결산, 자체·종합감사, 학교운영위원회·학교업무효율화, 교원·지방공무원 인사, 초등돌봄·늘봄학교, 유아·유보통합, 사립유치원 K-에듀파인, 학원·평생교육, 안전보건·재난대응, 법무·입법예고·행정정보 등.
- 각 게시판 URL별 부서/자료실 라벨(`BOARD_LABELS`)을 함께 관리해 수집 문서의 `sourceBoardName`을 구체화하고 검색 우선순위 판별에 활용합니다.

### 1.2 Worker(42회 상한) 및 Python 대량 수집 이원화 전략
- **Cloudflare Worker (`worker/src/crawler.ts`)**: `MAX_OUTBOUND_FETCHES = 42` 제약 내에서 예산 고갈을 막기 위해 `selectBoardsForWorkerRun`을 도입하여 1회 실행 시 기관당 최대 4개 게시판을 선택합니다.
  - 검색어(`query`)가 있는 실시간 수집에서는 `board.label`과의 키워드 일치 점수(`scorePostTitleForQuery`)가 높은 부서 게시판을 우선 선택합니다.
  - 일반/정기 배치 실행에서는 시간 버킷(또는 시드) 기반 결정적 회전 슬라이스로 매 실행마다 전체 부서 게시판을 순회합니다.
- **Python 대량 수집기 (`backend/app/cli/bulk_sync_d1.py`, `scripts/run-python-bulk-crawl.ps1`, `.github/workflows/daily-bulk-crawl.yml`)**: 서브요청 수 제한이 없는 일일 Python 크롤러가 전체 211개 게시판을 순회할 수 있도록 기본 `max_docs_per_agency`를 `35`에서 `60`으로 상향하고 워크플로 타임아웃을 `45분`으로 늘립니다.

## 2. 17개 시도교육청 자치법규(조례·규칙·훈령) 수집·조회 통합 (3번)

### 2.1 공개 공식 출처 및 도메인 허용 정책
- 법제처 `open.law.go.kr` DRF API는 `LAW_API_OC` 미승인/폴백 시 `seed`로 떨어지므로, 무인증 HTTP GET으로 17개 시도교육청 자치법규 목록(조례·규칙·훈령·예규, 공포일자, 제·개정 구분, `MST` 일련번호)을 공식 제공하는 행정안전부 자치법규정보시스템 **교육자치법규 (`https://www.elis.go.kr/edulaw/eduLawList`)** 를 1차 수집 원천으로 추가합니다.
- `worker/src/security.ts`와 `backend/app/security.py`의 `ALLOWED_PUBLIC_ROOT_DOMAINS`에 `'elis.go.kr'`을 추가합니다.
- 상세 원문 링크는 무인증 열람이 정상 동작하는 국가법령정보센터 공식 페이지(`https://www.law.go.kr/LSW/ordinInfoP.do?ordinSeq=<MST>`)로 생성하고, 유효한 `LAW_API_OC`가 설정된 경우 기존 DRF API(`lawSearch.do`/`lawService.do`)와 병행 동작합니다.

### 2.2 D1 스키마, API, 주기 수집 및 프론트엔드 UI
- **D1 마이그레이션 (`migrations/0002_ordinances.sql`)**: `ordinances` 테이블(`id`, `agency_id`, `agency_name`, `title`, `ordinance_kind`, `promulgation_date`, `revision_type`, `mst_id`, `law_go_kr_url`, `elis_url`, `collected_at`, `payload_json`) 및 `agency_id`/`promulgation_date` 인덱스를 추가합니다.
- **Worker API (`worker/src/index.ts`, `worker/src/services.ts`, `worker/src/repository.ts`)**:
  - `GET /api/laws/ordinances?agencyId=&kind=&q=&limit=`: D1 저장 자치법규 조회 및 `tokenizeQuery`/`normalizeKoreanSearchText` 기반 검색·정렬(비어 있거나 `refresh=1` 조회 시 `elis.go.kr` 온디맨드 보충 지원).
  - `POST /api/admin/ordinances/bulk-upsert`: `X-Crawl-Token` 및 `assertPublicUrl` 검증 후 Python 배치에서 대량 적재(요청당 최대 100건).
  - `GET /api/laws/search?target=ordin`: `LAW_API_OC` 폴백 시 D1 `ordinances` + `elis.go.kr` 검색 결과를 통합 반환.
- **Python 자치법규 수집기 (`backend/app/crawlers/ordinance_crawler.py`, `bulk_sync_d1.py`)**: 17개 교육청 기관코드(`7010000`~`9290000`, `7140000`/`7380000`/`8490000` 포함)별 최신 자치법규를 파싱해 `/api/admin/ordinances/bulk-upsert`로 동기화(`--sync-ordinances`, 기본 활성)합니다.
- **웹 UI (`web/src/components/LawThreeTierView.tsx`)**: 기존 법령 3단 비교 UI 아래/전용 섹션으로 **17개 시도교육청 자치법규(조례·규칙·훈령) 현황 및 검색** 패널(교육청 필터, 법규 구분 필터, 검색어 연동, CSV 내보내기, `law.go.kr` 원문 링크)을 추가합니다.
