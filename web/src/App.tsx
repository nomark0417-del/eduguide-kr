import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  RotateCcw,
  SearchX,
  X,
} from 'lucide-react';
import { AgencyOverviewMatrix } from './components/AgencyOverviewMatrix';
import { CollectedFilesView } from './components/CollectedFilesView';
import { CompareTray } from './components/CompareTray';
import { CompareView } from './components/CompareView';
import { DocumentCard } from './components/DocumentCard';
import { FilterSidebar } from './components/FilterSidebar';
import { Header, type ConnectionMode } from './components/Header';
import { LawThreeTierView } from './components/LawThreeTierView';
import { PortalDirectoryCard } from './components/PortalDirectoryCard';
import { PreviewModal, type PreviewModalTab } from './components/PreviewModal';
import {
  RealtimeCrawlModal,
  type RealtimeCrawlStartOptions,
} from './components/RealtimeCrawlModal';
import { SearchBarAndRag } from './components/SearchBarAndRag';
import { TelegramSimulator } from './components/TelegramSimulator';
import { AGENCIES, getAgencyById, SOURCE_CHANNEL_LABELS } from './data/agencies';
import { CRAWL_BATCH_SUMMARY, MOCK_GUIDELINES } from './data/mockGuidelines';
import { MOCK_LAW_BUNDLES } from './data/mockLaws';
import { guidelineService } from './services/guidelineService';
import type {
  AppTab,
  BackendHealthResponse,
  BoardHealthSummaryResponse,
  BulkCrawlDispatchRequest,
  CrawlBatchSummary,
  CrawlIngestedDocSummary,
  CrawlRunRequest,
  GuidelineDocument,
  LawBundle,
  RagAnswer,
  SearchFilters,
  SignedUrlResponse,
  WorkflowRunSummary,
} from './types/guideline';
import {
  buildSignedTxtContent,
  filterAndRankGuidelines,
  generateRagAnswer,
  summarizeAgenciesForSearch,
  triggerBrowserDownload,
} from './utils/search';

const BOOKMARK_STORAGE_KEY = 'eduguide.bookmarks.v1';
const DEFAULT_BOOKMARKS = ['seoul-budget-2026', 'seoul-hagwon-2026'];

const DEFAULT_FILTERS: SearchFilters = {
  query: '',
  agencyIds: [],
  categories: [],
  years: [],
  formats: [],
  sourceChannels: [],
  activeOnly: true,
  sortBy: 'latest',
};

function loadSavedBookmarks(): string[] {
  if (typeof window === 'undefined') return DEFAULT_BOOKMARKS;
  try {
    const raw = window.localStorage.getItem(BOOKMARK_STORAGE_KEY);
    if (!raw) return DEFAULT_BOOKMARKS;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')
      ? parsed
      : DEFAULT_BOOKMARKS;
  } catch {
    return DEFAULT_BOOKMARKS;
  }
}

function parseInitialDeeplink(): {
  initialTab: AppTab;
  initialQuery: string;
  initialPreview: {
    docId: string;
    sectionId?: string;
    initialTab?: PreviewModalTab;
  } | null;
  pendingDocDeeplink: {
    docId: string;
    sectionId?: string;
    initialTab?: PreviewModalTab;
  } | null;
  initialLawTarget: {
    bundleId: string;
    rowId?: string;
  } | null;
  includeDeprecated: boolean;
} {
  if (typeof window === 'undefined') {
    return {
      initialTab: 'search',
      initialQuery: '',
      initialPreview: null,
      pendingDocDeeplink: null,
      initialLawTarget: null,
      includeDeprecated: false,
    };
  }

  const params = new URLSearchParams(window.location.search);
  const rawTab = params.get('tab');
  const rawBundle = params.get('bundle');
  const rawRow = params.get('row');
  const rawDoc = params.get('doc');
  const rawSection = params.get('section') || undefined;
  const rawModalTab = params.get('modalTab');
  const rawQuery = params.get('q') || '';

  const validTabs: AppTab[] = ['search', 'law', 'files', 'compare'];
  let initialTab: AppTab =
    rawTab && validTabs.includes(rawTab as AppTab) ? (rawTab as AppTab) : 'search';

  let initialLawTarget: { bundleId: string; rowId?: string } | null = null;
  if (rawBundle || rawRow) {
    initialTab = 'law';
    initialLawTarget = {
      bundleId: rawBundle || MOCK_LAW_BUNDLES[0].id,
      rowId: rawRow || undefined,
    };
  }

  const validModalTabs: PreviewModalTab[] = ['text', 'pdf', 'meta', 'law'];
  const modalTab =
    rawModalTab && validModalTabs.includes(rawModalTab as PreviewModalTab)
      ? (rawModalTab as PreviewModalTab)
      : undefined;

  let initialPreview: {
    docId: string;
    sectionId?: string;
    initialTab?: PreviewModalTab;
  } | null = null;
  let pendingDocDeeplink: {
    docId: string;
    sectionId?: string;
    initialTab?: PreviewModalTab;
  } | null = null;
  let includeDeprecated = false;

  if (rawDoc) {
    const foundDoc = MOCK_GUIDELINES.find((d) => d.id === rawDoc);
    if (foundDoc) {
      initialPreview = {
        docId: foundDoc.id,
        sectionId: rawSection,
        initialTab: modalTab,
      };
      if (foundDoc.status === 'deprecated') {
        includeDeprecated = true;
      }
    } else {
      pendingDocDeeplink = {
        docId: rawDoc,
        sectionId: rawSection,
        initialTab: modalTab,
      };
    }
  }

  return {
    initialTab,
    initialQuery: rawQuery,
    initialPreview,
    pendingDocDeeplink,
    initialLawTarget,
    includeDeprecated,
  };
}

