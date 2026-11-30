import { CRAWL_BATCH_SUMMARY, MOCK_GUIDELINES } from '../../web/src/data/mockGuidelines';
import type { CrawlBatchSummary, GuidelineDocument } from '../../web/src/types/guideline';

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
