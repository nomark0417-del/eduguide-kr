import React from 'react';
import {
  ArrowUpDown,
  BookOpen,
  Scale,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { SUGGESTED_QUERIES } from '../data/mockGuidelines';
import type { RagAnswer, SortOption } from '../types/guideline';

interface SearchBarAndRagProps {
  query: string;
  sortBy: SortOption;
  activeFilterCount: number;
  ragAnswer: RagAnswer | null;
  isLoading?: boolean;
  onQueryChange: (q: string) => void;
  onSortChange: (sort: SortOption) => void;
  onOpenMobileFilters: () => void;
  onOpenCitation: (docId: string, sectionId: string) => void;
  onOpenLaw: (bundleId: string, rowId: string) => void;
}

export const SearchBarAndRag: React.FC<SearchBarAndRagProps> = ({
  query,
  sortBy,
  activeFilterCount,
  ragAnswer,
  isLoading = false,
  onQueryChange,
  onSortChange,
  onOpenMobileFilters,
  onOpenCitation,
  onOpenLaw,
}) => {
  return (
    <div className="space-y-4">
      {/* Search box + Sort + Mobile filter trigger */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder="지침명, 조항 키워드 또는 자연어로 검색 (예: 이월금, 학원 교습비 미게시 처분)"
              aria-label="지침 통합 검색어 입력"
              className="w-full rounded-xl border border-slate-300 bg-slate-50/70 py-2.5 pl-10 pr-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600/20"
            />
            {query && (
              <button
                type="button"
                onClick={() => onQueryChange('')}
                aria-label="검색어 지우기"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-slate-400 hover:bg-slate-200 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onOpenMobileFilters}
              className="lg:hidden inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <SlidersHorizontal className="h-4 w-4" />
              <span>필터</span>
              {activeFilterCount > 0 && (
                <span className="rounded-full bg-[#1B365D] px-1.5 py-0.5 text-[10px] text-white">
                  {activeFilterCount}
                </span>
              )}
            </button>

            <div className="relative flex items-center">
              <ArrowUpDown className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-slate-500" />
              <select
                value={sortBy}
                onChange={(e) => onSortChange(e.target.value as SortOption)}
                aria-label="정렬 기준"
                className="rounded-xl border border-slate-300 bg-white py-2.5 pl-8 pr-3 text-xs font-semibold text-slate-700 focus:border-blue-600 focus:outline-none"
              >
                <option value="latest">최신 시행순</option>
                <option value="relevance">검색 관련도순</option>
                <option value="agency">기관명 가나다순</option>
              </select>
            </div>
          </div>
        </div>

        {/* Suggested queries */}
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-semibold text-slate-500 mr-1">
            추천 질의:
          </span>
          {SUGGESTED_QUERIES.map((sample) => {
            const isSelected = query.trim() === sample;
            return (
              <button
                key={sample}
                type="button"
                onClick={() => onQueryChange(sample)}
                className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${
                  isSelected
                    ? 'border-[#1B365D] bg-[#1B365D] text-white font-medium'
                    : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-800'
                }`}
              >
                {sample}
              </button>
            );
          })}
        </div>
      </div>

      {/* AI 근거 요약 카드 */}
      {isLoading && !ragAnswer && query.trim() && (
        <section
          aria-label="AI 근거 요약 로딩"
          className="rounded-2xl border border-blue-200 bg-gradient-to-br from-blue-50/90 via-white to-slate-50 p-4 sm:p-5 shadow-sm animate-pulse"
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-blue-800">
            <Sparkles className="h-4 w-4 text-blue-600" />
            <span>현행 지침 및 국가법령 근거를 조회하고 있습니다...</span>
          </div>
        </section>
      )}

      {ragAnswer && (
        <section
          aria-label="AI 근거 요약"
          className="rounded-2xl border border-blue-200 bg-gradient-to-br from-blue-50/90 via-white to-slate-50 p-4 sm:p-5 shadow-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-blue-100 pb-3">
            <div className="flex items-center gap-2">
              <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-blue-600 text-white">
                <Sparkles className="h-4 w-4" />
              </div>
              <div>
                <h2 className="flex items-center gap-2 text-sm font-bold text-slate-900">
                  <span>AI 지침 근거 요약</span>
                  {isLoading && (
                    <span className="rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">
                      갱신 중...
                    </span>
                  )}
                </h2>
                <p className="text-[11px] text-slate-500">{ragAnswer.engineLabel}</p>
              </div>
            </div>

            {ragAnswer.excludedDeprecatedCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-800">
                <ShieldCheck className="h-3.5 w-3.5" />
                폐지·구버전 {ragAnswer.excludedDeprecatedCount}건 자동 제외
              </span>
            )}
          </div>

          <p className="mt-3 text-sm leading-relaxed text-slate-800">
            {ragAnswer.summary}
          </p>

          {ragAnswer.keyPoints.length > 0 && (
            <ul className="mt-3 space-y-2 rounded-xl border border-slate-200/80 bg-white/85 p-3 text-xs leading-relaxed text-slate-700">
              {ragAnswer.keyPoints.map((point, idx) => (
                <li key={idx} className="flex items-start gap-2">
                  <span className="mt-1 h-1.5 w-1.5 rounded-full bg-blue-600 shrink-0" />
                  <span>{point}</span>
                </li>
              ))}
            </ul>
          )}

          {ragAnswer.citations.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-semibold text-slate-500">
                근거 조항 바로가기:
              </span>
              {ragAnswer.citations.map((c) => (
                <button
                  key={`${c.docId}-${c.sectionId}`}
                  type="button"
                  onClick={() => onOpenCitation(c.docId, c.sectionId)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-white px-2.5 py-1.5 text-xs font-medium text-blue-800 shadow-2xs hover:border-blue-400 hover:bg-blue-50 transition-colors"
                >
                  <BookOpen className="h-3.5 w-3.5 text-blue-600 shrink-0" />
                  <span className="font-bold">[{c.index}]</span>
                  <span>
                    {c.agencyShortName} ({c.year}) · {c.clauseNumber} · p.{c.page}
                  </span>
                </button>
              ))}
            </div>
          )}

          {ragAnswer.legalBasis && ragAnswer.legalBasis.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-blue-100 pt-3">
              <span className="text-[11px] font-semibold text-indigo-900">
                연계 상위 법령 (국가법령정보센터):
              </span>
              {ragAnswer.legalBasis.map((basis) => (
                <button
                  key={`${basis.bundleId}-${basis.rowId}`}
                  type="button"
                  onClick={() => onOpenLaw(basis.bundleId, basis.rowId)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/80 px-2.5 py-1.5 text-xs font-semibold text-indigo-900 hover:border-indigo-400 hover:bg-indigo-100 transition-colors"
                >
                  <Scale className="h-3.5 w-3.5 text-indigo-700 shrink-0" />
                  <span>
                    {basis.lawName.split(' (')[0]} {basis.articleNumber}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
};
