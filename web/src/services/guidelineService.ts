import { getAgencyById, SOURCE_CHANNEL_LABELS } from '../data/agencies';
import { CRAWL_BATCH_SUMMARY, MOCK_GUIDELINES } from '../data/mockGuidelines';
import { MOCK_EDUCATION_ORDINANCES, MOCK_LAW_BUNDLES } from '../data/mockLaws';
import type {
  BackendHealthResponse,
  BoardHealthSummaryResponse,
  BoardWatchRunResponse,
  BulkCrawlDispatchRequest,
  BulkCrawlDispatchResponse,
  BulkCrawlStatusResponse,
  CrawlBatchSummary,
  CrawlRunRequest,
  CrawlRunResponse,
  GuidelineCategory,
  GuidelineDocument,
  LawBundle,
  LawSearchResponse,
  LawSearchResultItem,
  OrdinanceListResponse,
  RagAnswer,
  SearchFilters,
  SignedUrlResponse,
  TelegramBotReply,
} from '../types/guideline';
import {
  filterEducationOrdinances,
  findLegalBasisForQuery,
  searchLawRows,
  type LawRowMatch,
} from '../utils/law';
import {
  filterAndRankGuidelines,
  findBestSnippet,
  generateRagAnswer,
} from '../utils/search';

export interface GuidelineService {
  readonly isApiConfigured: boolean;
  getBackendHealth(): Promise<BackendHealthResponse | null>;
  listGuidelines(filters: SearchFilters): Promise<GuidelineDocument[]>;
  getAllGuidelines(): Promise<GuidelineDocument[]>;
  getBatchSummary(): Promise<CrawlBatchSummary>;
  listLawBundles(): Promise<LawBundle[]>;
  searchLaws(query: string, category?: GuidelineCategory | 'all'): Promise<LawRowMatch[]>;
  searchLawsRemote(
    query: string,
    target?: 'law' | 'admrul' | 'ordin'
  ): Promise<LawSearchResponse>;
  listOrdinances(params?: {
    agencyId?: string;
    kind?: string;
    q?: string;
    limit?: number;
    refresh?: boolean;
  }): Promise<OrdinanceListResponse>;
  askRag(query: string, includeDeprecated?: boolean): Promise<RagAnswer | null>;
  requestSignedDownloadUrl(docId: string): Promise<SignedUrlResponse>;
  getPdfPreviewUrl(docId: string): string | null;
  triggerCrawl(request?: CrawlRunRequest, adminToken?: string): Promise<CrawlRunResponse | null>;
  triggerRealtimeCrawl(request?: {
    agencyIds?: string[];
    maxDocsPerAgency?: number;
    maxPages?: number;
    query?: string;
  }): Promise<CrawlRunResponse | null>;
  dispatchBulkCrawlWorkflow(
    request?: BulkCrawlDispatchRequest,
    adminToken?: string
  ): Promise<BulkCrawlDispatchResponse | null>;
  getBulkCrawlWorkflowStatus(
    adminToken?: string
  ): Promise<BulkCrawlStatusResponse | null>;
  getBoardHealth(params?: {
    agencyId?: string;
    onlyIssues?: boolean;
  }): Promise<BoardHealthSummaryResponse | null>;
  triggerBoardWatch(
    adminToken: string,
    options?: {
      maxBoards?: number;
      triggerDispatch?: boolean;
      agencyIds?: string[];
    }
  ): Promise<BoardWatchRunResponse | null>;
  askTelegramBot(query: string): Promise<TelegramBotReply>;
}

export class MockGuidelineService implements GuidelineService {
  readonly isApiConfigured = false;

  async getBackendHealth(): Promise<BackendHealthResponse | null> {
    return null;
  }

  async listGuidelines(filters: SearchFilters): Promise<GuidelineDocument[]> {
    return filterAndRankGuidelines(MOCK_GUIDELINES, filters);
  }

  async getAllGuidelines(): Promise<GuidelineDocument[]> {
    return MOCK_GUIDELINES;
  }

  async getBatchSummary(): Promise<CrawlBatchSummary> {
    return CRAWL_BATCH_SUMMARY;
  }

