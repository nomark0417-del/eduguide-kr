import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, ExternalLink, Globe, Search } from 'lucide-react';
import { AGENCIES, getAgencyById } from '../data/agencies';

interface PortalDirectoryCardProps {
  totalIndexedCount: number;
  filteredCount: number;
  query: string;
  selectedAgencyIds: string[];
  defaultExpanded?: boolean;
}

export const PortalDirectoryCard: React.FC<PortalDirectoryCardProps> = ({
  totalIndexedCount,
  filteredCount,
  query,
  selectedAgencyIds,
  defaultExpanded = false,
}) => {
  const [expanded, setExpanded] = useState(defaultExpanded || filteredCount === 0);

  useEffect(() => {
    if (filteredCount === 0) {
      setExpanded(true);
    }
  }, [filteredCount]);

  const trimmedQuery = query.trim();
  const singleSelectedAgency =
    selectedAgencyIds.length === 1 ? getAgencyById(selectedAgencyIds[0]) : null;
  const targetDomain = (() => {
    if (!singleSelectedAgency) return 'go.kr';
    try {
      return new URL(singleSelectedAgency.portalUrl).hostname;
    } catch {
      return 'go.kr';
    }
  })();
  const googleSearchHref = trimmedQuery
    ? `https://www.google.com/search?q=${encodeURIComponent(
        `site:${targetDomain} ${singleSelectedAgency ? '' : '교육청 '}${trimmedQuery}`
      )}`
    : null;

  return (
    <section
      aria-label="전국 18개 교육청 공식 공개자료실 바로가기"
      className="rounded-2xl border border-slate-200 bg-white shadow-2xs overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 bg-slate-50/80">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex flex-1 min-w-0 items-center gap-2 text-left"
          aria-expanded={expanded}
        >
          <Globe className="h-4 w-4 text-[#1B365D] shrink-0" />
          <span className="text-xs font-bold text-slate-800 truncate">
            전국 18개 교육청 공식 공개자료실 바로가기 · 수집 범위 안내
          </span>
          <span className="rounded-full bg-blue-50 border border-blue-200 px-2 py-0.5 text-[10px] font-semibold text-blue-800 shrink-0">
            {totalIndexedCount}건 색인 중
          </span>
          <span className="ml-auto text-slate-500 shrink-0">
            {expanded ? (
              <ChevronUp className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </span>
        </button>

        {googleSearchHref && (
          <a
            href={googleSearchHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-blue-700 hover:bg-blue-50 shrink-0"
          >
            <Search className="h-3 w-3" />
            <span>
              {singleSelectedAgency
                ? `${singleSelectedAgency.shortName} 누리집 전체 검색`
                : '교육청(go.kr) 공식 누리집 검색'}
            </span>
            <ExternalLink className="h-3 w-3" />
          </a>
        )}
      </div>

      {expanded && (
        <div className="border-t border-slate-100 p-4 space-y-3">
          <p className="text-xs leading-relaxed text-slate-600">
            본 웹앱은 교육부 및 17개 시도교육청 핵심 지침·매뉴얼 공개 게시판을 매일 자동 수집합니다.
            부서별 세부 자료실이나 과거 전체 원문은 아래 각 교육청 공식 공개자료실에서 직접 확인하실 수 있습니다.
          </p>

          <div className="flex flex-wrap gap-1.5">
            {AGENCIES.map((agency) => {
              const isSelected = selectedAgencyIds.includes(agency.id);
              const href = agency.resourceBoardUrl ?? agency.portalUrl;
              return (
                <a
                  key={agency.id}
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={`${agency.name} 공식 공개자료실 열기 (${href})`}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    isSelected
                      ? 'border-[#1B365D] bg-[#1B365D] text-white font-semibold'
                      : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-900'
                  }`}
                >
                  <span>{agency.shortName}</span>
                  <ExternalLink className="h-2.5 w-2.5 opacity-75" />
                </a>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
};
