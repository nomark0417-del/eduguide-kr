import { AGENCIES, getAgencyById, SOURCE_CHANNEL_LABELS } from '../../web/src/data/agencies';
import { MOCK_LAW_BUNDLES } from '../../web/src/data/mockLaws';
import type {
  BulkCrawlDispatchRequest,
  BulkCrawlDispatchResponse,
  BulkCrawlStatusResponse,
  EducationOrdinance,
  LawBundle,
  LawSearchResponse,
  LawSearchResultItem,
  LegalBasisCitation,
  RagAnswer,
  RagCitation,
  TelegramBotReply,
  WorkflowRunSummary,
} from '../../web/src/types/guideline';
import {
  findLegalBasisForQuery,
  normalizeKoreanSearchText,
  searchLawRows,
} from '../../web/src/utils/law';
import {
  filterAndRankGuidelines,
  findBestSnippet,
  generateRagAnswer,
} from '../../web/src/utils/search';
import { fetchRecentOrdinancesFromElis } from './crawler';
import {
  getGuidelineById,
  loadAllGuidelines,
  loadAllOrdinances,
  queryOrdinances,
  upsertOrdinances,
} from './repository';
import { assertPublicUrl, signDownloadToken } from './security';

const LAW_SEARCH_ENDPOINT = 'https://www.law.go.kr/DRF/lawSearch.do';
const LAW_SERVICE_ENDPOINT = 'https://www.law.go.kr/DRF/lawService.do';
const DEFAULT_GEMINI_MODEL = 'gemini-3.6-flash';
const GEMINI_FALLBACK_MODELS = [
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite',
] as const;

function matchBundleId(lawName: string): string | null {
  const normLawName = normalizeKoreanSearchText(lawName);
  for (const b of MOCK_LAW_BUNDLES) {
    if (
      lawName.includes(b.statuteName) ||
      b.title.includes(lawName) ||
      (normLawName.length > 0 &&
        (normLawName.includes(normalizeKoreanSearchText(b.statuteName)) ||
          normalizeKoreanSearchText(b.title).includes(normLawName)))
    ) {
      return b.id;
    }
  }
  return null;
}

function isLawApiRejectionPayload(
  data: unknown
): { result: string; msg: string } | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const obj = data as Record<string, unknown>;
  const hasLawData =
    'LawSearch' in obj ||
    'AdmRulSearch' in obj ||
    'OrdinSearch' in obj ||
    'Law' in obj ||
    'AdmRulInfo' in obj ||
    'OrdinInfo' in obj ||
    'ThdCmp' in obj;
  if (hasLawData) return null;
  if (typeof obj.result === 'string' && typeof obj.msg === 'string') {
    return { result: obj.result, msg: obj.msg };
  }
  return null;
}