  async listLawBundles(): Promise<LawBundle[]> {
    return MOCK_LAW_BUNDLES;
  }

  async searchLaws(
    query: string,
    category?: GuidelineCategory | 'all'
  ): Promise<LawRowMatch[]> {
    return searchLawRows(MOCK_LAW_BUNDLES, query, category);
  }

  async searchLawsRemote(
    query: string,
    target: 'law' | 'admrul' | 'ordin' = 'law'
  ): Promise<LawSearchResponse> {
    const matches = searchLawRows(MOCK_LAW_BUNDLES, query);
    const seenBundles = new Set<string>();
    const bundles: LawBundle[] = [];
    const items: LawSearchResultItem[] = [];

    for (const m of matches) {
      if (seenBundles.has(m.bundle.id)) continue;
      seenBundles.add(m.bundle.id);
      bundles.push(m.bundle);
      items.push({
        lawName: m.bundle.statuteName,
        lawId: m.bundle.lawId,
        mstId: m.bundle.mstId,
        target,
        promulgationDate: '',
        effectiveDate: m.bundle.effectiveDate,
        ministryOrAgency: '교육부',
        lawGoKrUrl: m.bundle.lawGoKrUrl,
        matchedBundleId: m.bundle.id,
      });
    }

    return {
      query,
      target,
      sourceMode: 'seed',
      items,
      bundles,
    };
  }

  async listOrdinances(
    params: {
      agencyId?: string;
      kind?: string;
      q?: string;
      limit?: number;
      refresh?: boolean;
    } = {}
  ): Promise<OrdinanceListResponse> {
    return filterEducationOrdinances(MOCK_EDUCATION_ORDINANCES, params, 'seed');
  }

  async askRag(
    query: string,
    _includeDeprecated?: boolean
  ): Promise<RagAnswer | null> {
    return generateRagAnswer(query, MOCK_GUIDELINES);
  }

