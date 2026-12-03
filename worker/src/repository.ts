import { CRAWL_BATCH_SUMMARY, MOCK_GUIDELINES } from '../../web/src/data/mockGuidelines';
import { MOCK_EDUCATION_ORDINANCES } from '../../web/src/data/mockLaws';
import type {
  CrawlBatchSummary,
  EducationOrdinance,
  GuidelineDocument,
  OrdinanceListResponse,
} from '../../web/src/types/guideline';
import {
  expandTokenAliases,
  normalizeKoreanSearchText,
  tokenizeQuery,
} from '../../web/src/utils/koreanText';

const GENERIC_TITLE_STOPWORDS = new Set([
  '지침',
  '매뉴얼',
  '기본지침',
  '기본계획',
  '안내',
  '계획',
  '운영',
  '시행',
  '개정',
  '개정안',
  '공고',
  '학년도',
  '년도',
]);

function extractTitleCoreTokens(title: string): Set<string> {
  const normalized = title
    .replace(/20\d{2}/g, ' ')
    .replace(/[^\w가-힣\s]/g, ' ');
  const tokens = new Set<string>();
  for (const part of normalized.split(/\s+/)) {
    const cleaned = part.trim().toLowerCase();
    if (cleaned.length < 2 || GENERIC_TITLE_STOPWORDS.has(cleaned)) continue;
    tokens.add(cleaned);
  }
  return tokens;
}

export async function ensureSeeded(db: D1Database): Promise<void> {
  const countRow = await db
    .prepare('SELECT COUNT(*) AS cnt FROM guidelines')
    .first<{ cnt: number }>();

  if (countRow && Number(countRow.cnt) > 0) {
    return;
  }

  const nowIso = new Date().toISOString();
  const stmtList: D1PreparedStatement[] = MOCK_GUIDELINES.map((doc) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO guidelines (id, agency_id, category, year, status, sha256_short, updated_at, doc_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        doc.id,
        doc.agencyId,
        doc.category,
        doc.year,
        doc.status,
        doc.sha256Short,
        nowIso,
        JSON.stringify(doc)
      )
  );

  stmtList.push(
    db
      .prepare(
        `INSERT OR IGNORE INTO crawl_batches (id, created_at, summary_json)
         VALUES (?, ?, ?)`
      )
      .bind(
        CRAWL_BATCH_SUMMARY.batchId,
        nowIso,
        JSON.stringify(CRAWL_BATCH_SUMMARY)
      )
  );

  await db.batch(stmtList);
}

export async function loadAllGuidelines(db: D1Database): Promise<GuidelineDocument[]> {
  await ensureSeeded(db);
  const res = await db
    .prepare('SELECT doc_json FROM guidelines ORDER BY year DESC, updated_at DESC')
    .all<{ doc_json: string }>();

  const docs: GuidelineDocument[] = [];
  for (const row of res.results ?? []) {
    try {
      docs.push(JSON.parse(row.doc_json) as GuidelineDocument);
    } catch {
      // Skip corrupted JSON row gracefully
    }
  }
  return docs;
}

export async function getGuidelineById(
  db: D1Database,
  docId: string
): Promise<GuidelineDocument | null> {
  await ensureSeeded(db);
  const row = await db
    .prepare('SELECT doc_json FROM guidelines WHERE id = ?')
    .bind(docId)
    .first<{ doc_json: string }>();

  if (!row) return null;
  try {
    return JSON.parse(row.doc_json) as GuidelineDocument;
  } catch {
    return null;
  }
}