export async function askGeminiRag(
  db: D1Database,
  env: Env,
  query: string,
  includeDeprecated = false
): Promise<RagAnswer> {
  const allDocs = await loadAllGuidelines(db);
  const trimmed = query.trim();

  if (!trimmed) {
    return {
      query,
      summary: '검색어를 입력하시면 현행 지침과 연계 상위 법령을 요약해 드립니다.',
      keyPoints: [],
      citations: [],
      legalBasis: [],
      excludedDeprecatedCount: 0,
      engineLabel: 'Cloudflare D1 RAG',
    };
  }

  const deprecatedMatches = filterAndRankGuidelines(
    allDocs.filter((d) => d.status === 'deprecated'),
    {
      query: trimmed,
      agencyIds: [],
      categories: [],
      years: [],
      formats: [],
      sourceChannels: [],
      activeOnly: false,
      sortBy: 'relevance',
    }
  );

  const currentMatches = filterAndRankGuidelines(allDocs, {
    query: trimmed,
    agencyIds: [],
    categories: [],
    years: [],
    formats: [],
    sourceChannels: [],
    activeOnly: !includeDeprecated,
    sortBy: 'relevance',
  });

  const legalBasis = findLegalBasisForQuery(trimmed, MOCK_LAW_BUNDLES, 3);
  const topDocs = currentMatches.slice(0, 5);
  const citations: RagCitation[] = [];
  const keyPoints: string[] = [];
  const ragContextBlocks: string[] = [];

  topDocs.forEach((doc, idx) => {
    const agency = getAgencyById(doc.agencyId);
    const snippet = findBestSnippet(doc, trimmed);
    const section =
      doc.sections.find((s) => s.id === snippet?.sectionId) ?? doc.sections[0];
    const index = idx + 1;
    const sectionId = section?.id ?? `${doc.id}-s1`;
    const clauseNumber = section?.clauseNumber ?? '요약';
    const sectionTitle = section?.title ?? doc.title;
    const page = section?.page ?? 1;
    const excerptText = snippet?.text ?? doc.summary;

    citations.push({
      index,
      docId: doc.id,
      docTitle: doc.title,
      agencyShortName: agency.shortName,
      year: doc.year,
      sectionId,
      clauseNumber,
      page,
      excerpt: excerptText,
    });

    keyPoints.push(
      `[${index}] ${agency.shortName}(${doc.year}) · ${clauseNumber} ${sectionTitle} (p.${page}): ${excerptText}`
    );

    const richBody = (section?.content || doc.summary)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 600);
    let tableNote = '';
    if (section?.table) {
      const hdr = section.table.headers.slice(0, 6).join(' | ');
      const rowPreview = section.table.rows
        .slice(0, 4)
        .map((r) => r.slice(0, 6).join(' | '))
        .join(' ; ');
      tableNote = `\n  [표: ${section.table.caption}] 헤더(${hdr}) / 행(${rowPreview})`.slice(
        0,
        300
      );
    }
    ragContextBlocks.push(
      `[${index}] 기관: ${agency.name} (${doc.year}) · 문서: ${doc.title} · ${clauseNumber} ${sectionTitle} (p.${page})\n  내용: ${richBody}${tableNote}`
    );
  });

  const apiKey = (env.GEMINI_API_KEY ?? '').trim();
  const configuredModel =
    (env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL;
  const candidateModels = Array.from(
    new Set<string>([configuredModel, ...GEMINI_FALLBACK_MODELS])
  );

  if (apiKey && (topDocs.length > 0 || legalBasis.length > 0)) {
    const contextLines = [
      ...ragContextBlocks,
      ...legalBasis.map(
        (b) => `[법령] ${b.lawName} ${b.articleNumber} (${b.articleTitle}): ${b.summary}`
      ),
    ].join('\n');

    const prompt = [
      '당신은 대한민국 교육부 및 17개 시도교육청 공개 지침 안내 어시스턴트입니다.',
      '아래 제공된 현행 지침과 법령 근거만을 바탕으로 질문에 간결하고 정확하게 한국어 2~4문장으로 답하고, 인용 번호([1], [2] 등)와 기관명·기준 수치를 명확히 밝혀 주세요.',
      '근거에 없는 수치나 처분 기준을 임의로 지어내지 마세요.',
      '',
      `질의: ${trimmed}`,
      '',
      '근거 자료:',
      contextLines,
    ].join('\n');

    const body: Record<string, unknown> = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 768,
        thinkingConfig: { thinkingBudget: 0 },
      },
    };

    const fileSearchStore = (env.GEMINI_FILE_SEARCH_STORE_NAME ?? '').trim();
    if (fileSearchStore) {
      body.tools = [
        {
          file_search: {
            file_search_store_names: [fileSearchStore],
            ...(includeDeprecated
              ? {}
              : { metadata_filter: 'status != "deprecated"' }),
          },
        },
      ];
    }

    for (const candidateModel of candidateModels) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);
      try {
        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidateModel)}:generateContent`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          }
        );

        if (!resp.ok) {
          const detail = (await resp.text().catch(() => '')).slice(0, 240);
          console.error(
            JSON.stringify({
              message: 'gemini_model_attempt_failed',
              model: candidateModel,
              status: resp.status,
              detail,
            })
          );
          continue;
        }

        const json = (await resp.json()) as {
          candidates?: Array<{
            content?: { parts?: Array<{ text?: string }> };
          }>;
        };
        const liveText =
          json.candidates?.[0]?.content?.parts
            ?.map((p) => p.text ?? '')
            .join('')
            .trim() ?? '';

        if (liveText) {
          return {
            query: trimmed,
            summary: liveText,
            keyPoints,
            citations,
            legalBasis,
            excludedDeprecatedCount: deprecatedMatches.length,
            engineLabel: `Gemini (${candidateModel}) · Cloudflare D1 RAG`,
          };
        }
      } catch (err) {
        console.error(
          JSON.stringify({
            message: 'gemini_model_attempt_failed',
            model: candidateModel,
            status: 0,
            detail: (err instanceof Error ? err.message : String(err)).slice(0, 240),
          })
        );
      } finally {
        clearTimeout(timeoutId);
      }
    }
  }

  const localFallback = generateRagAnswer(trimmed, allDocs);
  if (localFallback) {
    return {
      ...localFallback,
      legalBasis,
      excludedDeprecatedCount: deprecatedMatches.length,
      engineLabel: 'Cloudflare Workers D1 폴백 엔진 · 현행 지침 우선 필터',
    };
  }

  return {
    query: trimmed,
    summary:
      '현행 공개 지침·매뉴얼에서 직접 일치하는 조항을 찾지 못했습니다. 핵심 키워드로 다시 검색해 주세요.',
    keyPoints: [],
    citations: [],
    legalBasis,
    excludedDeprecatedCount: deprecatedMatches.length,
    engineLabel: 'Cloudflare Workers D1 폴백 엔진 · 현행 지침 우선 필터',
  };
}

function parseLawSearchJson(
  payload: unknown,
  target: 'law' | 'admrul' | 'ordin'
): LawSearchResultItem[] {
  const obj = (payload ?? {}) as Record<string, unknown>;
  const container = (obj.LawSearch ??
    obj.AdmRulSearch ??
    obj.OrdinSearch ??
    obj) as Record<string, unknown>;
  let rawList =
    container.law ?? container.admrul ?? container.ordin ?? ([] as unknown[]);
  if (rawList && !Array.isArray(rawList) && typeof rawList === 'object') {
    rawList = [rawList];
  }
  if (!Array.isArray(rawList)) return [];

  const items: LawSearchResultItem[] = [];
  for (const rowAny of rawList) {
    const row = (rowAny ?? {}) as Record<string, unknown>;
    const name = String(
      row['법령명한글'] ?? row['행정규칙명'] ?? row['자치법규명'] ?? ''
    ).trim();
    if (!name) continue;
    const lawId = String(
      row['법령ID'] ?? row['행정규칙ID'] ?? row['자치법규ID'] ?? ''
    ).trim();
    const mstId = String(
      row['법령일련번호'] ??
        row['행정규칙일련번호'] ??
        row['자치법규일련번호'] ??
        ''
    ).trim();
    const detailPath = String(row['법령상세링크'] ?? '').trim();
    const lawUrl = detailPath.startsWith('/')
      ? `https://www.law.go.kr${detailPath}`
      : `https://www.law.go.kr/법령/${encodeURIComponent(name)}`;

    items.push({
      lawName: name,
      lawId: lawId || mstId,
      mstId: mstId || lawId,
      target,
      promulgationDate: String(row['공포일자'] ?? ''),
      effectiveDate: String(row['시행일자'] ?? ''),
      ministryOrAgency: String(row['소관부처명'] ?? row['지자체기관명'] ?? ''),
      lawGoKrUrl: lawUrl,
      matchedBundleId: matchBundleId(name),
    });
  }
  return items;
}

