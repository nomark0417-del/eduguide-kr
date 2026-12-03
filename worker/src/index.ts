import { AGENCIES } from '../../web/src/data/agencies';
import { MOCK_LAW_BUNDLES } from '../../web/src/data/mockLaws';
import type {
  BoardHealthReportItem,
  BulkCrawlDispatchRequest,
  CrawlBatchSummary,
  CrawlRunRequest,
  EducationOrdinance,
  FileFormat,
  GuidelineCategory,
  GuidelineDocument,
  SortOption,
  SourceChannel,
} from '../../web/src/types/guideline';
import { buildSignedTxtContent, filterAndRankGuidelines } from '../../web/src/utils/search';
import {
  ALL_KNOWN_BOARDS,
  fetchRecentOrdinancesFromElis,
  runCrawlPipeline,
  runLightweightBoardWatch,
} from './crawler';
import { AGENCIES_WITH_BOARDS } from './data/agencyBoards';
import {
  applyLifecycleSuperseding,
  countGuidelines,
  countOrdinances,
  findGuidelineIdsBySourceUrls,
  getBatchSummary,
  getBoardHealthSummary,
  getGuidelineById,
  getRealtimeCooldownRemainingMs,
  loadAllGuidelines,
  queryOrdinances,
  recordBoardHealthBatch,
  saveBatchSummary,
  setRealtimeCooldown,
  upsertGuideline,
  upsertOrdinances,
} from './repository';
import {
  assertPublicUrl,
  timingSafeVerify,
  verifyDownloadToken,
} from './security';
import {
  askGeminiRag,
  buildSignedUrlResponse,
  dispatchGithubBulkCrawl,
  fetchGithubBulkCrawlStatus,
  fetchLawServiceProxy,
  handleTelegramWebhook,
  searchLawsProxy,
  simulateTelegramReply,
} from './services';

export type WorkerEnv = Env & {
  FILES_BUCKET?: R2Bucket;
  GITHUB_DISPATCH_TOKEN?: string;
};

const UPSTREAM_PROXY_TIMEOUT_MS = 7000;
const MAX_R2_UPLOAD_BYTES = 25 * 1024 * 1024;
const SCHEDULED_BATCH_SIZE = 6;
const REALTIME_CRAWL_COOLDOWN_MS = 90_000;
const REALTIME_MAX_AGENCIES = 3;

function isAllowedRealtimeOrigin(
  request: Request,
  url: URL,
  env: WorkerEnv
): boolean {
  const origin = (request.headers.get('Origin') ?? '').trim();
  if (!origin) return true;
  if (origin === url.origin) return true;
  try {
    if (env.WEBAPP_PUBLIC_URL && origin === new URL(env.WEBAPP_PUBLIC_URL).origin) {
      return true;
    }
  } catch {
    // Ignore malformed WEBAPP_PUBLIC_URL
  }
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}
const SCHEDULED_CRON_SLICES: Record<string, number> = {
  '0 18 * * *': 0,
  '10 18 * * *': 1,
  '20 18 * * *': 2,
};

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, HEAD, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, X-Crawl-Token, X-Telegram-Bot-Api-Secret-Token',
};

function contentTypeForFormat(format: FileFormat): string {
  if (format === 'pdf') return 'application/pdf';
  if (format === 'hwpx') return 'application/vnd.hancom.hwpx';
  return 'application/x-hwp';
}

function resolveR2Key(storageUri: string | null | undefined): string | null {
  if (!storageUri || !storageUri.startsWith('r2://')) return null;
  const key = storageUri.replace(/^r2:\/\/[^/]+\//, '');
  return key.length > 0 ? key : null;
}

async function fetchWithUpstreamTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = UPSTREAM_PROXY_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    // Release timer as soon as headers resolve so large binary streams can finish cleanly.
    clearTimeout(timer);
  }
}

