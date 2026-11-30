import React from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bookmark,
  BookmarkCheck,
  Download,
  ExternalLink,
  Eye,
  FileText,
  GitCompare,
  Lock,
  Scale,
} from 'lucide-react';
import { getAgencyById, SOURCE_CHANNEL_LABELS } from '../data/agencies';
import type { GuidelineDocument, LawBundle } from '../types/guideline';
import { getLawRowsForDocument } from '../utils/law';
import { findBestSnippet } from '../utils/search';
import { HighlightText } from './HighlightText';
import type { PreviewModalTab } from './PreviewModal';

interface DocumentCardProps {
  doc: GuidelineDocument;
  lawBundles: LawBundle[];
  query: string;
  isCompared: boolean;
  isBookmarked: boolean;
  onOpenPreview: (
    docId: string,
    sectionId?: string,
    initialTab?: PreviewModalTab
  ) => void;
  onToggleCompare: (docId: string) => void;
  onToggleBookmark: (docId: string) => void;
  onDownloadSigned: (doc: GuidelineDocument) => void;
}

export const DocumentCard: React.FC<DocumentCardProps> = ({
  doc,
  lawBundles,
  query,
  isCompared,
  isBookmarked,
  onOpenPreview,
  onToggleCompare,
  onToggleBookmark,
  onDownloadSigned,
}) => {
  const agency = getAgencyById(doc.agencyId);
  const snippet = findBestSnippet(doc, query);
  const sourceInfo = SOURCE_CHANNEL_LABELS[doc.sourceChannel];
  const relatedLaws = getLawRowsForDocument(doc.id, lawBundles);
  const primaryLaw = relatedLaws[0];

  const statusBadge = {
    active: {
      text: '현행',
      className: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    },
    upcoming: {
      text: '개정예정',
      className: 'bg-sky-50 text-sky-700 border-sky-200',
    },
    deprecated: {
      text: '폐지/구버전',
      className: 'bg-rose-50 text-rose-700 border-rose-200',
    },
  }[doc.status];

  const formatBadgeColor: Record<GuidelineDocument['fileFormat'], string> = {
    hwpx: 'bg-indigo-50 text-indigo-700 border-indigo-200',
    hwp: 'bg-violet-50 text-violet-700 border-violet-200',
    pdf: 'bg-slate-100 text-slate-700 border-slate-300',
  };

  return (
    <article
      className={`scroll-mt-32 rounded-2xl border bg-white p-4 sm:p-5 shadow-sm transition-shadow hover:shadow-md ${
        doc.status === 'deprecated'
          ? 'border-rose-200 bg-rose-50/20'
          : 'border-slate-200'
      }`}
    >
      {/* Deprecated warning */}
      {doc.status === 'deprecated' && (
        <div className="mb-3 flex flex-col gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-900 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 text-rose-600 shrink-0" />
            <div>
              <strong className="font-bold">폐지된 구버전 지침:</strong>{' '}
              <span>{doc.deprecatedReason ?? '신규 지침 시행으로 효력이 종료되었습니다.'}</span>
            </div>
          </div>
          {doc.supersededById && (
            <button
              type="button"
              onClick={() => onOpenPreview(doc.supersededById!)}
              className="scroll-mt-36 inline-flex items-center gap-1 self-start sm:self-auto rounded-lg bg-rose-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-rose-700 shrink-0"
            >
              <span>최신 현행 지침 보기</span>
              <ArrowRight className="h-3 w-3" />
            </button>
          )}
        </div>
      )}

      {/* Meta badges */}
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <span
          className={`inline-flex items-center rounded-md border px-2 py-0.5 font-bold ${statusBadge.className}`}
        >
          {statusBadge.text}
        </span>
        <span className="inline-flex items-center rounded-md bg-[#1B365D] px-2 py-0.5 font-semibold text-white">
          {agency.shortName}
        </span>
        <span className="inline-flex items-center rounded-md bg-slate-100 px-2 py-0.5 font-semibold text-slate-700">
          {doc.year}년 (시행 {doc.effectiveDate})
        </span>
        <span className="inline-flex items-center rounded-md bg-slate-100 px-2 py-0.5 font-medium text-slate-600">
          {doc.category}
        </span>
        <span
          className={`inline-flex items-center rounded-md border px-2 py-0.5 font-bold uppercase ${formatBadgeColor[doc.fileFormat]}`}
        >
          .{doc.fileFormat}
        </span>
        <span
          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium ${
            doc.sourceChannel === 'open_go_kr_partial'
              ? 'border-amber-200 bg-amber-50 text-amber-800'
              : 'border-slate-200 bg-slate-50 text-slate-600'
          }`}
        >
          {doc.sourceChannel === 'open_go_kr_partial' && (
            <Lock className="h-3 w-3 text-amber-600" />
          )}
          {sourceInfo.badgeText}
        </span>
      </div>

      {/* Title & Summary */}
      <div className="mt-2.5">
        <button
          type="button"
          onClick={() => onOpenPreview(doc.id, snippet?.sectionId)}
          className="text-left group"
        >
          <h3 className="text-base sm:text-lg font-bold text-slate-900 group-hover:text-blue-700 transition-colors">
            <HighlightText text={doc.title} query={query} />
          </h3>
        </button>
        <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">
          {doc.fileName}
        </div>
        <p className="mt-1.5 text-xs sm:text-sm leading-relaxed text-slate-600">
          <HighlightText text={doc.summary} query={query} />
        </p>
      </div>

      {/* Snippet preview box */}
      {snippet && (
        <button
          type="button"
          onClick={() => onOpenPreview(doc.id, snippet.sectionId)}
          className="mt-3 block w-full rounded-xl border border-slate-200 bg-slate-50/80 p-3 text-left hover:border-blue-300 hover:bg-blue-50/40 transition-colors"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-semibold text-slate-600">
            <span className="inline-flex items-center gap-1.5 text-blue-800">
              <FileText className="h-3.5 w-3.5" />
              {snippet.clauseNumber} · {snippet.sectionTitle}
            </span>
            <span className="rounded bg-white px-1.5 py-0.5 text-slate-500 border border-slate-200">
              p.{snippet.page} / 총 {doc.pageCount}p
            </span>
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-slate-700">
            <HighlightText text={snippet.text} query={query} />
          </p>
        </button>
      )}

      {/* Action footer */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onOpenPreview(doc.id, snippet?.sectionId)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#1B365D] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#24477a] transition-colors"
          >
            <Eye className="h-3.5 w-3.5" />
            <span>원문 미리보기</span>
          </button>

          {primaryLaw && (
            <button
              type="button"
              onClick={() => onOpenPreview(doc.id, undefined, 'law')}
              className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-semibold text-indigo-800 hover:bg-indigo-100 transition-colors"
            >
              <Scale className="h-3.5 w-3.5" />
              <span>
                근거 법령: {primaryLaw.row.statute.lawName.split(' (')[0]}{' '}
                {primaryLaw.row.statute.articleNumber}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={() => onToggleCompare(doc.id)}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
              isCompared
                ? 'border-blue-600 bg-blue-50 text-blue-700'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            <GitCompare className="h-3.5 w-3.5" />
            <span>{isCompared ? '비교함 담김' : '비교함 담기'}</span>
          </button>

          <button
            type="button"
            onClick={() => onToggleBookmark(doc.id)}
            aria-label={isBookmarked ? '파일함 북마크 해제' : '파일함 북마크'}
            className={`inline-flex items-center gap-1 rounded-xl border px-2.5 py-2 text-xs font-medium transition-colors ${
              isBookmarked
                ? 'border-amber-300 bg-amber-50 text-amber-800'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
            }`}
          >
            {isBookmarked ? (
              <BookmarkCheck className="h-3.5 w-3.5 text-amber-600" />
            ) : (
              <Bookmark className="h-3.5 w-3.5" />
            )}
            <span className="hidden sm:inline">
              {isBookmarked ? '저장됨' : '저장'}
            </span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onDownloadSigned(doc)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 transition-colors"
          >
            <Download className="h-3.5 w-3.5 text-slate-500" />
            <span>원본 다운로드</span>
          </button>

          <a
            href={doc.sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 transition-colors"
          >
            <span>원문 링크</span>
            <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      </div>
    </article>
  );
};