export async function upsertGuideline(
  db: D1Database,
  doc: GuidelineDocument
): Promise<GuidelineDocument> {
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO guidelines (id, agency_id, category, year, status, sha256_short, updated_at, doc_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         agency_id = excluded.agency_id,
         category = excluded.category,
         year = excluded.year,
         status = excluded.status,
         sha256_short = excluded.sha256_short,
         updated_at = excluded.updated_at,
         doc_json = excluded.doc_json`
    )
    .bind(
      doc.id,
      doc.agencyId,
      doc.category,
      doc.year,
      doc.status,
      doc.sha256Short,
      nowIso,
      JSON.stringify(doc)
    )
    .run();

  return doc;
}

export async function countGuidelines(db: D1Database): Promise<number> {
  await ensureSeeded(db);
  const row = await db
    .prepare('SELECT COUNT(*) AS cnt FROM guidelines')
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
}

export async function findGuidelineIdsBySourceUrls(
  db: D1Database,
  sourceUrls: string[]
): Promise<Map<string, string>> {
  await ensureSeeded(db);
  const result = new Map<string, string>();
  const uniqueUrls = Array.from(
    new Set(sourceUrls.map((u) => u.trim()).filter(Boolean))
  );
  if (uniqueUrls.length === 0) return result;

  const placeholders = uniqueUrls.map(() => '?').join(', ');
  const res = await db
    .prepare(
      `SELECT id, json_extract(doc_json, '$.sourceUrl') AS source_url
       FROM guidelines
       WHERE json_extract(doc_json, '$.sourceUrl') IN (${placeholders})`
    )
    .bind(...uniqueUrls)
    .all<{ id: string; source_url: string | null }>();

  for (const row of res.results ?? []) {
    if (row.source_url && row.id) {
      result.set(row.source_url, row.id);
    }
  }
  return result;
}

export async function applyLifecycleSuperseding(
  db: D1Database,
  newDoc: GuidelineDocument
): Promise<string[]> {
  if (newDoc.status !== 'active') return [];

  const res = await db
    .prepare(
      `SELECT doc_json FROM guidelines
       WHERE agency_id = ? AND category = ? AND status = 'active' AND year < ?`
    )
    .bind(newDoc.agencyId, newDoc.category, newDoc.year)
    .all<{ doc_json: string }>();

  const candidateDocs: GuidelineDocument[] = [];
  for (const row of res.results ?? []) {
    try {
      candidateDocs.push(JSON.parse(row.doc_json) as GuidelineDocument);
    } catch {
      // Skip corrupted JSON row gracefully
    }
  }

  const newTokens = extractTitleCoreTokens(newDoc.title);
  const supersededIds: string[] = [];

  for (const existing of candidateDocs) {
    if (existing.id === newDoc.id || existing.status !== 'active') continue;
    if (existing.agencyId !== newDoc.agencyId) continue;
    if (existing.category !== newDoc.category) continue;
    if (existing.year >= newDoc.year) continue;

    const oldTokens = extractTitleCoreTokens(existing.title);
    let overlapCount = 0;
    for (const tok of newTokens) {
      if (oldTokens.has(tok)) overlapCount += 1;
    }

    const isRelated =
      newTokens.size > 0 && oldTokens.size > 0
        ? overlapCount >= 2 ||
          (overlapCount >= 1 &&
            overlapCount / Math.min(newTokens.size, oldTokens.size) >= 0.5)
        : true;

    if (!isRelated) continue;

    const updated: GuidelineDocument = {
      ...existing,
      status: 'deprecated',
      supersededById: newDoc.id,
      deprecatedReason: `${newDoc.year}년 신규 지침(${newDoc.title}) 시행으로 자동 폐지 처리됨`,
    };
    await upsertGuideline(db, updated);
    supersededIds.push(existing.id);
  }

  return supersededIds;
}

export async function getBatchSummary(db: D1Database): Promise<CrawlBatchSummary> {
  await ensureSeeded(db);
  const row = await db
    .prepare('SELECT summary_json FROM crawl_batches ORDER BY created_at DESC LIMIT 1')
    .first<{ summary_json: string }>();

  if (!row) return CRAWL_BATCH_SUMMARY;
  try {
    return JSON.parse(row.summary_json) as CrawlBatchSummary;
  } catch {
    return CRAWL_BATCH_SUMMARY;
  }
}

export async function saveBatchSummary(
  db: D1Database,
  summary: CrawlBatchSummary
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO crawl_batches (id, created_at, summary_json)
       VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         created_at = excluded.created_at,
         summary_json = excluded.summary_json`
    )
    .bind(summary.batchId, new Date().toISOString(), JSON.stringify(summary))
    .run();
}