  async requestSignedDownloadUrl(docId: string): Promise<SignedUrlResponse> {
    const doc = MOCK_GUIDELINES.find((d) => d.id === docId);
    if (!doc) {
      throw new Error(`문서를 찾을 수 없습니다: ${docId}`);
    }

    const expiresDate = new Date(Date.now() + 15 * 60 * 1000);
    const expiresAt = expiresDate.toLocaleTimeString('ko-KR', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

    const signedToken = `${doc.sha256Short}${Math.floor(Date.now() / 1000)
      .toString(16)
      .slice(-6)}`;

    return {
      docId: doc.id,
      fileName: doc.fileName,
      contentType:
        doc.fileFormat === 'pdf'
          ? 'application/pdf'
          : 'application/vnd.hancom.hwpx',
      expiresAt,
      signedUrl: `https://storage.googleapis.com/eduguide-public-archive-kr/${doc.year}/${doc.agencyId}/${encodeURIComponent(
        doc.fileName
      )}?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Expires=900&X-Goog-Signature=sim_${signedToken}`,
      downloadMode: 'mock',
    };
  }

  getPdfPreviewUrl(_docId: string): string | null {
    return null;
  }

  async triggerCrawl(
    _request?: CrawlRunRequest,
    _adminToken?: string
  ): Promise<CrawlRunResponse | null> {
    return null;
  }

  async triggerRealtimeCrawl(_request?: {
    agencyIds?: string[];
    maxDocsPerAgency?: number;
    maxPages?: number;
    query?: string;
  }): Promise<CrawlRunResponse | null> {
    return null;
  }

  async dispatchBulkCrawlWorkflow(
    _request?: BulkCrawlDispatchRequest,
    _adminToken?: string
  ): Promise<BulkCrawlDispatchResponse | null> {
    return null;
  }

  async getBulkCrawlWorkflowStatus(
    _adminToken?: string
  ): Promise<BulkCrawlStatusResponse | null> {
    return null;
  }

  async getBoardHealth(_params?: {
    agencyId?: string;
    onlyIssues?: boolean;
  }): Promise<BoardHealthSummaryResponse | null> {
    return null;
  }

  async triggerBoardWatch(
    _adminToken: string,
    _options?: {
      maxBoards?: number;
      triggerDispatch?: boolean;
      agencyIds?: string[];
    }
  ): Promise<BoardWatchRunResponse | null> {
    return null;
  }

  async askTelegramBot(query: string): Promise<TelegramBotReply> {
    const rag = generateRagAnswer(query, MOCK_GUIDELINES);
    const matches = filterAndRankGuidelines(MOCK_GUIDELINES, {
      query,
      agencyIds: [],
      categories: [],
      years: [],
      formats: [],
      sourceChannels: [],
      activeOnly: true,
      sortBy: 'relevance',
    });

    const topMatches = matches.slice(0, 2);
    const references = topMatches.map((doc) => {
      const agency = getAgencyById(doc.agencyId);
      const snippet = findBestSnippet(doc, query);
      return {
        docId: doc.id,
        docTitle: doc.title,
        agencyShortName: agency.shortName,
        year: doc.year,
        sectionId: snippet?.sectionId ?? doc.sections[0].id,
        clauseNumber: snippet?.clauseNumber ?? doc.sections[0].clauseNumber,
        page: snippet?.page ?? doc.sections[0].page,
        sourceUrl: doc.sourceUrl,
        snippet: snippet?.text ?? doc.summary,
      };
    });

    let answerText = '';
    if (references.length === 0) {
      answerText =
        '관련된 현행 공개 지침을 찾지 못했습니다.\n예시: "서울 학원 교습비 미게시 1차 처분은?", "경기 학교운영위원회 회의록 공개 기한?"';
    } else {
      const primary = references[0];
      const docObj = MOCK_GUIDELINES.find((d) => d.id === primary.docId);
      const sourceNote =
        docObj?.sourceChannel === 'open_go_kr_partial'
          ? '\n⚠️ 참고: 일부 부록은 open.go.kr 공동·간편인증 필요(부분공개)'
          : '';
      const deprecatedNote =
        rag && rag.excludedDeprecatedCount > 0
          ? `\n🛡️ 구버전·폐지 지침 ${rag.excludedDeprecatedCount}건은 자동 제외됨`
          : '';

      answerText = [
        `📌 [${primary.agencyShortName} · ${primary.year}] 근거 확인 완료`,
        `• 지침명: ${primary.docTitle}`,
        `• 해당 조항: ${primary.clauseNumber} (p.${primary.page})`,
        `• 핵심 내용: ${primary.snippet}`,
        docObj
          ? `• 출처 구분: ${SOURCE_CHANNEL_LABELS[docObj.sourceChannel].badgeText}`
          : '',
        deprecatedNote,
        sourceNote,
      ]
        .filter(Boolean)
        .join('\n');
    }

    return {
      id: `tg-${Date.now()}`,
      query,
      answerText,
      references,
      legalBasis: findLegalBasisForQuery(query, MOCK_LAW_BUNDLES, 2),
      excludedDeprecatedCount: rag?.excludedDeprecatedCount ?? 0,
      timestamp: new Date().toLocaleTimeString('ko-KR', {
        hour: '2-digit',
        minute: '2-digit',
      }),
    };
  }
}

export class ApiGuidelineService implements GuidelineService {
  readonly isApiConfigured = true;
  private readonly baseUrl: string;
  private readonly fallback = new MockGuidelineService();

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async requestJson<T>(
    path: string,
    init?: RequestInit
  ): Promise<T> {
    const resp = await fetch(`${this.baseUrl}${path}`, {
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
      ...init,
    });
    if (!resp.ok) {
      throw new Error(`API ${resp.status}: ${resp.statusText}`);
    }
    return (await resp.json()) as T;
  }

  async getBackendHealth(): Promise<BackendHealthResponse | null> {
    try {
      return await this.requestJson<BackendHealthResponse>('/health');
    } catch {
      return null;
    }
  }

