import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bookmark,
  BookmarkCheck,
  CheckCircle2,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  GitCompare,
  Lock,
  Printer,
  Scale,
  Search,
  Server,
  ShieldCheck,
  X,
} from 'lucide-react';
import { getAgencyById, SOURCE_CHANNEL_LABELS } from '../data/agencies';
import type { GuidelineDocument, LawBundle, SignedUrlResponse } from '../types/guideline';
import { getLawRowsForDocument } from '../utils/law';
import { HighlightText } from './HighlightText';

export type PreviewModalTab = 'text' | 'pdf' | 'meta' | 'law';

interface PreviewModalProps {
  doc: GuidelineDocument | null;
  lawBundles: LawBundle[];
  pdfPreviewUrl?: string | null;
  initialSectionId?: string;
  initialTab?: PreviewModalTab;
  globalQuery: string;
  isCompared: boolean;
  isBookmarked: boolean;
  signedDownloadNotice: SignedUrlResponse | null;
  onClose: () => void;
  onSwitchDoc: (docId: string, sectionId?: string) => void;
  onJumpToLaw: (bundleId: string, rowId: string) => void;
  onToggleCompare: (docId: string) => void;
  onToggleBookmark: (docId: string) => void;
  onDownloadSigned: (doc: GuidelineDocument) => void;
}

