import React, { useEffect, useState } from 'react';
import {
  Building2,
  ChevronDown,
  ChevronUp,
  Eye,
  RotateCcw,
} from 'lucide-react';
import type { AgencyOverviewResult } from '../utils/search';

interface AgencyOverviewMatrixProps {
  overview: AgencyOverviewResult;
  query: string;
  selectedAgencyIds: string[];
  onToggleAgency: (agencyId: string) => void;
  onClearAgencies: () => void;
  onOpenPreview: (docId: string) => void;
}

export const AgencyOverviewMatrix: React.FC<AgencyOverviewMatrixProps> = ({
  overview,
  query,
  selectedAgencyIds,
  onToggleAgency,
  onClearAgencies,
  onOpenPreview,
}) => {
  const hasQuery = query.trim().length > 0;
  const [expanded, setExpanded] = useState(hasQuery);

  useEffect(() => {
    if (hasQuery) {
      setExpanded(true);
    }
  }, [hasQuery]);

  return (
    <section
      aria-label="전국 18개 시도교육청 검색 현황 한눈에 보기"
      className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50/90 px-4 py-3">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <Building2 className="h-4 w-4 shrink-0 text-[#1B365D]" />
          <span className="truncate text-xs font-bold text-slate-800">
            전국 18개 기관 한눈에 보기
          </span>
          <span className="shrink-0 rounded-full border border-blue-200 bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-800">
            {overview.coveredAgencyCount}/18개 기관 · {overview.totalMatchedDocs}건
          </span>
          {hasQuery && (
            <span className="hidden truncate text-[11px] text-slate-500 sm:inline">
              &ldquo;{query.trim()}&rdquo; 기준
            </span>
          )}
          <span className="ml-auto shrink-0 text-slate-500">
            {expanded ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </span>
        </button>

        {selectedAgencyIds.length > 0 && (
          <button
            type="button"
            onClick={onClearAgencies}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
          >
            <RotateCcw className="h-3 w-3" />
            전체 기관 보기
          </button>
        )}
      </div>

      {expanded && (
        <div className="border-t border-slate-100 p-3 sm:p-4">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {overview.items.map(({ agency, count, topDoc, formats }) => {
              const isSelected = selectedAgencyIds.includes(agency.id);
              const hasMatches = count > 0;

              return (
                <div
                  key={agency.id}
                  className={`flex flex-col justify-between rounded-xl border p-2.5 transition-colors ${
                    isSelected
                      ? 'border-[#1B365D] bg-blue-50/70 ring-1 ring-[#1B365D]/30'
                      : hasMatches
                        ? 'border-slate-200 bg-white hover:border-blue-300'
                        : 'border-slate-100 bg-slate-50/60 opacity-75'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onToggleAgency(agency.id)}
                    aria-pressed={isSelected}
                    title={`${agency.name} 필터 ${isSelected ? '해제' : '적용'}`}
                    className="flex w-full items-center justify-between gap-1 text-left"
                  >
                    <span
                      className={`truncate text-xs font-bold ${
                        isSelected
                          ? 'text-[#1B365D]'
                          : hasMatches
                            ? 'text-slate-800'
                            : 'text-slate-500'
                      }`}
                    >
                      {agency.shortName.replace('교육청', '')}
                    </span>
                    <span
                      className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${
                        isSelected
                          ? 'bg-[#1B365D] text-white'
                          : hasMatches
                            ? 'bg-blue-100 text-blue-800'
                            : 'bg-slate-200/70 text-slate-500'
                      }`}
                    >
                      {count}건
                    </span>
                  </button>

                  {topDoc ? (
                    <button
                      type="button"
                      onClick={() => onOpenPreview(topDoc.id)}
                      title={topDoc.title}
                      className="mt-1.5 flex items-start gap-1 text-left text-[11px] leading-snug text-slate-600 hover:text-blue-700"
                    >
                      <Eye className="mt-0.5 h-3 w-3 shrink-0 text-slate-400" />
                      <span className="line-clamp-2">{topDoc.title}</span>
                    </button>
                  ) : (
                    <span className="mt-1.5 text-[10px] text-slate-400">
                      일치 자료 없음
                    </span>
                  )}

                  {formats.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {formats.map((fmt) => (
                        <span
                          key={fmt}
                          className="rounded bg-slate-100 px-1 py-0.5 text-[9px] font-semibold uppercase text-slate-600"
                        >
                          {fmt}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
};
