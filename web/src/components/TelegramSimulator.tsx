import React, { useEffect, useState } from 'react';
import {
  Bot,
  ExternalLink,
  Eye,
  Scale,
  Send,
  ShieldCheck,
  X,
} from 'lucide-react';
import { guidelineService } from '../services/guidelineService';
import type { TelegramBotReply } from '../types/guideline';

interface TelegramSimulatorProps {
  open: boolean;
  onClose: () => void;
  onOpenPreview: (docId: string, sectionId?: string) => void;
  onOpenLaw: (bundleId: string, rowId: string) => void;
}

const SAMPLE_BOT_PROMPTS = [
  '서울 학원 교습비 미게시 1차 처분은?',
  '경기 학교운영위원회 회의록 공개 기한?',
  '제주 현장체험학습 안전요원 배치 기준?',
  '대구 학교폭력 전담조사관 48시간 대응?',
];

export const TelegramSimulator: React.FC<TelegramSimulatorProps> = ({
  open,
  onClose,
  onOpenPreview,
  onOpenLaw,
}) => {
  const [input, setInput] = useState('');
  const [messages, setMessages] = useState<TelegramBotReply[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, onClose]);

  if (!open) return null;

  const sendQuery = async (queryText: string) => {
    const trimmed = queryText.trim();
    if (!trimmed || loading) return;
    setLoading(true);
    setInput('');
    try {
      const reply = await guidelineService.askTelegramBot(trimmed);
      setMessages((prev) => [...prev, reply]);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/50 backdrop-blur-xs">
      <div className="flex h-full w-full max-w-md flex-col bg-white shadow-2xl">
        {/* Telegram Bot Header */}
        <div className="flex items-center justify-between bg-[#1B365D] px-4 py-3.5 text-white">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-full bg-sky-500 text-white">
              <Bot className="h-5 w-5" />
            </div>
            <div>
              <div className="text-sm font-bold">@EduGuideKR_Bot</div>
              <div className="text-[11px] text-sky-200">
                이동·현장 점검용 교육지침 즉시 회신 봇 (시뮬레이터)
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="텔레그램 봇 시뮬레이터 닫기"
            className="rounded-lg p-1.5 text-slate-200 hover:bg-white/15 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Policy Note */}
        <div className="flex items-center gap-1.5 border-b border-slate-200 bg-sky-50 px-4 py-2 text-[11px] text-sky-900">
          <ShieldCheck className="h-3.5 w-3.5 text-sky-600 shrink-0" />
          <span>
            현행 공개 지침만 검색해 근거 지침명·페이지·원문 링크를 즉시 회신합니다.
          </span>
        </div>

        {/* Quick prompts */}
        <div className="border-b border-slate-200 bg-slate-50 px-4 py-2.5">
          <div className="mb-1.5 text-[11px] font-semibold text-slate-500">
            현장 점검 예시 질의:
          </div>
          <div className="flex flex-wrap gap-1.5">
            {SAMPLE_BOT_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                onClick={() => void sendQuery(prompt)}
                className="rounded-full border border-sky-200 bg-white px-2.5 py-1 text-[11px] font-medium text-sky-800 hover:bg-sky-50"
              >
                {prompt}
              </button>
            ))}
          </div>
        </div>

        {/* Chat Stream */}
        <div className="custom-scrollbar flex-1 space-y-4 overflow-y-auto bg-[#EBF1F7] p-4">
          {/* Initial Welcome Bubble */}
          <div className="max-w-[88%] rounded-2xl rounded-tl-xs border border-slate-200 bg-white p-3.5 text-xs leading-relaxed text-slate-800 shadow-2xs">
            <div className="font-bold text-[#1B365D]">
              안녕하세요! 교육행정 현장 점검 봇입니다.
            </div>
            <p className="mt-1 text-slate-600">
              궁금한 지침을 자연어로 보내시면 <strong>근거 지침명, 페이지 번호, 원문 링크</strong>를 바로 회신합니다. 위 예시 버튼을 누르거나 아래에 직접 입력해 보세요.
            </p>
          </div>

          {messages.map((msg) => (
            <div key={msg.id} className="space-y-2.5">
              {/* User message */}
              <div className="flex justify-end">
                <div className="max-w-[82%] rounded-2xl rounded-tr-xs bg-[#1B365D] px-3.5 py-2.5 text-xs text-white shadow-2xs">
                  {msg.query}
                </div>
              </div>

              {/* Bot reply */}
              <div className="max-w-[92%] rounded-2xl rounded-tl-xs border border-slate-200 bg-white p-3.5 text-xs leading-relaxed text-slate-800 shadow-2xs">
                <div className="whitespace-pre-line">{msg.answerText}</div>

                {msg.references.length > 0 && (
                  <div className="mt-3 space-y-2 border-t border-slate-100 pt-2.5">
                    {msg.references.map((ref) => (
                      <div
                        key={`${ref.docId}-${ref.sectionId}`}
                        className="rounded-xl border border-slate-200 bg-slate-50 p-2.5"
                      >
                        <div className="font-bold text-slate-900">
                          [{ref.agencyShortName} · {ref.year}] {ref.docTitle}
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-600">
                          {ref.clauseNumber} · p.{ref.page}
                        </div>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              onOpenPreview(ref.docId, ref.sectionId);
                              onClose();
                            }}
                            className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-sky-700"
                          >
                            <Eye className="h-3 w-3" />
                            웹앱에서 원문 열기
                          </button>
                          <a
                            href={ref.sourceUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                          >
                            원문 링크
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {msg.legalBasis && msg.legalBasis.length > 0 && (
                  <div className="mt-2.5 space-y-1.5 border-t border-slate-100 pt-2.5">
                    <div className="text-[11px] font-bold text-indigo-900">
                      연계 상위 법령 (국가법령정보센터)
                    </div>
                    {msg.legalBasis.map((basis) => (
                      <div
                        key={`${basis.bundleId}-${basis.rowId}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-2.5 py-1.5 text-[11px]"
                      >
                        <span className="font-semibold text-indigo-950">
                          {basis.lawName.split(' (')[0]} {basis.articleNumber}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            onOpenLaw(basis.bundleId, basis.rowId);
                            onClose();
                          }}
                          className="inline-flex items-center gap-1 rounded bg-indigo-700 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-indigo-800"
                        >
                          <Scale className="h-3 w-3" />
                          법령 3단 비교 보기
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="mt-2 text-right text-[10px] text-slate-400">
                  {msg.timestamp}
                </div>
              </div>
            </div>
          ))}
        </div>

        {/* Input Form */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void sendQuery(input);
          }}
          className="border-t border-slate-200 bg-white p-3"
        >
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="현장 질의 입력 (예: 부산 학원 고등 심야 교습시간)..."
              className="flex-1 rounded-xl border border-slate-300 bg-slate-50 px-3 py-2 text-xs text-slate-900 focus:border-sky-600 focus:bg-white focus:outline-none"
            />
            <button
              type="submit"
              disabled={!input.trim() || loading}
              aria-label="텔레그램 질의 전송"
              className="inline-flex items-center justify-center rounded-xl bg-sky-600 p-2.5 text-white hover:bg-sky-700 disabled:bg-slate-300"
            >
              <Send className="h-4 w-4" />
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
