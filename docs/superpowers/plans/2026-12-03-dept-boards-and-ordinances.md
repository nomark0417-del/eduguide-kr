# 부서별 자료실 확장 및 시도교육청 자치법규 연동 구현 계획

> **For agentic workers:** Follow `superpowers:executing-plans` and TDD (`test-driven-development`: RED -> GREEN) strictly for every task below. Shell is Windows PowerShell 5.1 (`;` instead of `&&`).

**Goal:** (2번) 전국 18개 교육기관의 검증된 부서별 공개 자료실 211개를 Worker/Python 크롤러에 1:1 등록하고 회전/우선선택·대량수집 상한을 확장하며, (3번) `elis.go.kr/edulaw/eduLawList` 기반 17개 시도교육청 자치법규(조례·규칙·훈령) 수집 파이프라인, D1 저장소, API, 웹 UI를 통합한다.

**Architecture:** `agencyBoards.ts` 및 `seed_catalog.py`에 검증된 211개 부서 게시판과 `BOARD_LABELS`를 동기화하고, Worker는 42회 상한 보호를 위해 기관당 최대 4개 게시판을 검색어 우선 또는 시간 회전으로 선택하며, Python `bulk_sync_d1.py`는 전체 게시판과 `ordinance_crawler.py`를 병행 동기화한다.

**Tech Stack:** TypeScript (Cloudflare Workers + D1 + React/Vite/Tailwind), Python 3.12 (FastAPI/httpx/Pydantic/pytest), Vitest, Wrangler.

---

### Task 1: 18개 기관 211개 부서별 자료실 확장, Worker 게시판 선택 로직 & Python 대량 수집 상향

**Files:**
- Modify: `worker/src/data/agencyBoards.ts`
- Modify: `backend/app/data/seed_catalog.py`
- Modify: `worker/src/crawler.ts`
- Modify: `backend/app/crawlers/portal_crawler.py`
- Modify: `backend/app/cli/bulk_sync_d1.py`
- Modify: `scripts/run-python-bulk-crawl.ps1`
- Modify: `.github/workflows/daily-bulk-crawl.yml`
- Test: `worker/src/worker.test.ts`
- Test: `backend/tests/test_bulk_sync.py`

**Steps:**
1. **RED tests**:
   - `worker/src/worker.test.ts`:
     - Verify every agency in `AGENCIES_WITH_BOARDS` has `>= 4` verified public boards and total boards `>= 200` (with exact match to `BOARD_LABELS` coverage & `assertPublicUrl` validation).
     - Test `selectBoardsForWorkerRun` (query match prioritizes department board matching `queryTokens` first, caps to `maxBoards = 4`, rotates cleanly across consecutive `rotationSlot` indices).
   - `backend/tests/test_bulk_sync.py`:
     - Verify `parse_args([])` defaults updated (`max_pages == 5`, `max_docs_per_agency == 60`, `sync_ordinances is True`) and every agency in `AGENCIES` matches `>= 4` verified boards.
2. Run RED test pass to confirm new tests fail before implementation.
3. **GREEN implementation**:
   - Update `worker/src/data/agencyBoards.ts` and `backend/app/data/seed_catalog.py` with all 211 curated, verified boards + `BOARD_LABELS` / `BOARD_LABEL_MAP` in exact 1:1 URL parity.
   - Update `worker/src/crawler.ts` (`selectBoardsForWorkerRun` max 4 boards per agency in Worker run using `BOARD_LABELS` query relevance + hourly rotation slot, and populate `sourceBoardName` from `BOARD_LABELS`).
   - Update `backend/app/crawlers/portal_crawler.py` (use board label in `board_name` when available), `bulk_sync_d1.py` (`max_docs_per_agency = 60`), `scripts/run-python-bulk-crawl.ps1`, and `.github/workflows/daily-bulk-crawl.yml` (`default: '60'`, `timeout-minutes: 45`).
4. Run `npm run typecheck:worker`, `npm run test:worker`, and `pytest backend/tests/test_bulk_sync.py` and verify PASS; commit Task 1.

---

### Task 2: `elis.go.kr` 보안 허용, `0002_ordinances.sql` 스키마 및 Worker 자치법규 수집·API·검색 통합

