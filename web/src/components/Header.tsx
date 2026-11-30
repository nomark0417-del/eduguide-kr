import React from 'react';
import {
  BookOpenCheck,
  FolderArchive,
  GitCompare,
  MessageSquareText,
  RefreshCw,
  Scale,
  Search,
  ShieldCheck,
} from 'lucide-react';
import type { AppTab, BackendHealthResponse } from '../types/guideline';

export type ConnectionMode = 'api_live' | 'api_fallback' | 'mock';

interface HeaderProps {
  activeTab: AppTab;
  onTabChange: (tab: AppTab) => void;
  totalDocsCount: number;
  lawCount: number;
  compareCount: number;
  bookmarkCount: number;
  connectionMode: ConnectionMode;
  backendHealth?: BackendHealthResponse | null;
  onOpenTelegram: () => void;
  isCrawling?: boolean;
  onOpenRealtimeCrawl?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  activeTab,
  onTabChange,
  totalDocsCount,
  lawCount,
  compareCount,
  bookmarkCount,
  connectionMode,
  backendHealth,
  onOpenTelegram,
  isCrawling = false,
  onOpenRealtimeCrawl,
}) => {
  const tabs: Array<{
    id: AppTab;
    label: string;
    icon: React.ReactNode;
    badge?: number;
  }> = [
    {
      id: 'search',
      label: '통합 검색',
      icon: <Search className="h-4 w-4" />,
    },
    {
      id: 'law',
      label: '법령 3단 비교',
      icon: <Scale className="h-4 w-4" />,
      badge: lawCount,
    },
    {
      id: 'files',
      label: '일괄수집 파일함',
      icon: <FolderArchive className="h-4 w-4" />,
      badge: bookmarkCount > 0 ? bookmarkCount : totalDocsCount,
    },
    {
      id: 'compare',
      label: '시도별 비교',
      icon: <GitCompare className="h-4 w-4" />,
      badge: compareCount > 0 ? compareCount : undefined,
    },
  ];

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
      {/* Top compliance strip */}
      <div className="bg-[#1B365D] px-4 py-1.5 text-xs text-slate-100">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-300 shrink-0" />
            <span>
              공개 자료실(교육부·17개 시도교육청) 및 정보공개포털(open.go.kr) 전용 ·{' '}
              <strong className="font-semibold text-white">
                비공개 내부망(K-에듀파인·업무포털) 문서 미수집
              </strong>
            </span>
          </div>
          <span
            title={
              backendHealth
                ? `${backendHealth.runtime === 'cloudflare-workers' ? 'D1' : 'Firestore'}: ${backendHealth.modes.d1 ?? backendHealth.modes.firestore} | ${backendHealth.modes.r2 === 'live' ? 'R2: live' : '저장소: D1 프록시'} | Gemini: ${backendHealth.modes.geminiFileSearch} | 법령API: ${backendHealth.modes.lawApi} | 텔레그램: ${backendHealth.modes.telegram}`
                : undefined
            }
            className={`hidden sm:inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-[11px] font-medium ${
              connectionMode === 'api_live'
                ? 'bg-emerald-500/20 text-emerald-200 border border-emerald-400/30'
                : connectionMode === 'api_fallback'
                  ? 'bg-amber-500/20 text-amber-200 border border-amber-400/30'
                  : 'bg-white/10 text-slate-200'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                connectionMode === 'api_live'
                  ? 'bg-emerald-300'
                  : connectionMode === 'api_fallback'
                    ? 'bg-amber-300'
                    : 'bg-slate-300'
              }`}
            />
            {connectionMode === 'api_live'
              ? backendHealth?.runtime === 'cloudflare-workers'
                ? backendHealth.modes.r2 === 'live'
                  ? 'Cloudflare Workers + D1 · R2 연동'
                  : 'Cloudflare Workers + D1 연동'
                : 'FastAPI 백엔드 연동'
              : connectionMode === 'api_fallback'
                ? '백엔드 미연결 · 로컬 폴백'
                : '로컬 목업 모드'}
          </span>
        </div>
      </div>

      {/* Main header */}
      <div className="mx-auto flex max-w-7xl flex-col gap-3 px-4 py-3 xl:flex-row xl:items-center xl:justify-between">
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => onTabChange('search')}
            className="flex items-center gap-2.5 text-left group min-w-0"
          >
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#1B365D] text-white shadow-sm group-hover:bg-[#24477a] transition-colors">
              <BookOpenCheck className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h1 className="text-base sm:text-lg font-bold tracking-tight text-slate-900">
                전국 시도교육청·교육부 지침·매뉴얼 통합 검색
              </h1>
              <p className="text-xs text-slate-500">
                HWP·HWPX·PDF 본문 추출 · 시행 연도/폐지 관리 · 국가법령 3단 비교 · File Search
              </p>
            </div>
          </button>

          {onOpenRealtimeCrawl && (
            <button
              type="button"
              onClick={onOpenRealtimeCrawl}
              className={`xl:hidden inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition-colors shrink-0 ${
                isCrawling ? 'bg-emerald-700' : 'bg-[#1B365D] hover:bg-[#24477a]'
              }`}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isCrawling ? 'animate-spin' : ''}`} />
              {isCrawling ? '수집 중' : '실시간 수집'}
            </button>
          )}

          <button
            type="button"
            onClick={onOpenTelegram}
            className="xl:hidden inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-sky-700 transition-colors shrink-0"
          >
            <MessageSquareText className="h-3.5 w-3.5" />
            봇 체험
          </button>
        </div>

        <div className="flex items-center justify-between gap-2">
          <nav
            aria-label="주요 메뉴"
            className="grid w-full grid-cols-2 sm:flex sm:w-auto items-center gap-1 rounded-xl bg-slate-100 p-1 shrink-0"
          >
            {tabs.map((tab) => {
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => onTabChange(tab.id)}
                  className={`inline-flex items-center justify-center gap-1 sm:gap-1.5 rounded-lg px-2 py-1.5 sm:px-3 text-[11px] sm:text-sm font-medium transition-all whitespace-nowrap ${
                    isActive
                      ? 'bg-white text-[#1B365D] shadow-sm font-semibold'
                      : 'text-slate-600 hover:text-slate-900 hover:bg-white/50'
                  }`}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  {tab.badge !== undefined && (
                    <span
                      className={`ml-0.5 inline-flex items-center justify-center rounded-full px-1.5 py-0.5 text-[10px] sm:text-[11px] font-semibold leading-none ${
                        isActive
                          ? 'bg-[#1B365D] text-white'
                          : tab.id === 'compare' && compareCount > 0
                            ? 'bg-blue-600 text-white'
                            : 'bg-slate-200 text-slate-700'
                      }`}
                    >
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          <div className="flex items-center gap-2 shrink-0">
            {onOpenRealtimeCrawl && (
              <button
                type="button"
                onClick={onOpenRealtimeCrawl}
                className={`hidden xl:inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold text-white shadow-sm transition-colors ${
                  isCrawling ? 'bg-emerald-700' : 'bg-[#1B365D] hover:bg-[#24477a]'
                }`}
              >
                <RefreshCw className={`h-4 w-4 ${isCrawling ? 'animate-spin' : ''}`} />
                <span>{isCrawling ? '수집 중...' : '실시간 크롤링'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={onOpenTelegram}
              className="hidden xl:inline-flex items-center gap-1.5 rounded-xl bg-sky-600 px-3.5 py-2 text-xs font-semibold text-white shadow-sm hover:bg-sky-700 transition-colors shrink-0"
            >
              <MessageSquareText className="h-4 w-4" />
              <span>텔레그램 봇 체험</span>
            </button>
          </div>
        </div>
      </div>
    </header>
  );
};
