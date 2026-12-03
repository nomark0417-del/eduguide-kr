import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bookmark,
  BookmarkCheck,
  CheckCircle2,
  Clock,
  Cloud,
  Download,
  ExternalLink,
  Eye,
  FileArchive,
  FileSpreadsheet,
  KeyRound,
  Lock,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
} from 'lucide-react';
import { AGENCIES, getAgencyById, SOURCE_CHANNEL_LABELS } from '../data/agencies';
import type {
  BoardHealthSummaryResponse,
  BulkCrawlDispatchRequest,
  CrawlBatchSummary,
  CrawlRunRequest,
  FileFormat,
  GuidelineDocument,
  SourceChannel,
  WorkflowRunSummary,
} from '../types/guideline';
import {
  buildBundleHtml,
  formatDocumentsCsv,
  triggerBrowserDownload,
} from '../utils/search';
import type { ConnectionMode } from './Header';
import type { RealtimeCrawlStartOptions } from './RealtimeCrawlModal';

const CRAWL_TOKEN_SESSION_KEY = 'eduguide.crawlToken.session';

function loadSessionCrawlToken(): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.sessionStorage.getItem(CRAWL_TOKEN_SESSION_KEY) ?? '';
  } catch {
    return '';
  }
}

interface CollectedFilesViewProps {
  allDocs: GuidelineDocument[];
  batchSummary: CrawlBatchSummary;
  bookmarkedIds: string[];
  connectionMode?: ConnectionMode;
  isCrawling?: boolean;
  crawlProgress?: string | null;
  lastCrawlSummary?: string | null;
  isDispatchingBulkCrawl?: boolean;
  isRefreshingBulkStatus?: boolean;
  bulkCrawlMessage?: string | null;
  bulkCrawlRuns?: WorkflowRunSummary[];
  bulkActionsUrl?: string;
  githubDispatchMode?: 'live' | 'unconfigured';
  boardHealth?: BoardHealthSummaryResponse | null;
  isRunningBoardWatch?: boolean;
  boardWatchMessage?: string | null;
  onRefreshBoardHealth?: () => void;
  onTriggerBoardWatch?: (adminToken: string, agencyIds?: string[]) => void;
  onDispatchBulkCrawl?: (
    request: BulkCrawlDispatchRequest,
    adminToken: string
  ) => void;
  onRefreshBulkCrawlStatus?: (adminToken: string) => void;
  onTriggerCrawl?: (
    request: CrawlRunRequest,
    options?: { adminToken?: string; runAllBatched?: boolean }
  ) => void;
  onRealtimeCrawl?: (options: RealtimeCrawlStartOptions) => void;
  onToggleBookmark: (docId: string) => void;
  onOpenPreview: (docId: string) => void;
  onDownloadSigned: (doc: GuidelineDocument) => void;
}

