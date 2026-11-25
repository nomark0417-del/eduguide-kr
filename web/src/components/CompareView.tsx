import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  FileSpreadsheet,
  GitCompare,
  Plus,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { getAgencyById } from '../data/agencies';
import { COMPARISON_PRESETS } from '../data/mockGuidelines';
import type { GuidelineDocument } from '../types/guideline';
import {
  buildComparisonRows,
  formatComparisonCsv,
  triggerBrowserDownload,
} from '../utils/search';

interface CompareViewProps {
  allDocs: GuidelineDocument[];
  compareIds: string[];
  onSetCompareIds: (ids: string[]) => void;
  onRemoveCompareId: (id: string) => void;
  onOpenPreview: (docId: string) => void;
}

export const CompareView: React.FC<CompareViewProps> = ({
  allDocs,
  compareIds,
  onSetCompareIds,
  onRemoveCompareId,
  onOpenPreview,
}) => {
  const [highlightDiffs, setHighlightDiffs] = useState(true);
  const [onlyDifferences, setOnlyDifferences] = useState(false);
  const [selectedToAdd, setSelectedToAdd] = useState('');

  const selectedDocs = useMemo(
    () =>
      compareIds
        .map((id) => allDocs.find((d) => d.id === id))
        .filter((d): d is GuidelineDocument => Boolean(d)),
    [compareIds, allDocs]
  );

  const availableToAdd = useMemo(
    () =>
      allDocs.filter(
        (d) => d.status !== 'deprecated' && !compareIds.includes(d.id)
      ),
    [allDocs, compareIds]
  );

  const comparisonRows = useMemo(
    () => buildComparisonRows(selectedDocs),
    [selectedDocs]
  );

  const visibleRows = useMemo(
    () =>
      onlyDifferences
        ? comparisonRows.filter((row) => row.hasDifference)
        : comparisonRows,
    [comparisonRows, onlyDifferences]
  );

  const handleAddDoc = (docId: string) => {
    if (!docId || compareIds.includes(docId) || compareIds.length >= 4) return;
    onSetCompareIds([...compareIds, docId]);
    setSelectedToAdd('');
  };

  const handleExportCsv = () => {
    if (selectedDocs.length === 0) return;
    const csv = formatComparisonCsv(selectedDocs, comparisonRows);
    triggerBrowserDownload(
      csv,
      `시도별_지침비교_${selectedDocs.length}건.csv`,
      'text/csv;charset=utf-8;'
    );
  };

  return (
    <div className="space-y-5">
      {/* Presets & Controls */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-sm space-y-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <h2 className="flex items-center gap-2 text-base sm:text-lg font-bold text-slate-900">
              <GitCompare className="h-5 w-5 text-[#1B365D]" />
              <span>교육부·시도교육청 핵심 조항 나란히 비교</span>
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              최대 4개 기관의 지침을 선택해 이월금·교습시간·행정처분 기준 차이를 한눈에 비교합니다.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {selectedDocs.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-600" />
                  <span>비교표 CSV 내보내기</span>
                </button>
                <button
                  type="button"
                  onClick={() => onSetCompareIds([])}
                  className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>선택 초기화</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* One-click presets */}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {COMPARISON_PRESETS.map((preset) => {
            const isActive =
              preset.docIds.length === compareIds.length &&
              preset.docIds.every((id) => compareIds.includes(id));
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => onSetCompareIds(preset.docIds)}
                className={`rounded-xl border p-3.5 text-left transition-all ${
                  isActive
                    ? 'border-blue-600 bg-blue-50/70 ring-2 ring-blue-600/20'
                    : 'border-slate-200 bg-slate-50/70 hover:border-blue-300 hover:bg-blue-50/30'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[#1B365D]">
                    <Sparkles className="h-3.5 w-3.5 text-blue-600" />
                    {preset.title}
                  </span>
                  <span className="rounded-full bg-white px-2 py-0.5 text-[10px] font-semibold text-slate-600 border border-slate-200">
                    {preset.docIds.length}개 기관
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-600">{preset.description}</p>
              </button>
            );
          })}
        </div>

        {/* Add slot + Diff toggles */}
        <div className="flex flex-col gap-3 border-t border-slate-100 pt-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2">
            <select
              value={selectedToAdd}
              onChange={(e) => handleAddDoc(e.target.value)}
              disabled={compareIds.length >= 4}
              aria-label="비교 문서 추가 선택"
              className="max-w-xs sm:max-w-md rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-700 disabled:bg-slate-100 disabled:text-slate-400"
            >
              <option value="">
                {compareIds.length >= 4
                  ? '최대 4건까지 비교할 수 있습니다'
                  : '+ 비교할 지침 직접 추가하기...'}
              </option>
              {availableToAdd.map((doc) => {
                const agency = getAgencyById(doc.agencyId);
                return (
                  <option key={doc.id} value={doc.id}>
                    [{agency.shortName} · {doc.year}] {doc.title}
                  </option>
                );
              })}
            </select>
            {selectedToAdd && (
              <button
                type="button"
                onClick={() => handleAddDoc(selectedToAdd)}
                className="inline-flex items-center gap-1 rounded-xl bg-[#1B365D] px-3 py-2 text-xs font-semibold text-white"
              >
                <Plus className="h-3.5 w-3.5" />
                추가
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-4 text-xs">
            <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-slate-700">
              <input
                type="checkbox"
                checked={highlightDiffs}
                onChange={(e) => setHighlightDiffs(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-blue-600"
              />
              <span>시도별 차이점 강조</span>
            </label>

            <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-slate-700">
              <input
                type="checkbox"
                checked={onlyDifferences}
                onChange={(e) => setOnlyDifferences(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-blue-600"
              />
              <span>차이 있는 항목만 보기</span>
            </label>
          </div>
        </div>
      </div>

      {/* Empty state or Matrix */}
      {selectedDocs.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center">
          <GitCompare className="mx-auto h-10 w-10 text-slate-300" />
          <h3 className="mt-3 text-sm font-bold text-slate-800">
            비교할 지침이 선택되지 않았습니다
          </h3>
          <p className="mt-1 text-xs text-slate-500">
            위 프리셋 버튼을 누르거나 통합 검색 결과에서 [비교함 담기]를 눌러 최대 4개 기관을 비교해 보세요.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-sm">
          <table className="w-full min-w-[680px] border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50">
                <th className="w-48 px-4 py-3.5 text-left font-bold text-slate-700 align-top">
                  비교 항목
                </th>
                {selectedDocs.map((doc) => {
                  const agency = getAgencyById(doc.agencyId);
                  return (
                    <th
                      key={doc.id}
                      className="min-w-[200px] border-l border-slate-200 px-4 py-3.5 text-left align-top"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="inline-flex items-center rounded-md bg-[#1B365D] px-2 py-0.5 text-[11px] font-bold text-white">
                          {agency.shortName} · {doc.year}
                        </span>
                        <button
                          type="button"
                          onClick={() => onRemoveCompareId(doc.id)}
                          aria-label={`${agency.shortName} 비교에서 제거`}
                          className="rounded p-1 text-slate-400 hover:bg-slate-200 hover:text-slate-700"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <div className="mt-2 text-xs font-bold text-slate-900 leading-snug">
                        {doc.title}
                      </div>
                      <div className="mt-2 flex items-center gap-2">
                        <span className="rounded bg-white border border-slate-200 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-slate-600">
                          .{doc.fileFormat}
                        </span>
                        <button
                          type="button"
                          onClick={() => onOpenPreview(doc.id)}
                          className="inline-flex items-center gap-1 text-[11px] font-semibold text-blue-600 hover:underline"
                        >
                          <Eye className="h-3 w-3" />
                          원문 보기
                        </button>
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {/* Basic info row */}
              <tr className="bg-slate-50/40">
                <th className="px-4 py-3 text-left font-semibold text-slate-700">
                  시행일 · 시효상태
                </th>
                {selectedDocs.map((doc) => (
                  <td
                    key={doc.id}
                    className="border-l border-slate-200 px-4 py-3 text-slate-700"
                  >
                    <span className="font-semibold">
                      {doc.status === 'active'
                        ? '현행'
                        : doc.status === 'upcoming'
                          ? '개정예정'
                          : '폐지/구버전'}
                    </span>{' '}
                    ({doc.effectiveDate})
                  </td>
                ))}
              </tr>

              {/* Metric rows */}
              {visibleRows.map((row) => {
                const emphasize = highlightDiffs && row.hasDifference;
                return (
                  <tr
                    key={row.metric}
                    className={
                      emphasize
                        ? 'bg-amber-50/65 hover:bg-amber-50'
                        : 'bg-white hover:bg-slate-50/60'
                    }
                  >
                    <th className="px-4 py-3.5 text-left align-top">
                      <div className="font-bold text-slate-900">{row.metric}</div>
                      <div className="mt-1">
                        {row.hasDifference ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                            <AlertCircle className="h-3 w-3" />
                            시도별 차이
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                            <CheckCircle2 className="h-3 w-3 text-emerald-600" />
                            유사/단일
                          </span>
                        )}
                      </div>
                    </th>
                    {row.values.map((cell) => (
                      <td
                        key={cell.docId}
                        className={`border-l border-slate-200 px-4 py-3.5 leading-relaxed align-top ${
                          emphasize ? 'text-slate-900 font-medium' : 'text-slate-700'
                        }`}
                      >
                        {cell.value}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