export async function loadCrawlDedupIndex(
  db: D1Database
): Promise<{ existingHashes: Set<string>; existingSourceUrls: Set<string> }> {
  await ensureSeeded(db);
  const res = await db
    .prepare(
      `SELECT sha256_short, json_extract(doc_json, '$.sourceUrl') AS source_url
       FROM guidelines`
    )
    .all<{ sha256_short: string | null; source_url: string | null }>();

  const existingHashes = new Set<string>();
  const existingSourceUrls = new Set<string>();
  for (const row of res.results ?? []) {
    if (row.sha256_short) existingHashes.add(row.sha256_short);
    if (row.source_url) existingSourceUrls.add(row.source_url);
  }
  return { existingHashes, existingSourceUrls };
}

export async function countCoveredAgencies(db: D1Database): Promise<number> {
  await ensureSeeded(db);
  const row = await db
    .prepare('SELECT COUNT(DISTINCT agency_id) AS cnt FROM guidelines')
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
}

const REALTIME_COOLDOWN_KEY_PREFIX = 'realtime_crawl_cooldown:';

export async function getRealtimeCooldownRemainingMs(
  db: D1Database,
  agencyId: string,
  nowMs = Date.now()
): Promise<number> {
  const row = await db
    .prepare('SELECT expires_at, payload_json FROM law_cache WHERE cache_key = ?')
    .bind(`${REALTIME_COOLDOWN_KEY_PREFIX}${agencyId}`)
    .first<{ expires_at: number; payload_json: string }>();
  if (!row) return 0;
  return Math.max(0, Number(row.expires_at) - nowMs);
}

