import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiGuidelineService, MockGuidelineService } from './guidelineService';
import type { SearchFilters } from '../types/guideline';

const BASE_FILTERS: SearchFilters = {
  query: '이월금',
  agencyIds: ['seoul'],
  categories: ['학교회계·예산'],
  years: [2026],
  formats: ['hwpx'],
  sourceChannels: ['agency_portal'],
  activeOnly: true,
  sortBy: 'relevance',
};

describe('ApiGuidelineService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls /health, /api/guidelines, /api/rag/ask, and /api/laws/search with expected URLs and payloads', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/health')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            modes: {
              gcs: 'local_fallback',
              firestore: 'local_json',
              geminiFileSearch: 'local_fallback',
              lawApi: 'seed_fallback',
              telegram: 'dry_run',
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/guidelines?')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith('/api/rag/ask')) {
        return new Response(
          JSON.stringify({
            query: '이월금',
            summary: '요약',
            keyPoints: [],
            citations: [],
            legalBasis: [],
            excludedDeprecatedCount: 1,
            engineLabel: 'test-engine',
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/laws/search?')) {
        return new Response(
          JSON.stringify({
            query: '교습시간',
            target: 'admrul',
            sourceMode: 'live',
            items: [],
            bundles: [],
          }),
          { status: 200 }
        );
      }
      return new Response('Not found', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    const service = new ApiGuidelineService('http://127.0.0.1:8000/');

    const health = await service.getBackendHealth();
    expect(health?.status).toBe('ok');

    await service.listGuidelines(BASE_FILTERS);
    const listCallUrl = String(fetchMock.mock.calls[1][0]);
    expect(listCallUrl).toContain('http://127.0.0.1:8000/api/guidelines?');
    expect(listCallUrl).toContain('q=%EC%9D%B4%EC%9B%94%EA%B8%88');
    expect(listCallUrl).toContain('agencyIds=seoul');
    expect(listCallUrl).toContain('activeOnly=true');
    expect(listCallUrl).toContain('sortBy=relevance');

    const rag = await service.askRag('이월금', true);
    expect(rag?.engineLabel).toBe('test-engine');
    const ragInit = fetchMock.mock.calls[2][1] as RequestInit;
    expect(ragInit.method).toBe('POST');
    expect(JSON.parse(String(ragInit.body))).toEqual({
      query: '이월금',
      includeDeprecated: true,
    });

    const lawSearch = await service.searchLawsRemote('교습시간', 'admrul');
    expect(lawSearch.sourceMode).toBe('live');
    expect(String(fetchMock.mock.calls[3][0])).toContain(
      '/api/laws/search?query=%EA%B5%90%EC%8A%B5%EC%8B%9C%EA%B0%84&target=admrul'
    );

    expect(service.getPdfPreviewUrl('seoul-budget-2026')).toBe(
      'http://127.0.0.1:8000/api/guidelines/seoul-budget-2026/pdf'
    );
  });

  it('safely falls back to MockGuidelineService when backend network fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      })
    );

    const service = new ApiGuidelineService('http://127.0.0.1:8000');

    expect(await service.getBackendHealth()).toBeNull();

    const guidelines = await service.listGuidelines({
      ...BASE_FILTERS,
      agencyIds: [],
      categories: [],
      years: [],
      formats: [],
      sourceChannels: [],
    });
    expect(guidelines.length).toBeGreaterThan(0);

    const rag = await service.askRag('이월금');
    expect(rag).not.toBeNull();
    expect(rag?.citations.length).toBeGreaterThan(0);

    const lawResp = await service.searchLawsRemote('교습시간', 'law');
    expect(lawResp.sourceMode).toBe('seed');
    expect(lawResp.items.length).toBeGreaterThan(0);
  });

  it('sends POST /api/crawl/run in triggerCrawl and surfaces server error detail', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            batchId: 'batch-1',
            dryRun: true,
            startedAt: '2026-11-25T00:00:00',
            finishedAt: '2026-11-25T00:00:01',
            agenciesProcessed: 18,
            documentsDiscovered: 27,
            documentsIngested: 0,
            documentsSkippedDuplicate: 0,
            blockedUrls: [],
            errors: [],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ detail: '유효하지 않은 수집 실행 토큰입니다.' }),
          { status: 403, statusText: 'Forbidden' }
        )
      );

    vi.stubGlobal('fetch', fetchMock);
    const service = new ApiGuidelineService('http://127.0.0.1:8000');

    const okRes = await service.triggerCrawl({ dryRun: true }, 'secret-crawl-token');
    expect(okRes.agenciesProcessed).toBe(18);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'http://127.0.0.1:8000/api/crawl/run'
    );
    const crawlInit = fetchMock.mock.calls[0][1] as RequestInit;
    expect(crawlInit.headers).toEqual({
      'Content-Type': 'application/json',
      'X-Crawl-Token': 'secret-crawl-token',
    });

    await expect(service.triggerCrawl({ dryRun: false })).rejects.toThrow(
      '유효하지 않은 수집 실행 토큰입니다.'
    );
  });

  it('sends tokenless POST /api/crawl/realtime and surfaces 429 cooldown detail', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            batchId: 'batch-rt',
            dryRun: false,
            startedAt: '2026-11-30T00:00:00',
            finishedAt: '2026-11-30T00:00:01',
            agenciesProcessed: 1,
            documentsDiscovered: 3,
            documentsIngested: 1,
            documentsSkippedDuplicate: 2,
            blockedUrls: [],
            errors: [],
            ingestedDocs: [
              { id: 'moe-2026-abcd', agencyId: 'moe', title: '신규', fileFormat: 'pdf', year: 2026 },
            ],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ detail: '약 80초 후 다시 시도해 주세요.', retryAfterSeconds: 80 }),
          { status: 429, statusText: 'Too Many Requests' }
        )
      );

    vi.stubGlobal('fetch', fetchMock);
    const service = new ApiGuidelineService('http://127.0.0.1:8000');

    const ok = await service.triggerRealtimeCrawl({
      agencyIds: ['moe'],
      maxDocsPerAgency: 3,
      maxPages: 2,
      query: '늘봄학교',
    });
    expect(ok?.documentsIngested).toBe(1);
    expect(ok?.ingestedDocs?.[0].id).toBe('moe-2026-abcd');
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'http://127.0.0.1:8000/api/crawl/realtime'
    );
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(String(init.body))).toEqual({
      agencyIds: ['moe'],
      maxDocsPerAgency: 3,
      maxPages: 2,
      query: '늘봄학교',
    });

    await expect(service.triggerRealtimeCrawl({ agencyIds: ['moe'] })).rejects.toThrow(
      '(429): 약 80초 후 다시 시도해 주세요.'
    );
  });

  it('lists and filters regional education ordinances via mock fallback and /api/laws/ordinances', async () => {
    const mock = new MockGuidelineService();
    const seoulOrds = await mock.listOrdinances({
      agencyId: 'seoul',
      kind: '조례',
      q: '학원',
    });
    expect(seoulOrds.items.length).toBeGreaterThanOrEqual(1);
    expect(seoulOrds.items[0].agencyId).toBe('seoul');

    const aliasOrds = await mock.listOrdinances({ q: '학운위' });
    expect(aliasOrds.items.some((o) => o.agencyId === 'gyeonggi')).toBe(true);

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          totalCount: 1,
          items: seoulOrds.items,
          agencyCounts: { seoul: 1 },
          sourceMode: 'd1',
        }),
        { status: 200 }
      )
    );
    vi.stubGlobal('fetch', fetchMock);
    const service = new ApiGuidelineService('http://127.0.0.1:8000');
    const liveOrds = await service.listOrdinances({
      agencyId: 'seoul',
      kind: '조례',
      q: '학운위',
      limit: 30,
    });
    expect(liveOrds.totalCount).toBe(1);
    const calledUrl = String(fetchMock.mock.calls[0][0]);
    expect(calledUrl).toContain('/api/laws/ordinances?');
    expect(calledUrl).toContain('agencyId=seoul');
    expect(calledUrl).toContain('limit=30');
  });

  it('dispatches GitHub Actions bulk crawl and reads workflow status with X-Crawl-Token', async () => {
    const mockService = new MockGuidelineService();
    expect(await mockService.dispatchBulkCrawlWorkflow({ agencies: 'all' }, 'tok')).toBeNull();
    expect(await mockService.getBulkCrawlWorkflowStatus('tok')).toBeNull();

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/admin/bulk-crawl/dispatch') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            ok: true,
            dispatched: true,
            repo: 'nomark0417-del/eduguide-kr',
            workflowFile: 'daily-bulk-crawl.yml',
            ref: 'main',
            inputs: {
              agencies: 'all',
              max_pages: '5',
              max_docs_per_agency: '60',
            },
            actionsUrl:
              'https://github.com/nomark0417-del/eduguide-kr/actions/workflows/daily-bulk-crawl.yml',
            message: 'dispatched',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/admin/bulk-crawl/status')) {
        return new Response(
          JSON.stringify({
            detail: '유효하지 않은 수집 실행 토큰입니다.',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    const service = new ApiGuidelineService('http://127.0.0.1:8787');
    const dispatched = await service.dispatchBulkCrawlWorkflow(
      { agencies: 'all', maxPages: 5, maxDocsPerAgency: 60 },
      'crawl-secret-ok'
    );
    expect(dispatched?.dispatched).toBe(true);
    expect(dispatched?.workflowFile).toBe('daily-bulk-crawl.yml');

    const dispatchInit = fetchMock.mock.calls[0]?.[1];
    expect(new Headers(dispatchInit?.headers).get('X-Crawl-Token')).toBe('crawl-secret-ok');

    await expect(service.getBulkCrawlWorkflowStatus('bad-token')).rejects.toThrow(
      '유효하지 않은 수집 실행 토큰입니다.'
    );
  });

  it('fetches board health telemetry and triggers admin lightweight board watch', async () => {
    const mockService = new MockGuidelineService();
    expect(await mockService.getBoardHealth()).toBeNull();
    expect(await mockService.triggerBoardWatch('tok')).toBeNull();

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/board-health')) {
        return new Response(
          JSON.stringify({
            ok: true,
            totalBoards: 211,
            healthyBoards: 200,
            warningZeroBoards: 2,
            errorBoards: 1,
            workerRestrictedBoards: 3,
            neverCheckedBoards: 5,
            items: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/admin/board-watch/run') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            ok: true,
            checkedBoards: 36,
            changedAgencies: ['seoul'],
            edgeRestrictedAgencies: ['gangwon'],
            dispatched: true,
            dispatchReason: 'dispatched',
            errorBoards: 0,
            warningZeroBoards: 0,
            workerRestrictedBoards: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    const service = new ApiGuidelineService('http://127.0.0.1:8787');
    const health = await service.getBoardHealth({ onlyIssues: true });
    expect(health.totalBoards).toBe(211);
    expect(health.errorBoards).toBe(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('onlyIssues=1');

    const watch = await service.triggerBoardWatch('crawl-secret-ok', {
      maxBoards: 36,
      triggerDispatch: true,
    });
    expect(watch.checkedBoards).toBe(36);
    expect(watch.changedAgencies).toEqual(['seoul']);
    expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get('X-Crawl-Token')).toBe(
      'crawl-secret-ok'
    );
  });
});