**Files:**
- Create: `migrations/0002_ordinances.sql`
- Modify: `web/src/types/guideline.ts`
- Modify: `worker/src/security.ts`
- Modify: `worker/src/repository.ts`
- Modify: `worker/src/crawler.ts`
- Modify: `worker/src/services.ts`
- Modify: `worker/src/index.ts`
- Test: `worker/src/worker.test.ts`

**Steps:**
1. **RED tests** (`worker/src/worker.test.ts`):
   - `assertPublicUrl('https://www.elis.go.kr/edulaw/eduLawList')` passes while internal domains remain blocked.
   - `parseElisEduLawHtml` extracts agency mapping (`경상남도교육청` -> `gyeongnam`, `전남광주통합특별시교육청` -> `jeonnam` etc.), `title`, `ordinanceKind`, `promulgationDate`, `revisionType`, `mstId`, and `https://www.law.go.kr/LSW/ordinInfoP.do?ordinSeq=...`.
   - `POST /api/admin/ordinances/bulk-upsert` rejects missing/invalid `X-Crawl-Token` and non-public URLs, upserts valid ordinance payloads into D1, and `GET /api/laws/ordinances?agencyId=seoul&kind=조례&q=학교` filters stored ordinances.
   - `GET /api/laws/search?target=ordin&query=학운위` enriches fallback results with stored/parsed ordinances when `LAW_API_OC` is unavailable/rejected.
2. Run `npm run test:worker` to watch RED failure.
3. **GREEN implementation**:
   - Create `migrations/0002_ordinances.sql` (`ordinances` table + indexes).
   - Add `'elis.go.kr'` to `ALLOWED_PUBLIC_ROOT_DOMAINS` in `worker/src/security.ts`.
   - Add `EducationOrdinance` types to `web/src/types/guideline.ts`.
   - Extend `MemoryD1Database` in `worker/src/worker.test.ts` for `ordinances` SQL statements alongside implementing `upsertOrdinances`, `loadOrdinances`, `countOrdinances`, `queryOrdinances` in `worker/src/repository.ts`.
   - Implement `parseElisEduLawHtml`, `syncRecentOrdinancesFromElis`, and `mapAgencyNameToId` in `worker/src/crawler.ts` (and integrate 1 optional fetch in `scheduled` cron / `runCrawlPipeline` when budget allows).
   - Add `GET /api/laws/ordinances`, `POST /api/admin/ordinances/bulk-upsert`, and enrich `searchLawsProxy(db, env, query, 'ordin')` + `fetchLawServiceProxy(db, env, 'ordin', lawId)` in `worker/src/services.ts` & `worker/src/index.ts`.
4. Verify `npm run typecheck:worker` & `npm run test:worker` pass cleanly; commit Task 2.

---

### Task 3: Python `ordinance_crawler.py` 구현 & 일일 D1 대량 동기화 연동

**Files:**
- Modify: `backend/app/security.py`
- Modify: `backend/app/models.py`
- Create: `backend/app/crawlers/ordinance_crawler.py`
- Modify: `backend/app/cli/bulk_sync_d1.py`
- Create: `backend/tests/test_ordinances.py`
- Modify: `backend/tests/test_bulk_sync.py`

**Steps:**
1. **RED tests**:
   - `backend/tests/test_ordinances.py`:
     - Verify `assert_public_url('https://www.elis.go.kr/edulaw/eduLawList')` succeeds.
     - Verify `parse_elis_edulaw_html` handles all 17 education office rows including `전남광주통합특별시교육청`, `(구)광주광역시교육청`, `(구)전라남도교육청`, extracts `MST`, kind, promulgation date, revision type, and builds `https://www.law.go.kr/LSW/ordinInfoP.do?ordinSeq=...`.
     - Verify mocked async `fetch_education_ordinances` iterates mapped org codes cleanly and deduplicates `(agency_id, mst_id)`.
   - `backend/tests/test_bulk_sync.py`:
     - Verify `--sync-ordinances` / `--no-sync-ordinances` CLI parsing and bulk upload batching (`<= 100` per batch) to `/api/admin/ordinances/bulk-upsert`.