async function getCachedLawPayload<T>(
  db: D1Database,
  cacheKey: string
): Promise<T | null> {
  const nowSec = Math.floor(Date.now() / 1000);
  const row = await db
    .prepare('SELECT expires_at, payload_json FROM law_cache WHERE cache_key = ?')
    .bind(cacheKey)
    .first<{ expires_at: number; payload_json: string }>();

  if (!row || Number(row.expires_at) <= nowSec) return null;
  try {
    return JSON.parse(row.payload_json) as T;
  } catch {
    return null;
  }
}

async function setCachedLawPayload(
  db: D1Database,
  cacheKey: string,
  payload: unknown,
  ttlSeconds: number
): Promise<void> {
  const expiresAt = Math.floor(Date.now() / 1000) + Math.max(1, ttlSeconds);
  await db
    .prepare(
      `INSERT INTO law_cache (cache_key, expires_at, payload_json)
       VALUES (?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         expires_at = excluded.expires_at,
         payload_json = excluded.payload_json`
    )
    .bind(cacheKey, expiresAt, JSON.stringify(payload))
    .run();
}

export async function searchLawsProxy(
  db: D1Database,
  env: Env,
  query: string,
  target: 'law' | 'admrul' | 'ordin' = 'law'
): Promise<LawSearchResponse> {
  const cacheKey = `search:${target}:${query.trim().toLowerCase()}`;
  const cached = await getCachedLawPayload<LawSearchResponse>(db, cacheKey);
  if (cached) return cached;

  const rowMatches = searchLawRows(MOCK_LAW_BUNDLES, query);
  const seenBundles = new Set<string>();
  const matchedBundles: LawBundle[] = [];
  const seedItems: LawSearchResultItem[] = [];

  for (const m of rowMatches) {
    if (seenBundles.has(m.bundle.id)) continue;
    seenBundles.add(m.bundle.id);
    matchedBundles.push(m.bundle);
    seedItems.push({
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

  const lawOc = (env.LAW_API_OC ?? '').trim();
  const ttl = Number(env.LAW_CACHE_TTL_SECONDS ?? '3600') || 3600;
  const lawReferer =
    (env.WEBAPP_PUBLIC_URL ?? 'https://eduguide-kr.nomark0417.workers.dev').trim() ||
    'https://eduguide-kr.nomark0417.workers.dev';

  if (lawOc && query.trim()) {
    try {
      assertPublicUrl(LAW_SEARCH_ENDPOINT);
      const url = new URL(LAW_SEARCH_ENDPOINT);
      url.searchParams.set('OC', lawOc);
      url.searchParams.set('target', target);
      url.searchParams.set('type', 'JSON');
      url.searchParams.set('query', query.trim());
      url.searchParams.set('display', '20');

      const resp = await fetch(url.toString(), {
        headers: { Referer: lawReferer },
      });
      if (resp.ok) {
        const text = await resp.text();
        if (text.trim().startsWith('{') || text.trim().startsWith('[')) {
          const parsedJson = JSON.parse(text) as unknown;
          const rejection = isLawApiRejectionPayload(parsedJson);
          if (rejection) {
            console.error(
              JSON.stringify({
                message: 'law_api_auth_rejected',
                endpoint: 'lawSearch',
                result: rejection.result,
                msg: rejection.msg,
              })
            );
          } else {
            const liveItems = parseLawSearchJson(parsedJson, target);
            if (liveItems.length > 0) {
              const liveRes: LawSearchResponse = {
                query,
                target,
                sourceMode: 'live',
                items: liveItems,
                bundles: matchedBundles,
              };
              await setCachedLawPayload(db, cacheKey, liveRes, ttl);
              return liveRes;
            }
          }
        }
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          message: 'law_search_fallback',
          error: err instanceof Error ? err.message : String(err),
        })
      );
    }
  }

  let combinedItems: LawSearchResultItem[] = [...seedItems];
  let ordinLiveFromElis = false;

  if (target === 'ordin') {
    let ordRes = await queryOrdinances(db, { q: query.trim(), limit: 20 });
    if (ordRes.items.length === 0 && query.trim()) {
      try {
        const elisItems = await fetchRecentOrdinancesFromElis({
          query: query.trim(),
          pageSize: 50,
        });
        if (elisItems.length > 0) {
          await upsertOrdinances(db, elisItems);
          ordinLiveFromElis = true;
          ordRes = await queryOrdinances(db, { q: query.trim(), limit: 20 });
        }
      } catch {
        // Fallback to D1/seed cleanly
      }
    }
    const existingNames = new Set(combinedItems.map((i) => i.lawName));
    const ordItems: LawSearchResultItem[] = ordRes.items
      .filter((ord) => !existingNames.has(ord.title))
      .map((ord: EducationOrdinance) => ({
        lawName: ord.title,
        lawId: ord.mstId,
        mstId: ord.mstId,
        target: 'ordin',
        promulgationDate: ord.promulgationDate,
        effectiveDate: ord.promulgationDate,
        ministryOrAgency: ord.agencyName,
        lawGoKrUrl: ord.lawGoKrUrl,
        matchedBundleId: matchBundleId(ord.title),
      }));
    combinedItems = [...ordItems, ...combinedItems];
  }

  const seedRes: LawSearchResponse = {
    query,
    target,
    sourceMode: ordinLiveFromElis ? 'live' : 'seed',
    items: combinedItems,
    bundles: matchedBundles,
  };
  await setCachedLawPayload(db, cacheKey, seedRes, lawOc ? 30 : ttl);
  return seedRes;
}

export async function fetchLawServiceProxy(
  db: D1Database,
  env: Env,
  target: 'law' | 'thdCmp' | 'admrul' | 'ordin',
  lawId: string
): Promise<Record<string, unknown>> {
  const cacheKey = `service:${target}:${lawId}`;
  const cached = await getCachedLawPayload<Record<string, unknown>>(db, cacheKey);
  if (cached) return cached;

  const lawOc = (env.LAW_API_OC ?? '').trim();
  const ttl = Number(env.LAW_CACHE_TTL_SECONDS ?? '3600') || 3600;
  const lawReferer =
    (env.WEBAPP_PUBLIC_URL ?? 'https://eduguide-kr.nomark0417.workers.dev').trim() ||
    'https://eduguide-kr.nomark0417.workers.dev';

  if (lawOc) {
    try {
      assertPublicUrl(LAW_SERVICE_ENDPOINT);
      const url = new URL(LAW_SERVICE_ENDPOINT);
      url.searchParams.set('OC', lawOc);
      url.searchParams.set('target', target);
      url.searchParams.set('ID', lawId);
      url.searchParams.set('type', 'JSON');
      const resp = await fetch(url.toString(), {
        headers: { Referer: lawReferer },
      });
      if (resp.ok) {
        const text = await resp.text();
        const data = text.trim().startsWith('{')
          ? (JSON.parse(text) as unknown)
          : { rawXml: text };
        const rejection = isLawApiRejectionPayload(data);
        if (rejection) {
          console.error(
            JSON.stringify({
              message: 'law_api_auth_rejected',
              endpoint: 'lawService',
              result: rejection.result,
              msg: rejection.msg,
            })
          );
        } else {
          const out = { sourceMode: 'live', target, id: lawId, data };
          await setCachedLawPayload(db, cacheKey, out, ttl);
          return out;
        }
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          message: 'law_service_fallback',
          error: err instanceof Error ? err.message : String(err),
        })
      );
    }
  }

  if (target === 'ordin') {
    const ords = await loadAllOrdinances(db);
    const matchedOrd = ords.find((o) => o.mstId === lawId || o.id === lawId);
    if (matchedOrd) {
      const out = { sourceMode: 'seed', target, id: lawId, data: matchedOrd };
      await setCachedLawPayload(db, cacheKey, out, lawOc ? 30 : ttl);
      return out;
    }
  }

  for (const bundle of MOCK_LAW_BUNDLES) {
    if (bundle.lawId === lawId || bundle.mstId === lawId || bundle.id === lawId) {
      const out = { sourceMode: 'seed', target, id: lawId, data: bundle };
      await setCachedLawPayload(db, cacheKey, out, lawOc ? 30 : ttl);
      return out;
    }
  }

  return { sourceMode: 'seed', target, id: lawId, data: null };
}

