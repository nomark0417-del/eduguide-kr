import React from 'react';
import { ArrowRight, GitCompare, Trash2, X } from 'lucide-react';
import { getAgencyById } from '../data/agencies';
import type { GuidelineDocument } from '../types/guideline';

interface CompareTrayProps {
  docs: GuidelineDocument[];
  onRemove: (docId: string) => void;
  onClear: () => void;
  onOpenCompare: () => void;
}

export const CompareTray: React.FC<CompareTrayProps> = ({
  docs,
  onRemove,
  onClear,
  onOpenCompare,
}) => {
  if (docs.length === 0) return null;

  return (
    <div className="fixed bottom-4 left-1/2 z-40 w-[94vw] max-w-4xl -translate-x-1/2 rounded-2xl border border-slate-700 bg-[#1B365D] px-4 py-3 text-white shadow-2xl">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-bold text-sky-200 shrink-0">
            <GitCompare className="h-4 w-4" />
            비교함 ({docs.length}/4)
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {docs.map((doc) => {
              const agency = getAgencyById(doc.agencyId);
              return (
                <span
                  key={doc.id}
                  className="inline-flex items-center gap-1 rounded-lg bg-white/15 px-2.5 py-1 text-xs font-medium text-white"
                >
                  <span>
                    {agency.shortName} ({doc.year})
                  </span>
                  <button
                    type="button"
                    onClick={() => onRemove(doc.id)}
                    className="rounded p-0.5 text-slate-200 hover:bg-white/20 hover:text-white"
                    aria-label={`${agency.shortName} 비교함에서 제거`}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 shrink-0">
          <button
            type="button"
            onClick={onClear}
            className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs text-slate-300 hover:bg-white/10 hover:text-white"
          >
            <Trash2 className="h-3.5 w-3.5" />
            비우기
          </button>
          <button
            type="button"
            onClick={onOpenCompare}
            className="inline-flex items-center gap-1.5 rounded-xl bg-blue-500 px-3.5 py-1.5 text-xs font-bold text-white shadow hover:bg-blue-400 transition-colors"
          >
            <span>시도별 비교 보기</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
