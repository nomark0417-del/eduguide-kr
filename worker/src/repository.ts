import { CRAWL_BATCH_SUMMARY, MOCK_GUIDELINES } from '../../web/src/data/mockGuidelines';
import { MOCK_EDUCATION_ORDINANCES } from '../../web/src/data/mockLaws';
import type {
  BoardHealthEntry,
  BoardHealthReportItem,
  BoardHealthStatus,
  BoardHealthSummaryResponse,
  CrawlBatchSummary,
  EducationOrdinance,
  GuidelineDocument,
  OrdinanceListResponse,
} from '../../web/src/types/guideline';
import { filterEducationOrdinances } from '../../web/src/utils/law';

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

export async function getCooldownRemainingMs(
  db: D1Database,
  cacheKey: string,
  nowMs = Date.now()
): Promise<number> {
  const row = await db
    .prepare('SELECT expires_at, payload_json FROM law_cache WHERE cache_key = ?')
    .bind(cacheKey)
    .first<{ expires_at: number; payload_json: string }>();
  if (!row) return 0;
  return Math.max(0, Number(row.expires_at) - nowMs);
}

export async function setCooldownUntil(
  db: D1Database,
  cacheKey: string,
  expiresAtMs: number,
  meta: Record<string, unknown> = {}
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
      cacheKey,
      expiresAtMs,
      JSON.stringify({ ...meta, updatedAt: new Date().toISOString() })
    )
    .run();
}

export async function getRealtimeCooldownRemainingMs(
  db: D1Database,
  agencyId: string,
  nowMs = Date.now()
): Promise<number> {
  return getCooldownRemainingMs(db, `${REALTIME_COOLDOWN_KEY_PREFIX}${agencyId}`, nowMs);
}

export async function setRealtimeCooldown(
  db: D1Database,
  agencyId: string,
  expiresAtMs: number
): Promise<void> {
  await setCooldownUntil(db, `${REALTIME_COOLDOWN_KEY_PREFIX}${agencyId}`, expiresAtMs, {
    agencyId,
  });
}

export async function upsertOrdinances(
  db: D1Database,
  items: EducationOrdinance[]
): Promise<number> {
  if (items.length === 0) return 0;
  const stmts: D1PreparedStatement[] = [];
  if (items.some((ord) => !/^ordin-.+-seed-/.test(ord.id))) {
    stmts.push(db.prepare("DELETE FROM ordinances WHERE id LIKE 'ordin-%-seed-%'"));
  }
  for (const ord of items) {
    stmts.push(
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
  }
  await db.batch(stmts);
  return items.length;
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

async function loadAllOrdinancesWithSource(db: D1Database): Promise<{
  items: EducationOrdinance[];
  sourceMode: 'd1' | 'seed';
}> {
  try {
    const res = await db
      .prepare(
        'SELECT payload_json FROM ordinances ORDER BY promulgation_date DESC, id DESC'
      )
      .all<{ payload_json: string }>();

    const list: EducationOrdinance[] = [];
    for (const row of res.results ?? []) {
      try {
        const parsed = JSON.parse(row.payload_json) as EducationOrdinance;
        if (!/^ordin-.+-seed-/.test(parsed.id)) {
          list.push(parsed);
        }
      } catch {
        // Ignore malformed JSON row
      }
    }
    return list.length > 0
      ? { items: list, sourceMode: 'd1' }
      : { items: [...MOCK_EDUCATION_ORDINANCES], sourceMode: 'seed' };
  } catch {
    return { items: [...MOCK_EDUCATION_ORDINANCES], sourceMode: 'seed' };
  }
}

export async function loadAllOrdinances(db: D1Database): Promise<EducationOrdinance[]> {
  const loaded = await loadAllOrdinancesWithSource(db);
  return loaded.items;
}

export async function queryOrdinances(
  db: D1Database,
  params: { agencyId?: string; kind?: string; q?: string; limit?: number } = {},
  liveOverride?: EducationOrdinance[]
): Promise<OrdinanceListResponse> {
  const loaded = await loadAllOrdinancesWithSource(db);
  if (liveOverride && liveOverride.length > 0) {
    const seen = new Set<string>();
    const merged: EducationOrdinance[] = [];
    for (const item of [...liveOverride, ...loaded.items]) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        merged.push(item);
      }
    }
    return filterEducationOrdinances(merged, params, 'live');
  }
  return filterEducationOrdinances(loaded.items, params, loaded.sourceMode);
}

interface RawBoardHealthRow {
  board_url: string;
  agency_id: string;
  board_name: string;
  last_checked_at: string | null;
  last_ok_at: string | null;
  last_item_count: number;
  last_error: string | null;
  consecutive_failures: number;
  consecutive_zero_items: number;
  last_top_post_url: string | null;
}