export async function buildSignedUrlResponse(
  docId: string,
  originUrl: string,
  db: D1Database,
  env: Env
) {
  const doc = await getGuidelineById(db, docId);
  if (!doc) return null;

  const expiresTs = Math.floor(Date.now() / 1000) + 15 * 60;
  const expiresAt = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(expiresTs * 1000));

  const sig = await signDownloadToken(
    doc.id,
    doc.sha256Short,
    expiresTs,
    env.CRAWL_ADMIN_TOKEN ?? ''
  );

  const base = originUrl.replace(/\/+$/, '');
  const contentType =
    doc.fileFormat === 'pdf'
      ? 'application/pdf'
      : doc.fileFormat === 'hwpx'
        ? 'application/vnd.hancom.hwpx'
        : 'application/x-hwp';

  return {
    doc,
    payload: {
      docId: doc.id,
      signedUrl: `${base}/api/guidelines/${encodeURIComponent(doc.id)}/download?expires=${expiresTs}&sig=${sig}`,
      expiresAt,
      fileName: doc.fileName,
      contentType,
      downloadMode: 'local_api' as const,
    },
  };
}

function getOrdinancesForRow(rowId: string) {
  for (const bundle of MOCK_LAW_BUNDLES) {
    for (const row of bundle.rows) {
      if (row.id === rowId) return row.relatedOrdinances ?? [];
    }
  }
  return [];
}