export const CollectedFilesView: React.FC<CollectedFilesViewProps> = ({
  allDocs,
  batchSummary,
  bookmarkedIds,
  connectionMode = 'mock',
  isCrawling = false,
  crawlProgress = null,
  lastCrawlSummary = null,
  isDispatchingBulkCrawl = false,
  isRefreshingBulkStatus = false,
  bulkCrawlMessage = null,
  bulkCrawlRuns = [],
  bulkActionsUrl = 'https://github.com/nomark0417-del/eduguide-kr/actions/workflows/daily-bulk-crawl.yml',
  githubDispatchMode,
  boardHealth = null,
  isRunningBoardWatch = false,
  boardWatchMessage = null,
  onRefreshBoardHealth,
  onTriggerBoardWatch,
  onDispatchBulkCrawl,
  onRefreshBulkCrawlStatus,
  onTriggerCrawl,
  onRealtimeCrawl,
  onToggleBookmark,
  onOpenPreview,
  onDownloadSigned,
}) => {
  const [searchText, setSearchText] = useState('');
  const [agencyFilter, setAgencyFilter] = useState<string>('all');
  const [formatFilter, setFormatFilter] = useState<FileFormat | 'all'>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceChannel | 'all'>('all');
  const [onlyBookmarked, setOnlyBookmarked] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [adminToken, setAdminToken] = useState<string>(() => loadSessionCrawlToken());
  const [crawlScope, setCrawlScope] = useState<string>('all_batched');
  const [tokenNotice, setTokenNotice] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showAllHealthBoards, setShowAllHealthBoards] = useState(false);

  const handleTokenChange = (value: string) => {
    setAdminToken(value);
    if (tokenNotice && value.trim()) setTokenNotice(null);
    if (typeof window === 'undefined') return;
    try {
      if (value.trim()) {
        window.sessionStorage.setItem(CRAWL_TOKEN_SESSION_KEY, value.trim());
      } else {
        window.sessionStorage.removeItem(CRAWL_TOKEN_SESSION_KEY);
      }
    } catch {
      // Ignore restricted sessionStorage environments
    }
  };

  const triggerWithTokenCheck = (
    request: CrawlRunRequest,
    runAllBatched = false
  ) => {
    if (!onTriggerCrawl) return;
    const trimmed = adminToken.trim();
    if (!trimmed) {
      setTokenNotice('수집 실행을 위해 관리자 토큰(CRAWL_ADMIN_TOKEN)을 입력해 주세요.');
      return;
    }
    setTokenNotice(null);
    onTriggerCrawl(request, { adminToken: trimmed, runAllBatched });
  };

  const resolveBulkAgencies = (): string => {
    if (crawlScope === 'all_batched') return 'all';
    if (crawlScope === 'sample_4') return 'moe,seoul,busan,gyeongnam';
    return crawlScope.replace(/^agency:/, '');
  };

  const requireAdminToken = (actionLabel: string): string | null => {
    const trimmed = adminToken.trim();
    if (!trimmed) {
      setTokenNotice(`${actionLabel}을(를) 위해 관리자 토큰(CRAWL_ADMIN_TOKEN)을 입력해 주세요.`);
      return null;
    }
    setTokenNotice(null);
    return trimmed;
  };

  const formatWorkflowStatusBadge = (run: WorkflowRunSummary): {
    label: string;
    className: string;
  } => {
    if (run.status === 'queued') {
      return { label: '대기 중', className: 'bg-amber-100 text-amber-800' };
    }
    if (run.status === 'in_progress') {
      return { label: '실행 중', className: 'bg-blue-100 text-blue-800' };
    }
    if (run.conclusion === 'success') {
      return { label: '성공 완료', className: 'bg-emerald-100 text-emerald-800' };
    }
    return {
      label: run.conclusion ?? run.status,
      className: 'bg-rose-100 text-rose-800',
    };
  };

  const handleRunLiveCrawlClick = () => {
    if (onRealtimeCrawl) {
      if (crawlScope === 'all_batched') {
        onRealtimeCrawl({ mode: 'all_18', maxDocsPerAgency: 2, maxPages: 2 });
      } else if (crawlScope === 'sample_4') {
        onRealtimeCrawl({
          mode: 'agencies',
          agencyIds: ['moe', 'seoul', 'busan', 'gyeongnam'],
          maxDocsPerAgency: 2,
          maxPages: 2,
        });
      } else {
        onRealtimeCrawl({
          mode: 'agencies',
          agencyIds: [crawlScope.replace(/^agency:/, '')],
          maxDocsPerAgency: 3,
          maxPages: 2,
        });
      }
      return;
    }
    if (crawlScope === 'all_batched') {
      triggerWithTokenCheck({ dryRun: false, maxDocsPerAgency: 2 }, true);
      return;
    }
    if (crawlScope === 'sample_4') {
      triggerWithTokenCheck(
        {
          dryRun: false,
          agencyIds: ['moe', 'seoul', 'busan', 'gyeongnam'],
          maxDocsPerAgency: 2,
          includeOpenGoKr: false,
        },
        false
      );
      return;
    }
    const agencyId = crawlScope.replace(/^agency:/, '');
    triggerWithTokenCheck(
      {
        dryRun: false,
        agencyIds: [agencyId],
        maxDocsPerAgency: 3,
        includeOpenGoKr: false,
      },
      false
    );
  };

  const formatCounts = useMemo(() => {
    return allDocs.reduce(
      (acc, d) => {
        acc[d.fileFormat] += 1;
        return acc;
      },
      { hwpx: 0, hwp: 0, pdf: 0 }
    );
  }, [allDocs]);

  const pdfConvertedCount = useMemo(
    () => allDocs.filter((d) => d.pdfConverted).length,
    [allDocs]
  );

  const fullTextExtractedCount = useMemo(
    () =>
      allDocs.filter(
        (d) =>
          d.textExtracted &&
          d.extractionEngine !== 'cf-workers-metadata-crawler'
      ).length,
    [allDocs]
  );

  const agencyCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const agency of AGENCIES) {
      counts.set(agency.id, 0);
    }
    for (const doc of allDocs) {
      counts.set(doc.agencyId, (counts.get(doc.agencyId) ?? 0) + 1);
    }
    return counts;
  }, [allDocs]);

  const filteredDocs = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return allDocs.filter((doc) => {
      if (agencyFilter !== 'all' && doc.agencyId !== agencyFilter) return false;
      if (formatFilter !== 'all' && doc.fileFormat !== formatFilter) return false;
      if (sourceFilter !== 'all' && doc.sourceChannel !== sourceFilter) return false;
      if (onlyBookmarked && !bookmarkedIds.includes(doc.id)) return false;
      if (q) {
        const agency = getAgencyById(doc.agencyId);
        const hay = `${doc.fileName} ${doc.title} ${agency.name} ${doc.gcsPath}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    allDocs,
    searchText,
    agencyFilter,
    formatFilter,
    sourceFilter,
    onlyBookmarked,
    bookmarkedIds,
  ]);

  const allVisibleSelected =
    filteredDocs.length > 0 &&
    filteredDocs.every((doc) => selectedIds.includes(doc.id));

  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      const visibleSet = new Set(filteredDocs.map((d) => d.id));
      setSelectedIds((prev) => prev.filter((id) => !visibleSet.has(id)));
    } else {
      const merged = new Set([...selectedIds, ...filteredDocs.map((d) => d.id)]);
      setSelectedIds(Array.from(merged));
    }
  };

  const toggleSelectOne = (docId: string) => {
    setSelectedIds((prev) =>
      prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId]
    );
  };

  const selectedDocs = useMemo(
    () => allDocs.filter((d) => selectedIds.includes(d.id)),
    [allDocs, selectedIds]
  );

  const handleExportCsv = () => {
    const target = selectedDocs.length > 0 ? selectedDocs : filteredDocs;
    if (target.length === 0) return;
    const csv = formatDocumentsCsv(target);
    triggerBrowserDownload(
      csv,
      `일괄수집_교육지침_목록_${target.length}건.csv`,
      'text/csv;charset=utf-8;'
    );
  };

  const handleDownloadBundle = () => {
    const target = selectedDocs.length > 0 ? selectedDocs : filteredDocs;
    if (target.length === 0) return;
    const html = buildBundleHtml(target);
    triggerBrowserDownload(
      html,
      `일괄수집_교육지침_번들_${target.length}건.html`,
      'text/html;charset=utf-8;'
    );
  };

  return (
    <div className="space-y-5">
      {/* Pipeline KPI Strip */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>일일 정기 수집 (3배치 + Python)</span>
            <Clock className="h-4 w-4 text-blue-600" />
          </div>
          <div className="mt-2 text-base font-bold text-slate-900">
            {batchSummary.lastRunAt}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            {batchSummary.scheduledCron} · 다음: {batchSummary.nextRunAt}
          </div>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>수집 대상 기관 커버리지</span>
            <Cloud className="h-4 w-4 text-indigo-600" />
          </div>
          <div className="mt-2 text-base font-bold text-slate-900">
            {batchSummary.agenciesCovered} / {batchSummary.totalAgencies} 기관
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            교육부 + 전국 17개 시도교육청 공개 자료실
          </div>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>본문 추출 · PDF 현황</span>
            <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          </div>
          <div className="mt-2 text-base font-bold text-slate-900">
            {fullTextExtractedCount}/{allDocs.length}건 본문 추출
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            HWPX {formatCounts.hwpx} · HWP {formatCounts.hwp} · PDF {formatCounts.pdf} (PDF 뷰어 {pdfConvertedCount}건)
          </div>
        </div>

        <div className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-semibold text-emerald-800">
            <span>공개자료 보안 원칙 검증</span>
            <ShieldCheck className="h-4 w-4 text-emerald-600" />
          </div>
          <div className="mt-2 text-base font-bold text-emerald-950">
            100% 공개 원문 적재
          </div>
          <div className="mt-1 text-[11px] text-emerald-800">
            비공개 내부망(K-에듀파인) 문서 배제 확인
          </div>
        </div>
      </div>

      {/* Live Crawl & Dry-Run Trigger Bar */}
      {onTriggerCrawl && (
        <div className="rounded-2xl border border-blue-200 bg-blue-50/60 px-4 py-3.5 space-y-3">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="text-xs text-slate-700">
              <div className="font-bold text-[#1B365D]">
                실시간 공개 자료실 수집 파이프라인 제어
              </div>
              <div className="mt-0.5 text-[11px] text-slate-600">
                {connectionMode === 'api_live'
                  ? 'Cloudflare Workers 백엔드에 연결됨 · 관리자 토큰 없이 버튼 한 번으로 최신 공개 자료를 즉시 받아올 수 있습니다. (아래 카드에서 GitHub Actions Python 전체 대량수집 실행 · Dry-Run은 고급 제어)'
                  : 'Cloudflare Workers 백엔드 연결 시 실시간 공개 자료실 수집 및 보안 점검을 여기서 바로 실행할 수 있습니다.'}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {(showAdvanced || !onRealtimeCrawl) && (
                <div className="relative">
                  <KeyRound className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                  <input
                    type="password"
                    autoComplete="off"
                    value={adminToken}
                    onChange={(e) => handleTokenChange(e.target.value)}
                    placeholder="CRAWL_ADMIN_TOKEN 입력"
                    aria-label="관리자 수집 토큰"
                    className="w-48 rounded-xl border border-slate-300 bg-white py-2 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                  />
                </div>
              )}

              <select
                value={crawlScope}
                onChange={(e) => setCrawlScope(e.target.value)}
                aria-label="수집 대상 범위"
                disabled={isCrawling}
                className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-blue-600 focus:outline-none disabled:opacity-50"
              >
                <option value="all_batched">전국 18개 기관 전체 분할 수집 (3개씩 6배치)</option>
                <option value="sample_4">대표 4개 기관 빠른 수집 (교육부·서울·부산·경남)</option>
                {AGENCIES.map((agency) => (
                  <option key={agency.id} value={`agency:${agency.id}`}>
                    {agency.shortName} 단독 수집 ({agency.name})
                  </option>
                ))}
              </select>

              {(showAdvanced || !onRealtimeCrawl) && (
                <button
                  type="button"
                  disabled={connectionMode !== 'api_live' || isCrawling}
                  onClick={() => triggerWithTokenCheck({ dryRun: true }, false)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
                  <span>공개 URL 보안 점검 (Dry-Run)</span>
                </button>
              )}

              {onRealtimeCrawl && (
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
                >
                  {showAdvanced ? '고급 제어(Dry-Run) 닫기' : '고급 제어 · Dry-Run'}
                </button>
              )}

              <button
                type="button"
                disabled={connectionMode !== 'api_live' || isCrawling}
                onClick={handleRunLiveCrawlClick}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#1B365D] px-3.5 py-2 text-xs font-semibold text-white shadow-xs hover:bg-[#24477a] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isCrawling ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Play className="h-3.5 w-3.5" />
                )}
                <span>
                  {isCrawling
                    ? '수집 파이프라인 실행 중...'
                    : onRealtimeCrawl
                      ? '지금 실시간 수집 실행'
                      : '지금 수집 실행'}
                </span>
              </button>
            </div>
          </div>

          {tokenNotice && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] font-medium text-amber-900">
              {tokenNotice}
            </div>
          )}

          {isCrawling && crawlProgress && (
            <div className="flex items-center gap-2 rounded-xl border border-blue-200 bg-white/90 px-3 py-2 text-[11px] font-semibold text-[#1B365D]">
              <RefreshCw className="h-3.5 w-3.5 animate-spin text-blue-600 shrink-0" />
              <span>{crawlProgress}</span>
            </div>
          )}

          {!isCrawling && lastCrawlSummary && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 px-3 py-2 text-[11px] font-medium text-emerald-900">
              최근 수동 실행 결과: {lastCrawlSummary}
            </div>
          )}

          {onDispatchBulkCrawl && (
            <div className="rounded-xl border border-indigo-200 bg-white/95 p-3.5 shadow-2xs space-y-2.5">
              <div className="flex flex-col gap-2.5 xl:flex-row xl:items-center xl:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-[#1B365D]">
                    <Cloud className="h-3.5 w-3.5 text-indigo-600" />
                    <span>GitHub Actions Python 전체 본문·자치법규 대량수집</span>
                    {githubDispatchMode === 'unconfigured' && (
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                        GITHUB_DISPATCH_TOKEN 미설정
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-600">
                    위에서 선택한 범위(
                    {crawlScope === 'all_batched'
                      ? '전국 18개 기관 · 211개 부서 게시판 + 자치법규'
                      : resolveBulkAgencies()}
                    ) 기준으로 HWP/HWPX/PDF 본문 파싱과 D1·R2 적재를 GitHub Actions에서 즉시 실행합니다.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {!(showAdvanced || !onRealtimeCrawl) && (
                    <div className="relative">
                      <KeyRound className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                      <input
                        type="password"
                        autoComplete="off"
                        value={adminToken}
                        onChange={(e) => handleTokenChange(e.target.value)}
                        placeholder="CRAWL_ADMIN_TOKEN 입력"
                        aria-label="대량수집 관리자 토큰"
                        className="w-48 rounded-xl border border-slate-300 bg-white py-2 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-indigo-600 focus:outline-none"
                      />
                    </div>
                  )}

                  <button
                    type="button"
                    disabled={connectionMode !== 'api_live' || isDispatchingBulkCrawl}
                    onClick={() => {
                      const token = requireAdminToken('Python 전체 대량수집 실행');
                      if (!token) return;
                      onDispatchBulkCrawl(
                        {
                          agencies: resolveBulkAgencies(),
                          maxPages: 5,
                          maxDocsPerAgency: 60,
                        },
                        token
                      );
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {isDispatchingBulkCrawl ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Play className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {isDispatchingBulkCrawl
                        ? '워크플로 요청 중...'
                        : 'Python 전체 본문·자치법규 수집 실행'}
                    </span>
                  </button>

                  {onRefreshBulkCrawlStatus && (
                    <button
                      type="button"
                      disabled={connectionMode !== 'api_live' || isRefreshingBulkStatus}
                      onClick={() => {
                        const token = requireAdminToken('워크플로 실행 상태 조회');
                        if (!token) return;
                        onRefreshBulkCrawlStatus(token);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${
                          isRefreshingBulkStatus ? 'animate-spin text-indigo-600' : ''
                        }`}
                      />
                      <span>실행 상태 확인</span>
                    </button>
                  )}

                  <a
                    href={
                      bulkActionsUrl.startsWith('https://github.com/')
                        ? bulkActionsUrl
                        : 'https://github.com/nomark0417-del/eduguide-kr/actions/workflows/daily-bulk-crawl.yml'
                    }
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                  >
                    <span>Actions 목록</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </div>
              </div>

              {bulkCrawlMessage && (
                <div className="rounded-lg border border-indigo-100 bg-indigo-50/70 px-3 py-2 text-[11px] font-medium text-indigo-950">
                  {bulkCrawlMessage}
                </div>
              )}

              {bulkCrawlRuns.length > 0 && (
                <div className="space-y-1.5">
                  {bulkCrawlRuns.slice(0, 3).map((run) => {
                    const badge = formatWorkflowStatusBadge(run);
                    return (
                      <div
                        key={run.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/80 px-3 py-1.5 text-[11px]"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-slate-800">
                            워크플로 #{run.runNumber || run.id}
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${badge.className}`}
                          >
                            {badge.label}
                          </span>
                          <span className="text-slate-500">
                            {run.event} · {run.updatedAt ? run.updatedAt.replace('T', ' ').slice(0, 16) : ''}
                          </span>
                        </div>
                        <a
                          href={
                            run.htmlUrl.startsWith('https://github.com/')
                              ? run.htmlUrl
                              : bulkActionsUrl
                          }
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 font-semibold text-indigo-700 hover:underline"
                        >
                          <span>실행 로그 보기</span>
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {(boardHealth || onTriggerBoardWatch) && (
            <div className="rounded-xl border border-slate-200 bg-white/95 p-3.5 shadow-2xs space-y-2.5">
              <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-[#1B365D]">
                    <Activity className="h-3.5 w-3.5 text-emerald-600" />
                    <span>211개 부서 게시판 수집 상태 · 매시간 자동 경량 감시</span>
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-600">
                    매시간 정각+30분마다 Worker가 가장 오래된 36개 게시판 1페이지를 점검하고, 새 글이 감지된 교육청만 Python 전체 본문 수집을 자동 실행합니다.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {onTriggerBoardWatch && (
                    <button
                      type="button"
                      disabled={connectionMode !== 'api_live' || isRunningBoardWatch}
                      onClick={() => {
                        const token = requireAdminToken('경량 목록 감시 실행');
                        if (!token) return;
                        const scopeIds =
                          crawlScope === 'sample_4'
                            ? ['moe', 'seoul', 'busan', 'gyeongnam']
                            : crawlScope.startsWith('agency:')
                              ? [crawlScope.replace(/^agency:/, '')]
                              : undefined;
                        onTriggerBoardWatch(token, scopeIds);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-3 py-2 text-xs font-semibold text-white shadow-xs hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${isRunningBoardWatch ? 'animate-spin' : ''}`}
                      />
                      <span>
                        {isRunningBoardWatch
                          ? '목록 감시 점검 중...'
                          : '경량 목록 감시 즉시 실행 (36개)'}
                      </span>
                    </button>
                  )}

                  {onRefreshBoardHealth && (
                    <button
                      type="button"
                      disabled={connectionMode !== 'api_live'}
                      onClick={onRefreshBoardHealth}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-300 bg-white px-2.5 py-2 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>진단 새로고침</span>
                    </button>
                  )}
                </div>
              </div>

              {boardHealth && (
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <span className="rounded-full bg-slate-100 px-2.5 py-1 font-semibold text-slate-700">
                    전체 {boardHealth.totalBoards}개
                  </span>
                  <span className="rounded-full bg-emerald-100 px-2.5 py-1 font-semibold text-emerald-800">
                    정상 {boardHealth.healthyBoards}개
                  </span>
                  <span
                    className={`rounded-full px-2.5 py-1 font-semibold ${
                      boardHealth.warningZeroBoards > 0
                        ? 'bg-amber-100 text-amber-800'
                        : 'bg-slate-100 text-slate-500'
                    }`}
                  >
                    연속 0건 주의(3회+) {boardHealth.warningZeroBoards}개
                  </span>
                  <span
                    className={`rounded-full px-2.5 py-1 font-semibold ${
                      boardHealth.errorBoards > 0
                        ? 'bg-rose-100 text-rose-800'
                        : 'bg-slate-100 text-slate-500'
                    }`}
                  >
                    접속·파싱 오류 {boardHealth.errorBoards}개
                  </span>
                  <span
                    className={`rounded-full px-2.5 py-1 font-semibold ${
                      boardHealth.workerRestrictedBoards > 0
                        ? 'bg-sky-100 text-sky-800'
                        : 'bg-slate-100 text-slate-500'
                    }`}
                  >
                    Python 전용(TLS·엣지 제한) {boardHealth.workerRestrictedBoards}개
                  </span>
                  <span className="rounded-full bg-slate-100 px-2.5 py-1 font-medium text-slate-600">
                    미점검 {boardHealth.neverCheckedBoards}개
                  </span>
                  {onDispatchBulkCrawl &&
                    (boardHealth.workerRestrictedBoards > 0 || boardHealth.errorBoards > 0) && (() => {
                      const targetAgencies = Array.from(
                        new Set(
                          boardHealth.items
                            .filter(
                              (b) => b.status === 'worker_restricted' || b.status === 'error'
                            )
                            .map((b) => b.agencyId)
                        )
                      );
                      if (targetAgencies.length === 0) return null;
                      return (
                        <button
                          type="button"
                          disabled={connectionMode !== 'api_live' || isDispatchingBulkCrawl}
                          onClick={() => {
                            const token = requireAdminToken('Python 전용/오류 기관 수집 실행');
                            if (!token) return;
                            onDispatchBulkCrawl(
                              {
                                agencies: targetAgencies.join(','),
                                maxPages: 5,
                                maxDocsPerAgency: 60,
                              },
                              token
                            );
                          }}
                          className="rounded-xl bg-sky-700 px-2.5 py-1 font-semibold text-white hover:bg-sky-800 disabled:opacity-50"
                        >
                          제한·오류 {targetAgencies.length}개 기관만 Python 수집
                        </button>
                      );
                    })()}
                  {boardHealth.items.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowAllHealthBoards((prev) => !prev)}
                      className="ml-auto text-[11px] font-semibold text-indigo-700 hover:underline"
                    >
                      {showAllHealthBoards
                        ? '이상 게시판만 보기'
                        : `전체 목록 펼치기 (${boardHealth.items.length}개)`}
                    </button>
                  )}
                </div>
              )}

              {boardWatchMessage && (
                <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-[11px] font-medium text-emerald-950">
                  {boardWatchMessage}
                </div>
              )}

              {boardHealth && (() => {
                const displayBoards = showAllHealthBoards
                  ? boardHealth.items.slice(0, 30)
                  : boardHealth.items
                      .filter(
                        (b) =>
                          b.status === 'error' ||
                          b.status === 'warning_zero' ||
                          b.status === 'worker_restricted'
                      )
                      .slice(0, 12);
                if (displayBoards.length === 0) return null;
                return (
                  <div className="max-h-48 overflow-y-auto rounded-lg border border-slate-200 divide-y divide-slate-100 text-[11px]">
                    {displayBoards.map((board) => {
                      const agency = getAgencyById(board.agencyId);
                      const isSafeHttp = /^https?:\/\//i.test(board.boardUrl);
                      const cleanErrText = board.lastError
                        ? board.lastError.replace(/^\[worker_edge_restricted\]\s*/, '')
                        : null;
                      return (
                        <div
                          key={board.boardUrl}
                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-slate-50/50"
                        >
                          <div className="flex flex-wrap items-center gap-2 min-w-0">
                            {board.status === 'error' ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-semibold text-rose-800">
                                <AlertTriangle className="h-3 w-3" />
                                오류 {board.consecutiveFailures}회
                              </span>
                            ) : board.status === 'warning_zero' ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                                연속 0건 {board.consecutiveZeroItems}회
                              </span>
                            ) : board.status === 'worker_restricted' ? (
                              <span className="rounded-full bg-sky-100 px-2 py-0.5 text-[10px] font-semibold text-sky-800">
                                Python 전용 (TLS·엣지)
                              </span>
                            ) : board.status === 'healthy' ? (
                              <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-800">
                                정상 ({board.lastItemCount}건)
                              </span>
                            ) : (
                              <span className="rounded-full bg-slate-200 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                                미점검
                              </span>
                            )}
                            <span className="font-semibold text-slate-800">
                              [{agency.shortName}] {board.boardName}
                            </span>
                            {cleanErrText && (
                              <span
                                className={`truncate max-w-md ${
                                  board.status === 'worker_restricted'
                                    ? 'text-sky-800'
                                    : 'text-rose-700'
                                }`}
                              >
                                {cleanErrText}
                              </span>
                            )}
                          </div>
                          {isSafeHttp && (
                            <a
                              href={board.boardUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-indigo-700 hover:underline shrink-0"
                            >
                              <span>게시판 열기</span>
                              <ExternalLink className="h-3 w-3" />
                            </a>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </div>
          )}
        </div>
      )}

      {/* Filter & Batch Action Bar */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm space-y-3">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-1 flex-wrap items-center gap-2">
            <div className="relative min-w-[220px] flex-1 sm:max-w-xs">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="파일명, 기관명, 저장 경로 필터..."
                className="w-full rounded-xl border border-slate-300 bg-slate-50 py-2 pl-9 pr-3 text-xs text-slate-900 focus:border-blue-600 focus:bg-white focus:outline-none"
              />
            </div>

            <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-1">
              {(['all', 'hwpx', 'hwp', 'pdf'] as const).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => setFormatFilter(fmt)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold uppercase transition-colors ${
                    formatFilter === fmt
                      ? 'bg-white text-[#1B365D] shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {fmt === 'all' ? '전체 포맷' : `.${fmt}`}
                </button>
              ))}
            </div>

            <select
              value={sourceFilter}
              onChange={(e) =>
                setSourceFilter(e.target.value as SourceChannel | 'all')
              }
              aria-label="수집 출처 필터"
              className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700"
            >
              <option value="all">모든 공개 출처</option>
              <option value="agency_portal">기관 공개자료실</option>
              <option value="open_go_kr_full">open.go.kr 원문</option>
              <option value="open_go_kr_partial">open.go.kr 부분공개</option>
            </select>

            <button
              type="button"
              onClick={() => setOnlyBookmarked((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                onlyBookmarked
                  ? 'border-amber-300 bg-amber-50 text-amber-800'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Bookmark className="h-3.5 w-3.5" />
              <span>저장된 파일만 ({bookmarkedIds.length})</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-slate-500">
              {selectedIds.length > 0
                ? `${selectedIds.length}건 선택됨`
                : `표시 ${filteredDocs.length}건`}
            </span>
            <button
              type="button"
              onClick={handleExportCsv}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-600" />
              <span>
                {selectedIds.length > 0 ? '선택 목록 CSV' : '전체 목록 CSV'}
              </span>
            </button>
            <button
              type="button"
              onClick={handleDownloadBundle}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#1B365D] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#24477a]"
            >
              <FileArchive className="h-3.5 w-3.5" />
              <span>
                {selectedIds.length > 0
                  ? '선택 문서 일괄 번들(.html)'
                  : '표시 문서 번들(.html)'}
              </span>
            </button>
          </div>
        </div>

        {/* 18개 기관별 수집 현황 칩 필터 */}
        <div className="border-t border-slate-100 pt-3">
          <div className="mb-2 flex items-center justify-between text-[11px]">
            <span className="font-semibold text-slate-600">
              전국 18개 기관별 수집 현황
            </span>
            {agencyFilter !== 'all' && (
              <button
                type="button"
                onClick={() => setAgencyFilter('all')}
                className="font-semibold text-blue-700 hover:underline"
              >
                전체 기관 보기
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => setAgencyFilter('all')}
              className={`rounded-lg border px-2 py-1 text-[11px] font-semibold transition-colors ${
                agencyFilter === 'all'
                  ? 'border-[#1B365D] bg-[#1B365D] text-white'
                  : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-slate-300 hover:bg-slate-100'
              }`}
            >
              전체 ({allDocs.length})
            </button>
            {AGENCIES.map((agency) => {
              const count = agencyCounts.get(agency.id) ?? 0;
              const isSelectedAgency = agencyFilter === agency.id;
              return (
                <button
                  key={agency.id}
                  type="button"
                  onClick={() =>
                    setAgencyFilter(isSelectedAgency ? 'all' : agency.id)
                  }
                  className={`rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors ${
                    isSelectedAgency
                      ? 'border-[#1B365D] bg-[#1B365D] text-white font-semibold'
                      : count > 0
                        ? 'border-slate-200 bg-white text-slate-700 hover:border-blue-300 hover:bg-blue-50/60'
                        : 'border-slate-200 bg-slate-50 text-slate-400'
                  }`}
                >
                  {agency.shortName} ({count})
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Desktop Table View */}
      <div className="hidden md:block overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-sm">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
            <tr>
              <th className="w-10 px-4 py-3">
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  onChange={toggleSelectAll}
                  aria-label="전체 선택"
                  className="h-4 w-4 rounded border-slate-300 text-blue-600"
                />
              </th>
              <th className="px-3 py-3 font-bold">기관 · 연도</th>
              <th className="px-3 py-3 font-bold">파일명 및 저장 경로</th>
              <th className="px-3 py-3 font-bold">포맷 · 추출</th>
              <th className="px-3 py-3 font-bold">수집 출처</th>
              <th className="px-4 py-3 font-bold text-right">열람 · 다운로드</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {filteredDocs.map((doc) => {
              const agency = getAgencyById(doc.agencyId);
              const isSelected = selectedIds.includes(doc.id);
              const isBookmarked = bookmarkedIds.includes(doc.id);
              const sourceInfo = SOURCE_CHANNEL_LABELS[doc.sourceChannel];
              const isFullText =
                doc.textExtracted &&
                doc.extractionEngine !== 'cf-workers-metadata-crawler';
              const isR2Cached = doc.gcsPath.startsWith('r2://');
              return (
                <tr
                  key={doc.id}
                  className={`hover:bg-slate-50/80 ${
                    isSelected ? 'bg-blue-50/40' : ''
                  }`}
                >
                  <td className="px-4 py-3 align-top">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleSelectOne(doc.id)}
                      aria-label={`${doc.fileName} 선택`}
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-600"
                    />
                  </td>
                  <td className="px-3 py-3 align-top whitespace-nowrap">
                    <div className="font-bold text-slate-900">
                      {agency.shortName}
                    </div>
                    <div className="mt-1 flex items-center gap-1">
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-700">
                        {doc.year}
                      </span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                          doc.status === 'active'
                            ? 'bg-emerald-50 text-emerald-700'
                            : doc.status === 'upcoming'
                              ? 'bg-sky-50 text-sky-700'
                              : 'bg-rose-50 text-rose-700'
                        }`}
                      >
                        {doc.status === 'active'
                          ? '현행'
                          : doc.status === 'upcoming'
                            ? '예정'
                            : '폐지'}
                      </span>
                    </div>
                  </td>
                  <td className="px-3 py-3 align-top max-w-md">
                    <button
                      type="button"
                      onClick={() => onOpenPreview(doc.id)}
                      className="text-left font-semibold text-slate-900 hover:text-blue-700"
                    >
                      {doc.fileName}
                    </button>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">
                      {doc.gcsPath}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                      <span>
                        수집: {doc.collectedAt} · SHA-256:{' '}
                        <code className="font-mono">{doc.sha256Short}</code>
                      </span>
                      {isR2Cached && (
                        <span className="rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[10px] font-semibold text-sky-700">
                          R2 캐시
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-3 align-top whitespace-nowrap">
                    <span className="inline-block rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[11px] font-bold uppercase text-indigo-700">
                      .{doc.fileFormat}
                    </span>
                    <div className="mt-1 text-[11px] text-slate-600">
                      {(doc.fileSizeKB / 1024).toFixed(1)} MB · {doc.pageCount}p
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                          isFullText
                            ? 'bg-emerald-50 text-emerald-700'
                            : 'bg-amber-50 text-amber-800'
                        }`}
                      >
                        {isFullText ? '본문 추출' : '메타 색인'}
                      </span>
                      {doc.pdfConverted && (
                        <span className="text-[10px] font-medium text-emerald-700">
                          · PDF 뷰어
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-3 align-top">
                    <span
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                        doc.sourceChannel === 'open_go_kr_partial'
                          ? 'border-amber-200 bg-amber-50 text-amber-800'
                          : 'border-slate-200 bg-slate-50 text-slate-700'
                      }`}
                    >
                      {doc.sourceChannel === 'open_go_kr_partial' && (
                        <Lock className="h-3 w-3 text-amber-600" />
                      )}
                      {sourceInfo.badgeText}
                    </span>
                  </td>
                  <td className="px-4 py-3 align-top text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onToggleBookmark(doc.id)}
                        aria-label="북마크 토글"
                        className={`rounded-lg border p-1.5 ${
                          isBookmarked
                            ? 'border-amber-300 bg-amber-50 text-amber-700'
                            : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-100'
                        }`}
                      >
                        {isBookmarked ? (
                          <BookmarkCheck className="h-3.5 w-3.5" />
                        ) : (
                          <Bookmark className="h-3.5 w-3.5" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenPreview(doc.id)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-semibold text-slate-700 hover:bg-slate-100"
                      >
                        <Eye className="h-3.5 w-3.5" />
                        <span>미리보기</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onDownloadSigned(doc)}
                        className="inline-flex items-center gap-1 rounded-lg bg-[#1B365D] px-2.5 py-1.5 font-semibold text-white hover:bg-[#24477a]"
                      >
                        <Download className="h-3.5 w-3.5" />
                        <span>원본 저장</span>
                      </button>
                      <a
                        href={doc.sourceUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="rounded-lg border border-slate-200 bg-slate-50 p-1.5 text-slate-600 hover:bg-slate-100"
                        aria-label="원문 링크 열기"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Mobile Card List View */}
      <div className="space-y-3 md:hidden">
        {filteredDocs.map((doc) => {
          const agency = getAgencyById(doc.agencyId);
          const isSelected = selectedIds.includes(doc.id);
          const isFullText =
            doc.textExtracted &&
            doc.extractionEngine !== 'cf-workers-metadata-crawler';
          const isR2Cached = doc.gcsPath.startsWith('r2://');
          return (
            <div
              key={doc.id}
              className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
            >
              <div className="flex items-start gap-2.5">
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={() => toggleSelectOne(doc.id)}
                  aria-label={`${doc.fileName} 선택`}
                  className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="font-bold text-[#1B365D]">
                      {agency.shortName}
                    </span>
                    <span className="text-slate-400">·</span>
                    <span>{doc.year}</span>
                    <span className="rounded bg-indigo-50 px-1.5 py-0.5 font-bold uppercase text-indigo-700">
                      .{doc.fileFormat}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                        isFullText
                          ? 'bg-emerald-50 text-emerald-700'
                          : 'bg-amber-50 text-amber-800'
                      }`}
                    >
                      {isFullText ? '본문 추출' : '메타 색인'}
                    </span>
                    {isR2Cached && (
                      <span className="rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[10px] font-semibold text-sky-700">
                        R2 캐시
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-sm font-bold text-slate-900 break-all">
                    {doc.fileName}
                  </div>
                  <div className="mt-1 truncate font-mono text-[11px] text-slate-500">
                    {doc.gcsPath}
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => onOpenPreview(doc.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-semibold text-slate-700"
                    >
                      <Eye className="h-3.5 w-3.5" />
                      미리보기
                    </button>
                    <button
                      type="button"
                      onClick={() => onDownloadSigned(doc)}
                      className="inline-flex items-center gap-1 rounded-lg bg-[#1B365D] px-2.5 py-1.5 text-xs font-semibold text-white"
                    >
                      <Download className="h-3.5 w-3.5" />
                      원본 다운로드
                    </button>
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