export function resolveScheduledSlice(
  cron: string | undefined,
  nowMs = Date.now()
): { sliceIdx: number; agencyIds: string[]; includeOpenGoKr: boolean } {
  const totalSlices = Math.max(
    1,
    Math.ceil(AGENCIES_WITH_BOARDS.length / SCHEDULED_BATCH_SIZE)
  );
  const mappedSlice = cron ? SCHEDULED_CRON_SLICES[cron.trim()] : undefined;
  const sliceIdx =
    typeof mappedSlice === 'number' && mappedSlice < totalSlices
      ? mappedSlice
      : Math.floor(nowMs / 86400_000) % totalSlices;
  const agencyIds = AGENCIES_WITH_BOARDS.slice(
    sliceIdx * SCHEDULED_BATCH_SIZE,
    (sliceIdx + 1) * SCHEDULED_BATCH_SIZE
  ).map((a) => a.id);
  return {
    sliceIdx,
    agencyIds,
    includeOpenGoKr: sliceIdx === 0,
  };
}

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function splitParam(val: string | null): string[] {
  if (!val) return [];
  return val
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

function hasText(val: string | undefined): boolean {
  return Boolean(val && val.trim().length > 0);
}

function createWatchDispatcher(env: WorkerEnv) {
  return async (agenciesCsv: string) => {
    const res = await dispatchGithubBulkCrawl(env, {
      agencies: agenciesCsv,
      maxPages: 2,
      maxDocsPerAgency: 20,
    });
    if (res.status === 200 && 'dispatched' in res.body) {
      return {
        dispatched: true,
        actionsUrl: res.body.actionsUrl,
      };
    }
    return {
      dispatched: false,
      detail: 'detail' in res.body ? res.body.detail : `HTTP ${res.status}`,
    };
  };
}

async function handleApiRequest(
  request: Request,
  env: WorkerEnv,
  url: URL
): Promise<Response> {
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (path === '/health' && method === 'GET') {
    const r2Live = Boolean(env.FILES_BUCKET);
    return jsonResponse({
      status: 'ok',
      runtime: 'cloudflare-workers',
      modes: {
        gcs: r2Live ? 'live' : 'local_fallback',
        r2: r2Live ? 'live' : 'unconfigured',
        firestore: 'live',
        d1: 'live',
        geminiFileSearch: hasText(env.GEMINI_API_KEY) ? 'live' : 'local_fallback',
        lawApi: hasText(env.LAW_API_OC) ? 'live' : 'seed_fallback',
        telegram: hasText(env.TELEGRAM_BOT_TOKEN) ? 'live' : 'dry_run',
        githubDispatch: hasText(env.GITHUB_DISPATCH_TOKEN)
          ? 'live'
          : 'unconfigured',
      },
    });
  }

  if (path === '/api/agencies' && method === 'GET') {
    return jsonResponse(AGENCIES);
  }

  if (path === '/api/guidelines' && method === 'GET') {
    const allDocs = await loadAllGuidelines(env.DB);
    const activeOnlyParam = url.searchParams.get('activeOnly');
    const activeOnly = activeOnlyParam === null ? true : activeOnlyParam !== 'false';
    const rawSort = url.searchParams.get('sortBy');
    const sortBy: SortOption =
      rawSort === 'relevance' || rawSort === 'agency' ? rawSort : 'latest';

    const years = splitParam(url.searchParams.get('years'))
      .map((y) => Number(y))
      .filter((n) => Number.isFinite(n));

    const results = filterAndRankGuidelines(allDocs, {
      query: url.searchParams.get('q') ?? '',
      agencyIds: splitParam(url.searchParams.get('agencyIds')),
      categories: splitParam(url.searchParams.get('categories')) as GuidelineCategory[],
      years,
      formats: splitParam(url.searchParams.get('formats')) as FileFormat[],
      sourceChannels: splitParam(url.searchParams.get('sourceChannels')) as SourceChannel[],
      activeOnly,
      sortBy,
    });
    return jsonResponse(results);
  }

  const signedMatch = path.match(/^\/api\/guidelines\/([^/]+)\/signed-url$/);
  if (signedMatch && method === 'POST') {
    const docId = decodeURIComponent(signedMatch[1]);
    const built = await buildSignedUrlResponse(docId, url.origin, env.DB, env);
    if (!built) {
      return jsonResponse({ detail: `문서를 찾을 수 없습니다: ${docId}` }, 404);
    }
    return jsonResponse(built.payload);
  }

  const downloadMatch = path.match(/^\/api\/guidelines\/([^/]+)\/download$/);
  if (downloadMatch && method === 'GET') {
    const docId = decodeURIComponent(downloadMatch[1]);
    const doc = await getGuidelineById(env.DB, docId);
    if (!doc) {
      return jsonResponse({ detail: `문서를 찾을 수 없습니다: ${docId}` }, 404);
    }

    const expiresParam = url.searchParams.get('expires');
    const sigParam = url.searchParams.get('sig');
    if (expiresParam !== null || sigParam !== null) {
      const expiresTs = expiresParam !== null ? Number(expiresParam) : null;
      const valid = await verifyDownloadToken(
        doc.id,
        doc.sha256Short,
        expiresTs,
        sigParam,
        env.CRAWL_ADMIN_TOKEN ?? ''
      );
      if (!valid) {
        return jsonResponse(
          { detail: '서명된 다운로드 링크가 유효하지 않거나 만료되었습니다.' },
          403
        );
      }
    }

    const r2OriginalKey = resolveR2Key(doc.gcsPath);
    if (env.FILES_BUCKET && r2OriginalKey) {
      try {
        const obj = await env.FILES_BUCKET.get(r2OriginalKey);
        if (obj) {
          return new Response(obj.body, {
            status: 200,
            headers: {
              'Content-Type': contentTypeForFormat(doc.fileFormat),
              'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(doc.fileName)}`,
              'Content-Length': String(obj.size),
              'X-Storage-Source': 'cloudflare-r2',
              ...CORS_HEADERS,
            },
          });
        }
      } catch {
        // Fall through to upstream proxy when R2 object read fails
      }
    }

    const isProxyableOriginal =
      doc.extractionEngine.startsWith('cf-workers') ||
      doc.gcsPath.startsWith('d1://eduguide-db/python-bulk/') ||
      (doc.sourceChannel === 'open_go_kr_full' && Boolean(doc.pdfGcsPath));

    if (isProxyableOriginal) {
      try {
        const safeUrl = assertPublicUrl(doc.sourceUrl);
        const originReferer = `${new URL(safeUrl).origin}/`;
        const upstream = await fetchWithUpstreamTimeout(safeUrl, {
          redirect: 'follow',
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; EduGuidePublicCrawler/1.0)',
            Referer: originReferer,
          },
        });
        if (upstream.ok && upstream.body) {
          assertPublicUrl(upstream.url || safeUrl);
          return new Response(upstream.body, {
            status: 200,
            headers: {
              'Content-Type': contentTypeForFormat(doc.fileFormat),
              'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(doc.fileName)}`,
              'X-Storage-Source': 'upstream-proxy',
              ...CORS_HEADERS,
            },
          });
        }
      } catch {
        // Fallback to extracted text when upstream file is unreachable or times out
      }
    }

    const txtContent = buildSignedTxtContent(doc);
    return new Response(txtContent, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="${doc.id}_extracted.txt"`,
        'X-Download-Fallback': 'extracted-text',
        'X-Storage-Source': 'd1-extracted-text',
        ...CORS_HEADERS,
      },
    });
  }

  const pdfMatch = path.match(/^\/api\/guidelines\/([^/]+)\/pdf$/);
  if (pdfMatch && (method === 'GET' || method === 'HEAD')) {
    const docId = decodeURIComponent(pdfMatch[1]);
    const doc = await getGuidelineById(env.DB, docId);
    if (!doc) {
      return jsonResponse({ detail: `문서를 찾을 수 없습니다: ${docId}` }, 404);
    }

    const r2PdfKey = resolveR2Key(doc.pdfGcsPath);
    if (env.FILES_BUCKET && r2PdfKey) {
      try {
        if (method === 'HEAD') {
          const headObj = await env.FILES_BUCKET.head(r2PdfKey);
          if (headObj) {
            return new Response(null, {
              status: 200,
              headers: {
                'Content-Type': 'application/pdf',
                'Content-Disposition': `inline; filename="${doc.id}.pdf"`,
                'Content-Length': String(headObj.size),
                'X-Storage-Source': 'cloudflare-r2',
                ...CORS_HEADERS,
              },
            });
          }
        } else {
          const obj = await env.FILES_BUCKET.get(r2PdfKey);
          if (obj) {
            return new Response(obj.body, {
              status: 200,
              headers: {
                'Content-Type': 'application/pdf',
                'Content-Disposition': `inline; filename="${doc.id}.pdf"`,
                'Content-Length': String(obj.size),
                'X-Storage-Source': 'cloudflare-r2',
                ...CORS_HEADERS,
              },
            });
          }
        }
      } catch {
        // Fall through to HTTP PDF URL proxy
      }
    }

    const candidatePdfUrl =
      doc.pdfGcsPath && /^https?:\/\//i.test(doc.pdfGcsPath)
        ? doc.pdfGcsPath
        : (doc.extractionEngine.startsWith('cf-workers') ||
              doc.gcsPath.startsWith('d1://eduguide-db/python-bulk/')) &&
            doc.fileFormat === 'pdf'
          ? doc.sourceUrl
          : null;

    if (!candidatePdfUrl) {
      return jsonResponse(
        { detail: '변환된 PDF 바이너리가 아직 저장되지 않았습니다.' },
        404
      );
    }

    try {
      const safePdfUrl = assertPublicUrl(candidatePdfUrl);
      const originReferer = `${new URL(safePdfUrl).origin}/`;
      const upstream = await fetchWithUpstreamTimeout(safePdfUrl, {
        method,
        redirect: 'follow',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; EduGuidePublicCrawler/1.0)',
          Referer: originReferer,
        },
      });
      if (!upstream.ok) {
        return jsonResponse(
          { detail: '변환된 PDF 바이너리를 불러올 수 없습니다.' },
          404
        );
      }
      assertPublicUrl(upstream.url || safePdfUrl);
      const headers: Record<string, string> = {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${doc.id}.pdf"`,
        'X-Storage-Source': 'upstream-proxy',
        ...CORS_HEADERS,
      };
      const lenHeader = upstream.headers.get('content-length');
      if (lenHeader) headers['Content-Length'] = lenHeader;
      return new Response(method === 'HEAD' ? null : upstream.body, {
        status: 200,
        headers,
      });
    } catch {
      return jsonResponse(
        { detail: '변환된 PDF 바이너리가 아직 저장되지 않았습니다.' },
        404
      );
    }
  }

  const detailMatch = path.match(/^\/api\/guidelines\/([^/]+)$/);
  if (detailMatch && method === 'GET') {
    const docId = decodeURIComponent(detailMatch[1]);
    const doc = await getGuidelineById(env.DB, docId);
    if (!doc) {
      return jsonResponse({ detail: `문서를 찾을 수 없습니다: ${docId}` }, 404);
    }
    return jsonResponse(doc);
  }

  if (path === '/api/rag/ask' && method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      query?: string;
      includeDeprecated?: boolean;
    };
    const answer = await askGeminiRag(
      env.DB,
      env,
      String(body.query ?? ''),
      Boolean(body.includeDeprecated)
    );
    return jsonResponse(answer);
  }

  if (path === '/api/laws/bundles' && method === 'GET') {
    return jsonResponse(MOCK_LAW_BUNDLES);
  }

  if (path === '/api/laws/ordinances' && method === 'GET') {
    const agencyId = url.searchParams.get('agencyId') ?? '';
    const kind = url.searchParams.get('kind') ?? '';
    const q = url.searchParams.get('q') ?? '';
    const limit = Number(url.searchParams.get('limit') ?? '50') || 50;
    const refresh =
      url.searchParams.get('refresh') === '1' ||
      url.searchParams.get('refresh') === 'true';

    let liveOverride: EducationOrdinance[] | undefined;
    if (refresh) {
      try {
        const fetched = await fetchRecentOrdinancesFromElis({
          agencyId: agencyId && agencyId !== 'all' ? agencyId : undefined,
          query: q || undefined,
          pageSize: 50,
        });
        if (fetched.length > 0) {
          liveOverride = fetched;
          try {
            await upsertOrdinances(env.DB, fetched);
          } catch {
            // Serve fetched live ordinances even if D1 table isn't migrated yet
          }
        }
      } catch {
        // Ignore network fetch failure and serve cached/seed D1 ordinances
      }
    }

    const result = await queryOrdinances(
      env.DB,
      { agencyId, kind, q, limit },
      liveOverride
    );
    return jsonResponse(result);
  }

  if (path === '/api/laws/search' && method === 'GET') {
    const query = url.searchParams.get('query') ?? '';
    const rawTarget = url.searchParams.get('target');
    const target =
      rawTarget === 'admrul' || rawTarget === 'ordin' ? rawTarget : 'law';
    const result = await searchLawsProxy(env.DB, env, query, target);
    return jsonResponse(result);
  }

  const lawServiceMatch = path.match(/^\/api\/laws\/service\/([^/]+)\/([^/]+)$/);
  if (lawServiceMatch && method === 'GET') {
    const rawTarget = decodeURIComponent(lawServiceMatch[1]);
    const lawId = decodeURIComponent(lawServiceMatch[2]);
    const target =
      rawTarget === 'thdCmp' ||
      rawTarget === 'admrul' ||
      rawTarget === 'ordin'
        ? rawTarget
        : 'law';
    const detail = await fetchLawServiceProxy(env.DB, env, target, lawId);
    return jsonResponse(detail);
  }

  if (path === '/api/batch/summary' && method === 'GET') {
    const summary = await getBatchSummary(env.DB);
    return jsonResponse(summary);
  }

  if (path === '/api/crawl/realtime' && method === 'POST') {
    if (!isAllowedRealtimeOrigin(request, url, env)) {
      return jsonResponse({ detail: '허용되지 않은 요청 출처(Origin)입니다.' }, 403);
    }

    const parsedJson = await request.json().catch(() => null);
    const body = (parsedJson && typeof parsedJson === 'object' ? parsedJson : {}) as {
      agencyIds?: unknown;
      maxDocsPerAgency?: unknown;
      maxPages?: unknown;
      query?: unknown;
    };

    const validIds = new Set(AGENCIES_WITH_BOARDS.map((a) => a.id));
    const requestedIds = Array.isArray(body.agencyIds)
      ? Array.from(
          new Set(
            body.agencyIds
              .filter((x): x is string => typeof x === 'string')
              .map((x) => x.trim())
              .filter((x) => validIds.has(x))
          )
        )
      : [];
    const agencyIds = (requestedIds.length > 0
      ? requestedIds
      : ['moe', 'seoul', 'busan']
    ).slice(0, REALTIME_MAX_AGENCIES);
    const maxDocsPerAgency = Math.min(
      4,
      Math.max(1, Math.floor(Number(body.maxDocsPerAgency) || 3))
    );
    const maxPages = Math.min(2, Math.max(1, Math.floor(Number(body.maxPages) || 2)));
    const query =
      typeof body.query === 'string' && body.query.trim()
        ? body.query.trim().slice(0, 80)
        : undefined;

    const nowMs = Date.now();
    const runnableIds: string[] = [];
    const cooldownSkippedAgencies: string[] = [];
    let maxRetryAfterSec = 0;
    for (const agencyId of agencyIds) {
      const remainingMs = await getRealtimeCooldownRemainingMs(
        env.DB,
        agencyId,
        nowMs
      );
      if (remainingMs > 0) {
        cooldownSkippedAgencies.push(agencyId);
        maxRetryAfterSec = Math.max(maxRetryAfterSec, Math.ceil(remainingMs / 1000));
      } else {
        runnableIds.push(agencyId);
      }
    }

    if (runnableIds.length === 0) {
      return jsonResponse(
        {
          detail: `선택한 기관은 방금 실시간 수집을 완료했습니다. 약 ${maxRetryAfterSec}초 후 다시 시도해 주세요.`,
          retryAfterSeconds: maxRetryAfterSec,
          cooldownAgencyIds: cooldownSkippedAgencies,
        },
        429,
        { 'Retry-After': String(maxRetryAfterSec) }
      );
    }

    for (const agencyId of runnableIds) {
      await setRealtimeCooldown(env.DB, agencyId, nowMs + REALTIME_CRAWL_COOLDOWN_MS);
    }

    const result = await runCrawlPipeline(env.DB, env, {
      dryRun: false,
      agencyIds: runnableIds,
      maxDocsPerAgency,
      maxPages,
      ...(query ? { query } : {}),
      includeOpenGoKr: false,
    });
    return jsonResponse({
      ...result,
      cooldownSkippedAgencies,
      cooldownSeconds: Math.round(REALTIME_CRAWL_COOLDOWN_MS / 1000),
    });
  }

  if (path === '/api/crawl/run' && method === 'POST') {
    const tokenOk = await timingSafeVerify(
      request.headers.get('X-Crawl-Token'),
      env.CRAWL_ADMIN_TOKEN
    );
    if (!tokenOk) {
      return jsonResponse({ detail: '유효하지 않은 수집 실행 토큰입니다.' }, 403);
    }

    const payload = (await request.json().catch(() => ({}))) as CrawlRunRequest;
    const result = await runCrawlPipeline(env.DB, env, payload);
    return jsonResponse(result);
  }

  if (path === '/api/admin/guidelines/bulk-upsert' && method === 'POST') {
    const tokenOk = await timingSafeVerify(
      request.headers.get('X-Crawl-Token'),
      env.CRAWL_ADMIN_TOKEN
    );
    if (!tokenOk) {
      return jsonResponse({ detail: '유효하지 않은 수집 실행 토큰입니다.' }, 403);
    }

    const body = (await request.json().catch(() => null)) as {
      documents?: unknown;
      batchSummary?: CrawlBatchSummary;
    } | null;

    if (!body || !Array.isArray(body.documents)) {
      return jsonResponse({ detail: 'documents 배열 필드가 필요합니다.' }, 400);
    }
    if (body.documents.length > 50) {
      return jsonResponse(
        { detail: '요청당 최대 50건까지만 일괄 적재할 수 있습니다.' },
        400
      );
    }

    const candidateSourceUrls: string[] = [];
    for (const rawItem of body.documents) {
      const candidate = (rawItem ?? {}) as Partial<GuidelineDocument>;
      if (typeof candidate.sourceUrl === 'string' && candidate.sourceUrl.trim()) {
        const rawUrl = candidate.sourceUrl.trim();
        candidateSourceUrls.push(rawUrl);
        try {
          candidateSourceUrls.push(assertPublicUrl(rawUrl));
        } catch {
          // URL validation errors are collected per-document in rejected[] below
        }
      }
    }
    const existingIdBySourceUrl = await findGuidelineIdsBySourceUrls(
      env.DB,
      candidateSourceUrls
    );

    let upserted = 0;
    let supersededCount = 0;
    const rejected: Array<{ id?: string; reason: string }> = [];

    for (const rawItem of body.documents) {
      const candidate = (rawItem ?? {}) as Partial<GuidelineDocument>;
      const reqId = typeof candidate.id === 'string' ? candidate.id.trim() : '';
      const title = typeof candidate.title === 'string' ? candidate.title.trim() : '';
      const agencyId =
        typeof candidate.agencyId === 'string' ? candidate.agencyId.trim() : '';
      const sourceUrl =
        typeof candidate.sourceUrl === 'string' ? candidate.sourceUrl.trim() : '';
      const fileName =
        typeof candidate.fileName === 'string' ? candidate.fileName.trim() : '';
      const fileFormat = candidate.fileFormat;
      const sha256Short =
        typeof candidate.sha256Short === 'string' ? candidate.sha256Short.trim() : '';

      if (
        !reqId ||
        !title ||
        !agencyId ||
        !sourceUrl ||
        !fileName ||
        !sha256Short ||
        (fileFormat !== 'hwpx' && fileFormat !== 'hwp' && fileFormat !== 'pdf')
      ) {
        rejected.push({
          id: reqId || undefined,
          reason: '필수 메타데이터 누락 또는 지원하지 않는 파일 형식',
        });
        continue;
      }

      let safeSourceUrl: string;
      let safePdfUrl: string | null = candidate.pdfGcsPath ?? null;
      try {
        safeSourceUrl = assertPublicUrl(sourceUrl);
        if (typeof safePdfUrl === 'string' && safePdfUrl.trim().startsWith('http')) {
          safePdfUrl = assertPublicUrl(safePdfUrl);
        }
      } catch (err) {
        rejected.push({
          id: reqId,
          reason: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      const matchedExistingId = existingIdBySourceUrl.get(safeSourceUrl);
      const targetId = matchedExistingId || reqId;
      const sanitizedSections = Array.isArray(candidate.sections)
        ? candidate.sections.slice(0, 12).map((sec, idx) => ({
            id:
              typeof sec.id === 'string' && sec.id.trim()
                ? sec.id.trim()
                : `${targetId}-s${idx + 1}`,
            clauseNumber: String(sec.clauseNumber ?? `조항 ${idx + 1}`),
            title: String(sec.title ?? title),
            page: Number.isFinite(Number(sec.page)) ? Math.max(1, Number(sec.page)) : 1,
            content: String(sec.content ?? '').slice(0, 3000),
            ...(sec.table ? { table: sec.table } : {}),
          }))
        : [];

      const sanitizedDoc: GuidelineDocument = {
        ...(candidate as GuidelineDocument),
        id: targetId,
        title,
        agencyId,
        sourceUrl: safeSourceUrl,
        fileName,
        fileFormat,
        sha256Short,
        pdfGcsPath: safePdfUrl,
        sections: sanitizedSections,
      };

      await upsertGuideline(env.DB, sanitizedDoc);
      const superseded = await applyLifecycleSuperseding(env.DB, sanitizedDoc);
      existingIdBySourceUrl.set(safeSourceUrl, sanitizedDoc.id);
      upserted += 1;
      supersededCount += superseded.length;
    }

    if (body.batchSummary) {
      await saveBatchSummary(env.DB, body.batchSummary);
    }

    const totalDocs = await countGuidelines(env.DB);
    return jsonResponse({ upserted, supersededCount, rejected, totalDocs });
  }

  if (path === '/api/admin/ordinances/bulk-upsert' && method === 'POST') {
    const tokenOk = await timingSafeVerify(
      request.headers.get('X-Crawl-Token'),
      env.CRAWL_ADMIN_TOKEN
    );
    if (!tokenOk) {
      return jsonResponse({ detail: '유효하지 않은 수집 실행 토큰입니다.' }, 403);
    }

    const body = (await request.json().catch(() => null)) as {
      ordinances?: unknown;
    } | null;
    if (!body || !Array.isArray(body.ordinances)) {
      return jsonResponse({ detail: 'ordinances 배열 필드가 필요합니다.' }, 400);
    }
    if (body.ordinances.length > 100) {
      return jsonResponse(
        { detail: '요청당 최대 100건까지만 일괄 적재할 수 있습니다.' },
        400
      );
    }

    const validItems: EducationOrdinance[] = [];
    const rejected: Array<{ id?: string; reason: string }> = [];

    for (const rawItem of body.ordinances) {
      const candidate = (rawItem ?? {}) as Partial<EducationOrdinance>;
      const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
      const agencyId =
        typeof candidate.agencyId === 'string' ? candidate.agencyId.trim() : '';
      const agencyName =
        typeof candidate.agencyName === 'string' ? candidate.agencyName.trim() : '';
      const title =
        typeof candidate.title === 'string' ? candidate.title.trim() : '';
      const lawGoKrUrl =
        typeof candidate.lawGoKrUrl === 'string'
          ? candidate.lawGoKrUrl.trim()
          : '';
      const elisUrl =
        typeof candidate.elisUrl === 'string' ? candidate.elisUrl.trim() : '';

      if (!id || !agencyId || !agencyName || !title || !lawGoKrUrl) {
        rejected.push({ id: id || undefined, reason: '필수 자치법규 필드 누락' });
        continue;
      }

      try {
        const safeLawUrl = assertPublicUrl(lawGoKrUrl);
        const safeElisUrl = elisUrl
          ? assertPublicUrl(elisUrl)
          : `https://www.elis.go.kr/edulaw/eduLawList?srchKwd=${encodeURIComponent(title)}`;
        validItems.push({
          id,
          agencyId,
          agencyName,
          title,
          ordinanceKind:
            typeof candidate.ordinanceKind === 'string' && candidate.ordinanceKind.trim()
              ? candidate.ordinanceKind.trim()
              : '기타',
          promulgationDate:
            typeof candidate.promulgationDate === 'string'
              ? candidate.promulgationDate.trim()
              : '',
          revisionType:
            typeof candidate.revisionType === 'string'
              ? candidate.revisionType.trim()
              : '기타',
          mstId:
            typeof candidate.mstId === 'string' && candidate.mstId.trim()
              ? candidate.mstId.trim()
              : id,
          lawGoKrUrl: safeLawUrl,
          elisUrl: safeElisUrl,
          collectedAt:
            typeof candidate.collectedAt === 'string' && candidate.collectedAt.trim()
              ? candidate.collectedAt.trim()
              : new Date().toISOString().slice(0, 10),
        });
      } catch (err) {
        rejected.push({
          id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    try {
      const upserted = await upsertOrdinances(env.DB, validItems);
      const totalOrdinances = await countOrdinances(env.DB);
      return jsonResponse({ upserted, rejected, totalOrdinances });
    } catch (err) {
      return jsonResponse(
        {
          detail: '자치법규 D1 일괄 적재에 실패했습니다.',
          error: err instanceof Error ? err.message : String(err),
        },
        500
      );
    }
  }

  if (path === '/api/admin/bulk-crawl/dispatch' && method === 'POST') {
    const tokenOk = await timingSafeVerify(
      request.headers.get('X-Crawl-Token'),
      env.CRAWL_ADMIN_TOKEN
    );
    if (!tokenOk) {
      return jsonResponse({ detail: '유효하지 않은 수집 실행 토큰입니다.' }, 403);
    }

    const rawText = await request.text();
    let dispatchBody: BulkCrawlDispatchRequest = {};
    if (rawText.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return jsonResponse({ detail: '잘못된 JSON 요청 본문입니다.' }, 400);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return jsonResponse({ detail: '요청 본문은 JSON 객체여야 합니다.' }, 400);
      }
      dispatchBody = parsed as BulkCrawlDispatchRequest;
    }

    const result = await dispatchGithubBulkCrawl(env, dispatchBody);
    return jsonResponse(result.body, result.status);
  }

  if (path === '/api/admin/bulk-crawl/status' && method === 'GET') {
    const tokenOk = await timingSafeVerify(
      request.headers.get('X-Crawl-Token'),
      env.CRAWL_ADMIN_TOKEN
    );
    if (!tokenOk) {
      return jsonResponse({ detail: '유효하지 않은 수집 실행 토큰입니다.' }, 403);
    }

    const result = await fetchGithubBulkCrawlStatus(env);
    return jsonResponse(result.body, result.status);
  }

  if (path === '/api/admin/board-health/report' && method === 'POST') {
    const tokenOk = await timingSafeVerify(
      request.headers.get('X-Crawl-Token'),
      env.CRAWL_ADMIN_TOKEN
    );
    if (!tokenOk) {
      return jsonResponse({ detail: '유효하지 않은 수집 실행 토큰입니다.' }, 403);
    }

    const body = (await request.json().catch(() => null)) as {
      reports?: unknown;
    } | null;
    if (!body || !Array.isArray(body.reports)) {
      return jsonResponse({ detail: 'reports 배열 필드가 필요합니다.' }, 400);
    }
    if (body.reports.length > 250) {
      return jsonResponse(
        { detail: '요청당 최대 250개 게시판 리포트까지만 저장할 수 있습니다.' },
        400
      );
    }

    const validReports: BoardHealthReportItem[] = [];
    for (const raw of body.reports) {
      const item = (raw ?? {}) as Partial<BoardHealthReportItem>;
      const boardUrl = typeof item.boardUrl === 'string' ? item.boardUrl.trim() : '';
      const agencyId = typeof item.agencyId === 'string' ? item.agencyId.trim() : '';
      const boardName =
        typeof item.boardName === 'string' && item.boardName.trim()
          ? item.boardName.trim()
          : `${agencyId} 공개 자료실`;
      if (!boardUrl || !agencyId) continue;

      let safeBoardUrl: string;
      let safeTopPostUrl: string | null = null;
      try {
        safeBoardUrl = assertPublicUrl(boardUrl);
        if (typeof item.topPostUrl === 'string' && item.topPostUrl.trim()) {
          safeTopPostUrl = assertPublicUrl(item.topPostUrl.trim());
        }
      } catch {
        continue;
      }

      validReports.push({
        boardUrl: safeBoardUrl,
        agencyId,
        boardName,
        itemCount: Math.max(0, Math.trunc(Number(item.itemCount) || 0)),
        errorMessage:
          typeof item.errorMessage === 'string' && item.errorMessage.trim()
            ? item.errorMessage.trim()
            : null,
        topPostUrl: safeTopPostUrl,
        checkedAt:
          typeof item.checkedAt === 'string' && item.checkedAt.trim()
            ? item.checkedAt.trim()
            : undefined,
      });
    }

    const recorded = await recordBoardHealthBatch(env.DB, validReports);
    return jsonResponse({ ok: true, recorded });
  }

  if (path === '/api/board-health' && method === 'GET') {
    const agencyId = url.searchParams.get('agencyId')?.trim() || undefined;
    const onlyIssues =
      url.searchParams.get('onlyIssues') === '1' ||
      url.searchParams.get('onlyIssues') === 'true';
    const summary = await getBoardHealthSummary(env.DB, ALL_KNOWN_BOARDS, {
      agencyId,
      onlyIssues,
    });
    return jsonResponse(summary);
  }

  if (path === '/api/admin/board-watch/run' && method === 'POST') {
    const tokenOk = await timingSafeVerify(
      request.headers.get('X-Crawl-Token'),
      env.CRAWL_ADMIN_TOKEN
    );
    if (!tokenOk) {
      return jsonResponse({ detail: '유효하지 않은 수집 실행 토큰입니다.' }, 403);
    }

    const body = (await request.json().catch(() => ({}))) as {
      maxBoards?: number;
      triggerDispatch?: boolean;
      agencyIds?: string[];
    };
    const result = await runLightweightBoardWatch(env.DB, env, {
      maxBoards: body?.maxBoards,
      triggerDispatch: body?.triggerDispatch ?? true,
      agencyIds: Array.isArray(body?.agencyIds) ? body.agencyIds : undefined,
      onTriggerDispatch: createWatchDispatcher(env),
    });
    return jsonResponse(result);
  }

  const fileUploadMatch = path.match(/^\/api\/admin\/files\/([^/]+)$/);
  if (fileUploadMatch && method === 'PUT') {
    const tokenOk = await timingSafeVerify(
      request.headers.get('X-Crawl-Token'),
      env.CRAWL_ADMIN_TOKEN
    );
    if (!tokenOk) {
      return jsonResponse({ detail: '유효하지 않은 수집 실행 토큰입니다.' }, 403);
    }

    if (!env.FILES_BUCKET) {
      return jsonResponse(
        {
          detail:
            'R2 버킷(FILES_BUCKET)이 아직 연결되지 않았습니다. Cloudflare 대시보드에서 R2 활성화 후 scripts/setup-r2-storage.ps1를 실행해 주세요.',
        },
        503
      );
    }

    const docId = decodeURIComponent(fileUploadMatch[1]);
    const doc = await getGuidelineById(env.DB, docId);
    if (!doc) {
      return jsonResponse({ detail: `문서를 찾을 수 없습니다: ${docId}` }, 404);
    }

    const kind = url.searchParams.get('kind') === 'pdf' ? 'pdf' : 'original';
    const buf = await request.arrayBuffer();
    if (buf.byteLength === 0) {
      return jsonResponse({ detail: '업로드할 파일 본문이 비어 있습니다.' }, 400);
    }
    if (buf.byteLength > MAX_R2_UPLOAD_BYTES) {
      return jsonResponse(
        { detail: '파일 크기가 25MB R2 업로드 제한을 초과했습니다.' },
        413
      );
    }

    const r2Key =
      kind === 'pdf'
        ? `pdf/${doc.agencyId}/${doc.year}/${doc.id}.pdf`
        : `originals/${doc.agencyId}/${doc.year}/${doc.id}.${doc.fileFormat}`;
    const contentType =
      kind === 'pdf' ? 'application/pdf' : contentTypeForFormat(doc.fileFormat);

    await env.FILES_BUCKET.put(r2Key, buf, {
      httpMetadata: { contentType },
      customMetadata: {
        docId: doc.id,
        agencyId: doc.agencyId,
        fileName: doc.fileName,
      },
    });

    const r2Uri = `r2://eduguide-files/${r2Key}`;
    const updatedDoc: GuidelineDocument =
      kind === 'pdf'
        ? {
            ...doc,
            pdfGcsPath: r2Uri,
            pdfConverted: true,
          }
        : {
            ...doc,
            gcsPath: r2Uri,
            fileSizeKB: Math.max(1, Math.round(buf.byteLength / 1024)),
            ...(doc.fileFormat === 'pdf'
              ? { pdfGcsPath: r2Uri, pdfConverted: true }
              : {}),
          };

    await upsertGuideline(env.DB, updatedDoc);
    return jsonResponse({
      ok: true,
      docId: doc.id,
      kind,
      r2Key,
      gcsPath: updatedDoc.gcsPath,
      pdfGcsPath: updatedDoc.pdfGcsPath,
      sizeBytes: buf.byteLength,
    });
  }

  if (path === '/api/telegram/simulate' && method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { query?: string };
    const query = String(body.query ?? '').trim();
    if (!query) {
      return jsonResponse({ detail: 'query 필드가 필요합니다.' }, 400);
    }
    const baseWebUrl = (env.WEBAPP_PUBLIC_URL ?? url.origin).trim() || url.origin;
    const reply = await simulateTelegramReply(env.DB, env, query, baseWebUrl);
    return jsonResponse(reply);
  }

  if (path === '/webhook/telegram' && method === 'POST') {
    const secretOk = await timingSafeVerify(
      request.headers.get('X-Telegram-Bot-Api-Secret-Token'),
      env.TELEGRAM_WEBHOOK_SECRET
    );
    if (!secretOk) {
      return jsonResponse({ detail: 'Invalid Telegram webhook secret' }, 403);
    }

    const update = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const baseWebUrl = (env.WEBAPP_PUBLIC_URL ?? url.origin).trim() || url.origin;
    const outcome = await handleTelegramWebhook(env.DB, env, update, baseWebUrl);
    return jsonResponse(outcome);
  }

  return jsonResponse({ detail: `Not Found: ${path}` }, 404);
}

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    _ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);
    try {
      const isApiRoute =
        url.pathname === '/health' ||
        url.pathname.startsWith('/api/') ||
        url.pathname.startsWith('/webhook/');

      if (isApiRoute) {
        console.log(
          JSON.stringify({
            message: 'api_request',
            method: request.method,
            path: url.pathname,
          })
        );
        return await handleApiRequest(request, env, url);
      }

      if (env.ASSETS) {
        return await env.ASSETS.fetch(request);
      }

      return new Response('Not Found', { status: 404 });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(
        JSON.stringify({
          message: 'worker_unhandled_error',
          path: url.pathname,
          error: errMsg,
        })
      );
      return jsonResponse({ detail: 'Internal Server Error', error: errMsg }, 500);
    }
  },

  async scheduled(
    controller: ScheduledController,
    env: WorkerEnv,
    ctx: ExecutionContext
  ): Promise<void> {
    if (controller.cron?.trim() === '30 * * * *') {
      ctx.waitUntil(
        runLightweightBoardWatch(env.DB, env, {
          maxBoards: 36,
          triggerDispatch: true,
          onTriggerDispatch: createWatchDispatcher(env),
        }).then((res) => {
          console.log(
            JSON.stringify({
              message: 'board_watch_completed',
              cron: controller.cron,
              checkedBoards: res.checkedBoards,
              changedAgencies: res.changedAgencies,
              dispatched: res.dispatched,
              dispatchReason: res.dispatchReason,
            })
          );
        })
      );
      return;
    }

    const { sliceIdx, agencyIds, includeOpenGoKr } = resolveScheduledSlice(
      controller.cron
    );

    ctx.waitUntil(
      runCrawlPipeline(env.DB, env, {
        dryRun: false,
        agencyIds,
        maxDocsPerAgency: 2,
        includeOpenGoKr,
      }).then((res) => {
        console.log(
          JSON.stringify({
            message: 'scheduled_crawl_completed',
            cron: controller.cron ?? 'manual',
            sliceIdx,
            agencyIds,
            batchId: res.batchId,
            ingested: res.documentsIngested,
            errors: res.errors.length,
          })
        );
      })
    );
  },
} satisfies ExportedHandler<WorkerEnv>;