  async listGuidelines(filters: SearchFilters): Promise<GuidelineDocument[]> {
    try {
      const params = new URLSearchParams();
      if (filters.query.trim()) params.set('q', filters.query.trim());
      if (filters.agencyIds.length)
        params.set('agencyIds', filters.agencyIds.join(','));
      if (filters.categories.length)
        params.set('categories', filters.categories.join(','));
      if (filters.years.length) params.set('years', filters.years.join(','));
      if (filters.formats.length)
        params.set('formats', filters.formats.join(','));
      if (filters.sourceChannels.length)
        params.set('sourceChannels', filters.sourceChannels.join(','));
      params.set('activeOnly', String(filters.activeOnly));
      params.set('sortBy', filters.sortBy);
      return await this.requestJson<GuidelineDocument[]>(
        `/api/guidelines?${params.toString()}`
      );
    } catch {
      return this.fallback.listGuidelines(filters);
    }
  }

  async getAllGuidelines(): Promise<GuidelineDocument[]> {
    try {
      return await this.requestJson<GuidelineDocument[]>(
        '/api/guidelines?activeOnly=false'
      );
    } catch {
      return this.fallback.getAllGuidelines();
    }
  }

  async getBatchSummary(): Promise<CrawlBatchSummary> {
    try {
      return await this.requestJson<CrawlBatchSummary>('/api/batch/summary');
    } catch {
      return this.fallback.getBatchSummary();
    }
  }

  async listLawBundles(): Promise<LawBundle[]> {
    try {
      return await this.requestJson<LawBundle[]>('/api/laws/bundles');
    } catch {
      return this.fallback.listLawBundles();
    }
  }

  async searchLaws(
    query: string,
    category?: GuidelineCategory | 'all'
  ): Promise<LawRowMatch[]> {
    return this.fallback.searchLaws(query, category);
  }

  async searchLawsRemote(
    query: string,
    target: 'law' | 'admrul' | 'ordin' = 'law'
  ): Promise<LawSearchResponse> {
    try {
      const params = new URLSearchParams({
        query: query.trim(),
        target,
      });
      return await this.requestJson<LawSearchResponse>(
        `/api/laws/search?${params.toString()}`
      );
    } catch {
      return this.fallback.searchLawsRemote(query, target);
    }
  }

  async listOrdinances(
    params: {
      agencyId?: string;
      kind?: string;
      q?: string;
      limit?: number;
      refresh?: boolean;
    } = {}
  ): Promise<OrdinanceListResponse> {
    try {
      const search = new URLSearchParams();
      if (params.agencyId && params.agencyId !== 'all') {
        search.set('agencyId', params.agencyId);
      }
      if (params.kind && params.kind !== 'all') {
        search.set('kind', params.kind);
      }
      if (params.q && params.q.trim()) {
        search.set('q', params.q.trim());
      }
      if (params.limit) {
        search.set('limit', String(params.limit));
      }
      if (params.refresh) {
        search.set('refresh', '1');
      }
      const qs = search.toString();
      return await this.requestJson<OrdinanceListResponse>(
        `/api/laws/ordinances${qs ? `?${qs}` : ''}`
      );
    } catch {
      return this.fallback.listOrdinances(params);
    }
  }

  async askRag(
    query: string,
    includeDeprecated = false
  ): Promise<RagAnswer | null> {
    if (!query.trim()) return null;
    try {
      return await this.requestJson<RagAnswer>('/api/rag/ask', {
        method: 'POST',
        body: JSON.stringify({
          query,
          includeDeprecated: Boolean(includeDeprecated),
        }),
      });
    } catch {
      return this.fallback.askRag(query, includeDeprecated);
    }
  }

  async requestSignedDownloadUrl(docId: string): Promise<SignedUrlResponse> {
    try {
      return await this.requestJson<SignedUrlResponse>(
        `/api/guidelines/${encodeURIComponent(docId)}/signed-url`,
        { method: 'POST' }
      );
    } catch {
      return this.fallback.requestSignedDownloadUrl(docId);
    }
  }

  getPdfPreviewUrl(docId: string): string {
    return `${this.baseUrl}/api/guidelines/${encodeURIComponent(docId)}/pdf`;
  }

  async triggerCrawl(
    request: CrawlRunRequest = {},
    adminToken?: string
  ): Promise<CrawlRunResponse> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    const cleanToken = adminToken?.trim();
    if (cleanToken) {
      headers['X-Crawl-Token'] = cleanToken;
    }