export const WORKER_EDGE_RESTRICTED_PREFIX = '[worker_edge_restricted] ';

export function isWorkerEdgeRestrictedError(errMsg: string | null | undefined): boolean {
  return typeof errMsg === 'string' && errMsg.startsWith(WORKER_EDGE_RESTRICTED_PREFIX);
}

export async function recordBoardHealthBatch(
  db: D1Database,
  reports: BoardHealthReportItem[]
): Promise<number> {
  if (reports.length === 0) return 0;
  const nowIso = new Date().toISOString();
  const stmts: D1PreparedStatement[] = [];

  for (const item of reports) {
    const checkedAt = item.checkedAt?.trim() || nowIso;
    const errText = item.errorMessage?.trim() ? item.errorMessage.trim().slice(0, 400) : null;
    const isEdgeRestricted = isWorkerEdgeRestrictedError(errText);
    const itemCount = Math.max(0, Math.trunc(Number(item.itemCount) || 0));
    const topUrl = item.topPostUrl?.trim() || null;

    stmts.push(
      db
        .prepare(
          `INSERT INTO board_health
           (board_url, agency_id, board_name, last_checked_at, last_ok_at, last_item_count, last_error, consecutive_failures, consecutive_zero_items, last_top_post_url, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(board_url) DO UPDATE SET
             agency_id = excluded.agency_id,
             board_name = excluded.board_name,
             last_checked_at = excluded.last_checked_at,
             last_ok_at = CASE WHEN excluded.last_error IS NULL THEN excluded.last_checked_at ELSE board_health.last_ok_at END,
             last_item_count = CASE WHEN excluded.last_error LIKE '[worker_edge_restricted] %' THEN board_health.last_item_count ELSE excluded.last_item_count END,
             last_error = excluded.last_error,
             consecutive_failures = CASE
               WHEN excluded.last_error IS NULL THEN 0
               WHEN excluded.last_error LIKE '[worker_edge_restricted] %' THEN board_health.consecutive_failures
               ELSE board_health.consecutive_failures + 1
             END,
             consecutive_zero_items = CASE
               WHEN excluded.last_error IS NULL AND excluded.last_item_count = 0 THEN board_health.consecutive_zero_items + 1
               WHEN excluded.last_error LIKE '[worker_edge_restricted] %' THEN board_health.consecutive_zero_items
               ELSE 0
             END,
             last_top_post_url = COALESCE(excluded.last_top_post_url, board_health.last_top_post_url),
             updated_at = excluded.updated_at`
        )
        .bind(
          item.boardUrl,
          item.agencyId,
          item.boardName,
          checkedAt,
          errText ? null : checkedAt,
          itemCount,
          errText,
          errText && !isEdgeRestricted ? 1 : 0,
          errText === null && itemCount === 0 ? 1 : 0,
          topUrl,
          nowIso
        )
    );
  }

  for (let i = 0; i < stmts.length; i += 50) {
    await db.batch(stmts.slice(i, i + 50));
  }
  return reports.length;
}

export async function loadBoardHealthMap(
  db: D1Database
): Promise<Map<string, RawBoardHealthRow>> {
  const result = new Map<string, RawBoardHealthRow>();
  try {
    const res = await db
      .prepare(
        `SELECT board_url, agency_id, board_name, last_checked_at, last_ok_at,
                last_item_count, last_error, consecutive_failures, consecutive_zero_items, last_top_post_url
         FROM board_health`
      )
      .all<RawBoardHealthRow>();
    for (const row of res.results ?? []) {
      if (row.board_url) {
        result.set(row.board_url, row);
      }
    }
  } catch {
    // Migration 0003 might not yet be applied on first boot
  }
  return result;
}

function classifyBoardHealthStatus(row: RawBoardHealthRow | undefined): BoardHealthStatus {
  if (!row || !row.last_checked_at) return 'never_checked';
  if (isWorkerEdgeRestrictedError(row.last_error)) return 'worker_restricted';
  if (row.last_error !== null || Number(row.consecutive_failures) >= 1) return 'error';
  if (Number(row.consecutive_zero_items) >= 3) return 'warning_zero';
  return 'healthy';
}

const STATUS_SEVERITY_RANK: Record<BoardHealthStatus, number> = {
  error: 0,
  warning_zero: 1,
  worker_restricted: 2,
  never_checked: 3,
  healthy: 4,
};

