# 전국 시도교육청 한눈에 보기 · 수집 범위 확대 · 키워드 검색 개선 설계

## 1. 목적 및 배경
- **목적**: 사용자가 키워드를 검색했을 때 전국 18개 기관(교육부 + 17개 시도교육청) 자료 현황을 한눈에 파악하고, 더 넓은 게시판·페이지 범위의 공개 자료를 수집하며, 띄어쓰기·약칭·부분일치에 강한 검색 경험을 제공합니다.
- **대상 사용자**: 전국 시도교육청·교육부 지침·매뉴얼을 비교·조회하는 현장 업무 담당자.

## 2. 범위 (순차 3개 과제)
1. **개선 1 — 전국 18개 기관 검색 현황 한눈에 보기 & 사이드바 동적 건수**
   - `web/src/utils/search.ts`에 `summarizeAgenciesForSearch(allDocs, filters)` 순수 함수를 추가해 현재 검색어·카테고리·연도·포맷·출처·현행 여부 조건(단 `agencyIds` 제외)을 만족하는 문서를 18개 기관별로 집계합니다.
   - `web/src/components/FilterSidebar.tsx`가 정적 `allDocs` 대신 동적 `agencyMatchCounts`를 표시하도록 개선합니다.
   - `web/src/components/AgencyOverviewMatrix.tsx`를 신설해 검색 탭 상단(결과 헤더와 `PortalDirectoryCard` 사이)에 접이식 18개 기관 매칭 요약 보드를 렌더링합니다. 각 기관 셀은 매칭 건수, 대표 매칭 문서 제목(클릭 시 미리보기), 기관 클릭 필터 토글을 제공합니다.
2. **개선 2 — 수집 범위·깊이 확대 (게시판 확장 + 다페이지/검색어 우선 크롤링)**
   - 실측 접속·첨부 추출 검증을 통과한 공개 자료실 게시판을 `worker/src/data/agencyBoards.ts` 및 `backend/app/data/seed_catalog.py`에 추가해 현재 1~2개 게시판만 보유한 7개 기관(`moe`, `busan`, `incheon`, `ulsan`, `sejong`, `jeonbuk`, `gyeongbuk`)을 모두 3~4개 이상으로 확충합니다.
   - Python 일일 대량 수집(`backend/app/cli/bulk_sync_d1.py`, `scripts/run-python-bulk-crawl.ps1`, `.github/workflows/daily-bulk-crawl.yml`) 기본값을 `max_pages=5`, `max_docs_per_agency=35`로 상향합니다.
   - Cloudflare Workers 크롤러(`worker/src/crawler.ts`, `worker/src/index.ts`, `web/src/components/RealtimeCrawlModal.tsx`)에 CMS별 페이지네이션(`buildPaginatedBoardUrl`), 게시판 균등 할당(`boardQuota`), 선택적 `maxPages`(실시간 기본 `2`), 선택적 `query`(검색어 토큰 일치 게시글 우선 탐색)를 추가하되 기존 `MAX_OUTBOUND_FETCHES = 42` 안전 한도와 90초 쿨다운은 유지합니다.
3. **개선 3 — 키워드 검색 매칭 유연화**
   - `web/src/utils/search.ts`에서 공백/구분자 무시 정규화(`normalizeKoreanSearchText`)를 `web/src/utils/law.ts`와 공유하고, 교육행정 도메인 약칭/동의어(`학폭`↔`학교폭력`, `방과후`↔`늘봄`↔`늘봄학교`↔`돌봄`, `교습비`↔`수강료`↔`교습료`, `이월`↔`이월금`↔`이월액`, `생기부`↔`학교생활기록부`, `학운위`↔`학교운영위원회`, `체험학습`↔`현장체험학습`↔`수학여행`, `초등`↔`초등학교`, `중등`↔`중고등학교`) 확장을 도입합니다.
   - 직접 일치 > 정규화 일치 > 동의어 일치 순으로 가중치를 부여하고, 2개 이상 토큰 질의에서 엄격 기준(`minRequired`)을 충족하는 문서가 0건일 때 **본문·제목 등 비기관 필드에서 1개 이상 일치하는 문서**만 안전하게 폴백 노출하는 `filterAndRankGuidelinesWithMeta` 및 `filterAndRankGuidelines`를 제공합니다.
   - `web/src/components/HighlightText.tsx`가 확장된 검색 토큰도 함께 강조 표시하며, Python 참고 백엔드 `backend/app/services/repository.py`의 `query_guidelines`도 동일한 정규화·동의어·폴백 규칙과 동기화합니다.

## 3. 제약 및 비목표
- **보안 원칙 유지**: 모든 신규 게시판 URL은 `ALLOWED_PUBLIC_ROOT_DOMAINS` 및 `assertPublicUrl` 정책을 통과하는 공개 교육청 누리집만 허용하며, 비공개 내부망은 배제합니다.
- **실시간 크롤링 런타임 한계**: Worker 실시간 크롤링은 외부 호출 상한(42회) 내에서 메타데이터와 게시글 본문 발췌를 우선 색인하며, 첨부파일 전체 본문/표 추출은 일일 Python 크롤러가 보강합니다.
- **R2 미사용**: 카드 등록이 필요한 Cloudflare R2 활성화는 이번 범위에서 제외합니다.