export interface TelegramReplyWithKeyboard extends TelegramBotReply {
  inlineKeyboard: Array<Array<Record<string, unknown>>>;
}

export async function simulateTelegramReply(
  db: D1Database,
  env: Env,
  query: string,
  baseWebUrl: string
): Promise<TelegramReplyWithKeyboard> {
  const cleaned = query.startsWith('/law')
    ? query.slice('/law'.length).trim()
    : query.trim();

  const allDocs = await loadAllGuidelines(db);
  const rag = await askGeminiRag(db, env, cleaned || '학교회계 이월금', false);
  const matches = filterAndRankGuidelines(allDocs, {
    query: cleaned,
    agencyIds: [],
    categories: [],
    years: [],
    formats: [],
    sourceChannels: [],
    activeOnly: true,
    sortBy: 'relevance',
  }).slice(0, 2);

  const references = matches.map((doc) => {
    const agency = getAgencyById(doc.agencyId);
    const snippet = findBestSnippet(doc, cleaned);
    const section =
      doc.sections.find((s) => s.id === snippet?.sectionId) ?? doc.sections[0];
    return {
      docId: doc.id,
      docTitle: doc.title,
      agencyShortName: agency.shortName,
      year: doc.year,
      sectionId: section?.id ?? `${doc.id}-s1`,
      clauseNumber: section?.clauseNumber ?? '요약',
      page: section?.page ?? 1,
      sourceUrl: doc.sourceUrl,
      snippet: snippet?.text ?? doc.summary,
    };
  });

  const inlineKeyboard: Array<Array<Record<string, unknown>>> = [];
  const cleanBaseWeb = baseWebUrl.replace(/\/+$/, '');
  const legalBasis: LegalBasisCitation[] = rag.legalBasis ?? [];
  let answerText = '';

  if (references.length === 0) {
    answerText =
      '관련된 현행 공개 지침을 찾지 못했습니다.\n예시: "서울 학원 교습비 미게시 1차 처분은?", "경기 학교운영위원회 회의록 공개 기한?"';
  } else {
    const primary = references[0];
    const docObj = allDocs.find((d) => d.id === primary.docId);
    const sourceNote =
      docObj?.sourceChannel === 'open_go_kr_partial'
        ? '\n⚠️ 참고: 일부 부록은 open.go.kr 공동·간편인증 필요(부분공개)'
        : '';
    const deprecatedNote =
      rag.excludedDeprecatedCount > 0
        ? `\n🛡️ 구버전·폐지 지침 ${rag.excludedDeprecatedCount}건은 자동 제외됨`
        : '';
    const lawLine =
      legalBasis.length > 0
        ? `\n⚖️ 상위 법령: ${legalBasis[0].lawName} ${legalBasis[0].articleNumber}`
        : '';

    answerText = [
      `📌 [${primary.agencyShortName} · ${primary.year}] 근거 확인 완료`,
      `• 지침명: ${primary.docTitle}`,
      `• 해당 조항: ${primary.clauseNumber} (p.${primary.page})`,
      `• 핵심 내용: ${primary.snippet}`,
      docObj ? `• 출처 구분: ${SOURCE_CHANNEL_LABELS[docObj.sourceChannel].badgeText}` : '',
      lawLine.trimStart(),
      deprecatedNote.trimStart(),
      sourceNote.trimStart(),
    ]
      .filter(Boolean)
      .join('\n');

    inlineKeyboard.push([
      {
        text: '📄 웹앱에서 원문 열기',
        url: `${cleanBaseWeb}/?doc=${encodeURIComponent(primary.docId)}&section=${encodeURIComponent(primary.sectionId)}`,
      },
      {
        text: '📥 임시 다운로드 링크',
        callback_data: `signed:${primary.docId}`,
      },
    ]);

    if (legalBasis.length > 0) {
      const basis = legalBasis[0];
      const row2: Array<Record<string, unknown>> = [
        {
          text: '⚖️ 법령 3단 비교 보기',
          url: `${cleanBaseWeb}/?tab=law&bundle=${encodeURIComponent(basis.bundleId)}&row=${encodeURIComponent(basis.rowId)}`,
        },
      ];
      if (getOrdinancesForRow(basis.rowId).length > 0) {
        row2.push({
          text: '🏛️ 시도별 조례 비교',
          callback_data: `ordinance:${basis.rowId}`,
        });
      }
      inlineKeyboard.push(row2);
    }
  }

  const timeStr = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date());

  return {
    id: `tg-${Date.now()}`,
    query,
    answerText,
    references,
    legalBasis,
    excludedDeprecatedCount: rag.excludedDeprecatedCount,
    timestamp: timeStr,
    inlineKeyboard,
  };
}