export async function getBoardHealthSummary(
  db: D1Database,
  allKnownBoards: Array<{ agencyId: string; boardUrl: string; boardName: string }>,
  options: { agencyId?: string; onlyIssues?: boolean } = {}
): Promise<BoardHealthSummaryResponse> {
  const rowMap = await loadBoardHealthMap(db);
  const filteredKnown = options.agencyId
    ? allKnownBoards.filter((b) => b.agencyId === options.agencyId)
    : allKnownBoards;

  let healthyBoards = 0;
  let warningZeroBoards = 0;
  let errorBoards = 0;
  let workerRestrictedBoards = 0;
  let neverCheckedBoards = 0;
  const entries: BoardHealthEntry[] = [];

  for (const board of filteredKnown) {
    const row = rowMap.get(board.boardUrl);
    const status = classifyBoardHealthStatus(row);
    if (status === 'healthy') healthyBoards += 1;
    else if (status === 'warning_zero') warningZeroBoards += 1;
    else if (status === 'error') errorBoards += 1;
    else if (status === 'worker_restricted') workerRestrictedBoards += 1;
    else neverCheckedBoards += 1;

    if (
      options.onlyIssues &&
      status !== 'error' &&
      status !== 'warning_zero' &&
      status !== 'worker_restricted'
    ) {
      continue;
    }

    entries.push({
      boardUrl: board.boardUrl,
      agencyId: board.agencyId,
      boardName: row?.board_name || board.boardName,
      lastCheckedAt: row?.last_checked_at ?? null,
      lastOkAt: row?.last_ok_at ?? null,
      lastItemCount: Number(row?.last_item_count ?? 0),
      lastError: row?.last_error ?? null,
      consecutiveFailures: Number(row?.consecutive_failures ?? 0),
      consecutiveZeroItems: Number(row?.consecutive_zero_items ?? 0),
      lastTopPostUrl: row?.last_top_post_url ?? null,
      status,
    });
  }

  entries.sort(
    (a, b) =>
      STATUS_SEVERITY_RANK[a.status] - STATUS_SEVERITY_RANK[b.status] ||
      (a.lastCheckedAt ?? '').localeCompare(b.lastCheckedAt ?? '') ||
      a.agencyId.localeCompare(b.agencyId)
  );

  return {
    ok: true,
    totalBoards: filteredKnown.length,
    healthyBoards,
    warningZeroBoards,
    errorBoards,
    workerRestrictedBoards,
    neverCheckedBoards,
    items: entries,
  };
}

export async function selectStaleBoardsForWatch(
  db: D1Database,
  allKnownBoards: Array<{ agencyId: string; boardUrl: string; boardName: string }>,
  limit: number,
  agencyIds?: string[]
): Promise<
  Array<{
    agencyId: string;
    boardUrl: string;
    boardName: string;
    prevTopPostUrl: string | null;
    lastOkAt: string | null;
  }>
> {
  const rowMap = await loadBoardHealthMap(db);
  const targetSet = agencyIds && agencyIds.length > 0 ? new Set(agencyIds) : null;

  // Group and round-robin order so never-checked ties spread across all 18 agencies evenly
  const byAgency = new Map<string, Array<{ agencyId: string; boardUrl: string; boardName: string }>>();
  for (const board of allKnownBoards) {
    if (targetSet && !targetSet.has(board.agencyId)) continue;
    const list = byAgency.get(board.agencyId) ?? [];
    list.push(board);
    byAgency.set(board.agencyId, list);
  }
  const interleaved: Array<{ agencyId: string; boardUrl: string; boardName: string; rrIdx: number }> = [];
  const agencyLists = Array.from(byAgency.values());
  const maxPerAgency = Math.max(0, ...agencyLists.map((l) => l.length));
  for (let i = 0; i < maxPerAgency; i += 1) {
    for (const list of agencyLists) {
      if (i < list.length) {
        interleaved.push({ ...list[i], rrIdx: interleaved.length });
      }
    }
  }

  return interleaved
    .map((board) => {
      const row = rowMap.get(board.boardUrl);
      return {
        agencyId: board.agencyId,
        boardUrl: board.boardUrl,
        boardName: board.boardName,
        lastCheckedAt: row?.last_checked_at ?? '',
        prevTopPostUrl: row?.last_top_post_url ?? null,
        lastOkAt: row?.last_ok_at ?? null,
        rrIdx: board.rrIdx,
      };
    })
    .sort((a, b) => a.lastCheckedAt.localeCompare(b.lastCheckedAt) || a.rrIdx - b.rrIdx)
    .slice(0, Math.max(0, limit))
    .map(({ agencyId, boardUrl, boardName, prevTopPostUrl, lastOkAt }) => ({
      agencyId,
      boardUrl,
      boardName,
      prevTopPostUrl,
      lastOkAt,
    }));
}