export async function setRealtimeCooldown(
  db: D1Database,
  agencyId: string,
  expiresAtMs: number
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO law_cache (cache_key, expires_at, payload_json)
       VALUES (?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         expires_at = excluded.expires_at,
         payload_json = excluded.payload_json`
    )
    .bind(
      `${REALTIME_COOLDOWN_KEY_PREFIX}${agencyId}`,
      expiresAtMs,
      JSON.stringify({ agencyId, updatedAt: new Date().toISOString() })
    )
    .run();
}

export async function ensureOrdinancesSeeded(db: D1Database): Promise<void> {
  try {
    const countRow = await db
      .prepare('SELECT COUNT(*) AS cnt FROM ordinances')
      .first<{ cnt: number }>();
    if (countRow && Number(countRow.cnt) > 0) {
      return;
    }
    const stmtList: D1PreparedStatement[] = MOCK_EDUCATION_ORDINANCES.map((ord) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO ordinances
           (id, agency_id, agency_name, title, ordinance_kind, promulgation_date, revision_type, mst_id, law_go_kr_url, elis_url, collected_at, payload_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          ord.id,
          ord.agencyId,
          ord.agencyName,
          ord.title,
          ord.ordinanceKind,
          ord.promulgationDate,
          ord.revisionType,
          ord.mstId,
          ord.lawGoKrUrl,
          ord.elisUrl,
          ord.collectedAt,
          JSON.stringify(ord)
        )
    );
    await db.batch(stmtList);
  } catch {
    // Graceful fallback if table is not migrated yet
  }
}

export async function upsertOrdinances(
  db: D1Database,
  items: EducationOrdinance[]
): Promise<number> {
  if (items.length === 0) return 0;
  try {
    const stmts = items.map((ord) =>
      db
        .prepare(
          `INSERT INTO ordinances
           (id, agency_id, agency_name, title, ordinance_kind, promulgation_date, revision_type, mst_id, law_go_kr_url, elis_url, collected_at, payload_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             agency_id = excluded.agency_id,
             agency_name = excluded.agency_name,
             title = excluded.title,
             ordinance_kind = excluded.ordinance_kind,
             promulgation_date = excluded.promulgation_date,
             revision_type = excluded.revision_type,
             mst_id = excluded.mst_id,
             law_go_kr_url = excluded.law_go_kr_url,
             elis_url = excluded.elis_url,
             collected_at = excluded.collected_at,
             payload_json = excluded.payload_json`
        )
        .bind(
          ord.id,
          ord.agencyId,
          ord.agencyName,
          ord.title,
          ord.ordinanceKind,
          ord.promulgationDate,
          ord.revisionType,
          ord.mstId,
          ord.lawGoKrUrl,
          ord.elisUrl,
          ord.collectedAt,
          JSON.stringify(ord)
        )
    );
    await db.batch(stmts);
    return items.length;
  } catch {
    return 0;
  }
}

export async function countOrdinances(db: D1Database): Promise<number> {
  try {
    const row = await db
      .prepare('SELECT COUNT(*) AS cnt FROM ordinances')
      .first<{ cnt: number }>();
    return Number(row?.cnt ?? 0);
  } catch {
    return MOCK_EDUCATION_ORDINANCES.length;
  }
}

export async function loadAllOrdinances(db: D1Database): Promise<EducationOrdinance[]> {
  await ensureOrdinancesSeeded(db);
  try {
    const res = await db
      .prepare(
        'SELECT payload_json FROM ordinances ORDER BY promulgation_date DESC, id DESC'
      )
      .all<{ payload_json: string }>();

    const list: EducationOrdinance[] = [];
    for (const row of res.results ?? []) {
      try {
        list.push(JSON.parse(row.payload_json) as EducationOrdinance);
      } catch {
        // Ignore malformed JSON row
      }
    }
    return list.length > 0 ? list : [...MOCK_EDUCATION_ORDINANCES];
  } catch {
    return [...MOCK_EDUCATION_ORDINANCES];
  }
}

export async function queryOrdinances(
  db: D1Database,
  params: { agencyId?: string; kind?: string; q?: string; limit?: number } = {}
): Promise<OrdinanceListResponse> {
  const all = await loadAllOrdinances(db);
  const agencyId = (params.agencyId ?? '').trim();
  const kind = (params.kind ?? '').trim();
  const tokens = tokenizeQuery(params.q ?? '');
  const limit = Math.min(200, Math.max(1, Number(params.limit ?? 50) || 50));

  const queryMatched = all.filter((ord) => {
    if (kind && kind !== 'all' && ord.ordinanceKind !== kind) {
      return false;
    }
    if (tokens.length === 0) return true;
    const raw = `${ord.agencyName} ${ord.title} ${ord.ordinanceKind} ${ord.revisionType}`.toLowerCase();
    const norm = normalizeKoreanSearchText(raw);
    return tokens.every((tok) => {
      const lowerTok = tok.toLowerCase();
      const normTok = normalizeKoreanSearchText(lowerTok);
      if (raw.includes(lowerTok) || (normTok.length >= 2 && norm.includes(normTok))) {
        return true;
      }
      return expandTokenAliases(lowerTok).some((alias) => {
        const na = normalizeKoreanSearchText(alias);
        return raw.includes(alias) || (na.length >= 2 && norm.includes(na));
      });
    });
  });

  const agencyCounts: Record<string, number> = {};
  for (const ord of queryMatched) {
    agencyCounts[ord.agencyId] = (agencyCounts[ord.agencyId] ?? 0) + 1;
  }

  const agencyFiltered =
    agencyId && agencyId !== 'all'
      ? queryMatched.filter((ord) => ord.agencyId === agencyId)
      : queryMatched;

  return {
    totalCount: agencyFiltered.length,
    items: agencyFiltered.slice(0, limit),
    agencyCounts,
    sourceMode: 'd1',
  };
}