async function sendTelegramApi(
  env: Env,
  method: string,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const token = (env.TELEGRAM_BOT_TOKEN ?? '').trim();
  if (!token) {
    return { sent: false, mode: 'dry_run', method, payload };
  }
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  return { sent: resp.ok, mode: 'live', method, response: data };
}

export async function handleTelegramWebhook(
  db: D1Database,
  env: Env,
  update: Record<string, unknown>,
  baseWebUrl: string
): Promise<Record<string, unknown>> {
  if (update.callback_query && typeof update.callback_query === 'object') {
    const cb = update.callback_query as Record<string, unknown>;
    const cbId = String(cb.id ?? '');
    const cbData = String(cb.data ?? '');
    const msgObj = cb.message as Record<string, unknown> | undefined;
    const chatObj = msgObj?.chat as Record<string, unknown> | undefined;
    const chatId = chatObj?.id;

    let replyText = '요청하신 정보를 처리했습니다.';
    if (cbData.startsWith('signed:')) {
      const docId = cbData.slice('signed:'.length);
      const built = await buildSignedUrlResponse(docId, baseWebUrl, db, env);
      if (built) {
        replyText = `📥 임시 보안 다운로드 링크 (만료 ${built.payload.expiresAt})\n• 파일명: ${built.payload.fileName}\n• 링크: ${built.payload.signedUrl}`;
      } else {
        replyText = `문서를 찾을 수 없습니다: ${docId}`;
      }
    } else if (cbData.startsWith('ordinance:')) {
      const rowId = cbData.slice('ordinance:'.length);
      const ordinances = getOrdinancesForRow(rowId);
      if (ordinances.length > 0) {
        const lines = ['🏛️ 시도교육청 조례 비교 요약'];
        for (const o of ordinances) {
          const short = getAgencyById(o.agencyId).shortName;
          lines.push(`• [${short}] ${o.articleNumber} ${o.articleTitle}: ${o.content}`);
        }
        replyText = lines.join('\n');
      } else {
        replyText = '해당 조항에 연계된 시도 조례 비교 데이터가 없습니다.';
      }
    }

    const telegramAck = await sendTelegramApi(env, 'answerCallbackQuery', {
      callback_query_id: cbId,
    });
    const telegramMessage =
      chatId !== undefined
        ? await sendTelegramApi(env, 'sendMessage', {
            chat_id: chatId,
            text: replyText,
          })
        : null;

    return {
      ok: true,
      type: 'callback_query',
      callbackData: cbData,
      replyText,
      telegramAck,
      telegramMessage,
    };
  }

  const message = (update.message ?? update.edited_message) as
    | Record<string, unknown>
    | undefined;
  if (!message) {
    return { ok: true, ignored: true, reason: 'unsupported_update' };
  }

  const chatObj = message.chat as Record<string, unknown> | undefined;
  const chatId = chatObj?.id;
  const text = String(message.text ?? '').trim();
  const cleanBaseWeb = baseWebUrl.replace(/\/+$/, '');

  if (text === '/start' || text === '/help') {
    const welcomeText =
      '📚 전국 시도교육청·교육부 지침·매뉴얼 & 국가법령 봇입니다.\n\n' +
      '질문을 자연어로 보내시면 현행 지침명·조항·페이지와 상위 법령을 즉시 회신합니다.\n' +
      '• 예시: 서울 학원 교습비 미게시 1차 처분은?\n' +
      '• 법령 검색: /law 심야 교습시간';
    const keyboard = [
      [{ text: '🔎 통합 검색 웹앱 열기', url: cleanBaseWeb }],
      [{ text: '⚖️ 법령 3단 비교 열기', url: `${cleanBaseWeb}/?tab=law` }],
    ];
    const telegramSend =
      chatId !== undefined
        ? await sendTelegramApi(env, 'sendMessage', {
            chat_id: chatId,
            text: welcomeText,
            reply_markup: { inline_keyboard: keyboard },
          })
        : null;

    return {
      ok: true,
      type: 'command',
      text: welcomeText,
      inlineKeyboard: keyboard,
      telegramSend,
    };
  }

  const reply = await simulateTelegramReply(db, env, text, cleanBaseWeb);
  const telegramSend =
    chatId !== undefined
      ? await sendTelegramApi(env, 'sendMessage', {
          chat_id: chatId,
          text: reply.answerText,
          reply_markup: { inline_keyboard: reply.inlineKeyboard },
        })
      : null;

  return {
    ok: true,
    type: 'message',
    reply,
    telegramSend,
  };
}