    const resp = await fetch(`${this.baseUrl}/api/crawl/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
    });
    if (!resp.ok) {
      let detail = resp.statusText;
      try {
        const errJson = (await resp.json()) as { detail?: string };
        if (errJson?.detail) detail = errJson.detail;
      } catch {
        // Ignore invalid JSON error bodies
      }
      throw new Error(`수집 요청 실패 (${resp.status}): ${detail}`);
    }
    return (await resp.json()) as CrawlRunResponse;
  }

  async triggerRealtimeCrawl(
    request: {
      agencyIds?: string[];
      maxDocsPerAgency?: number;
      maxPages?: number;
      query?: string;
    } = {}
  ): Promise<CrawlRunResponse> {
    const resp = await fetch(`${this.baseUrl}/api/crawl/realtime`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    if (!resp.ok) {
      let detail = resp.statusText;
      try {
        const errJson = (await resp.json()) as { detail?: string };
        if (errJson?.detail) detail = errJson.detail;
      } catch {
        // Ignore invalid JSON error bodies
      }
      throw new Error(`실시간 수집 요청 실패 (${resp.status}): ${detail}`);
    }
    return (await resp.json()) as CrawlRunResponse;
  }

  private async requestAdminJson<T>(
    path: string,
    method: 'GET' | 'POST',
    body?: unknown,
    adminToken?: string
  ): Promise<T> {
    const headers: Record<string, string> = {};
    const cleanToken = adminToken?.trim();
    if (cleanToken) {
      headers['X-Crawl-Token'] = cleanToken;
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const resp = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!resp.ok) {
      let detail = resp.statusText;
      try {
        const errJson = (await resp.json()) as { detail?: string };
        if (errJson?.detail) detail = errJson.detail;
      } catch {
        // Ignore invalid JSON error bodies
      }
      throw new Error(`요청 실패 (${resp.status}): ${detail}`);
    }
    return (await resp.json()) as T;
  }

  async dispatchBulkCrawlWorkflow(
    request: BulkCrawlDispatchRequest = {},
    adminToken?: string
  ): Promise<BulkCrawlDispatchResponse> {
    return this.requestAdminJson<BulkCrawlDispatchResponse>(
      '/api/admin/bulk-crawl/dispatch',
      'POST',
      request,
      adminToken
    );
  }

  async getBulkCrawlWorkflowStatus(
    adminToken?: string
  ): Promise<BulkCrawlStatusResponse> {
    return this.requestAdminJson<BulkCrawlStatusResponse>(
      '/api/admin/bulk-crawl/status',
      'GET',
      undefined,
      adminToken
    );
  }

  async getBoardHealth(params?: {
    agencyId?: string;
    onlyIssues?: boolean;
  }): Promise<BoardHealthSummaryResponse> {
    const search = new URLSearchParams();
    if (params?.agencyId) search.set('agencyId', params.agencyId);
    if (params?.onlyIssues) search.set('onlyIssues', '1');
    const qs = search.toString();
    return this.requestJson<BoardHealthSummaryResponse>(
      `/api/board-health${qs ? `?${qs}` : ''}`
    );
  }

  async triggerBoardWatch(
    adminToken: string,
    options: {
      maxBoards?: number;
      triggerDispatch?: boolean;
      agencyIds?: string[];
    } = {}
  ): Promise<BoardWatchRunResponse> {
    return this.requestAdminJson<BoardWatchRunResponse>(
      '/api/admin/board-watch/run',
      'POST',
      options,
      adminToken
    );
  }

  async askTelegramBot(query: string): Promise<TelegramBotReply> {
    try {
      return await this.requestJson<TelegramBotReply>('/api/telegram/simulate', {
        method: 'POST',
        body: JSON.stringify({ query }),
      });
    } catch {
      return this.fallback.askTelegramBot(query);
    }
  }
}

const configuredApiBaseUrl = (
  import.meta.env?.VITE_API_BASE_URL as string | undefined
)?.trim();

export const guidelineService: GuidelineService = configuredApiBaseUrl
  ? new ApiGuidelineService(
      configuredApiBaseUrl === 'same-origin' || configuredApiBaseUrl === '/'
        ? ''
        : configuredApiBaseUrl
    )
  : new MockGuidelineService();
