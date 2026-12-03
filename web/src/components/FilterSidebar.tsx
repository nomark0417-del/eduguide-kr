import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Building2,
  Calendar,
  FileType,
  Filter,
  Globe,
  RotateCcw,
  ShieldAlert,
  Tag,
  X,
} from 'lucide-react';
import {
  AGENCIES,
  AGENCY_REGIONS,
  GUIDELINE_CATEGORIES,
  SOURCE_CHANNEL_LABELS,
} from '../data/agencies';
import type {
  AgencyRegion,
  FileFormat,
  GuidelineCategory,
  GuidelineDocument,
  SearchFilters,
  SourceChannel,
} from '../types/guideline';

interface FilterSidebarProps {
  filters: SearchFilters;
  allDocs: GuidelineDocument[];
  agencyMatchCounts?: Record<string, number>;
  onChange: (next: SearchFilters) => void;
  onReset: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const BASE_YEARS = [2026, 2025];
const FORMATS: FileFormat[] = ['hwpx', 'hwp', 'pdf'];
const SOURCE_CHANNELS: SourceChannel[] = [
  'agency_portal',
  'open_go_kr_full',
  'open_go_kr_partial',
];

export const FilterSidebar: React.FC<FilterSidebarProps> = ({
  filters,
  allDocs,
  agencyMatchCounts,
  onChange,
  onReset,
  mobileOpen,
  onCloseMobile,
}) => {
  const [selectedRegion, setSelectedRegion] = useState<AgencyRegion | '전체'>('전체');
  const onCloseMobileRef = useRef(onCloseMobile);
  onCloseMobileRef.current = onCloseMobile;

  useEffect(() => {
    if (!mobileOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseMobileRef.current();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [mobileOpen]);

  const availableYears = useMemo(() => {
    const set = new Set<number>(BASE_YEARS);
    for (const d of allDocs) {
      if (Number.isFinite(d.year) && d.year > 2000) {
        set.add(d.year);
      }
    }
    return Array.from(set).sort((a, b) => b - a);
  }, [allDocs]);

  const countByAgency = (agencyId: string) => {
    if (agencyMatchCounts && agencyId in agencyMatchCounts) {
      return agencyMatchCounts[agencyId];
    }
    return allDocs.filter(
      (d) => d.agencyId === agencyId && (!filters.activeOnly || d.status !== 'deprecated')
    ).length;
  };

  const countByCategory = (cat: GuidelineCategory) =>
    allDocs.filter(
      (d) => d.category === cat && (!filters.activeOnly || d.status !== 'deprecated')
    ).length;

  const toggleItem = <T extends string | number>(list: T[], item: T): T[] =>
    list.includes(item) ? list.filter((x) => x !== item) : [...list, item];

  const visibleAgencies =
    selectedRegion === '전체'
      ? AGENCIES
      : AGENCIES.filter((a) => a.region === selectedRegion);

  const hasActiveFilters =
    filters.agencyIds.length > 0 ||
    filters.categories.length > 0 ||
    filters.years.length > 0 ||
    filters.formats.length > 0 ||
    filters.sourceChannels.length > 0 ||
    !filters.activeOnly;

  const content = (
    <div className="space-y-5">
      {/* Header & Reset */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
          <Filter className="h-4 w-4 text-[#1B365D]" />
          <span>검색 필터</span>
        </div>
        <div className="flex items-center gap-2">
          {hasActiveFilters && (
            <button
              type="button"
              onClick={onReset}
              className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-800"
            >
              <RotateCcw className="h-3 w-3" />
              초기화
            </button>
          )}
          <button
            type="button"
            onClick={onCloseMobile}
            className="lg:hidden rounded-lg p-1 text-slate-500 hover:bg-slate-100"
            aria-label="필터 닫기"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      </div>

      {/* Lifecycle guard */}
      <div
        className={`rounded-xl border p-3.5 transition-colors ${
          filters.activeOnly
            ? 'border-emerald-200 bg-emerald-50/70'
            : 'border-amber-300 bg-amber-50/80'
        }`}
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
              <ShieldAlert
                className={`h-4 w-4 shrink-0 ${
                  filters.activeOnly ? 'text-emerald-600' : 'text-amber-600'
                }`}
              />
              <span>현행 지침만 보기</span>
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-slate-600">
              {filters.activeOnly
                ? '폐지된 구버전을 자동 제외하여 최신 근거만 안내합니다.'
                : '폐지·구버전 지침도 함께 표시 중입니다. 시행 연도를 꼭 확인하세요.'}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={filters.activeOnly}
            aria-label="현행 지침만 보기 토글"
            onClick={() => onChange({ ...filters, activeOnly: !filters.activeOnly })}
            className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
              filters.activeOnly ? 'bg-emerald-600' : 'bg-slate-300'
            }`}
          >
            <span
              className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
                filters.activeOnly ? 'translate-x-5' : 'translate-x-0'
              }`}
            />
          </button>
        </div>
      </div>

      {/* Agencies (18 total) */}
      <div>
        <div className="mb-2 flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-700">
            <Building2 className="h-3.5 w-3.5 text-slate-500" />
            기관별 (18개 기관)
          </h3>
          {filters.agencyIds.length > 0 && (
            <button
              type="button"
              onClick={() => onChange({ ...filters, agencyIds: [] })}
              className="text-[11px] text-blue-600 hover:underline"
            >
              전체 해제
            </button>
          )}
        </div>

        {/* Region pills */}
        <div className="mb-2 flex flex-wrap gap-1">
          {(['전체', ...AGENCY_REGIONS] as const).map((region) => (
            <button
              key={region}
              type="button"
              onClick={() => setSelectedRegion(region)}
              className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
                selectedRegion === region
                  ? 'bg-[#1B365D] text-white'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              {region}
            </button>
          ))}
        </div>

        <div className="custom-scrollbar max-h-56 space-y-1 overflow-y-auto pr-1">
          {visibleAgencies.map((agency) => {
            const count = countByAgency(agency.id);
            const checked = filters.agencyIds.includes(agency.id);
            return (
              <label
                key={agency.id}
                className={`flex cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-xs transition-colors ${
                  checked
                    ? 'bg-blue-50 text-blue-900 font-semibold'
                    : 'text-slate-700 hover:bg-slate-50'
                }`}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() =>
                      onChange({
                        ...filters,
                        agencyIds: toggleItem(filters.agencyIds, agency.id),
                      })
                    }
                    className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  />
                  <span className="truncate">{agency.name}</span>
                </span>
                <span
                  className={`ml-2 shrink-0 rounded-full px-1.5 py-0.5 text-[10px] ${
                    count > 0
                      ? 'bg-slate-100 text-slate-700 font-medium'
                      : 'text-slate-400'
                  }`}
                >
                  {count}
                </span>
              </label>
            );
          })}
        </div>
      </div>

      {/* Category */}
      <div>
        <h3 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-700">
          <Tag className="h-3.5 w-3.5 text-slate-500" />
          업무 분야
        </h3>
        <div className="space-y-1">
          {GUIDELINE_CATEGORIES.map((category) => {
            const checked = filters.categories.includes(category);
            const count = countByCategory(category);
            return (
              <label
                key={category}
                className={`flex cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-xs transition-colors ${
                  checked
                    ? 'bg-blue-50 text-blue-900 font-semibold'
                    : 'text-slate-700 hover:bg-slate-50'
                }`}
              >
                <span className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() =>
                      onChange({
                        ...filters,
                        categories: toggleItem(filters.categories, category),
                      })
                    }
                    className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  />
                  <span>{category}</span>
                </span>
                <span className="text-[11px] text-slate-500">{count}</span>
              </label>
            );
          })}
        </div>
      </div>

      {/* Years & Formats */}
      <div className="grid grid-cols-2 gap-3">
        <div>
          <h3 className="mb-2 flex items-center gap-1.5 text-xs font-bold text-slate-700">
            <Calendar className="h-3.5 w-3.5 text-slate-500" />
            시행 연도
          </h3>
          <div className="flex flex-wrap gap-1.5">
            {availableYears.map((year) => {
              const active = filters.years.includes(year);
              return (
                <button
                  key={year}
                  type="button"
                  onClick={() =>
                    onChange({
                      ...filters,
                      years: toggleItem(filters.years, year),
                    })
                  }
                  className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                    active
                      ? 'border-blue-600 bg-blue-600 text-white'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {year}
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <h3 className="mb-2 flex items-center gap-1.5 text-xs font-bold text-slate-700">
            <FileType className="h-3.5 w-3.5 text-slate-500" />
            문서 포맷
          </h3>
          <div className="flex flex-wrap gap-1">
            {FORMATS.map((fmt) => {
              const active = filters.formats.includes(fmt);
              return (
                <button
                  key={fmt}
                  type="button"
                  onClick={() =>
                    onChange({
                      ...filters,
                      formats: toggleItem(filters.formats, fmt),
                    })
                  }
                  className={`rounded-lg border px-2 py-1 text-[11px] font-semibold uppercase transition-colors ${
                    active
                      ? 'border-blue-600 bg-blue-600 text-white'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {fmt}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Source channels */}
      <div>
        <h3 className="mb-2 flex items-center gap-1.5 text-xs font-bold text-slate-700">
          <Globe className="h-3.5 w-3.5 text-slate-500" />
          수집 출처 구분
        </h3>
        <div className="space-y-1">
          {SOURCE_CHANNELS.map((channel) => {
            const checked = filters.sourceChannels.includes(channel);
            const info = SOURCE_CHANNEL_LABELS[channel];
            return (
              <label
                key={channel}
                className={`flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors ${
                  checked
                    ? 'bg-blue-50 text-blue-900 font-semibold'
                    : 'text-slate-700 hover:bg-slate-50'
                }`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() =>
                    onChange({
                      ...filters,
                      sourceChannels: toggleItem(filters.sourceChannels, channel),
                    })
                  }
                  className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                <span className="truncate">{info.badgeText}</span>
              </label>
            );
          })}
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop sidebar */}
      <aside className="hidden lg:block w-72 shrink-0">
        <div className="sticky top-28 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          {content}
        </div>
      </aside>

      {/* Mobile slide-over drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div
            className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs"
            onClick={onCloseMobile}
          />
          <div className="fixed inset-y-0 left-0 w-80 max-w-[88vw] overflow-y-auto bg-white p-5 shadow-2xl">
            {content}
            <div className="mt-5 pt-4 border-t border-slate-200">
              <button
                type="button"
                onClick={onCloseMobile}
                className="w-full rounded-xl bg-[#1B365D] py-2.5 text-sm font-semibold text-white"
              >
                필터 적용하기
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
