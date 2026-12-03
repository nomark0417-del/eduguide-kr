import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookMarked,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Eye,
  FileSpreadsheet,
  Info,
  RefreshCw,
  Scale,
  Search,
  X,
} from 'lucide-react';
import { AGENCIES, getAgencyById, GUIDELINE_CATEGORIES } from '../data/agencies';
import {
  LAW_LEVEL_META,
  LAW_SUGGESTED_QUERIES,
} from '../data/mockLaws';
import { guidelineService } from '../services/guidelineService';
import type {
  GuidelineCategory,
  GuidelineDocument,
  LawBundle,
  LawClauseRef,
  LawSearchResponse,
  OrdinanceListResponse,
  ThreeTierRow,
} from '../types/guideline';
import { formatLawThreeTierCsv, formatOrdinancesCsv, searchLawRows } from '../utils/law';
import { triggerBrowserDownload } from '../utils/search';
import { HighlightText } from './HighlightText';

interface LawThreeTierViewProps {
  allDocs: GuidelineDocument[];
  lawBundles: LawBundle[];
  lawApiMode?: 'live' | 'seed_fallback';
  focusedTarget: { bundleId: string; rowId?: string } | null;
  onClearFocusTarget: () => void;
  onOpenGuideline: (docId: string) => void;
}

