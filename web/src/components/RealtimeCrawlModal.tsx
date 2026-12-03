import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  FileText,
  Globe,
  Play,
  RefreshCw,
  ShieldCheck,
  Square,
  X,
} from 'lucide-react';
import { AGENCIES, getAgencyById } from '../data/agencies';
import type { CrawlBatchSummary, CrawlIngestedDocSummary } from '../types/guideline';
import type { ConnectionMode } from './Header';

export interface RealtimeCrawlStartOptions {
  mode: 'all_18' | 'agencies';
  agencyIds?: string[];
  maxDocsPerAgency?: number;
  maxPages?: number;
  query?: string;
}

interface RealtimeCrawlModalProps {
  open: boolean;
  onClose: () => void;
  connectionMode: ConnectionMode;
  totalDocsCount: number;
  batchSummary: CrawlBatchSummary;
  selectedFilterAgencyIds: string[];
  currentQuery?: string;
  isCrawling: boolean;
  crawlProgress: string | null;
  crawlPercent: number;
  crawlLogs: string[];
  newlyIngestedDocs: CrawlIngestedDocSummary[];
  lastCrawlSummary: string | null;
  onStartCrawl: (options: RealtimeCrawlStartOptions) => void;
  onStopCrawl: () => void;
  onOpenPreview: (docId: string) => void;
  onOpenBulkCrawlPanel?: () => void;
}

const DEFAULT_AGENCY_SELECTION = ['moe', 'seoul', 'busan'];
const MAX_SELECTED_AGENCIES = 3;