export function App() {
  const deeplink = useMemo(() => parseInitialDeeplink(), []);
  const pendingDeeplinkHandled = useRef(false);

  const [activeTab, setActiveTab] = useState<AppTab>(deeplink.initialTab);
  const [filters, setFilters] = useState<SearchFilters>(() => ({
    ...DEFAULT_FILTERS,
    query: deeplink.initialQuery,
    activeOnly: !deeplink.includeDeprecated,
  }));
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  const [allDocs, setAllDocs] = useState<GuidelineDocument[]>(MOCK_GUIDELINES);
  const [filteredDocs, setFilteredDocs] = useState<GuidelineDocument[]>(() =>
    filterAndRankGuidelines(MOCK_GUIDELINES, {
      ...DEFAULT_FILTERS,
      query: deeplink.initialQuery,
      activeOnly: !deeplink.includeDeprecated,
    })
  );
  const [lawBundles, setLawBundles] = useState<LawBundle[]>(MOCK_LAW_BUNDLES);
  const [batchSummary, setBatchSummary] =
    useState<CrawlBatchSummary>(CRAWL_BATCH_SUMMARY);
  const [ragAnswer, setRagAnswer] = useState<RagAnswer | null>(() =>
    deeplink.initialQuery.trim()
      ? generateRagAnswer(deeplink.initialQuery, MOCK_GUIDELINES)
      : null
  );
  const [backendHealth, setBackendHealth] =
    useState<BackendHealthResponse | null>(null);
  const [connectionMode, setConnectionMode] = useState<ConnectionMode>(
    guidelineService.isApiConfigured ? 'api_fallback' : 'mock'
  );
  const [isSearching, setIsSearching] = useState(false);
  const [isRagLoading, setIsRagLoading] = useState(false);
  const [isCrawling, setIsCrawling] = useState(false);
  const [crawlProgress, setCrawlProgress] = useState<string | null>(null);
  const [lastCrawlSummary, setLastCrawlSummary] = useState<string | null>(null);
  const [realtimeModalOpen, setRealtimeModalOpen] = useState(false);
  const [crawlPercent, setCrawlPercent] = useState(0);
  const [crawlLogs, setCrawlLogs] = useState<string[]>([]);
  const [newlyIngestedDocs, setNewlyIngestedDocs] = useState<
    CrawlIngestedDocSummary[]
  >([]);
  const crawlAbortRef = useRef(false);

  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [bookmarkedIds, setBookmarkedIds] = useState<string[]>(() =>
    loadSavedBookmarks()
  );

  const [previewTarget, setPreviewTarget] = useState<{
    docId: string;
    sectionId?: string;
    initialTab?: PreviewModalTab;
  } | null>(deeplink.initialPreview);
  const [focusedLawTarget, setFocusedLawTarget] = useState<{
    bundleId: string;
    rowId?: string;
  } | null>(deeplink.initialLawTarget);
  const [telegramOpen, setTelegramOpen] = useState(false);

  const [signedNotice, setSignedNotice] = useState<SignedUrlResponse | null>(
    null
  );
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [isDispatchingBulkCrawl, setIsDispatchingBulkCrawl] = useState(false);
  const [isRefreshingBulkStatus, setIsRefreshingBulkStatus] = useState(false);
  const [bulkCrawlMessage, setBulkCrawlMessage] = useState<string | null>(null);
  const [bulkCrawlRuns, setBulkCrawlRuns] = useState<WorkflowRunSummary[]>([]);
  const [bulkActionsUrl, setBulkActionsUrl] = useState<string>(
    'https://github.com/nomark0417-del/eduguide-kr/actions/workflows/daily-bulk-crawl.yml'
  );
  const [boardHealth, setBoardHealth] =
    useState<BoardHealthSummaryResponse | null>(null);
  const [isRunningBoardWatch, setIsRunningBoardWatch] = useState(false);
  const [boardWatchMessage, setBoardWatchMessage] = useState<string | null>(null);
  const bulkPollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (bulkPollTimerRef.current !== null) {
        window.clearTimeout(bulkPollTimerRef.current);
        bulkPollTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        BOOKMARK_STORAGE_KEY,
        JSON.stringify(bookmarkedIds)
      );
    } catch {
      // Ignore storage quota or private-mode restrictions
    }
  }, [bookmarkedIds]);

  useEffect(() => {
    let cancelled = false;

    Promise.all([
      guidelineService.getBackendHealth(),
      guidelineService.getAllGuidelines(),
      guidelineService.listLawBundles(),
      guidelineService.getBatchSummary(),
      guidelineService.getBoardHealth().catch(() => null),
    ]).then(([health, docs, bundles, summary, healthSummary]) => {
      if (cancelled) return;
      setBackendHealth(health);
      if (health?.status === 'ok') {
        setConnectionMode('api_live');
      } else {
        setConnectionMode(
          guidelineService.isApiConfigured ? 'api_fallback' : 'mock'
        );
      }

      if (docs.length > 0) {
        setAllDocs(docs);
        if (deeplink.pendingDocDeeplink && !pendingDeeplinkHandled.current) {
          pendingDeeplinkHandled.current = true;
          const matched = docs.find(
            (d) => d.id === deeplink.pendingDocDeeplink!.docId
          );
          if (matched) {
            setPreviewTarget({
              docId: matched.id,
              sectionId: deeplink.pendingDocDeeplink.sectionId,
              initialTab: deeplink.pendingDocDeeplink.initialTab,
            });
            if (matched.status === 'deprecated') {
              setFilters((prev) => ({ ...prev, activeOnly: false }));
            }
          }
        }
      }
      if (bundles.length > 0) setLawBundles(bundles);
      if (summary) setBatchSummary(summary);
      if (healthSummary) setBoardHealth(healthSummary);
    });

    return () => {
      cancelled = true;
    };
  }, [deeplink.pendingDocDeeplink]);

  useEffect(() => {
    let cancelled = false;
    setIsSearching(true);
    const timer = setTimeout(() => {
      guidelineService
        .listGuidelines(filters)
        .then((docs) => {
          if (!cancelled) {
            setFilteredDocs(docs);
          }
        })
        .finally(() => {
          if (!cancelled) {
            setIsSearching(false);
          }
        });
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [filters]);

  useEffect(() => {
    const trimmed = filters.query.trim();
    if (!trimmed) {
      setRagAnswer(null);
      setIsRagLoading(false);
      return;
    }

    let cancelled = false;
    setIsRagLoading(true);
    const timer = setTimeout(() => {
      guidelineService
        .askRag(trimmed, !filters.activeOnly)
        .then((ans) => {
          if (!cancelled) {
            setRagAnswer(ans);
          }
        })
        .finally(() => {
          if (!cancelled) {
            setIsRagLoading(false);
          }
        });
    }, 250);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [filters.query, filters.activeOnly]);

  useEffect(() => {
    if (!toastMessage) return;
    const timer = setTimeout(() => setToastMessage(null), 4500);
    return () => clearTimeout(timer);
  }, [toastMessage]);

  const compareDocs = useMemo(
    () =>
      compareIds
        .map((id) => allDocs.find((d) => d.id === id))
        .filter((d): d is GuidelineDocument => Boolean(d)),
    [compareIds, allDocs]
  );

  const selectedPreviewDoc = useMemo(
    () =>
      previewTarget
        ? allDocs.find((d) => d.id === previewTarget.docId) ?? null
        : null,
    [previewTarget, allDocs]
  );

  const activeFilterCount =
    filters.agencyIds.length +
    filters.categories.length +
    filters.years.length +
    filters.formats.length +
    filters.sourceChannels.length +
    (filters.activeOnly ? 0 : 1);

  const agencyOverview = useMemo(
    () => summarizeAgenciesForSearch(allDocs, filters),
    [allDocs, filters]
  );

  const agencyMatchCounts = useMemo(
    () =>
      Object.fromEntries(
        agencyOverview.items.map((item) => [item.agency.id, item.count])
      ),
    [agencyOverview]
  );

  const usedPartialFallback =
    filters.query.trim().length > 0 &&
    filteredDocs.length > 0 &&
    agencyOverview.usedPartialFallback;

  const handleToggleAgencyFilter = useCallback((agencyId: string) => {
    setFilters((prev) => ({
      ...prev,
      agencyIds: prev.agencyIds.includes(agencyId)
        ? prev.agencyIds.filter((id) => id !== agencyId)
        : [...prev.agencyIds, agencyId],
    }));
  }, []);

  const handleToggleCompare = (docId: string) => {
    setCompareIds((prev) => {
      if (prev.includes(docId)) {
        return prev.filter((id) => id !== docId);
      }
      if (prev.length >= 4) {
        setToastMessage('시도별 비교는 최대 4건까지 동시에 비교할 수 있습니다.');
        return prev;
      }
      return [...prev, docId];
    });
  };

  const handleToggleBookmark = (docId: string) => {
    setBookmarkedIds((prev) =>
      prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId]
    );
  };

  const handleDownloadSigned = async (doc: GuidelineDocument) => {
    const res = await guidelineService.requestSignedDownloadUrl(doc.id);
    setSignedNotice(res);

    const isRealRemoteUrl =
      res.downloadMode !== 'mock' &&
      connectionMode === 'api_live' &&
      /^https?:\/\//i.test(res.signedUrl) &&
      !res.signedUrl.includes('sim_');

    if (isRealRemoteUrl) {
      const anchor = document.createElement('a');
      anchor.href = res.signedUrl;
      anchor.download = res.fileName;
      anchor.rel = 'noopener noreferrer';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      setToastMessage(
        `임시 보안 다운로드 링크 발급 완료 (만료 ${res.expiresAt}) · ${res.fileName} 내려받기를 시작했습니다.`
      );
      return;
    }

    const txtContent = buildSignedTxtContent(doc);
    const txtFileName =
      doc.fileName.replace(/\.(hwpx|hwp|pdf)$/i, '') + '_추출본문.txt';
    triggerBrowserDownload(txtContent, txtFileName, 'text/plain;charset=utf-8;');
    setToastMessage(
      `GCS 서명 URL 발급 완료 (만료 ${res.expiresAt}) · ${txtFileName} 내려받기를 시작했습니다.`
    );
  };

  const handleOpenPreview = useCallback(
    (docId: string, sectionId?: string, initialTab?: PreviewModalTab) => {
      setPreviewTarget({ docId, sectionId, initialTab });
    },
    []
  );

  const handleClosePreview = useCallback(() => {
    setPreviewTarget(null);
  }, []);

  const handleJumpToLaw = useCallback((bundleId: string, rowId?: string) => {
    setFocusedLawTarget({ bundleId, rowId });
    setActiveTab('law');
  }, []);

  const resetAllFilters = () => {
    setFilters((prev) => ({
      ...DEFAULT_FILTERS,
      query: prev.query,
    }));
  };

  const handleTriggerCrawl = async (
    request: CrawlRunRequest,
    options?: { adminToken?: string; runAllBatched?: boolean }
  ) => {
    if (isCrawling) return;
    setIsCrawling(true);
    setLastCrawlSummary(null);

    try {
      if (options?.runAllBatched) {
        const batchSize = 3;
        const batches: (typeof AGENCIES)[] = [];
        for (let i = 0; i < AGENCIES.length; i += batchSize) {
          batches.push(AGENCIES.slice(i, i + batchSize));
        }

        let totalDiscovered = 0;
        let totalIngested = 0;
        let totalSkipped = 0;
        let totalErrors = 0;
        let abortedAuthMsg: string | null = null;

        for (let idx = 0; idx < batches.length; idx += 1) {
          const slice = batches[idx];
          const shortNames = slice.map((a) => a.shortName).join('·');
          setCrawlProgress(
            `배치 ${idx + 1}/${batches.length} (${shortNames}) 수집 중 · 누적 신규 ${totalIngested}건`
          );

          try {
            const res = await guidelineService.triggerCrawl(
              {
                agencyIds: slice.map((a) => a.id),
                maxDocsPerAgency: request.maxDocsPerAgency ?? 2,
                dryRun: false,
                includeOpenGoKr: false,
              },
              options.adminToken
            );
            if (!res) {
              setToastMessage('로컬 목업 모드에서는 실시간 수집을 실행할 수 없습니다.');
              return;
            }
            totalDiscovered += res.documentsDiscovered;
            totalIngested += res.documentsIngested;
            totalSkipped += res.documentsSkippedDuplicate;
            totalErrors += res.errors.length;
          } catch (batchErr) {
            const msg =
              batchErr instanceof Error
                ? batchErr.message
                : '배치 수집 중 오류가 발생했습니다.';
            if (msg.includes('(403)') || msg.includes('유효하지 않은 수집 실행 토큰')) {
              abortedAuthMsg = msg;
              break;
            }
            totalErrors += 1;
          }
        }

        const [docs, filtered, summary] = await Promise.all([
          guidelineService.getAllGuidelines(),
          guidelineService.listGuidelines(filters),
          guidelineService.getBatchSummary(),
        ]);
        if (docs.length > 0) setAllDocs(docs);
        setFilteredDocs(filtered);
        if (summary) setBatchSummary(summary);

        if (abortedAuthMsg) {
          setLastCrawlSummary(abortedAuthMsg);
          setToastMessage(abortedAuthMsg);
          return;
        }

        const summaryMsg = `18개 기관 분할 수집 완료 (${batches.length}배치) · 발견 ${totalDiscovered}건 · 신규 적재 ${totalIngested}건 · 중복 제외 ${totalSkipped}건${totalErrors > 0 ? ` · 오류/지연 ${totalErrors}건` : ''
          }`;
        setLastCrawlSummary(summaryMsg);
        setToastMessage(summaryMsg);
        return;
      }

      setCrawlProgress(
        request.dryRun
          ? '18개 교육청 공개 URL 보안 점검 중...'
          : '선택 기관 최신 공개 자료실 수집 중...'
      );
      const result = await guidelineService.triggerCrawl(request, options?.adminToken);
      if (!result) {
        setToastMessage('로컬 목업 모드에서는 실시간 수집을 실행할 수 없습니다.');
        return;
      }

      const [docs, filtered, summary] = await Promise.all([
        guidelineService.getAllGuidelines(),
        guidelineService.listGuidelines(filters),
        guidelineService.getBatchSummary(),
      ]);
      if (docs.length > 0) setAllDocs(docs);
      setFilteredDocs(filtered);
      if (summary) setBatchSummary(summary);

      if (result.dryRun) {
        const msg = `공개 URL 보안 점검 완료 (${result.agenciesProcessed}개 기관, 대상 게시판 ${result.documentsDiscovered}건 검증 · 차단 ${result.blockedUrls.length}건)`;
        setLastCrawlSummary(msg);
        setToastMessage(msg);
      } else {
        const errSuffix =
          result.errors.length > 0 ? ` · 오류/지연 ${result.errors.length}건` : '';
        const msg = `실시간 수집 완료: 발견 ${result.documentsDiscovered}건 · 신규 적재 ${result.documentsIngested}건 · 중복 제외 ${result.documentsSkippedDuplicate}건${errSuffix}`;
        setLastCrawlSummary(msg);
        setToastMessage(msg);
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : '수집 파이프라인 실행 중 오류가 발생했습니다.';
      setLastCrawlSummary(msg);
      setToastMessage(msg);
    } finally {
      setIsCrawling(false);
      setCrawlProgress(null);
    }
  };

  const handleRealtimeCrawl = async (options: RealtimeCrawlStartOptions) => {
    if (isCrawling) return;
    if (connectionMode !== 'api_live') {
      setToastMessage('백엔드에 연결된 상태에서만 실시간 수집을 실행할 수 있습니다.');
      return;
    }

    const targetIds =
      options.mode === 'all_18'
        ? AGENCIES.map((a) => a.id)
        : Array.from(new Set(options.agencyIds ?? []));
    if (targetIds.length === 0) return;

    const chunkSize = 3;
    const chunks: string[][] = [];
    for (let i = 0; i < targetIds.length; i += chunkSize) {
      chunks.push(targetIds.slice(i, i + chunkSize));
    }

    crawlAbortRef.current = false;
    setIsCrawling(true);
    setLastCrawlSummary(null);
    setNewlyIngestedDocs([]);
    setCrawlLogs([]);
    setCrawlPercent(0);

    let totalDiscovered = 0;
    let totalIngested = 0;
    let totalSkipped = 0;
    let totalErrors = 0;
    let cooldownBatches = 0;
    let processedBatches = 0;
    let stoppedByUser = false;
    const collected: CrawlIngestedDocSummary[] = [];

    const pushLog = (line: string) => setCrawlLogs((prev) => [...prev, line]);
    const refreshData = async () => {
      const [docs, filtered, summary] = await Promise.all([
        guidelineService.getAllGuidelines(),
        guidelineService.listGuidelines(filters),
        guidelineService.getBatchSummary(),
      ]);
      if (docs.length > 0) setAllDocs(docs);
      setFilteredDocs(filtered);
      if (summary) setBatchSummary(summary);
    };

    try {
      for (let idx = 0; idx < chunks.length; idx += 1) {
        if (crawlAbortRef.current) {
          stoppedByUser = true;
          break;
        }
        const slice = chunks[idx];
        const names = slice.map((id) => getAgencyById(id).shortName).join('·');
        setCrawlProgress(
          `배치 ${idx + 1}/${chunks.length} (${names}) 수집 중 · 누적 신규 ${totalIngested}건`
        );

        try {
          const res = await guidelineService.triggerRealtimeCrawl({
            agencyIds: slice,
            maxDocsPerAgency: options.maxDocsPerAgency ?? 3,
            maxPages: options.maxPages ?? 2,
            ...(options.query?.trim() ? { query: options.query.trim() } : {}),
          });
          if (!res) {
            setToastMessage('로컬 목업 모드에서는 실시간 수집을 실행할 수 없습니다.');
            return;
          }
          processedBatches += 1;
          totalDiscovered += res.documentsDiscovered;
          totalIngested += res.documentsIngested;
          totalSkipped += res.documentsSkippedDuplicate;
          totalErrors += res.errors.length;
          if (res.ingestedDocs?.length) {
            collected.push(...res.ingestedDocs);
            setNewlyIngestedDocs([...collected]);
          }
          pushLog(
            `배치 ${idx + 1} (${names}): 발견 ${res.documentsDiscovered}건 · 신규 ${res.documentsIngested}건 · 기존 ${res.documentsSkippedDuplicate}건${res.cooldownSkippedAgencies?.length
              ? ` · 대기 중 기관 ${res.cooldownSkippedAgencies.length}곳 제외`
              : ''
            }`
          );
          if (res.documentsIngested > 0) {
            await refreshData();
          }
        } catch (batchErr) {
          const msg =
            batchErr instanceof Error ? batchErr.message : '배치 수집 중 오류가 발생했습니다.';
          if (msg.includes('(429)')) {
            cooldownBatches += 1;
            pushLog(`배치 ${idx + 1} (${names}): 최근 수집 직후라 건너뜀 (90초 대기)`);
          } else {
            totalErrors += 1;
            pushLog(`배치 ${idx + 1} (${names}): ${msg}`);
          }
        }

        setCrawlPercent(((idx + 1) / chunks.length) * 100);
      }

      await refreshData();

      const errSuffix = totalErrors > 0 ? ` · 오류/지연 ${totalErrors}건` : '';
      const coolSuffix =
        cooldownBatches > 0 ? ` · 대기 시간 중 건너뛴 배치 ${cooldownBatches}개` : '';
      const stopSuffix = stoppedByUser ? ' (사용자 중지)' : '';
      const msg =
        totalIngested > 0
          ? `실시간 수집 완료${stopSuffix}: 신규 ${totalIngested}건 반영 · 확인 ${totalDiscovered}건 · 기존 ${totalSkipped}건 제외${errSuffix}${coolSuffix}`
          : processedBatches > 0
            ? `실시간 수집 완료${stopSuffix}: 최신 자료 ${totalDiscovered}건 확인 · 새로 추가할 자료 없음(모두 최신 상태)${errSuffix}${coolSuffix}`
            : `실시간 수집이 실행되지 않았습니다${stopSuffix}${coolSuffix}`;
      setLastCrawlSummary(msg);
      setToastMessage(msg);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : '실시간 수집 중 오류가 발생했습니다.';
      setLastCrawlSummary(msg);
      setToastMessage(msg);
    } finally {
      setIsCrawling(false);
      setCrawlProgress(null);
    }
  };

  const handleQuickRealtimeUpdate = () => {
    if (filters.agencyIds.length >= 1 && filters.agencyIds.length <= 3) {
      setRealtimeModalOpen(true);
      void handleRealtimeCrawl({
        mode: 'agencies',
        agencyIds: filters.agencyIds,
        maxDocsPerAgency: 4,
        maxPages: 2,
        ...(filters.query.trim() ? { query: filters.query.trim() } : {}),
      });
      return;
    }
    setRealtimeModalOpen(true);
  };

  const clearBulkPollTimer = useCallback(() => {
    if (bulkPollTimerRef.current !== null) {
      window.clearTimeout(bulkPollTimerRef.current);
      bulkPollTimerRef.current = null;
    }
  }, []);

  const handleRefreshBulkCrawlStatus = useCallback(
    async (adminToken: string, pollAttempt = 0) => {
      if (connectionMode !== 'api_live') {
        setToastMessage('백엔드에 연결된 상태에서만 워크플로 상태를 조회할 수 있습니다.');
        return;
      }
      clearBulkPollTimer();
      setIsRefreshingBulkStatus(true);
      try {
        const res = await guidelineService.getBulkCrawlWorkflowStatus(adminToken);
        if (!res) {
          setBulkCrawlMessage('로컬 목업 모드에서는 GitHub Actions 상태를 조회할 수 없습니다.');
          return;
        }
        setBulkActionsUrl(res.actionsUrl);
        setBulkCrawlRuns(res.runs);
        const latest = res.runs[0];
        if (!latest) {
          setBulkCrawlMessage('아직 기록된 대량수집 실행 이력이 없습니다.');
          return;
        }
        if (latest.status === 'queued' || latest.status === 'in_progress') {
          const stateLabel =
            latest.status === 'queued' ? '대기 중(queued)' : '수집 실행 중(in_progress)';
          setBulkCrawlMessage(
            `워크플로 #${latest.runNumber} 현재 상태: ${stateLabel} · 완료 시 D1·R2에 자동 반영됩니다.`
          );
          if (pollAttempt < 6) {
            bulkPollTimerRef.current = window.setTimeout(() => {
              void handleRefreshBulkCrawlStatus(adminToken, pollAttempt + 1);
            }, 15000);
          }
          return;
        }

        const outcomeLabel =
          latest.conclusion === 'success'
            ? '성공 완료'
            : `종료 (${latest.conclusion ?? latest.status})`;
        setBulkCrawlMessage(`최근 워크플로 #${latest.runNumber}: ${outcomeLabel}`);
        if (latest.conclusion === 'success') {
          const [docs, filtered, summary] = await Promise.all([
            guidelineService.getAllGuidelines(),
            guidelineService.listGuidelines(filters),
            guidelineService.getBatchSummary(),
          ]);
          if (docs.length > 0) setAllDocs(docs);
          setFilteredDocs(filtered);
          if (summary) setBatchSummary(summary);
        }
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : 'GitHub Actions 상태 조회 중 오류가 발생했습니다.';
        setBulkCrawlMessage(msg);
      } finally {
        setIsRefreshingBulkStatus(false);
      }
    },
    [clearBulkPollTimer, connectionMode, filters]
  );

  const handleDispatchBulkCrawl = async (
    request: BulkCrawlDispatchRequest,
    adminToken: string
  ) => {
    if (isDispatchingBulkCrawl) return;
    if (connectionMode !== 'api_live') {
      setToastMessage('백엔드에 연결된 상태에서만 전체 대량수집을 요청할 수 있습니다.');
      return;
    }

    clearBulkPollTimer();
    setIsDispatchingBulkCrawl(true);
    setBulkCrawlMessage('GitHub Actions 전체 대량수집 워크플로 시작 요청 중...');
    try {
      const res = await guidelineService.dispatchBulkCrawlWorkflow(
        request,
        adminToken
      );
      if (!res) {
        setBulkCrawlMessage('로컬 목업 모드에서는 GitHub Actions를 호출할 수 없습니다.');
        return;
      }
      setBulkActionsUrl(res.actionsUrl);
      if (res.latestRun) {
        setBulkCrawlRuns([res.latestRun]);
      }
      const scopeDesc =
        res.inputs.agencies === 'all'
          ? '전국 18개 기관 (211개 게시판 + 자치법규)'
          : res.inputs.agencies;
      const msg = `${res.message} [대상: ${scopeDesc}]`;
      setBulkCrawlMessage(msg);
      setToastMessage('GitHub Actions 전체 대량수집 실행이 요청되었습니다.');
      bulkPollTimerRef.current = window.setTimeout(() => {
        void handleRefreshBulkCrawlStatus(adminToken, 0);
      }, 4500);
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'GitHub Actions 실행 요청 중 오류가 발생했습니다.';
      setBulkCrawlMessage(msg);
      setToastMessage(msg);
    } finally {
      setIsDispatchingBulkCrawl(false);
    }
  };

  const handleRefreshBoardHealth = useCallback(async () => {
    if (connectionMode !== 'api_live') return;
    try {
      const summary = await guidelineService.getBoardHealth();
      if (summary) setBoardHealth(summary);
    } catch {
      // Non-fatal diagnostics fetch
    }
  }, [connectionMode]);

  const handleTriggerBoardWatch = async (
    adminToken: string,
    agencyIds?: string[]
  ) => {
    if (isRunningBoardWatch) return;
    if (connectionMode !== 'api_live') {
      setToastMessage('백엔드에 연결된 상태에서만 경량 감시를 실행할 수 있습니다.');
      return;
    }
    setIsRunningBoardWatch(true);
    setBoardWatchMessage('부서별 게시판 1페이지 경량 감시 중...');
    try {
      const res = await guidelineService.triggerBoardWatch(adminToken, {
        maxBoards: 36,
        triggerDispatch: true,
        ...(agencyIds && agencyIds.length > 0 ? { agencyIds } : {}),
      });
      if (!res) {
        setBoardWatchMessage('로컬 목업 모드에서는 경량 감시를 실행할 수 없습니다.');
        return;
      }
      const changedText =
        res.changedAgencies.length > 0
          ? `신규 글 감지: ${res.changedAgencies.join(', ')}`
          : '신규 변경 없음';
      const edgeText =
        res.edgeRestrictedAgencies && res.edgeRestrictedAgencies.length > 0
          ? ` · Python 전용 위임 대상: ${res.edgeRestrictedAgencies.join(', ')}`
          : '';
      const dispatchText = res.dispatched
        ? ' · Python 본문 수집 자동 트리거 완료'
        : res.dispatchReason === 'cooldown_active'
          ? ' · 자동 트리거 쿨다운 대기 중'
          : '';
      const msg = `${res.checkedBoards}개 게시판 점검 완료 (${changedText}${edgeText}${dispatchText})`;
      setBoardWatchMessage(msg);
      setToastMessage(msg);
      const updatedHealth = await guidelineService.getBoardHealth().catch(() => null);
      if (updatedHealth) setBoardHealth(updatedHealth);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : '경량 목록 감시 중 오류가 발생했습니다.';
      setBoardWatchMessage(msg);
      setToastMessage(msg);
    } finally {
      setIsRunningBoardWatch(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F7F8FA] pb-24 text-slate-900">
      <Header
        activeTab={activeTab}
        onTabChange={setActiveTab}
        totalDocsCount={allDocs.length}
        lawCount={lawBundles.length}
        compareCount={compareIds.length}
        bookmarkCount={bookmarkedIds.length}
        connectionMode={connectionMode}
        backendHealth={backendHealth}
        onOpenTelegram={() => setTelegramOpen(true)}
        isCrawling={isCrawling}
        onOpenRealtimeCrawl={() => setRealtimeModalOpen(true)}
      />

      {/* Global Toast */}
      {toastMessage && (
        <div
          role="status"
          className="fixed right-4 top-28 z-50 flex max-w-md items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-900 px-4 py-3 text-xs text-white shadow-xl"
        >
          <CheckCircle2 className="mt-0.5 h-4 w-4 text-emerald-300 shrink-0" />
          <span className="flex-1 leading-relaxed">{toastMessage}</span>
          <button
            type="button"
            onClick={() => setToastMessage(null)}
            aria-label="알림 닫기"
            className="text-emerald-200 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      <main className="mx-auto max-w-7xl px-4 py-6">
        {activeTab === 'search' && (
          <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
            <FilterSidebar
              filters={filters}
              allDocs={allDocs}
              agencyMatchCounts={agencyMatchCounts}
              onChange={setFilters}
              onReset={resetAllFilters}
              mobileOpen={mobileFiltersOpen}
              onCloseMobile={() => setMobileFiltersOpen(false)}
            />

            <div className="min-w-0 flex-1 space-y-4">
              <SearchBarAndRag
                query={filters.query}
                sortBy={filters.sortBy}
                activeFilterCount={activeFilterCount}
                ragAnswer={ragAnswer}
                isLoading={isRagLoading}
                onQueryChange={(q) => setFilters((prev) => ({ ...prev, query: q }))}
                onSortChange={(sortBy) =>
                  setFilters((prev) => ({ ...prev, sortBy }))
                }
                onOpenMobileFilters={() => setMobileFiltersOpen(true)}
                onOpenCitation={(docId, sectionId) =>
                  handleOpenPreview(docId, sectionId)
                }
                onOpenLaw={handleJumpToLaw}
              />

              {/* Deprecated included warning */}
              {!filters.activeOnly && (
                <div className="flex flex-col gap-2 rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />
                    <span>
                      <strong>구버전·폐지 지침이 결과에 포함되어 있습니다.</strong>{' '}
                      실무 적용 전 반드시 현행 시행 여부를 확인하세요.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setFilters((prev) => ({ ...prev, activeOnly: true }))
                    }
                    className="self-start sm:self-auto rounded-lg bg-amber-700 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-amber-800 shrink-0"
                  >
                    현행 지침만 보기로 전환
                  </button>
                </div>
              )}

              {/* Results header & active filter chips */}
              <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                <div className="text-xs sm:text-sm font-semibold text-slate-700">
                  검색 결과{' '}
                  <span className="font-bold text-[#1B365D]">
                    {filteredDocs.length}
                  </span>
                  건
                  {filters.activeOnly && (
                    <span className="ml-2 text-xs font-normal text-slate-500">
                      (폐지·구버전 자동 제외됨)
                    </span>
                  )}
                  {usedPartialFallback && (
                    <span className="ml-2 inline-flex items-center rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-800">
                      일부 키워드 일치 결과 포함
                    </span>
                  )}
                  {isSearching && (
                    <span className="ml-2 text-xs font-normal text-blue-600">
                      · 조회 중...
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  onClick={handleQuickRealtimeUpdate}
                  disabled={isCrawling}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#1B365D] bg-white px-3 py-1.5 text-[11px] font-semibold text-[#1B365D] hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isCrawling ? 'animate-spin' : ''}`} />
                  {isCrawling ? '실시간 수집 중...' : '실시간 업데이트'}
                </button>

                {activeFilterCount > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {filters.agencyIds.map((id) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() =>
                          setFilters((prev) => ({
                            ...prev,
                            agencyIds: prev.agencyIds.filter((x) => x !== id),
                          }))
                        }
                        className="inline-flex items-center gap-1 rounded-full bg-blue-100 px-2.5 py-0.5 text-[11px] font-semibold text-blue-800"
                      >
                        {getAgencyById(id).shortName}
                        <X className="h-3 w-3" />
                      </button>
                    ))}
                    {filters.categories.map((cat) => (
                      <button
                        key={cat}
                        type="button"
                        onClick={() =>
                          setFilters((prev) => ({
                            ...prev,
                            categories: prev.categories.filter((x) => x !== cat),
                          }))
                        }
                        className="inline-flex items-center gap-1 rounded-full bg-slate-200 px-2.5 py-0.5 text-[11px] font-semibold text-slate-800"
                      >
                        {cat}
                        <X className="h-3 w-3" />
                      </button>
                    ))}
                    {filters.sourceChannels.map((ch) => (
                      <button
                        key={ch}
                        type="button"
                        onClick={() =>
                          setFilters((prev) => ({
                            ...prev,
                            sourceChannels: prev.sourceChannels.filter(
                              (x) => x !== ch
                            ),
                          }))
                        }
                        className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-900"
                      >
                        {SOURCE_CHANNEL_LABELS[ch].badgeText}
                        <X className="h-3 w-3" />
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <AgencyOverviewMatrix
                overview={agencyOverview}
                query={filters.query}
                selectedAgencyIds={filters.agencyIds}
                onToggleAgency={handleToggleAgencyFilter}
                onClearAgencies={() =>
                  setFilters((prev) => ({ ...prev, agencyIds: [] }))
                }
                onOpenPreview={(docId) => handleOpenPreview(docId)}
              />

              <PortalDirectoryCard
                totalIndexedCount={allDocs.length}
                filteredCount={filteredDocs.length}
                query={filters.query}
                selectedAgencyIds={filters.agencyIds}
              />

              {/* Document list */}
              {filteredDocs.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-12 text-center">
                  <SearchX className="mx-auto h-10 w-10 text-slate-300" />
                  <h3 className="mt-3 text-sm font-bold text-slate-800">
                    조건에 맞는 지침·매뉴얼이 없습니다
                  </h3>
                  <p className="mt-1 text-xs text-slate-500">
                    검색어를 줄이거나 선택된 기관·분야 필터를 초기화해 보세요.
                  </p>
                  <button
                    type="button"
                    onClick={() => setFilters(DEFAULT_FILTERS)}
                    className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[#1B365D] px-4 py-2 text-xs font-semibold text-white hover:bg-[#24477a]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    전체 조건 초기화
                  </button>
                </div>
              ) : (
                <div className="space-y-3.5">
                  {filteredDocs.map((doc) => (
                    <DocumentCard
                      key={doc.id}
                      doc={doc}
                      lawBundles={lawBundles}
                      query={filters.query}
                      isCompared={compareIds.includes(doc.id)}
                      isBookmarked={bookmarkedIds.includes(doc.id)}
                      onOpenPreview={handleOpenPreview}
                      onToggleCompare={handleToggleCompare}
                      onToggleBookmark={handleToggleBookmark}
                      onDownloadSigned={handleDownloadSigned}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === 'law' && (
          <LawThreeTierView
            allDocs={allDocs}
            lawBundles={lawBundles}
            lawApiMode={backendHealth?.modes.lawApi ?? 'seed_fallback'}
            focusedTarget={focusedLawTarget}
            onClearFocusTarget={() => setFocusedLawTarget(null)}
            onOpenGuideline={(docId) => handleOpenPreview(docId)}
          />
        )}

        {activeTab === 'files' && (
          <CollectedFilesView
            allDocs={allDocs}
            batchSummary={batchSummary}
            bookmarkedIds={bookmarkedIds}
            connectionMode={connectionMode}
            isCrawling={isCrawling}
            crawlProgress={crawlProgress}
            lastCrawlSummary={lastCrawlSummary}
            isDispatchingBulkCrawl={isDispatchingBulkCrawl}
            isRefreshingBulkStatus={isRefreshingBulkStatus}
            bulkCrawlMessage={bulkCrawlMessage}
            bulkCrawlRuns={bulkCrawlRuns}
            bulkActionsUrl={bulkActionsUrl}
            githubDispatchMode={backendHealth?.modes?.githubDispatch}
            boardHealth={boardHealth}
            isRunningBoardWatch={isRunningBoardWatch}
            boardWatchMessage={boardWatchMessage}
            onRefreshBoardHealth={() => void handleRefreshBoardHealth()}
            onTriggerBoardWatch={(tok, agencyIds) =>
              void handleTriggerBoardWatch(tok, agencyIds)
            }
            onDispatchBulkCrawl={(req, tok) =>
              void handleDispatchBulkCrawl(req, tok)
            }
            onRefreshBulkCrawlStatus={(tok) =>
              void handleRefreshBulkCrawlStatus(tok)
            }
            onTriggerCrawl={handleTriggerCrawl}
            onRealtimeCrawl={(opts) => void handleRealtimeCrawl(opts)}
            onToggleBookmark={handleToggleBookmark}
            onOpenPreview={(docId) => handleOpenPreview(docId)}
            onDownloadSigned={handleDownloadSigned}
          />
        )}

        {activeTab === 'compare' && (
          <CompareView
            allDocs={allDocs}
            compareIds={compareIds}
            onSetCompareIds={setCompareIds}
            onRemoveCompareId={(id) =>
              setCompareIds((prev) => prev.filter((x) => x !== id))
            }
            onOpenPreview={(docId) => handleOpenPreview(docId)}
          />
        )}
      </main>

      {activeTab !== 'compare' && (
        <CompareTray
          docs={compareDocs}
          onRemove={(id) =>
            setCompareIds((prev) => prev.filter((x) => x !== id))
          }
          onClear={() => setCompareIds([])}
          onOpenCompare={() => setActiveTab('compare')}
        />
      )}

      <PreviewModal
        doc={selectedPreviewDoc}
        lawBundles={lawBundles}
        pdfPreviewUrl={
          selectedPreviewDoc && connectionMode === 'api_live'
            ? guidelineService.getPdfPreviewUrl(selectedPreviewDoc.id)
            : null
        }
        initialSectionId={previewTarget?.sectionId}
        initialTab={previewTarget?.initialTab}
        globalQuery={filters.query}
        isCompared={
          selectedPreviewDoc ? compareIds.includes(selectedPreviewDoc.id) : false
        }
        isBookmarked={
          selectedPreviewDoc
            ? bookmarkedIds.includes(selectedPreviewDoc.id)
            : false
        }
        signedDownloadNotice={signedNotice}
        onClose={handleClosePreview}
        onSwitchDoc={handleOpenPreview}
        onJumpToLaw={handleJumpToLaw}
        onToggleCompare={handleToggleCompare}
        onToggleBookmark={handleToggleBookmark}
        onDownloadSigned={handleDownloadSigned}
      />

      <RealtimeCrawlModal
        open={realtimeModalOpen}
        onClose={() => setRealtimeModalOpen(false)}
        connectionMode={connectionMode}
        totalDocsCount={allDocs.length}
        batchSummary={batchSummary}
        selectedFilterAgencyIds={filters.agencyIds}
        currentQuery={filters.query}
        isCrawling={isCrawling}
        crawlProgress={crawlProgress}
        crawlPercent={crawlPercent}
        crawlLogs={crawlLogs}
        newlyIngestedDocs={newlyIngestedDocs}
        lastCrawlSummary={lastCrawlSummary}
        onStartCrawl={(opts) => void handleRealtimeCrawl(opts)}
        onStopCrawl={() => {
          crawlAbortRef.current = true;
        }}
        onOpenPreview={(docId) => handleOpenPreview(docId)}
        onOpenBulkCrawlPanel={() => setActiveTab('files')}
      />

      <TelegramSimulator
        open={telegramOpen}
        onClose={() => setTelegramOpen(false)}
        onOpenPreview={(docId, sectionId) => handleOpenPreview(docId, sectionId)}
        onOpenLaw={handleJumpToLaw}
      />
    </div>
  );
}

export default App;