const ClauseCard: React.FC<{
  clause: LawClauseRef | null | undefined;
  emptyLabel: string;
  query: string;
}> = ({ clause, emptyLabel, query }) => {
  if (!clause) {
    return (
      <div className="flex h-full flex-col justify-between rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-3.5 text-xs text-slate-400">
        <span>{emptyLabel}</span>
      </div>
    );
  }

  const meta = LAW_LEVEL_META[clause.lawLevel];

  return (
    <div className="flex h-full flex-col justify-between rounded-xl border border-slate-200 bg-white shadow-2xs overflow-hidden">
      <div>
        <div
          className={`flex items-center justify-between gap-2 px-3.5 py-2 text-[11px] font-bold ${meta.headerClass}`}
        >
          <span>{meta.shortLabel}</span>
          <span className="font-mono text-[10px] opacity-90">
            target={clause.apiTarget}
          </span>
        </div>
        <div className="p-3.5">
          <div className="text-[11px] font-semibold text-slate-500">
            {clause.lawName} · 시행 {clause.effectiveDate}
          </div>
          <h4 className="mt-1 text-xs sm:text-sm font-bold text-slate-900">
            <HighlightText
              text={`${clause.articleNumber} (${clause.articleTitle})`}
              query={query}
            />
          </h4>
          <p className="mt-2 text-xs leading-6 text-slate-700">
            <HighlightText text={clause.content} query={query} />
          </p>
        </div>
      </div>

      <div className="border-t border-slate-100 bg-slate-50/70 px-3.5 py-2 flex items-center justify-between text-[11px]">
        <span className="font-mono text-slate-400">MST {clause.mstId}</span>
        <a
          href={clause.lawGoKrUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 font-semibold text-blue-700 hover:underline"
        >
          <span>law.go.kr</span>
          <ExternalLink className="h-3 w-3" />
        </a>
      </div>
    </div>
  );
};

export const LawThreeTierView: React.FC<LawThreeTierViewProps> = ({
  allDocs,
  lawBundles,
  lawApiMode = 'seed_fallback',
  focusedTarget,
  onClearFocusTarget,
  onOpenGuideline,
}) => {
  const [selectedBundleId, setSelectedBundleId] = useState<string>(
    () => lawBundles[0]?.id ?? ''
  );
  const [query, setQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<GuidelineCategory | 'all'>(
    'all'
  );
  const [apiTarget, setApiTarget] = useState<'law' | 'admrul' | 'ordin'>('law');
  const [remoteSearch, setRemoteSearch] = useState<LawSearchResponse | null>(null);
  const [isRemoteSearching, setIsRemoteSearching] = useState(false);
  const [showApiSpec, setShowApiSpec] = useState(false);
  const [highlightedRowId, setHighlightedRowId] = useState<string | null>(null);
  const [ordinAgencyId, setOrdinAgencyId] = useState<string>('all');
  const [ordinKind, setOrdinKind] = useState<string>('all');
  const [ordinancesData, setOrdinancesData] = useState<OrdinanceListResponse | null>(null);
  const [isOrdinLoading, setIsOrdinLoading] = useState(false);
  const [ordinRefreshNote, setOrdinRefreshNote] = useState<string | null>(null);
  const ordinSeqRef = useRef(0);
  const rowRefs = useRef<Record<string, HTMLElement | null>>({});

  useEffect(() => {
    let cancelled = false;
    const reqSeq = ++ordinSeqRef.current;
    setIsOrdinLoading(true);
    setOrdinRefreshNote(null);
    const timer = setTimeout(() => {
      guidelineService
        .listOrdinances({
          agencyId: ordinAgencyId,
          kind: ordinKind,
          q: query.trim(),
          limit: 60,
        })
        .then((res) => {
          if (!cancelled && reqSeq === ordinSeqRef.current) {
            setOrdinancesData(res);
          }
        })
        .finally(() => {
          if (!cancelled && reqSeq === ordinSeqRef.current) {
            setIsOrdinLoading(false);
          }
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [ordinAgencyId, ordinKind, query]);

  const handleRefreshOrdinances = () => {
    const reqSeq = ++ordinSeqRef.current;
    setIsOrdinLoading(true);
    setOrdinRefreshNote(null);
    guidelineService
      .listOrdinances({
        agencyId: ordinAgencyId,
        kind: ordinKind,
        q: query.trim(),
        limit: 60,
        refresh: true,
      })
      .then((res) => {
        if (reqSeq !== ordinSeqRef.current) return;
        setOrdinancesData(res);
        if (res.sourceMode !== 'live') {
          setOrdinRefreshNote(
            '실시간 elis.go.kr 응답이 지연되어 저장된(캐시/시드) 목록을 표시했습니다.'
          );
        }
      })
      .finally(() => {
        if (reqSeq === ordinSeqRef.current) {
          setIsOrdinLoading(false);
        }
      });
  };

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setRemoteSearch(null);
      setIsRemoteSearching(false);
      return;
    }

    let cancelled = false;
    setIsRemoteSearching(true);
    const timer = setTimeout(() => {
      guidelineService
        .searchLawsRemote(trimmed, apiTarget)
        .then((res) => {
          if (!cancelled) {
            setRemoteSearch(res);
          }
        })
        .finally(() => {
          if (!cancelled) {
            setIsRemoteSearching(false);
          }
        });
    }, 250);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, apiTarget]);

  useEffect(() => {
    if (!focusedTarget) return;
    setQuery('');
    setCategoryFilter('all');
    setSelectedBundleId(focusedTarget.bundleId);

    if (focusedTarget.rowId) {
      setHighlightedRowId(focusedTarget.rowId);
      const timer = setTimeout(() => {
        rowRefs.current[focusedTarget.rowId!]?.scrollIntoView({
          behavior: 'smooth',
          block: 'start',
        });
      }, 80);
      return () => clearTimeout(timer);
    }
  }, [focusedTarget]);

  const docMap = useMemo(
    () => Object.fromEntries(allDocs.map((d) => [d.id, d])),
    [allDocs]
  );

  const searchMatches = useMemo(
    () => searchLawRows(lawBundles, query, categoryFilter),
    [lawBundles, query, categoryFilter]
  );

  const activeBundle: LawBundle | undefined = useMemo(
    () =>
      lawBundles.find((b) => b.id === selectedBundleId) ?? lawBundles[0],
    [lawBundles, selectedBundleId]
  );

  const isFiltering = Boolean(query.trim()) || categoryFilter !== 'all';

  const displayedEntries: Array<{ bundle: LawBundle; row: ThreeTierRow }> =
    useMemo(() => {
      if (isFiltering) {
        return searchMatches.map(({ bundle, row }) => ({ bundle, row }));
      }
      return activeBundle
        ? activeBundle.rows.map((row) => ({ bundle: activeBundle, row }))
        : [];
    }, [isFiltering, searchMatches, activeBundle]);

  const matchCountByBundle = useMemo(() => {
    const map: Record<string, number> = {};
    for (const m of searchMatches) {
      map[m.bundle.id] = (map[m.bundle.id] ?? 0) + 1;
    }
    return map;
  }, [searchMatches]);

  const handleExportCsv = () => {
    if (!activeBundle) return;
    const rows = displayedEntries.map((e) => e.row);
    if (rows.length === 0) return;
    const csv = formatLawThreeTierCsv(activeBundle, rows);
    triggerBrowserDownload(
      csv,
      `국가법령_3단비교_${activeBundle.statuteName}_${rows.length}건.csv`,
      'text/csv;charset=utf-8;'
    );
  };

  return (
    <div className="space-y-5">
      {/* National Law API Architecture Banner */}
      <div className="rounded-2xl border border-indigo-200 bg-gradient-to-r from-[#1B365D] via-[#1f4070] to-indigo-900 p-4 sm:p-5 text-white shadow-sm">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="inline-flex items-center gap-1.5 rounded-full bg-white/15 px-2.5 py-0.5 text-[11px] font-semibold text-sky-200">
              <Scale className="h-3.5 w-3.5" />
              <span>국가법령정보센터(open.law.go.kr) Open API 연계 설계</span>
            </div>
            <h2 className="mt-2 text-base sm:text-lg font-bold">
              법률 · 시행령 · 시행규칙 · 시도 자치법규 원스톱 3단 비교
            </h2>
            <p className="mt-1 text-xs text-slate-200 leading-relaxed">
              {lawApiMode === 'live' ? (
                <>
                  실시간 <code className="font-mono text-sky-200">open.law.go.kr</code> Open API 프록시(
                  <code className="font-mono text-sky-200">target=law/thdCmp/admrul/ordin</code>)와 핵심 6대 교육법령 3단 비교를 함께 제공합니다.
                </>
              ) : (
                <>
                  백엔드 Open API 프록시(<code className="font-mono text-sky-200">target=law/thdCmp/admrul/ordin</code>) 및 교육행정 핵심 6대 법령 3단 비교를 지침·매뉴얼과 양방향 연결해 제공합니다.
                </>
              )}
            </p>
          </div>

          <button
            type="button"
            onClick={() => setShowApiSpec((v) => !v)}
            className="inline-flex items-center gap-1.5 self-start lg:self-auto rounded-xl border border-white/25 bg-white/10 px-3.5 py-2 text-xs font-semibold text-white hover:bg-white/20 transition-colors shrink-0"
          >
            <Info className="h-4 w-4" />
            <span>API 연동 스펙 보기</span>
            {showApiSpec ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </button>
        </div>

        {showApiSpec && (
          <div className="mt-4 rounded-xl border border-white/20 bg-slate-950/50 p-3.5 text-xs text-slate-200 space-y-1.5">
            <div>
              • <strong>검색 목록:</strong>{' '}
              <code className="font-mono text-sky-300">
                GET https://www.law.go.kr/DRF/lawSearch.do?OC=&#123;API_ID&#125;&amp;target=law|admrul|ordin&amp;type=JSON&amp;query=...
              </code>
            </div>
            <div>
              • <strong>3단 비교 본문:</strong>{' '}
              <code className="font-mono text-sky-300">
                {activeBundle?.thdCmpApiUrlPreview ?? ''}
              </code>
            </div>
            <div className="text-[11px] text-slate-300">
              ※ CORS 차단 및 인증키(OC) 보호를 위해 Stage 2 Cloud Run 백엔드에서 프록시·캐싱 처리합니다.
            </div>
          </div>
        )}
      </div>

      {/* Search & Filter Toolbar */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm space-y-3">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setHighlightedRowId(null);
                onClearFocusTarget();
              }}
              placeholder="법령명, 조문 번호(예: 제30조의2), 조항 키워드 검색 (예: 심야 교습시간, 이월금, 회의록 공개)"
              aria-label="국가법령 검색어 입력"
              className="w-full rounded-xl border border-slate-300 bg-slate-50/70 py-2.5 pl-10 pr-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600/20"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="법령 검색어 지우기"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-slate-400 hover:bg-slate-200 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <select
              value={categoryFilter}
              onChange={(e) =>
                setCategoryFilter(e.target.value as GuidelineCategory | 'all')
              }
              aria-label="법령 업무 분야 필터"
              className="rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-xs font-semibold text-slate-700"
            >
              <option value="all">전체 업무 분야</option>
              {GUIDELINE_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={handleExportCsv}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <FileSpreadsheet className="h-4 w-4 text-emerald-600" />
              <span>3단 비교표 CSV</span>
            </button>
          </div>
        </div>

        {/* Quick keyword pills & API target switcher */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-semibold text-slate-500 mr-1">
              주요 조문 바로찾기:
            </span>
            {LAW_SUGGESTED_QUERIES.map((term) => (
              <button
                key={term}
                type="button"
                onClick={() => {
                  setQuery(term);
                  setHighlightedRowId(null);
                }}
                className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${
                  query.trim() === term
                    ? 'border-[#1B365D] bg-[#1B365D] text-white font-semibold'
                    : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-blue-300 hover:bg-blue-50'
                }`}
              >
                {term}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-1 text-[11px]">
            {(
              [
                { id: 'law', label: '법률 (law)' },
                { id: 'admrul', label: '행정규칙 (admrul)' },
                { id: 'ordin', label: '자치법규 (ordin)' },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setApiTarget(t.id)}
                className={`rounded-lg px-2.5 py-1 font-semibold transition-colors ${
                  apiTarget === t.id
                    ? 'bg-white text-[#1B365D] shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Remote Law Search Proxy Results */}
      {query.trim() && (isRemoteSearching || (remoteSearch && remoteSearch.items.length > 0)) && (
        <div className="rounded-2xl border border-indigo-200 bg-indigo-50/50 p-4 shadow-2xs space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-bold text-indigo-950">
              <Scale className="h-4 w-4 text-indigo-700" />
              <span>국가법령정보센터 프록시 검색 결과 ({apiTarget})</span>
            </div>
            {remoteSearch && (
              <span
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                  remoteSearch.sourceMode === 'live'
                    ? 'bg-emerald-100 text-emerald-800'
                    : 'bg-slate-200 text-slate-700'
                }`}
              >
                {remoteSearch.sourceMode === 'live'
                  ? '실시간 open.law.go.kr API'
                  : '시드 폴백 결과'}
              </span>
            )}
          </div>

          {isRemoteSearching ? (
            <div className="text-xs text-indigo-700">법령 검색 프록시 조회 중...</div>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {remoteSearch?.items.slice(0, 6).map((item, idx) => (
                <div
                  key={`${item.lawId}-${item.mstId}-${idx}`}
                  className="flex flex-col justify-between rounded-xl border border-indigo-100 bg-white p-3 text-xs"
                >
                  <div>
                    <div className="font-bold text-slate-900 line-clamp-1">
                      {item.lawName}
                    </div>
                    <div className="mt-1 text-[11px] text-slate-500">
                      {[item.ministryOrAgency, item.effectiveDate && `시행 ${item.effectiveDate}`]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  </div>
                  <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-slate-100 pt-2">
                    {item.matchedBundleId ? (
                      <button
                        type="button"
                        onClick={() => {
                          setQuery('');
                          setCategoryFilter('all');
                          setSelectedBundleId(item.matchedBundleId!);
                          setHighlightedRowId(null);
                        }}
                        className="text-[11px] font-semibold text-indigo-700 hover:underline"
                      >
                        3단 비교 보기
                      </button>
                    ) : (
                      <span className="text-[10px] text-slate-400">ID {item.lawId}</span>
                    )}
                    <a
                      href={item.lawGoKrUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-blue-700 hover:underline"
                    >
                      <span>law.go.kr</span>
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 6 Law Bundles Selector */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
        {lawBundles.map((bundle) => {
          const isSelected = !isFiltering && bundle.id === activeBundle?.id;
          const matchCount = matchCountByBundle[bundle.id] ?? 0;
          return (
            <button
              key={bundle.id}
              type="button"
              onClick={() => {
                setQuery('');
                setCategoryFilter('all');
                setSelectedBundleId(bundle.id);
                setHighlightedRowId(null);
                onClearFocusTarget();
              }}
              className={`rounded-2xl border p-3.5 text-left transition-all ${
                isSelected
                  ? 'border-[#1B365D] bg-white ring-2 ring-[#1B365D]/20 shadow-sm'
                  : 'border-slate-200 bg-white/80 hover:border-blue-300 hover:bg-white'
              }`}
            >
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="rounded-md bg-slate-100 px-2 py-0.5 font-semibold text-slate-700">
                  {bundle.category}
                </span>
                {isFiltering ? (
                  <span
                    className={`rounded-full px-2 py-0.5 font-bold ${
                      matchCount > 0
                        ? 'bg-blue-100 text-blue-800'
                        : 'bg-slate-100 text-slate-400'
                    }`}
                  >
                    매칭 {matchCount}건
                  </span>
                ) : (
                  <span className="text-slate-500 font-medium">
                    조문 {bundle.rows.length}건
                  </span>
                )}
              </div>
              <div className="mt-2 text-xs sm:text-sm font-bold text-slate-900 line-clamp-1">
                {bundle.title}
              </div>
              <div className="mt-1 text-[11px] text-slate-500 line-clamp-2">
                {bundle.summary}
              </div>
            </button>
          );
        })}
      </div>

      {/* Active Bundle Summary Bar (when not in cross-bundle search mode) */}
      {!isFiltering && activeBundle && (
        <div className="flex flex-col gap-2 rounded-2xl border border-slate-200 bg-white px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between shadow-2xs">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm sm:text-base font-bold text-[#1B365D]">
                {activeBundle.title}
              </h3>
              <span className="rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
                시행 {activeBundle.effectiveDate}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              {activeBundle.promulgationInfo} · 법령ID{' '}
              <code className="font-mono">{activeBundle.lawId}</code>
            </p>
          </div>

          <a
            href={activeBundle.lawGoKrUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 self-start sm:self-auto rounded-xl border border-slate-300 bg-slate-50 px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 shrink-0"
          >
            <span>국가법령정보센터 원문 보기</span>
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </div>
      )}

      {/* Three-Tier Rows */}
      {displayedEntries.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center">
          <Scale className="mx-auto h-10 w-10 text-slate-300" />
          <h3 className="mt-3 text-sm font-bold text-slate-800">
            일치하는 법령 조문이 없습니다
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            검색어를 지우거나 위의 법령 세트를 선택해 전체 3단 비교표를 확인하세요.
          </p>
        </div>
      ) : (
        <div className="space-y-5">
          {displayedEntries.map(({ bundle, row }) => {
            const isHighlighted = highlightedRowId === row.id;
            return (
              <section
                key={row.id}
                ref={(el) => {
                  rowRefs.current[row.id] = el;
                }}
                className={`scroll-mt-32 rounded-2xl border bg-white p-4 sm:p-5 shadow-sm transition-all ${
                  isHighlighted
                    ? 'border-blue-600 ring-2 ring-blue-600/20'
                    : 'border-slate-200'
                }`}
              >
                {/* Row Topic + Linked Guidelines */}
                <div className="border-b border-slate-100 pb-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {isFiltering && (
                        <span className="rounded-md bg-[#1B365D] px-2 py-0.5 text-[11px] font-bold text-white">
                          {bundle.statuteName}
                        </span>
                      )}
                      <h3 className="text-sm sm:text-base font-bold text-slate-900">
                        <HighlightText text={row.topic} query={query} />
                      </h3>
                    </div>
                  </div>

                  {/* Bidirectional Guideline Chips */}
                  {row.relatedGuidelineIds.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-500 mr-1">
                        <BookMarked className="h-3.5 w-3.5 text-blue-600" />
                        연결된 교육부·시도 지침:
                      </span>
                      {row.relatedGuidelineIds.map((docId) => {
                        const doc = docMap[docId];
                        if (!doc) return null;
                        const agency = getAgencyById(doc.agencyId);
                        return (
                          <button
                            key={docId}
                            type="button"
                            onClick={() => onOpenGuideline(docId)}
                            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                              doc.status === 'deprecated'
                                ? 'border-rose-200 bg-rose-50 text-rose-800 hover:bg-rose-100'
                                : 'border-blue-200 bg-blue-50 text-blue-800 hover:bg-blue-100'
                            }`}
                          >
                            <Eye className="h-3 w-3" />
                            <span>
                              {agency.shortName} ({doc.year})
                              {doc.status === 'deprecated' ? ' [구버전]' : ''}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* 3-Tier Columns */}
                <div className="mt-4 grid grid-cols-1 gap-3.5 lg:grid-cols-3">
                  <ClauseCard
                    clause={row.statute}
                    emptyLabel="상위 법률 조문 없음"
                    query={query}
                  />
                  <ClauseCard
                    clause={row.decree}
                    emptyLabel="해당 조항의 위임 시행령 없음"
                    query={query}
                  />
                  <ClauseCard
                    clause={row.rule ?? row.delegatedAdminRule}
                    emptyLabel="해당 조항의 위임 시행규칙 없음"
                    query={query}
                  />
                </div>

                {/* 4th Tier: Local Ordinances (시도교육청 자치법규) */}
                {row.relatedOrdinances && row.relatedOrdinances.length > 0 && (
                  <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50/50 p-3.5">
                    <div className="mb-2.5 flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-bold text-amber-900">
                        <span className="rounded bg-amber-700 px-1.5 py-0.5 text-[10px] text-white">
                          4단 자치법규
                        </span>
                        시·도교육청 조례 연계 비교 (target=ordin)
                      </span>
                    </div>

                    <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
                      {row.relatedOrdinances.map((ord) => {
                        const agency = getAgencyById(ord.agencyId);
                        return (
                          <div
                            key={`${ord.agencyId}-${ord.articleNumber}`}
                            className="rounded-xl border border-amber-200 bg-white p-3 text-xs flex flex-col justify-between"
                          >
                            <div>
                              <div className="flex items-center justify-between gap-1">
                                <span className="rounded bg-[#1B365D] px-2 py-0.5 text-[10px] font-bold text-white">
                                  {agency.shortName}
                                </span>
                                <span className="text-[11px] font-semibold text-amber-900">
                                  {ord.articleNumber}
                                </span>
                              </div>
                              <div className="mt-1.5 font-bold text-slate-900">
                                <HighlightText text={ord.articleTitle} query={query} />
                              </div>
                              <p className="mt-1 text-[11px] leading-relaxed text-slate-600">
                                <HighlightText text={ord.content} query={query} />
                              </p>
                            </div>
                            <div className="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between text-[10px]">
                              <span className="text-slate-400 truncate max-w-[140px]">
                                {ord.lawName}
                              </span>
                              <a
                                href={ord.lawGoKrUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-0.5 font-semibold text-blue-700 hover:underline shrink-0"
                              >
                                원문
                                <ExternalLink className="h-2.5 w-2.5" />
                              </a>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {/* 17개 시도교육청 자치법규 (조례·규칙·훈령) 수집 현황 및 검색 */}
      <section className="rounded-2xl border border-amber-200 bg-white p-4 sm:p-5 shadow-sm space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-900">
              <span>시도교육청 자치법규 (elis.go.kr 연계)</span>
            </div>
            <h3 className="mt-1.5 text-sm sm:text-base font-bold text-slate-900">
              17개 시·도교육청 조례 · 교육규칙 · 훈령 · 예규
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              자치법규정보시스템 교육자치법규 목록과 국가법령정보센터 원문을 교육청별로 조회합니다
              {ordinancesData ? ` · 현재 조건 ${ordinancesData.totalCount}건` : ''}.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <select
              value={ordinAgencyId}
              onChange={(e) => setOrdinAgencyId(e.target.value)}
              aria-label="자치법규 시도교육청 필터"
              className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700"
            >
              <option value="all">전체 시·도교육청</option>
              {AGENCIES.filter((ag) => ag.id !== 'moe').map((ag) => (
                <option key={ag.id} value={ag.id}>
                  {ag.shortName}
                  {ordinancesData?.agencyCounts[ag.id] !== undefined
                    ? ` (${ordinancesData.agencyCounts[ag.id]})`
                    : ''}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={handleRefreshOrdinances}
              disabled={isOrdinLoading || !guidelineService.isApiConfigured}
              title="elis.go.kr에서 최신 교육자치법규 목록을 가져옵니다"
              className="inline-flex items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900 hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isOrdinLoading ? 'animate-spin' : ''}`} />
              <span>최신 자치법규 동기화</span>
            </button>

            {ordinancesData && ordinancesData.items.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  triggerBrowserDownload(
                    formatOrdinancesCsv(ordinancesData.items),
                    `시도교육청_자치법규_${ordinancesData.items.length}건.csv`,
                    'text/csv;charset=utf-8;'
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-600" />
                <span>자치법규 CSV</span>
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(['all', '조례', '규칙', '훈령', '예규', '고시'] as const).map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={ordinKind === k}
              onClick={() => setOrdinKind(k)}
              className={`rounded-full border px-3 py-1 text-xs font-semibold transition-colors ${
                ordinKind === k
                  ? 'border-[#1B365D] bg-[#1B365D] text-white'
                  : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-amber-300 hover:bg-amber-50'
              }`}
            >
              {k === 'all' ? '전체 구분' : k}
            </button>
          ))}
          {ordinRefreshNote && (
            <span className="ml-auto text-[11px] text-amber-800">
              {ordinRefreshNote}
            </span>
          )}
        </div>

        {isOrdinLoading && !ordinancesData ? (
          <div className="py-6 text-center text-xs text-slate-500">
            시도교육청 자치법규를 불러오는 중...
          </div>
        ) : !ordinancesData || ordinancesData.items.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 p-6 text-center text-xs text-slate-500">
            선택한 조건에 해당하는 교육자치법규가 없습니다.
          </div>
        ) : (
          <div className="space-y-2.5">
            {ordinancesData.totalCount > 24 && (
              <div className="text-[11px] text-slate-500">
                검색 결과 {ordinancesData.totalCount}건 중 최신 24건을 표시합니다. 전체 목록은 &ldquo;자치법규 CSV&rdquo; 버튼으로 내려받을 수 있습니다.
              </div>
            )}
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 lg:grid-cols-3">
              {ordinancesData.items.slice(0, 24).map((ord) => {
                const ag = getAgencyById(ord.agencyId);
                return (
                  <div
                    key={ord.id}
                    className="flex flex-col justify-between rounded-xl border border-slate-200 bg-slate-50/50 p-3 text-xs hover:border-amber-300 hover:bg-white transition-colors"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="rounded bg-[#1B365D] px-2 py-0.5 text-[10px] font-bold text-white">
                          {ag.shortName}
                        </span>
                        <span className="rounded bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-900">
                          {ord.ordinanceKind} · {ord.revisionType}
                        </span>
                      </div>
                      <h4 className="mt-2 font-bold text-slate-900 leading-snug line-clamp-2">
                        <HighlightText text={ord.title} query={query} />
                      </h4>
                    </div>

                    <div className="mt-2.5 pt-2 border-t border-slate-200/70 flex items-center justify-between text-[11px]">
                      <span className="text-slate-500">
                        {ord.promulgationDate ? `공포 ${ord.promulgationDate}` : ord.agencyName}
                      </span>
                      <a
                        href={ord.lawGoKrUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-0.5 font-semibold text-blue-700 hover:underline shrink-0"
                      >
                        <span>law.go.kr 원문</span>
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