export const PreviewModal: React.FC<PreviewModalProps> = ({
  doc,
  lawBundles,
  pdfPreviewUrl,
  initialSectionId,
  initialTab,
  globalQuery,
  isCompared,
  isBookmarked,
  signedDownloadNotice,
  onClose,
  onSwitchDoc,
  onJumpToLaw,
  onToggleCompare,
  onToggleBookmark,
  onDownloadSigned,
}) => {
  const [activeTab, setActiveTab] = useState<PreviewModalTab>(initialTab ?? 'text');
  const [localQuery, setLocalQuery] = useState(globalQuery);
  const [activeSectionId, setActiveSectionId] = useState<string | undefined>(
    initialSectionId
  );
  const [pdfPageIndex, setPdfPageIndex] = useState(0);
  const [pdfAvailability, setPdfAvailability] = useState<
    'checking' | 'available' | 'unavailable'
  >('unavailable');
  const [pdfViewMode, setPdfViewMode] = useState<'binary' | 'structured'>(
    'structured'
  );
  const sectionRefs = useRef<Record<string, HTMLElement | null>>({});
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const relatedLaws = useMemo(
    () => (doc ? getLawRowsForDocument(doc.id, lawBundles) : []),
    [doc?.id, lawBundles]
  );

  useEffect(() => {
    setLocalQuery(globalQuery);
  }, [globalQuery, doc?.id]);

  useEffect(() => {
    if (!doc) return;
    setActiveTab(initialTab ?? 'text');
    setPdfPageIndex(0);
    const targetId = initialSectionId ?? doc.sections[0]?.id;
    setActiveSectionId(targetId);

    if (targetId && (initialTab ?? 'text') === 'text') {
      const timer = setTimeout(() => {
        sectionRefs.current[targetId]?.scrollIntoView({
          behavior: 'smooth',
          block: 'start',
        });
      }, 60);
      return () => clearTimeout(timer);
    }
  }, [doc?.id, initialSectionId, initialTab]);

  const isOpen = Boolean(doc);

  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!doc || activeTab !== 'pdf' || !pdfPreviewUrl) {
      setPdfAvailability('unavailable');
      setPdfViewMode('structured');
      return;
    }

    const controller = new AbortController();
    setPdfAvailability('checking');
    fetch(pdfPreviewUrl, { method: 'HEAD', signal: controller.signal })
      .then((resp) => {
        if (controller.signal.aborted) return;
        if (resp.ok) {
          setPdfAvailability('available');
          setPdfViewMode('binary');
        } else {
          setPdfAvailability('unavailable');
          setPdfViewMode('structured');
        }
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setPdfAvailability('unavailable');
        setPdfViewMode('structured');
      });

    return () => controller.abort();
  }, [doc?.id, activeTab, pdfPreviewUrl]);

  if (!doc) return null;

  const agency = getAgencyById(doc.agencyId);
  const sourceInfo = SOURCE_CHANNEL_LABELS[doc.sourceChannel];

  const scrollToSection = (sectionId: string) => {
    setActiveSectionId(sectionId);
    sectionRefs.current[sectionId]?.scrollIntoView({
      behavior: 'smooth',
      block: 'start',
    });
  };

  const currentPdfSection = doc.sections[pdfPageIndex] ?? doc.sections[0];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-2 sm:p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="preview-modal-title"
      onClick={onClose}
    >
      <div
        className="flex h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="border-b border-slate-200 bg-slate-50/90 px-4 py-3.5 sm:px-6">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span
                  className={`rounded-md border px-2 py-0.5 font-bold ${
                    doc.status === 'active'
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                      : doc.status === 'upcoming'
                        ? 'border-sky-200 bg-sky-50 text-sky-700'
                        : 'border-rose-200 bg-rose-50 text-rose-700'
                  }`}
                >
                  {doc.status === 'active'
                    ? '현행 지침'
                    : doc.status === 'upcoming'
                      ? '개정예정'
                      : '폐지/구버전'}
                </span>
                <span className="rounded-md bg-[#1B365D] px-2 py-0.5 font-semibold text-white">
                  {agency.name}
                </span>
                <span className="rounded-md bg-white border border-slate-200 px-2 py-0.5 font-medium text-slate-700">
                  {doc.year}학년도 · 시행 {doc.effectiveDate}
                </span>
                <span className="rounded-md bg-indigo-50 border border-indigo-200 px-2 py-0.5 font-bold uppercase text-indigo-700">
                  원본 .{doc.fileFormat} ({doc.pageCount}p)
                </span>
              </div>
              <h2
                id="preview-modal-title"
                className="mt-1.5 text-base sm:text-lg font-bold text-slate-900 truncate sm:whitespace-normal"
              >
                {doc.title}
              </h2>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="미리보기 모달 닫기"
              className="rounded-xl p-2 text-slate-500 hover:bg-slate-200 hover:text-slate-900 shrink-0"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          {/* Notices for deprecated or partial disclosure */}
          {doc.status === 'deprecated' && (
            <div className="mt-2.5 flex flex-col gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-rose-600 shrink-0" />
                <span>
                  <strong>폐지된 구버전:</strong> {doc.deprecatedReason}
                </span>
              </div>
              {doc.supersededById && (
                <button
                  type="button"
                  onClick={() => onSwitchDoc(doc.supersededById!)}
                  className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-700 shrink-0"
                >
                  <span>최신 현행 지침으로 전환</span>
                  <ArrowRight className="h-3 w-3" />
                </button>
              )}
            </div>
          )}

          {doc.sourceChannel === 'open_go_kr_partial' && (
            <div className="mt-2.5 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <Lock className="h-4 w-4 text-amber-600 shrink-0" />
              <span>
                <strong>정보공개포털 부분공개 문서:</strong> 공개 요약·주요 조항은 웹 뷰어에서 즉시 확인 가능하며, 비공개 마스킹 원문 상세는{' '}
                <strong className="underline">open.go.kr 공동·간편인증 로그인</strong> 후 열람해야 합니다.
              </span>
            </div>
          )}

          {/* Signed URL feedback banner */}
          {signedDownloadNotice && signedDownloadNotice.docId === doc.id && (
            <div className="mt-2.5 flex flex-col gap-1 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
              <div className="flex items-center gap-1.5 font-semibold">
                <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                <span>
                  {signedDownloadNotice.downloadMode === 'mock'
                    ? `서명 URL(시뮬레이션) 발급 완료 · 유효기간 ${signedDownloadNotice.expiresAt}까지 (추출 본문 텍스트 파일 내려받기 시작됨)`
                    : `임시 보안 다운로드 링크 발급 완료 · 유효기간 ${signedDownloadNotice.expiresAt}까지`}
                </span>
              </div>
              <code className="block truncate rounded bg-white/80 px-2 py-1 text-[11px] font-mono text-emerald-800 border border-emerald-200">
                {signedDownloadNotice.signedUrl}
              </code>
            </div>
          )}

          {/* Modal Tabs */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1 rounded-xl bg-slate-200/70 p-1">
              <button
                type="button"
                onClick={() => setActiveTab('text')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 sm:px-3 py-1.5 text-xs font-semibold transition-colors ${
                  activeTab === 'text'
                    ? 'bg-white text-[#1B365D] shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <FileText className="h-3.5 w-3.5" />
                <span>1. 원문 웹 뷰어 (텍스트·표)</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('pdf')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 sm:px-3 py-1.5 text-xs font-semibold transition-colors ${
                  activeTab === 'pdf'
                    ? 'bg-white text-[#1B365D] shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <FileCode2 className="h-3.5 w-3.5" />
                <span>2. PDF 변환본 미리보기</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('meta')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 sm:px-3 py-1.5 text-xs font-semibold transition-colors ${
                  activeTab === 'meta'
                    ? 'bg-white text-[#1B365D] shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Server className="h-3.5 w-3.5" />
                <span>3. 수집·저장소 메타데이터</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('law')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 sm:px-3 py-1.5 text-xs font-semibold transition-colors ${
                  activeTab === 'law'
                    ? 'bg-white text-[#1B365D] shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Scale className="h-3.5 w-3.5" />
                <span>4. 근거 법령·3단 비교 ({relatedLaws.length})</span>
              </button>
            </div>

            {activeTab === 'text' && (
              <div className="relative w-full sm:w-64">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={localQuery}
                  onChange={(e) => setLocalQuery(e.target.value)}
                  placeholder="문서 내 키워드 하이라이트..."
                  aria-label="문서 내 키워드 검색"
                  className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pl-8 pr-7 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                />
                {localQuery && (
                  <button
                    type="button"
                    onClick={() => setLocalQuery('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                    aria-label="문서 내 검색어 지우기"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Modal Body */}
        <div className="flex-1 overflow-hidden">
          {activeTab === 'text' && (
            <div className="flex h-full flex-col md:flex-row">
              {/* Left Outline TOC */}
              <aside className="custom-scrollbar w-full md:w-64 shrink-0 border-b md:border-b-0 md:border-r border-slate-200 bg-slate-50/60 p-3 overflow-y-auto max-h-40 md:max-h-full">
                <div className="mb-2 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  추출 조항 목차 ({doc.sections.length})
                </div>
                <nav className="space-y-1">
                  {doc.sections.map((section) => {
                    const isSelected = activeSectionId === section.id;
                    return (
                      <button
                        key={section.id}
                        type="button"
                        onClick={() => scrollToSection(section.id)}
                        className={`w-full rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                          isSelected
                            ? 'bg-blue-50 text-blue-900 font-semibold border border-blue-200'
                            : 'text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1 text-[10px] text-slate-500">
                          <span>{section.clauseNumber}</span>
                          <span>p.{section.page}</span>
                        </div>
                        <div className="mt-0.5 line-clamp-2">{section.title}</div>
                      </button>
                    );
                  })}
                </nav>
              </aside>

              {/* Right Extracted Body + Tables */}
              <div className="custom-scrollbar flex-1 overflow-y-auto p-4 sm:p-6 space-y-6">
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-xs text-slate-700">
                  <strong className="font-bold text-slate-900">핵심 요약:</strong>{' '}
                  <HighlightText text={doc.summary} query={localQuery} />
                </div>

                {doc.sections.map((section) => (
                  <section
                    key={section.id}
                    ref={(el) => {
                      sectionRefs.current[section.id] = el;
                    }}
                    className={`rounded-xl border p-4 sm:p-5 transition-colors ${
                      activeSectionId === section.id
                        ? 'border-blue-300 bg-blue-50/20'
                        : 'border-slate-200 bg-white'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2.5">
                      <div>
                        <span className="text-xs font-bold text-blue-700">
                          {section.clauseNumber}
                        </span>
                        <h3 className="text-sm sm:text-base font-bold text-slate-900">
                          <HighlightText text={section.title} query={localQuery} />
                        </h3>
                      </div>
                      <span className="rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600">
                        원본 p.{section.page}
                      </span>
                    </div>

                    <p className="mt-3 text-sm leading-7 text-slate-800 whitespace-pre-line">
                      <HighlightText text={section.content} query={localQuery} />
                    </p>

                    {section.table && (
                      <div className="mt-4 overflow-x-auto rounded-xl border border-slate-200">
                        <div className="bg-slate-100 px-3 py-2 text-xs font-bold text-slate-800">
                          [추출 표] {section.table.caption}
                        </div>
                        <table className="w-full min-w-[480px] border-collapse text-xs">
                          <thead>
                            <tr className="bg-slate-50 text-left text-slate-700">
                              {section.table.headers.map((header, i) => (
                                <th
                                  key={i}
                                  className="border-t border-b border-slate-200 px-3 py-2 font-semibold"
                                >
                                  <HighlightText text={header} query={localQuery} />
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {section.table.rows.map((row, rowIdx) => (
                              <tr key={rowIdx} className="hover:bg-slate-50/70">
                                {row.map((cell, cellIdx) => (
                                  <td
                                    key={cellIdx}
                                    className="px-3 py-2 text-slate-700 align-top"
                                  >
                                    <HighlightText text={cell} query={localQuery} />
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>
                ))}
              </div>
            </div>
          )}

          {activeTab === 'pdf' && (
            <div className="custom-scrollbar h-full overflow-y-auto bg-slate-200/75 p-4 sm:p-6">
              <div className={pdfViewMode === 'binary' ? 'mx-auto max-w-5xl' : 'mx-auto max-w-3xl'}>
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-xs">
                  <div className="text-slate-700">
                    <strong className="text-slate-900">PDF 변환본 뷰어:</strong>{' '}
                    브라우저·모바일 호환을 위해 수집 단계에서 생성한 PDF 사본 ({doc.extractionEngine})
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {pdfAvailability === 'available' && pdfPreviewUrl && (
                      <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5">
                        <button
                          type="button"
                          onClick={() => setPdfViewMode('binary')}
                          className={`rounded-md px-2 py-1 text-xs font-semibold ${
                            pdfViewMode === 'binary'
                              ? 'bg-[#1B365D] text-white'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          실제 PDF 뷰어
                        </button>
                        <button
                          type="button"
                          onClick={() => setPdfViewMode('structured')}
                          className={`rounded-md px-2 py-1 text-xs font-semibold ${
                            pdfViewMode === 'structured'
                              ? 'bg-[#1B365D] text-white'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          구조화 A4 텍스트
                        </button>
                      </div>
                    )}

                    {pdfAvailability === 'available' && pdfViewMode === 'binary' && pdfPreviewUrl ? (
                      <a
                        href={pdfPreviewUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1 font-semibold text-blue-700 hover:bg-blue-100"
                      >
                        <span>PDF 새 창</span>
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    ) : (
                      <>
                        <div className="flex items-center gap-1">
                          {doc.sections.map((s, idx) => (
                            <button
                              key={s.id}
                              type="button"
                              onClick={() => setPdfPageIndex(idx)}
                              className={`rounded-md px-2 py-1 text-xs font-semibold ${
                                pdfPageIndex === idx
                                  ? 'bg-[#1B365D] text-white'
                                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                              }`}
                            >
                              p.{s.page}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => window.print()}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          <Printer className="h-3.5 w-3.5" />
                          <span>인쇄</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {pdfAvailability === 'checking' && (
                  <div className="mb-4 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-xs text-blue-900">
                    저장된 PDF 바이너리 여부를 확인하고 있습니다...
                  </div>
                )}

                {pdfAvailability === 'available' && pdfViewMode === 'binary' && pdfPreviewUrl ? (
                  <iframe
                    title={`${doc.title} PDF 변환본 미리보기`}
                    src={pdfPreviewUrl}
                    className="h-[720px] w-full rounded-xl border border-slate-300 bg-white shadow-sm"
                  />
                ) : (
                  <>
                    {pdfAvailability === 'unavailable' && (
                      <div className="mb-3 rounded-xl border border-slate-300 bg-white/90 px-4 py-2 text-[11px] text-slate-600">
                        {pdfPreviewUrl
                          ? '변환된 PDF 바이너리가 아직 저장소에 업로드되지 않아 추출된 구조화 A4 미리보기를 표시합니다.'
                          : '로컬 목업 모드에서는 추출된 구조화 A4 미리보기를 제공합니다.'}
                      </div>
                    )}

                    {/* Simulated A4 Paper */}
                    {currentPdfSection && (
                  <div className="print-area a4-paper-sheet mx-auto min-h-[640px] rounded-sm border border-slate-300 bg-white p-8 sm:p-12 text-slate-900">
                    <div className="flex items-center justify-between border-b-2 border-slate-800 pb-3 text-xs text-slate-500">
                      <span>{agency.name}</span>
                      <span>
                        {doc.year}학년도 공개 지침 변환본 · {currentPdfSection.page} /{' '}
                        {doc.pageCount}쪽
                      </span>
                    </div>

                    <div className="mt-6">
                      <div className="text-xs font-semibold text-slate-500">
                        {doc.title}
                      </div>
                      <h3 className="mt-2 text-lg font-bold text-slate-900">
                        {currentPdfSection.clauseNumber} {currentPdfSection.title}
                      </h3>
                      <p className="mt-4 text-sm leading-8 text-slate-800">
                        {currentPdfSection.content}
                      </p>

                      {currentPdfSection.table && (
                        <div className="mt-6">
                          <div className="mb-2 text-xs font-bold text-slate-800">
                            &lt;표&gt; {currentPdfSection.table.caption}
                          </div>
                          <table className="w-full border-collapse border border-slate-400 text-xs">
                            <thead>
                              <tr className="bg-slate-100">
                                {currentPdfSection.table.headers.map((h, i) => (
                                  <th
                                    key={i}
                                    className="border border-slate-400 px-2.5 py-2 text-left font-bold"
                                  >
                                    {h}
                                  </th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {currentPdfSection.table.rows.map((r, rIdx) => (
                                <tr key={rIdx}>
                                  {r.map((cell, cIdx) => (
                                    <td
                                      key={cIdx}
                                      className="border border-slate-400 px-2.5 py-2"
                                    >
                                      {cell}
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>

                    <div className="mt-14 border-t border-slate-200 pt-3 flex items-center justify-between text-[11px] text-slate-400">
                      <span>원본 파일: {doc.fileName}</span>
                      <span>- {currentPdfSection.page} -</span>
                    </div>
                  </div>
                )}
                  </>
                )}
              </div>
            </div>
          )}

          {activeTab === 'meta' && (
            <div className="custom-scrollbar h-full overflow-y-auto p-4 sm:p-6">
              <div className="mx-auto max-w-3xl space-y-4">
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 text-xs text-emerald-900 flex items-start gap-2.5">
                  <ShieldCheck className="h-5 w-5 text-emerald-600 shrink-0" />
                  <div>
                    <div className="font-bold text-sm">공개 자료 수집 보안 검증 완료</div>
                    <p className="mt-1 leading-relaxed">
                      본 문서는 {sourceInfo.label}({doc.sourceBoardName})에서 수집된 공개 문서입니다.
                      내부망(K-에듀파인·업무포털) 비공개 문서는 수집 파이프라인에서 원천 배제됩니다.
                    </p>
                  </div>
                </div>

                <div className="overflow-hidden rounded-xl border border-slate-200">
                  <table className="w-full text-xs sm:text-sm">
                    <tbody className="divide-y divide-slate-200">
                      {[
                        ['원본 파일명', doc.fileName],
                        ['파일 포맷 / 크기', `${doc.fileFormat.toUpperCase()} · ${doc.fileSizeKB.toLocaleString()} KB (${doc.pageCount}쪽)`],
                        [doc.gcsPath.startsWith('r2://') ? 'R2 저장 경로' : 'D1 저장 경로', doc.gcsPath],
                        ['SHA-256 해시 (앞 8자리)', doc.sha256Short],
                        ['텍스트 추출 / PDF 변환', `${doc.textExtracted ? '본문 추출 완료' : '미추출'} · ${doc.pdfConverted ? 'PDF 변환본 생성 완료' : '미변환'}`],
                        ['변환 파이프라인 엔진', doc.extractionEngine],
                        ['최근 수집 일시', doc.collectedAt],
                        ['출처 구분 / 게시판', `${sourceInfo.label} (${doc.sourceBoardName})`],
                        ['원본 게시물 URL', doc.sourceUrl],
                      ].map(([label, val]) => (
                        <tr key={label} className="bg-white">
                          <th className="w-44 bg-slate-50 px-4 py-2.5 text-left font-semibold text-slate-700">
                            {label}
                          </th>
                          <td className="px-4 py-2.5 font-mono text-xs text-slate-800 break-all">
                            {val}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'law' && (
            <div className="custom-scrollbar h-full overflow-y-auto p-4 sm:p-6">
              <div className="mx-auto max-w-5xl space-y-5">
                <div className="rounded-xl border border-indigo-200 bg-indigo-50/70 p-4 text-xs text-indigo-950 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-start gap-2.5">
                    <Scale className="h-5 w-5 text-indigo-700 shrink-0 mt-0.5" />
                    <div>
                      <div className="font-bold text-sm">
                        국가법령정보센터(law.go.kr) 상위 근거 법령 · 3단 비교 연동
                      </div>
                      <p className="mt-1 leading-relaxed text-indigo-900">
                        본 지침과 직접 연결된 법률 · 시행령 · 시행규칙(행정규칙) 및 시도 자치법규를 한눈에 대조할 수 있습니다.
                      </p>
                    </div>
                  </div>
                </div>

                {relatedLaws.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-xs text-slate-500">
                    연결된 법령 정보가 없습니다.
                  </div>
                ) : (
                  relatedLaws.map(({ bundle, row }) => {
                    const agencyOrdinances = (row.relatedOrdinances ?? []).filter(
                      (o) => doc.agencyId === 'moe' || o.agencyId === doc.agencyId
                    );
                    const thirdTier = row.rule ?? row.delegatedAdminRule;

                    return (
                      <section
                        key={row.id}
                        className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-4"
                      >
                        <div className="flex flex-col gap-2 border-b border-slate-100 pb-3 sm:flex-row sm:items-center sm:justify-between">
                          <div>
                            <span className="text-[11px] font-bold text-indigo-700">
                              {bundle.title}
                            </span>
                            <h3 className="text-sm sm:text-base font-bold text-slate-900 mt-0.5">
                              {row.topic}
                            </h3>
                          </div>

                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onJumpToLaw(bundle.id, row.id);
                            }}
                            className="inline-flex items-center gap-1.5 self-start sm:self-auto rounded-xl bg-[#1B365D] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#24477a] shrink-0"
                          >
                            <span>법령 3단 비교 탭에서 전체 보기</span>
                            <ArrowRight className="h-3.5 w-3.5" />
                          </button>
                        </div>

                        <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
                          {[
                            { label: '1단 법률', item: row.statute, head: 'bg-[#1B365D] text-white' },
                            { label: '2단 시행령', item: row.decree, head: 'bg-blue-700 text-white' },
                            {
                              label: '3단 시행규칙·행정규칙',
                              item: thirdTier,
                              head: 'bg-indigo-600 text-white',
                            },
                          ].map((col) => (
                            <div
                              key={col.label}
                              className="rounded-xl border border-slate-200 overflow-hidden flex flex-col justify-between bg-slate-50/40"
                            >
                              {col.item ? (
                                <>
                                  <div>
                                    <div
                                      className={`px-3 py-1.5 text-[11px] font-bold ${col.head}`}
                                    >
                                      {col.label}
                                    </div>
                                    <div className="p-3 text-xs">
                                      <div className="font-semibold text-slate-500">
                                        {col.item.lawName}
                                      </div>
                                      <div className="mt-0.5 font-bold text-slate-900">
                                        {col.item.articleNumber} ({col.item.articleTitle})
                                      </div>
                                      <p className="mt-1.5 leading-relaxed text-slate-700">
                                        {col.item.content}
                                      </p>
                                    </div>
                                  </div>
                                  <div className="border-t border-slate-200/70 bg-white px-3 py-1.5 text-right">
                                    <a
                                      href={col.item.lawGoKrUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-blue-700 hover:underline"
                                    >
                                      <span>law.go.kr 원문</span>
                                      <ExternalLink className="h-3 w-3" />
                                    </a>
                                  </div>
                                </>
                              ) : (
                                <div className="p-4 text-xs text-slate-400">
                                  해당 위임 조항 없음
                                </div>
                              )}
                            </div>
                          ))}
                        </div>

                        {agencyOrdinances.length > 0 && (
                          <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3 space-y-2">
                            <div className="text-[11px] font-bold text-amber-900">
                              연계 시도 자치법규 (조례)
                            </div>
                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                              {agencyOrdinances.map((ord) => (
                                <div
                                  key={`${ord.agencyId}-${ord.articleNumber}`}
                                  className="rounded-lg border border-amber-200 bg-white p-2.5 text-xs"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="font-bold text-slate-900">
                                      {ord.lawName} {ord.articleNumber}
                                    </span>
                                    <a
                                      href={ord.lawGoKrUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-blue-700 hover:underline shrink-0"
                                    >
                                      원문
                                      <ExternalLink className="h-3 w-3" />
                                    </a>
                                  </div>
                                  <p className="mt-1 text-[11px] text-slate-600">
                                    {ord.content}
                                  </p>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </section>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>

        {/* Modal Footer: 3 Retrieval Paths */}
        <div className="border-t border-slate-200 bg-slate-50 px-4 py-3 sm:px-6">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => onDownloadSigned(doc)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#1B365D] px-4 py-2 text-xs font-semibold text-white shadow-sm hover:bg-[#24477a] transition-colors"
              >
                <Download className="h-4 w-4" />
                <span>원본 보안 다운로드</span>
              </button>

              <a
                href={doc.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100 transition-colors"
              >
                <span>기관 원문·open.go.kr 이동</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onToggleCompare(doc.id)}
                className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                  isCompared
                    ? 'border-blue-600 bg-blue-50 text-blue-700'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
                }`}
              >
                <GitCompare className="h-3.5 w-3.5" />
                <span>{isCompared ? '비교함에서 제거' : '시도별 비교에 추가'}</span>
              </button>

              <button
                type="button"
                onClick={() => onToggleBookmark(doc.id)}
                className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                  isBookmarked
                    ? 'border-amber-300 bg-amber-50 text-amber-800'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
                }`}
              >
                {isBookmarked ? (
                  <BookmarkCheck className="h-3.5 w-3.5 text-amber-600" />
                ) : (
                  <Bookmark className="h-3.5 w-3.5" />
                )}
                <span>{isBookmarked ? '파일함 저장됨' : '파일함 저장'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