const GITHUB_OWNER = 'nomark0417-del';
const GITHUB_REPO = 'eduguide-kr';
const GITHUB_WORKFLOW_FILE = 'daily-bulk-crawl.yml';
const GITHUB_WORKFLOW_REF = 'main';
const GITHUB_ACTIONS_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/actions/workflows/${GITHUB_WORKFLOW_FILE}`;
const GITHUB_WORKFLOW_BASE_API = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/workflows/${GITHUB_WORKFLOW_FILE}`;
const GITHUB_API_TIMEOUT_MS = 10000;
const VALID_AGENCY_ID_SET = new Set(AGENCIES.map((agency) => agency.id));

export interface ServiceHttpResult<T> {
  status: number;
  body: T | { detail: string };
}

type GitHubEnv = Env & {
  GITHUB_DISPATCH_TOKEN?: string;
};

function normalizeBoundedInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  label: string
): { ok: true; value: number } | { ok: false; detail: string } {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: fallback };
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return { ok: false, detail: `${label} 값이 올바른 숫자가 아닙니다.` };
  }
  return {
    ok: true,
    value: Math.min(max, Math.max(min, Math.trunc(parsed))),
  };
}

function normalizeBulkCrawlInputs(
  req?: BulkCrawlDispatchRequest
):
  | {
      ok: true;
      inputs: {
        agencies: string;
        max_pages: string;
        max_docs_per_agency: string;
      };
    }
  | { ok: false; detail: string } {
  let agencies = 'all';
  const rawAgencies = typeof req?.agencies === 'string' ? req.agencies.trim() : '';
  if (rawAgencies && rawAgencies.toLowerCase() !== 'all') {
    const tokens = rawAgencies
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const token of tokens) {
      if (!VALID_AGENCY_ID_SET.has(token)) {
        return {
          ok: false,
          detail: `지원하지 않는 기관 코드입니다: ${token}`,
        };
      }
      if (!seen.has(token)) {
        seen.add(token);
        deduped.push(token);
      }
    }
    if (deduped.length > 0) {
      agencies = deduped.join(',');
    }
  }

  const maxPages = normalizeBoundedInt(req?.maxPages, 5, 1, 20, 'maxPages');
  if (!maxPages.ok) return maxPages;

  const maxDocs = normalizeBoundedInt(
    req?.maxDocsPerAgency,
    60,
    1,
    200,
    'maxDocsPerAgency'
  );
  if (!maxDocs.ok) return maxDocs;

  return {
    ok: true,
    inputs: {
      agencies,
      max_pages: String(maxPages.value),
      max_docs_per_agency: String(maxDocs.value),
    },
  };
}

async function callGitHubActionsApi(
  token: string,
  url: string,
  init: RequestInit = {}
): Promise<
  | { ok: true; response: Response }
  | { ok: false; status: number; detail: string }
> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), GITHUB_API_TIMEOUT_MS);
  try {
    const headers = new Headers(init.headers);
    headers.set('Accept', 'application/vnd.github+json');
    headers.set('Authorization', `Bearer ${token}`);
    headers.set('X-GitHub-Api-Version', '2022-11-28');
    headers.set('User-Agent', 'eduguide-kr-worker/1.0');

    const response = await fetch(url, {
      ...init,
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          status: 502,
          detail:
            'GitHub Actions 실행 권한이 거부되었습니다. GITHUB_DISPATCH_TOKEN의 Actions (Read and write) 권한과 만료 여부를 확인해 주세요.',
        };
      }
      if (response.status === 404 || response.status === 422) {
        return {
          ok: false,
          status: 502,
          detail:
            'GitHub Actions 워크플로(daily-bulk-crawl.yml) 또는 main 브랜치를 찾지 못했습니다.',
        };
      }
      return {
        ok: false,
        status: 502,
        detail: `GitHub Actions API 호출에 실패했습니다 (HTTP ${response.status}). 잠시 후 다시 시도해 주세요.`,
      };
    }
    return { ok: true, response };
  } catch {
    return {
      ok: false,
      status: 502,
      detail:
        'GitHub Actions API 연결 시간이 초과되었거나 네트워크 오류가 발생했습니다.',
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

function parseWorkflowRuns(payload: unknown): WorkflowRunSummary[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return [];
  }
  const rawRuns = (payload as { workflow_runs?: unknown }).workflow_runs;
  if (!Array.isArray(rawRuns)) {
    return [];
  }

  const runs: WorkflowRunSummary[] = [];
  for (const item of rawRuns) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const id = typeof raw.id === 'number' ? raw.id : Number(raw.id);
    const runNumber =
      typeof raw.run_number === 'number' ? raw.run_number : Number(raw.run_number);
    if (!Number.isFinite(id)) continue;
    const rawUrl = typeof raw.html_url === 'string' ? raw.html_url.trim() : '';
    const htmlUrl = rawUrl.startsWith('https://github.com/')
      ? rawUrl
      : GITHUB_ACTIONS_URL;
    runs.push({
      id,
      runNumber: Number.isFinite(runNumber) ? runNumber : 0,
      status: typeof raw.status === 'string' ? raw.status : 'unknown',
      conclusion:
        typeof raw.conclusion === 'string' ? raw.conclusion : null,
      event: typeof raw.event === 'string' ? raw.event : 'workflow_dispatch',
      createdAt: typeof raw.created_at === 'string' ? raw.created_at : '',
      updatedAt: typeof raw.updated_at === 'string' ? raw.updated_at : '',
      htmlUrl,
    });
  }
  return runs;
}

export async function dispatchGithubBulkCrawl(
  env: GitHubEnv,
  req?: BulkCrawlDispatchRequest
): Promise<ServiceHttpResult<BulkCrawlDispatchResponse>> {
  const token = env.GITHUB_DISPATCH_TOKEN?.trim() ?? '';
  if (!token) {
    return {
      status: 503,
      body: {
        detail:
          'GitHub Actions 트리거 토큰(GITHUB_DISPATCH_TOKEN)이 아직 Cloudflare Worker에 설정되지 않았습니다.',
      },
    };
  }

  const normalized = normalizeBulkCrawlInputs(req);
  if (!normalized.ok) {
    return {
      status: 400,
      body: { detail: normalized.detail },
    };
  }

  const dispatchResult = await callGitHubActionsApi(
    token,
    `${GITHUB_WORKFLOW_BASE_API}/dispatches`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ref: GITHUB_WORKFLOW_REF,
        inputs: normalized.inputs,
      }),
    }
  );
  if (!dispatchResult.ok) {
    return {
      status: dispatchResult.status,
      body: { detail: dispatchResult.detail },
    };
  }

  // Best-effort snapshot of recent runs; never fail a successful dispatch if runs fetch lags
  let latestRun: WorkflowRunSummary | null = null;
  try {
    const runsResult = await callGitHubActionsApi(
      token,
      `${GITHUB_WORKFLOW_BASE_API}/runs?per_page=3`
    );
    if (runsResult.ok) {
      const payload = await runsResult.response.json().catch(() => null);
      const parsedRuns = parseWorkflowRuns(payload);
      latestRun = parsedRuns[0] ?? null;
    }
  } catch {
    latestRun = null;
  }

  return {
    status: 200,
    body: {
      ok: true,
      dispatched: true,
      repo: `${GITHUB_OWNER}/${GITHUB_REPO}`,
      workflowFile: GITHUB_WORKFLOW_FILE,
      ref: GITHUB_WORKFLOW_REF,
      inputs: normalized.inputs,
      actionsUrl: GITHUB_ACTIONS_URL,
      message:
        'GitHub Actions Python 전체 본문·자치법규 대량수집 워크플로 실행을 요청했습니다.',
      latestRun,
    },
  };
}

export async function fetchGithubBulkCrawlStatus(
  env: GitHubEnv
): Promise<ServiceHttpResult<BulkCrawlStatusResponse>> {
  const token = env.GITHUB_DISPATCH_TOKEN?.trim() ?? '';
  if (!token) {
    return {
      status: 503,
      body: {
        detail:
          'GitHub Actions 트리거 토큰(GITHUB_DISPATCH_TOKEN)이 아직 Cloudflare Worker에 설정되지 않았습니다.',
      },
    };
  }

  const runsResult = await callGitHubActionsApi(
    token,
    `${GITHUB_WORKFLOW_BASE_API}/runs?per_page=5`
  );
  if (!runsResult.ok) {
    return {
      status: runsResult.status,
      body: { detail: runsResult.detail },
    };
  }

  const payload = await runsResult.response.json().catch(() => null);
  return {
    status: 200,
    body: {
      ok: true,
      repo: `${GITHUB_OWNER}/${GITHUB_REPO}`,
      workflowFile: GITHUB_WORKFLOW_FILE,
      actionsUrl: GITHUB_ACTIONS_URL,
      runs: parseWorkflowRuns(payload),
    },
  };
}