export const RealtimeCrawlModal: React.FC<RealtimeCrawlModalProps> = ({
  open,
  onClose,
  connectionMode,
  totalDocsCount,
  batchSummary,
  selectedFilterAgencyIds,
  currentQuery = '',
  isCrawling,
  crawlProgress,
  crawlPercent,
  crawlLogs,
  newlyIngestedDocs,
  lastCrawlSummary,
  onStartCrawl,
  onStopCrawl,
  onOpenPreview,
  onOpenBulkCrawlPanel,
}) => {
  const [selectedIds, setSelectedIds] = useState<string[]>(DEFAULT_AGENCY_SELECTION);
  const [prioritizeQuery, setPrioritizeQuery] = useState<boolean>(true);
  const trimmedQuery = currentQuery.trim();
  const activeCrawlQuery = prioritizeQuery && trimmedQuery ? trimmedQuery : undefined;

  useEffect(() => {
    if (!open) return;
    if (selectedFilterAgencyIds.length > 0) {
      setSelectedIds(selectedFilterAgencyIds.slice(0, MAX_SELECTED_AGENCIES));
    }
  }, [open, selectedFilterAgencyIds]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isCrawling) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, isCrawling, onClose]);

  if (!open) return null;

  const isLive = connectionMode === 'api_live';

  const toggleAgency = (id: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= MAX_SELECTED_AGENCIES) return prev;
      return [...prev, id];
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4 sm:p-8"
      role="dialog"
      aria-modal="true"
      aria-label="실시간 교육청 공개자료 크롤링"
    >
      <div className="w-full max-w-2xl rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="flex items-center gap-2 text-base font-bold text-[#1B365D]">
              <RefreshCw className={`h-4 w-4 ${isCrawling ? 'animate-spin' : ''}`} />
              실시간 교육청 공개자료 크롤링
            </h2>
            <p className="mt-0.5 text-[11px] text-slate-500">
              총 {totalDocsCount}건 색인 중 · 마지막 수집: {batchSummary.lastRunAt}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isCrawling}
            aria-label="닫기"
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4">
          {!isLive && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] font-medium text-amber-900">
              백엔드(Cloudflare Workers)에 연결된 상태에서만 실시간 수집을 실행할 수 있습니다.
            </div>
          )}

          {trimmedQuery && (
            <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-blue-200 bg-blue-50/70 px-3 py-2 text-[11px] font-medium text-blue-950">
              <input
                type="checkbox"
                checked={prioritizeQuery}
                onChange={(e) => setPrioritizeQuery(e.target.checked)}
                disabled={isCrawling}
                className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
              />
              <span>
                현재 검색어 <strong>&ldquo;{trimmedQuery}&rdquo;</strong> 관련 게시물 우선 순위로 수집
              </span>
            </label>
          )}

          <div className="flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              disabled={!isLive || isCrawling}
              onClick={() =>
                onStartCrawl({
                  mode: 'all_18',
                  maxDocsPerAgency: 2,
                  maxPages: 2,
                  ...(activeCrawlQuery ? { query: activeCrawlQuery } : {}),
                })
              }
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#1B365D] px-4 py-2.5 text-xs font-semibold text-white hover:bg-[#24477a] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Globe className="h-3.5 w-3.5" />
              전국 18개 기관 전체 실시간 수집 (6배치 분할)
            </button>
            {selectedFilterAgencyIds.length > 0 && (
              <button
                type="button"
                disabled={!isLive || isCrawling}
                onClick={() =>
                  onStartCrawl({
                    mode: 'agencies',
                    agencyIds: selectedFilterAgencyIds,
                    maxDocsPerAgency: 4,
                    maxPages: 2,
                    ...(activeCrawlQuery ? { query: activeCrawlQuery } : {}),
                  })
                }
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-blue-300 bg-blue-50 px-4 py-2.5 text-xs font-semibold text-blue-900 hover:bg-blue-100 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5" />
                현재 검색 필터 기관 즉시 수집
              </button>
            )}
          </div>

          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
            <div className="mb-2 text-[11px] font-semibold text-slate-600">
              기관 직접 선택 (최대 {MAX_SELECTED_AGENCIES}개 · {selectedIds.length}개 선택됨)
            </div>
            <div className="flex flex-wrap gap-1.5">
              {AGENCIES.map((agency) => {
                const active = selectedIds.includes(agency.id);
                const blocked = !active && selectedIds.length >= MAX_SELECTED_AGENCIES;
                return (
                  <button
                    key={agency.id}
                    type="button"
                    disabled={isCrawling || blocked}
                    onClick={() => toggleAgency(agency.id)}
                    title={agency.name}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                      active
                        ? 'border-[#1B365D] bg-[#1B365D] text-white font-semibold'
                        : 'border-slate-200 bg-white text-slate-700 hover:border-blue-300 hover:bg-blue-50'
                    }`}
                  >
                    {agency.shortName}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              disabled={!isLive || isCrawling || selectedIds.length === 0}
              onClick={() =>
                onStartCrawl({
                  mode: 'agencies',
                  agencyIds: selectedIds,
                  maxDocsPerAgency: 4,
                  maxPages: 2,
                  ...(activeCrawlQuery ? { query: activeCrawlQuery } : {}),
                })
              }
              className="mt-3 inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" />
              선택 기관 실시간 크롤링 시작
            </button>
          </div>

          {(isCrawling || crawlLogs.length > 0) && (
            <div className="space-y-2 rounded-xl border border-blue-200 bg-blue-50/50 p-3">
              <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-[#1B365D]">
                <span>{crawlProgress ?? (isCrawling ? '수집 준비 중...' : '수집 완료')}</span>
                <span>{Math.round(crawlPercent)}%</span>
              </div>
              <div
                className="h-2 overflow-hidden rounded-full bg-blue-100"
                role="progressbar"
                aria-valuenow={Math.round(crawlPercent)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className="h-full bg-[#1B365D] transition-all"
                  style={{ width: `${Math.min(100, Math.max(0, crawlPercent))}%` }}
                />
              </div>
              {isCrawling && (
                <button
                  type="button"
                  onClick={onStopCrawl}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-50"
                >
                  <Square className="h-3 w-3" />
                  수집 중지 (현재 배치 완료 후)
                </button>
              )}
              {crawlLogs.length > 0 && (
                <ul className="max-h-32 space-y-0.5 overflow-y-auto text-[11px] text-slate-700">
                  {crawlLogs.map((line, idx) => (
                    <li key={`${idx}-${line}`}>• {line}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {!isCrawling && lastCrawlSummary && (
            <div className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-[11px] font-medium text-emerald-900">
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" />
              <span>{lastCrawlSummary}</span>
            </div>
          )}

          {newlyIngestedDocs.length > 0 && (
            <div>
              <div className="mb-1.5 text-[11px] font-semibold text-slate-600">
                이번에 새로 받은 자료 {newlyIngestedDocs.length}건 (클릭하면 바로 열람)
              </div>
              <ul className="max-h-48 space-y-1.5 overflow-y-auto">
                {newlyIngestedDocs.map((doc) => (
                  <li key={doc.id}>
                    <button
                      type="button"
                      onClick={() => {
                        onOpenPreview(doc.id);
                        onClose();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-left text-xs hover:border-blue-300 hover:bg-blue-50"
                    >
                      <FileText className="h-3.5 w-3.5 shrink-0 text-blue-600" />
                      <span className="min-w-0 flex-1 truncate font-medium text-slate-800">
                        {doc.title}
                      </span>
                      <span className="shrink-0 text-[10px] text-slate-500">
                        {getAgencyById(doc.agencyId).shortName} · {doc.year} ·{' '}
                        {doc.fileFormat.toUpperCase()}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {onOpenBulkCrawlPanel && (
            <div className="flex flex-col gap-2 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="text-[11px] leading-relaxed text-indigo-950">
                <strong className="font-semibold">
                  211개 부서 게시판 · HWP/HWPX/PDF 전체 본문 + 17개 자치법규 일괄 수집
                </strong>
                은 GitHub Actions Python 대량수집 버튼으로 실행할 수 있습니다.
              </div>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenBulkCrawlPanel();
                }}
                className="shrink-0 rounded-lg bg-indigo-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-indigo-700"
              >
                일괄수집 파일함에서 실행
              </button>
            </div>
          )}
        </div>

        <div className="flex items-start gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3 text-[11px] leading-relaxed text-slate-600">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" />
          <span>
            로그인 없이 열람 가능한 공개 자료실만 수집하며, 이미 본문이 추출된 기존 문서는 덮어쓰지
            않습니다. 서버 보호를 위해 같은 기관은 90초에 한 번만 실시간 수집할 수 있습니다.
          </span>
        </div>
      </div>
    </div>
  );
};