2. Run pytest RED pass.
3. **GREEN implementation**:
   - Add `'elis.go.kr'` to `ALLOWED_PUBLIC_ROOT_DOMAINS` in `backend/app/security.py`.
   - Add `EducationOrdinance` Pydantic `CamelModel` in `backend/app/models.py`.
   - Implement `backend/app/crawlers/ordinance_crawler.py` (`ELIS_EDULAW_URL`, `AGENCY_ELIS_ORG_CODES` mapping all 17 regional offices, `parse_elis_edulaw_html`, `fetch_education_ordinances`).
   - Update `backend/app/cli/bulk_sync_d1.py` to collect and batch-upsert ordinances (`--sync-ordinances`, default `True`) after guideline sync.
4. Verify `pytest backend/tests -q` passes completely; commit Task 3.

---

### Task 4: 웹 프론트엔드 시도교육청 자치법규 현황·검색 UI (`LawThreeTierView`) 통합 및 전체 검증

**Files:**
- Modify: `web/src/data/mockLaws.ts`
- Modify: `web/src/services/guidelineService.ts`
- Modify: `web/src/components/LawThreeTierView.tsx`
- Modify: `web/src/services/guidelineService.test.ts`

**Steps:**
1. **RED tests** (`web/src/services/guidelineService.test.ts`):
   - Verify `MockGuidelineService.listOrdinances({ agencyId, kind, q })` filters seeded education ordinances accurately using Korean search normalization.
   - Verify `ApiGuidelineService.listOrdinances` calls `GET /api/laws/ordinances` with query parameters cleanly.
2. Run `npm --prefix web run test` to confirm RED fail.
3. **GREEN implementation**:
   - Export `MOCK_EDUCATION_ORDINANCES: EducationOrdinance[]` in `web/src/data/mockLaws.ts` derived from verified 17-agency seed ordinances + existing `relatedOrdinances`.
   - Add `listOrdinances(params?)` to `GuidelineService`, `MockGuidelineService`, and `ApiGuidelineService` in `web/src/services/guidelineService.ts`.
   - Add a **시도교육청 자치법규(조례·규칙·훈령) 현황 및 검색** section in `web/src/components/LawThreeTierView.tsx` with 17-agency filter, law kind filter (`전체`/`조례`/`규칙`/`훈령·예규`), search sync, CSV export, and direct `law.go.kr` link.
4. Verify full suite (`typecheck:worker`, `test:worker`, `web typecheck`, `web test`, `web build`, `pytest backend/tests`, `wrangler deploy --dry-run`); commit Task 4.

---

## Review Focus
1. **TS / Python 1:1 동기화**: `worker/src/data/agencyBoards.ts`와 `backend/app/data/seed_catalog.py`의 211개 게시판 URL 일치 여부, `ALLOWED_PUBLIC_ROOT_DOMAINS` (`'elis.go.kr'`) 일치 여부, `parseElisEduLawHtml` vs `parse_elis_edulaw_html` 기관 매핑(`전남광주통합특별시교육청` 포함) 일치 여부.
2. **Worker 42회 외부 호출 상한 보호**: 18개 기관 × 12~13개 게시판 확장 이후에도 Worker 실시간(`3개 기관`)·정기(`6개 기관`) 실행이 `selectBoardsForWorkerRun`을 통해 기관당 최대 4개 게시판으로 제한되어 기존 예산 균등 분배 및 프로빙 예약 불변식(`outboundFetches <= 42`)을 깨뜨리지 않는지.
3. **보안 및 SQL/인젝션 방어**: `POST /api/admin/ordinances/bulk-upsert`의 `X-Crawl-Token` timing-safe 검증, `assertPublicUrl` 검증, 모든 외부 URL의 `elis.go.kr`/`law.go.kr` 공개 정책 준수, React JSX 이스케이프(XSS 없음).
4. **D1 마이그레이션 및 기존 기능 호환성**: `migrations/0002_ordinances.sql`이 기존 D1 데이터(`guidelines`, `crawl_batches`, `law_cache`)와 충돌 없이 추가되며, `MemoryD1Database` 테스트가 실제 D1 SQL과 일치하는지.
5. **로컬 오프라인 / 폴백 안정성**: `elis.go.kr` 접속 실패 또는 오프라인 목업 모드에서도 `/api/laws/ordinances` 및 `LawThreeTierView`가 깨지지 않고 시드/캐시 데이터를 정상 표시하는지.
