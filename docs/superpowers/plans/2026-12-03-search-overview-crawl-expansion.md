# Search Overview, Crawl Expansion, and Flexible Keyword Search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a nationwide 18-agency search overview matrix with dynamic sidebar counts, expand public board/page crawl coverage across all 18 Korean education offices, and improve Korean keyword search with spacing-insensitive matching, domain synonyms, and safe partial-match fallback.

**Architecture:** All shared search matching and agency aggregation live in pure TypeScript helpers in `web/src/utils/search.ts` (consumed by both the React UI and the Cloudflare Worker API/RAG/Telegram routes), paired with matching logic in Python's reference `backend/app/services/repository.py`. Public board expansion is kept strictly synchronized between `worker/src/data/agencyBoards.ts` and `backend/app/data/seed_catalog.py`, while `worker/src/crawler.ts` gains CMS pagination and board-balanced quotas within the existing 42-fetch subrequest guard.

**Tech Stack:** TypeScript, React 19, Vite, Tailwind CSS v4, Vitest, Cloudflare Workers + D1, Python 3.12, FastAPI, pytest.

**Spec:** [2026-12-03-search-overview-crawl-expansion-design.md](file:///d:/codingtest/eduguide-kr/docs/superpowers/specs/2026-12-03-search-overview-crawl-expansion-design.md)

## Global Constraints

- Only public URLs passing `assertPublicUrl` / `ALLOWED_PUBLIC_ROOT_DOMAINS` may be crawled or added to board lists; no internal `edufine`, `neis`, `klef`, or private IP hosts.
- Preserve Cloudflare Workers subrequest safety (`MAX_OUTBOUND_FETCHES = 42`) and the per-agency 90-second cooldown on `/api/crawl/realtime`.
- Preserve `filterAndRankGuidelines(docs, filters): GuidelineDocument[]` signature and existing `test_api.py` expectation (`q="이월금"` matches the 3 seed budget docs).
- Keep all UI copy in Korean matching existing components, and keep existing tests passing across Worker (`npm run test:worker`), Web (`npm --prefix web run test`), and Python (`pytest backend/tests`).

## Review Focus

- **Agency-name-only false positives in fallback**: A multi-token query like `"서울 존재하지않는키워드"` matches `"서울"` in agency metadata; partial-match fallback must require at least one non-agency content hit (title, tags, summary, metrics, or section content) so it never dumps all 18 docs of that agency.
- **Exact match outranking synonym/partial matches**: Searching `"학교폭력"` must rank documents containing `"학교폭력"` verbatim above documents that only match via `"학폭"`, and full multi-token matches must outrank partial matches.
- **Sidebar count consistency when agency filter is active**: Checking `"서울"` in `FilterSidebar` or `AgencyOverviewMatrix` must NOT zero out the counts of the other 17 agencies; per-agency counts must ignore `filters.agencyIds` while applying `query`, `categories`, `years`, `formats`, `sourceChannels`, and `activeOnly`.
- **Worker fetch-budget starvation on multi-board agencies**: Adding 3–4 boards per agency in `agencyBoards.ts` must not cause `runCrawlPipeline` to spend all `maxDocsPerAgency` slots on board #1 or exhaust `MAX_OUTBOUND_FETCHES` probing already-indexed URLs before visiting page 2 or boards #2–#4.
- **Pagination query preservation for all 5 Korean CMS families**: `buildPaginatedBoardUrl` in TypeScript must match Python's `build_paginated_board_url` rules without corrupting existing query parameters (`boardID`, `mi`, `bbsId`, `q_bbsSn`, `key`, `menuCd`).

---

### Task 1: Nationwide 18-Agency Search Overview Matrix & Dynamic Sidebar Counts

**Files:**
- Modify: `web/src/utils/search.ts`
- Test: `web/src/utils/search.test.ts`
- Create: `web/src/components/AgencyOverviewMatrix.tsx`
- Modify: `web/src/components/FilterSidebar.tsx`
- Modify: `web/src/App.tsx`

**Interfaces:**
- Produces in `web/src/utils/search.ts`:
  - `export interface AgencySearchSummary { agency: Agency; count: number; topDoc: GuidelineDocument | null; formats: FileFormat[]; }`
  - `export interface AgencyOverviewResult { totalMatchedDocs: number; coveredAgencyCount: number; items: AgencySearchSummary[]; }`
  - `export function summarizeAgenciesForSearch(docs: GuidelineDocument[], filters: SearchFilters): AgencyOverviewResult`
- Consumes in `web/src/components/AgencyOverviewMatrix.tsx`:
  - `summarizeAgenciesForSearch` result (`AgencyOverviewResult`), `selectedAgencyIds: string[]`, `query: string`, `onToggleAgency: (agencyId: string) => void`, `onClearAgencies: () => void`, `onOpenPreview: (docId: string) => void`
- Consumes in `web/src/components/FilterSidebar.tsx`:
  - Optional prop `agencyMatchCounts?: Record<string, number>` (falls back to `allDocs` counting when omitted).

- [ ] **Step 1: Write failing tests for `summarizeAgenciesForSearch` in `web/src/utils/search.test.ts`**

Add tests checking:
1. All 18 `AGENCIES` are returned in canonical order even when some agencies have 0 matches.
2. When `filters.agencyIds` contains `['seoul']` and `filters.query` is `'이월금'`, `summarizeAgenciesForSearch` still reports non-zero counts for `moe` and `gyeonggi` (ignoring `agencyIds`), sets `topDoc` to the top-ranked doc per agency, and reports `coveredAgencyCount` and `totalMatchedDocs` accurately.
3. `formats` lists unique formats of matched docs for each agency and `activeOnly: true` excludes deprecated docs from counts.

- [ ] **Step 2: Run Web tests to verify the new test fails**

Run: `npm --prefix web run test`
Expected: FAIL because `summarizeAgenciesForSearch` is not exported from `web/src/utils/search.ts`.

- [ ] **Step 3: Implement `summarizeAgenciesForSearch` in `web/src/utils/search.ts`**

Import `AGENCIES` from `../data/agencies`, compute `matchedWithoutAgencyFilter = filterAndRankGuidelines(docs, { ...filters, agencyIds: [] })`, group by `agencyId` preserving `matchedWithoutAgencyFilter` order so the first seen doc per agency is `topDoc`, and map over all 18 `AGENCIES`.

- [ ] **Step 4: Run Web tests to verify Step 3 passes**

Run: `npm --prefix web run test`
Expected: PASS

- [ ] **Step 5: Build `web/src/components/AgencyOverviewMatrix.tsx` and integrate with `FilterSidebar.tsx` and `App.tsx`**

- In `FilterSidebar.tsx`, add optional `agencyMatchCounts?: Record<string, number>` prop and use `agencyMatchCounts[agency.id]` when provided in `countByAgency`.
- Create `AgencyOverviewMatrix.tsx` showing a compact collapsible card: summary header (`전국 18개 기관 매칭 현황 · {coveredAgencyCount}개 기관 · {totalMatchedDocs}건`), optional "전체 보기" button when `selectedAgencyIds.length > 0`, and a responsive grid of the 18 agencies showing `shortName`, matched count badge, top document title preview button, and click-to-toggle agency filter behavior.
- In `App.tsx`, compute `agencyOverview` via `useMemo(() => summarizeAgenciesForSearch(allDocs, filters), [allDocs, filters])`, pass `agencyMatchCounts` to `FilterSidebar`, and render `AgencyOverviewMatrix` above `PortalDirectoryCard`.

- [ ] **Step 6: Verify Web typecheck, tests, and build**

Run: `npm --prefix web run typecheck; npm --prefix web run test; npm --prefix web run build`
Expected: Exit code 0 with all Web tests passing and `web/dist/index.html` built.

- [ ] **Step 7: Commit Task 1**

```powershell
git add web/src/utils/search.ts web/src/utils/search.test.ts web/src/components/AgencyOverviewMatrix.tsx web/src/components/FilterSidebar.tsx web/src/App.tsx
git commit -m "feat: add 18-agency search overview matrix and dynamic filter counts"
```

---

### Task 2: Expand Public Boards, Multi-Page Crawl Depth, and Smarter Realtime Crawling

**Files:**
- Modify: `worker/src/data/agencyBoards.ts`
- Modify: `backend/app/data/seed_catalog.py`
- Modify: `worker/src/crawler.ts`
- Modify: `worker/src/index.ts`
- Modify: `web/src/types/guideline.ts`
- Modify: `web/src/services/guidelineService.ts`
- Modify: `web/src/components/RealtimeCrawlModal.tsx`
- Modify: `web/src/App.tsx`
- Modify: `backend/app/cli/bulk_sync_d1.py`
- Modify: `scripts/run-python-bulk-crawl.ps1`
- Modify: `.github/workflows/daily-bulk-crawl.yml`
- Test: `worker/src/worker.test.ts`
- Test: `web/src/services/guidelineService.test.ts`
- Test: `backend/tests/test_bulk_sync.py`

**Interfaces:**
- `CrawlRunRequest` in `web/src/types/guideline.ts`: add optional `maxPages?: number;` and `query?: string;`
- `worker/src/crawler.ts`:
  - `export function buildPaginatedBoardUrl(boardUrl: string, page: number): string`
  - `runCrawlPipeline` respects `request.maxPages` (clamped `1..3`, default `1`), prioritizes posts matching `request.query` when provided, and distributes `maxDocsPerAgency` across boards via per-board quota while skipping already-indexed `existingSourceUrls` before fetching page 2.
- `/api/crawl/realtime` in `worker/src/index.ts`: accepts optional `maxPages` (clamped `1..2`, default `2`) and optional `query` string (trimmed, max 80 chars), and clamps `maxDocsPerAgency` to `1..4` (default `3`).
- `backend/app/cli/bulk_sync_d1.py` & `scripts/run-python-bulk-crawl.ps1` & `.github/workflows/daily-bulk-crawl.yml`: raise default `max_pages` to `5` and `max_docs_per_agency` to `35`.

- [ ] **Step 1: Write failing tests for board coverage, CMS pagination, multi-page crawl discovery, query prioritization, and updated CLI defaults**

- In `worker/src/worker.test.ts`:
  1. Assert every one of the 18 agencies in `AGENCIES_WITH_BOARDS` has `>= 3` public `boardUrls` and all pass `assertPublicUrl`.
  2. Assert `buildPaginatedBoardUrl` handles all 5 CMS patterns (`boardCnts/list`, `/bbs/list.do`, `selectNttList.do`, `BD_selectBbsList.do`, `list.jje`/`list.jbe`).
  3. Test `runCrawlPipeline` with `maxPages: 2` and a mocked multi-page HTML board where page 1 contains an already-indexed URL and page 2 contains a new `.hwpx` attachment — verifying page 2 is fetched and the new document is ingested.
  4. Test `/api/crawl/realtime` forwards `query` and `maxPages` cleanly.
- In `web/src/services/guidelineService.test.ts`: verify `triggerRealtimeCrawl` sends optional `maxPages` and `query`.
- In `backend/tests/test_bulk_sync.py`: verify `AGENCIES` in `seed_catalog.py` matches `boardUrls` count `>= 3` for all 18 agencies and `parse_args([])` defaults to `max_pages == 5` and `max_docs_per_agency == 35`.

- [ ] **Step 2: Run Worker, Web, and Python tests to verify new tests fail**

Run: `npm run test:worker; npm --prefix web run test; $env:PYTHONPATH="backend"; .\.venv\Scripts\pytest.exe backend/tests/test_bulk_sync.py`
Expected: FAIL on missing `buildPaginatedBoardUrl`, `< 3` boards for the 7 agencies, and old `max_pages=3` / `max_docs_per_agency=15` defaults.

- [ ] **Step 3: Expand `agencyBoards.ts` and `seed_catalog.py` with live-verified public boards**

Add the verified public boards to both `worker/src/data/agencyBoards.ts` and `backend/app/data/seed_catalog.py` for:
- `moe`: `boardID=141&m=0301&s=moe`, `boardID=193&m=020601&s=moe`
- `busan`: `mi=30212&bbsId=2369`, `mi=30227&bbsId=2392`
- `incheon`: `mi=11692&bbsId=1497`, `mi=11690&bbsId=1496`
- `ulsan`: `q_bbsSn=1839`, `q_bbsSn=1933`
- `sejong`: `bbsId=955&mi=52522`, `mi=52120&bbsId=104`
- `jeonbuk`: `boardId=BBS_0000004`, `boardId=BBS_0000120`
- `gyeongbuk`: `mi=3372&bbsId=1852`, `mi=11663&bbsId=3425`

- [ ] **Step 4: Implement `buildPaginatedBoardUrl`, board-balanced quota, multi-page loop, and query-prioritized post sorting in `worker/src/crawler.ts`, wire through `index.ts`, `guidelineService.ts`, `RealtimeCrawlModal.tsx`, `App.tsx`, and update Python/workflow defaults**

- Implement `buildPaginatedBoardUrl` and multi-page + per-board quota + early `existingSourceUrls` dedup + optional `query` post-title prioritization in `worker/src/crawler.ts`.
- Wire `maxPages` and `query` into `CrawlRunRequest`, `/api/crawl/realtime`, `guidelineService.triggerRealtimeCrawl`, `RealtimeCrawlModal.tsx` (allowing user to run realtime crawl with current search keyword priority when `filters.query` is active), and `App.tsx`.
- Update defaults to `max_pages=5`, `max_docs_per_agency=35` in `backend/app/cli/bulk_sync_d1.py`, `scripts/run-python-bulk-crawl.ps1`, and `.github/workflows/daily-bulk-crawl.yml` (with `timeout-minutes: 35`).

- [ ] **Step 5: Run Worker, Web, and Python test suites + typechecks**

Run: `npm run typecheck:worker; npm run test:worker; npm --prefix web run typecheck; npm --prefix web run test; $env:PYTHONPATH="backend"; .\.venv\Scripts\pytest.exe backend/tests`
Expected: All Worker, Web, and Python tests pass.

- [ ] **Step 6: Commit Task 2**

```powershell
git add worker/src/data/agencyBoards.ts backend/app/data/seed_catalog.py worker/src/crawler.ts worker/src/index.ts worker/src/worker.test.ts web/src/types/guideline.ts web/src/services/guidelineService.ts web/src/services/guidelineService.test.ts web/src/components/RealtimeCrawlModal.tsx web/src/App.tsx backend/app/cli/bulk_sync_d1.py backend/tests/test_bulk_sync.py scripts/run-python-bulk-crawl.ps1 .github/workflows/daily-bulk-crawl.yml
git commit -m "feat: expand 18-agency board coverage, multi-page crawl depth, and query-aware realtime crawl"
```

---

### Task 3: Flexible Korean Keyword Search (Spacing Normalization, Domain Synonyms, Partial Fallback, & Highlighting)

**Files:**
- Modify: `web/src/utils/search.ts`
- Modify: `web/src/utils/law.ts`
- Modify: `web/src/components/HighlightText.tsx`
- Modify: `web/src/App.tsx`
- Modify: `backend/app/services/repository.py`
- Test: `web/src/utils/search.test.ts`
- Test: `backend/tests/test_api.py`

**Interfaces:**
- In `web/src/utils/search.ts`:
  - `export function normalizeKoreanSearchText(input: string): string` (shared with `web/src/utils/law.ts`)
  - `export function expandTokenAliases(token: string): string[]`
  - `export interface SearchFilterResult { documents: GuidelineDocument[]; usedPartialFallback: boolean; }`
  - `export function filterAndRankGuidelinesWithMeta(docs: GuidelineDocument[], filters: SearchFilters): SearchFilterResult`
  - `filterAndRankGuidelines(docs: GuidelineDocument[], filters: SearchFilters): GuidelineDocument[]` delegates to `filterAndRankGuidelinesWithMeta`.

- [ ] **Step 1: Write failing tests for spacing-insensitive matching, synonym expansion, ranking priority, and safe partial-match fallback**

- In `web/src/utils/search.test.ts`:
  1. Spacing-insensitive match: query `'학교 회계'` matches `'2026학년도 공립 초·중등학교 회계 예산편성 기본지침'` / `'학교회계'`, and `'늘봄 학교'` matches `'늘봄학교'`.
  2. Synonym/abbreviation expansion: `'학폭'` matches `'학교폭력'` doc, `'학운위'` matches `'학교운영위원회'` doc, `'방과후'` matches `'늘봄'` doc, and verbatim exact matches rank higher than synonym-only matches.
  3. Safe partial-match fallback: for `'서울 존재하지않는키워드'`, returns `[]` (`usedPartialFallback: false`, preventing agency-only dump); for `'서울 학폭 처리기준없는단어'` where `'학폭'` matches a Seoul doc's content, returns `usedPartialFallback: true` with that doc!
- In `backend/tests/test_api.py`:
  1. Existing `이월금` test continues to return `3`.
  2. Add test verifying `/api/guidelines?q=학운위` and `/api/guidelines?q=학교 회계` return matching seed docs via Python reference backend.

- [ ] **Step 2: Run Web and Python tests to verify the new tests fail**

Run: `npm --prefix web run test; $env:PYTHONPATH="backend"; .\.venv\Scripts\pytest.exe backend/tests/test_api.py`
Expected: FAIL on spacing-insensitive, alias, and fallback assertions.

- [ ] **Step 3: Implement spacing normalization, domain aliases, safe partial fallback, and highlight expansion**

- Export `normalizeKoreanSearchText` from `web/src/utils/search.ts` and import/re-export it in `web/src/utils/law.ts` to avoid duplication.
- Add `KOREAN_DOMAIN_SYNONYMS` and `expandTokenAliases(token)` in `web/src/utils/search.ts` (keeping `이월금` narrow enough not to pollute `test_api.py` exact 3-doc match).
- Update `scoreDocumentMatch` in `web/src/utils/search.ts` to compute `matchedTokens`, `directHits`, `hasContentHit`, and weighted `score` across raw + normalized + alias forms.
- Implement `filterAndRankGuidelinesWithMeta` with primary `minRequired` pass and safe fallback (`tokens.length >= 2` -> `matchedTokens >= 1 && hasContentHit`) when primary pass returns 0 docs.
- Update `HighlightText.tsx` to include expanded alias terms when splitting and highlighting text.
- Update `App.tsx` to display a subtle banner/badge when `usedPartialFallback` is active in local/filtered display (`검색어 일부 키워드 일치 결과 포함`).
- Mirror spacing-insensitive matching, domain synonyms, and safe content-hit fallback in `backend/app/services/repository.py`.

- [ ] **Step 4: Run full test suites across Web, Worker, and Python + production build + Wrangler dry-run**

Run:
```powershell
npm run typecheck:worker; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm run test:worker; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm --prefix web run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm --prefix web run test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm --prefix web run build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$env:PYTHONPATH = "backend"; .\.venv\Scripts\pytest.exe backend/tests; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npx wrangler deploy --dry-run
```
Expected: All suites, typechecks, Vite build, and Wrangler dry-run exit with code 0.

- [ ] **Step 5: Commit Task 3**

```powershell
git add web/src/utils/search.ts web/src/utils/law.ts web/src/utils/search.test.ts web/src/components/HighlightText.tsx web/src/App.tsx backend/app/services/repository.py backend/tests/test_api.py
git commit -m "feat: add spacing-insensitive matching, domain synonyms, and safe partial fallback for Korean search"
```

---

## Self-Review Checklist (Completed)
- **Spec coverage**: Task 1 covers Improvement 1 (`AgencyOverviewMatrix`, `summarizeAgenciesForSearch`, `FilterSidebar` dynamic counts); Task 2 covers Improvement 2 (18-agency >=3 verified public boards, Python bulk defaults, Worker pagination/board-quota/query-prioritized realtime crawl); Task 3 covers Improvement 3 (shared `normalizeKoreanSearchText`, `expandTokenAliases`, safe partial-match fallback, `HighlightText` & Python parity).
- **Type consistency**: `AgencyOverviewResult`, `summarizeAgenciesForSearch`, `buildPaginatedBoardUrl`, `normalizeKoreanSearchText`, `expandTokenAliases`, and `filterAndRankGuidelinesWithMeta` signatures match across producer and consumer tasks.
- **Review Focus coverage**: Every Review Focus risk has an explicit test pinned in Tasks 1, 2, or 3.
