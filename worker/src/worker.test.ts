import { describe, expect, it } from 'vitest';
import {
  extractAttachmentLinksFromDetailHtml,
  extractPostLinksFromHtml,
  parseContentDispositionFilename,
} from './crawler';
import worker from './index';
import {
  assertPublicUrl,
  SecurityPolicyError,
  signDownloadToken,
  timingSafeVerify,
  verifyDownloadToken,
} from './security';

function createMemoryD1(): D1Database {
  const emptyMeta = {
    duration: 0,
    size_after: 0,
    rows_read: 0,
    rows_written: 0,
    last_row_id: 0,
    changed_db: false,
    changes: 0,
  };
  const guidelines = new Map<
    string,
    { id: string; agency_id: string; category: string; year: number; status: string; sha256_short: string; updated_at: string; doc_json: string }
  >();
  const batches = new Map<string, { id: string; created_at: string; summary_json: string }>();
  const lawCache = new Map<string, { cache_key: string; expires_at: number; payload_json: string }>();

  const execRun = async (sql: string, params: unknown[]) => {
    const norm = sql.replace(/\s+/g, ' ').trim();
    if (norm.startsWith('INSERT OR IGNORE INTO guidelines')) {
      const [id, agency_id, category, year, status, sha256_short, updated_at, doc_json] = params as [
        string, string, string, number, string, string, string, string
      ];
      if (!guidelines.has(id)) {
        guidelines.set(id, { id, agency_id, category, year, status, sha256_short, updated_at, doc_json });
      }
      return { success: true, meta: emptyMeta };
    }
    if (norm.startsWith('INSERT INTO guidelines')) {
      const [id, agency_id, category, year, status, sha256_short, updated_at, doc_json] = params as [
        string, string, string, number, string, string, string, string
      ];
      guidelines.set(id, { id, agency_id, category, year, status, sha256_short, updated_at, doc_json });
      return { success: true, meta: emptyMeta };
    }
    if (norm.startsWith('INSERT OR IGNORE INTO crawl_batches')) {
      const [id, created_at, summary_json] = params as [string, string, string];
      if (!batches.has(id)) {
        batches.set(id, { id, created_at, summary_json });
      }
      return { success: true, meta: emptyMeta };
    }
    if (norm.startsWith('INSERT INTO crawl_batches')) {
      const [id, created_at, summary_json] = params as [string, string, string];
      batches.set(id, { id, created_at, summary_json });
      return { success: true, meta: emptyMeta };
    }
    if (norm.startsWith('INSERT INTO law_cache')) {
      const [cache_key, expires_at, payload_json] = params as [string, number, string];
      lawCache.set(cache_key, { cache_key, expires_at, payload_json });
      return { success: true, meta: emptyMeta };
    }
    return { success: true, meta: emptyMeta };
  };

  const makeStatement = (sql: string, params: unknown[] = []): D1PreparedStatement => {
    const norm = sql.replace(/\s+/g, ' ').trim();
    const stmt: D1PreparedStatement = {
      bind(...bound: unknown[]) {
        return makeStatement(sql, bound);
      },
      async first<T = unknown>() {
        if (norm.startsWith('SELECT COUNT(*) AS cnt FROM guidelines')) {
          return { cnt: guidelines.size } as T;
        }
        if (norm.startsWith('SELECT doc_json FROM guidelines WHERE id = ?')) {
          const row = guidelines.get(String(params[0]));
          return (row ? { doc_json: row.doc_json } : null) as T;
        }
        if (norm.startsWith('SELECT summary_json FROM crawl_batches')) {
          const all = Array.from(batches.values()).sort((a, b) =>
            b.created_at.localeCompare(a.created_at)
          );
          return (all[0] ? { summary_json: all[0].summary_json } : null) as T;
        }
        if (norm.startsWith('SELECT expires_at, payload_json FROM law_cache')) {
          const row = lawCache.get(String(params[0]));
          return (row
            ? { expires_at: row.expires_at, payload_json: row.payload_json }
            : null) as T;
        }
        return null as T;
      },
      async all<T = unknown>() {
        if (norm.startsWith('SELECT doc_json FROM guidelines')) {
          const list = Array.from(guidelines.values())
            .sort((a, b) => b.year - a.year || b.updated_at.localeCompare(a.updated_at))
            .map((r) => ({ doc_json: r.doc_json }));
          return { success: true, meta: emptyMeta, results: list as T[] };
        }
        return { success: true, meta: emptyMeta, results: [] };
      },
      async run() {
        return execRun(sql, params) as never;
      },
      async raw() {
        return [] as never;
      },
    };
    (stmt as unknown as { __exec: () => Promise<unknown> }).__exec = () =>
      execRun(sql, params);
    return stmt;
  };

  return {
    prepare(sql: string) {
      return makeStatement(sql);
    },
    async batch(stmts: D1PreparedStatement[]) {
      const results = [];
      for (const s of stmts) {
        const runner = (s as unknown as { __exec?: () => Promise<unknown> }).__exec;
        results.push(runner ? await runner() : await s.run());
      }
      return results as never;
    },
    async exec() {
      return { count: 0, duration: 0 } as never;
    },
    async dump() {
      return new ArrayBuffer(0);
    },
    withSession() {
      return this as never;
    },
  } as unknown as D1Database;
}

function makeTestEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: createMemoryD1(),
    ASSETS: {
      fetch: async () => new Response('<html>SPA</html>', { status: 200 }),
    } as unknown as Fetcher,
    WEBAPP_PUBLIC_URL: 'https://eduguide-kr.nomark0417.workers.dev',
    GEMINI_MODEL: 'gemini-3.6-flash',
    LAW_CACHE_TTL_SECONDS: '3600',
    GEMINI_API_KEY: '',
    GEMINI_FILE_SEARCH_STORE_NAME: '',
    LAW_API_OC: '',
    OPEN_GO_KR_API_KEY: '',
    TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_WEBHOOK_SECRET: 'tg-secret-ok',
    CRAWL_ADMIN_TOKEN: 'crawl-secret-ok',
    ...overrides,
  };
}

const dummyCtx = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;

describe('Worker security and CMS parsing', () => {
  it('allows official public portals including jge.go.kr and blocks internal/private hosts', () => {
    expect(assertPublicUrl('https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316')).toContain('moe.go.kr');
    expect(assertPublicUrl('https://www.jge.go.kr/main/na/ntt/selectNttList.do?mi=1463')).toContain('jge.go.kr');

    for (const blocked of [
      'https://edufine.sen.go.kr/secret.hwpx',
      'https://klef.neis.go.kr/budget.hwp',
      'http://192.168.0.10/manual.pdf',
      'http://127.0.0.1:8787/local.pdf',
      'https://example.com/unapproved.pdf',
    ]) {
      expect(() => assertPublicUrl(blocked)).toThrow(SecurityPolicyError);
    }
  });

  it('extracts posts and attachments across 4 Korean education CMS patterns', () => {
    const moeHtml = `<a href="#none" onclick="javascript:goView('316', '105456', '0');">2026 학교폭력 가이드북</a>`;
    const moePosts = extractPostLinksFromHtml(
      moeHtml,
      'https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316&m=0302&s=moe'
    );
    expect(moePosts).toHaveLength(1);
    expect(moePosts[0].url).toContain('viewRenew.do');
    expect(moePosts[0].url).toContain('boardSeq=105456');

    const busanList = `<a href="javascript:" data-id="1164922"></a><a href="javascript:" data-id="1164922">2026 학교운영위원회 업무편람</a>`;
    const busanPosts = extractPostLinksFromHtml(
      busanList,
      'https://www.pen.go.kr/main/na/ntt/selectNttList.do?mi=30161&bbsId=2304'
    );
    expect(busanPosts).toHaveLength(1);
    expect(busanPosts[0].url).toContain('selectNttInfo.do');
    expect(busanPosts[0].url).toContain('nttSn=1164922');

    const busanDetail = `<script>RAONKUPLOAD.AddUploadedFile('1', '2026 학교운영위원회 업무편람.pdf', '/upload/main/doc.pdf', '1234', 'key', uploadID);</script>`;
    const busanFiles = extractAttachmentLinksFromDetailHtml(
      busanDetail,
      busanPosts[0].url,
      'busan',
      '부산교육청 공개 자료실',
      busanPosts[0].title
    );
    expect(busanFiles).toHaveLength(1);
    expect(busanFiles[0].fileFormat).toBe('pdf');
    expect(busanFiles[0].fileUrl).toBe('https://www.pen.go.kr/upload/main/doc.pdf');

    const seoulList = `<a href="/buseo/bu01/user/bbs/BD_selectBbs.do?q_bbsSn=1172&amp;q_bbsDocNo=20260622">언론홍보 매뉴얼</a>`;
    const seoulPosts = extractPostLinksFromHtml(
      seoulList,
      'https://buseo.sen.go.kr/buseo/bu01/user/bbs/BD_selectBbsList.do?q_bbsSn=1172'
    );
    expect(seoulPosts).toHaveLength(1);
    expect(seoulPosts[0].url).toContain('BD_selectBbs.do');

    const seoulDetail = `<a href="/component/file/ND_fileDownload.do?q_fileSn=1&amp;q_fileId=2">언론홍보_매뉴얼.pdf</a>`;
    const seoulFiles = extractAttachmentLinksFromDetailHtml(
      seoulDetail,
      seoulPosts[0].url,
      'seoul',
      '서울교육청 공개 자료실',
      seoulPosts[0].title
    );
    expect(seoulFiles).toHaveLength(1);
    expect(seoulFiles[0].fileFormat).toBe('pdf');
    expect(seoulFiles[0].fileUrl).toContain('ND_fileDownload.do');

    expect(
      parseContentDispositionFilename(
        'attachment;filename=2026%ED%95%99%EB%85%84%EB%8F%84+%EC%82%AC%EC%95%88%EC%B2%98%EB%A6%AC.pdf;'
      )
    ).toBe('2026학년도 사안처리.pdf');

    const navPollutedNttHtml = `
      <nav><a href="/main/cm/cntnts/cntntsView.do?mi=1001">이용안내</a><a href="/subView.do?mi=1002">교육감실</a></nav>
      <ul><li><a href="javascript:" data-id="998877">2026 학교회계 예산편성 지침</a></li></ul>
    `;
    const cleanNttPosts = extractPostLinksFromHtml(
      navPollutedNttHtml,
      'https://www.pen.go.kr/main/na/ntt/selectNttList.do?mi=30161&bbsId=2304',
      5
    );
    expect(cleanNttPosts).toHaveLength(1);
    expect(cleanNttPosts[0].url).toContain('selectNttInfo.do');
    expect(cleanNttPosts[0].url).toContain('nttSn=998877');
  });

  it('signs and verifies download HMAC tokens and resists tampering or expiration', async () => {
    const futureTs = Math.floor(Date.now() / 1000) + 600;
    const sig = await signDownloadToken('seoul-budget-2026', 'abc12345', futureTs, 'secret-1');
    expect(await verifyDownloadToken('seoul-budget-2026', 'abc12345', futureTs, sig, 'secret-1')).toBe(true);
    expect(await verifyDownloadToken('seoul-budget-2026', 'abc12345', futureTs, 'bad0000000000000', 'secret-1')).toBe(false);
    expect(await verifyDownloadToken('seoul-budget-2026', 'abc12345', 1000, sig, 'secret-1')).toBe(false);
    expect(await timingSafeVerify('secret-1', 'secret-1')).toBe(true);
    expect(await timingSafeVerify('wrong', 'secret-1')).toBe(false);
  });
});

describe('Worker HTTP routes with memory D1', () => {
  it('handles /health, /api/guidelines, /api/rag/ask, /api/laws/search, /api/crawl/run, and /webhook/telegram', async () => {
    const env = makeTestEnv();

    const healthResp = await worker.fetch(new Request('https://worker.test/health'), env, dummyCtx);
    expect(healthResp.status).toBe(200);
    const healthJson = (await healthResp.json()) as { runtime: string; modes: { d1: string } };
    expect(healthJson.runtime).toBe('cloudflare-workers');
    expect(healthJson.modes.d1).toBe('live');

    const guidelinesResp = await worker.fetch(
      new Request('https://worker.test/api/guidelines?q=' + encodeURIComponent('이월금')),
      env,
      dummyCtx
    );
    expect(guidelinesResp.status).toBe(200);
    const docs = (await guidelinesResp.json()) as unknown[];
    expect(docs).toHaveLength(3);

    const ragResp = await worker.fetch(
      new Request('https://worker.test/api/rag/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '이월금' }),
      }),
      env,
      dummyCtx
    );
    expect(ragResp.status).toBe(200);
    const ragJson = (await ragResp.json()) as { citations: unknown[]; legalBasis: unknown[] };
    expect(ragJson.citations.length).toBeGreaterThan(0);
    expect(ragJson.legalBasis.length).toBeGreaterThan(0);

    const lawResp = await worker.fetch(
      new Request('https://worker.test/api/laws/search?query=' + encodeURIComponent('교습시간')),
      env,
      dummyCtx
    );
    expect(lawResp.status).toBe(200);
    const lawJson = (await lawResp.json()) as { sourceMode: string; items: unknown[] };
    expect(lawJson.sourceMode).toBe('seed');
    expect(lawJson.items.length).toBeGreaterThan(0);

    const normalizedLawResp = await worker.fetch(
      new Request('https://worker.test/api/laws/search?query=' + encodeURIComponent('초중등교육법') + '&target=law'),
      env,
      dummyCtx
    );
    expect(normalizedLawResp.status).toBe(200);
    const normalizedLawJson = (await normalizedLawResp.json()) as {
      items: Array<{ matchedBundleId: string | null }>;
    };
    expect(normalizedLawJson.items.length).toBeGreaterThan(0);
    expect(normalizedLawJson.items[0].matchedBundleId).toBe('law-elementary-secondary');

    const crawlDenied = await worker.fetch(
      new Request('https://worker.test/api/crawl/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      }),
      env,
      dummyCtx
    );
    expect(crawlDenied.status).toBe(403);

    const crawlOk = await worker.fetch(
      new Request('https://worker.test/api/crawl/run', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Crawl-Token': 'crawl-secret-ok',
        },
        body: JSON.stringify({ dryRun: true }),
      }),
      env,
      dummyCtx
    );
    expect(crawlOk.status).toBe(200);
    const crawlJson = (await crawlOk.json()) as { agenciesProcessed: number; blockedUrls: string[] };
    expect(crawlJson.agenciesProcessed).toBe(18);
    expect(crawlJson.blockedUrls).toEqual([]);

    const tgDenied = await worker.fetch(
      new Request('https://worker.test/webhook/telegram', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': 'wrong-secret',
        },
        body: JSON.stringify({ message: { chat: { id: 1 }, text: '/start' } }),
      }),
      env,
      dummyCtx
    );
    expect(tgDenied.status).toBe(403);

    const tgOk = await worker.fetch(
      new Request('https://worker.test/webhook/telegram', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': 'tg-secret-ok',
        },
        body: JSON.stringify({
          message: { chat: { id: 123 }, text: '서울 학원 교습비 미게시 1차 처분은?' },
        }),
      }),
      env,
      dummyCtx
    );
    expect(tgOk.status).toBe(200);
    const tgJson = (await tgOk.json()) as { ok: boolean; type: string };
    expect(tgJson.ok).toBe(true);
    expect(tgJson.type).toBe('message');
  });

  it('falls back through Gemini candidate models when primary model returns 503', async () => {
    const originalFetch = globalThis.fetch;
    const calledModels: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('gemini-3.6-flash:generateContent')) {
        calledModels.push('gemini-3.6-flash');
        return new Response(
          JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE' } }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('gemini-3.5-flash:generateContent')) {
        calledModels.push('gemini-3.5-flash');
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: '명시이월·사고이월 잔액은 교육청 기준에 따라 정산 반납합니다.' },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${urlStr}`);
    }) as typeof fetch;

    try {
      const env = makeTestEnv({ GEMINI_API_KEY: 'test-gemini-key' });
      const resp = await worker.fetch(
        new Request('https://worker.test/api/rag/ask', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: '학교회계 이월금' }),
        }),
        env,
        dummyCtx
      );
      expect(resp.status).toBe(200);
      const data = (await resp.json()) as { engineLabel: string; summary: string };
      expect(calledModels).toEqual(['gemini-3.6-flash', 'gemini-3.5-flash']);
      expect(data.engineLabel).toBe('Gemini (gemini-3.5-flash) · Cloudflare D1 RAG');
      expect(data.summary).toContain('명시이월·사고이월');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('enforces X-Crawl-Token and public-URL policy on /api/admin/guidelines/bulk-upsert', async () => {
    const env = makeTestEnv();

    const denied = await worker.fetch(
      new Request('https://worker.test/api/admin/guidelines/bulk-upsert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ documents: [] }),
      }),
      env,
      dummyCtx
    );
    expect(denied.status).toBe(403);

    const payload = {
      documents: [
        {
          id: 'bulk-moe-2026-abcd1234',
          title: '2026 학교폭력 사안처리 가이드북',
          agencyId: 'moe',
          category: '학사·교육과정',
          year: 2026,
          effectiveDate: '2026-03-01',
          status: 'active',
          fileFormat: 'pdf',
          fileName: 'guide.pdf',
          fileSizeKB: 1024,
          pageCount: 12,
          textExtracted: true,
          pdfConverted: true,
          extractionEngine: 'pypdf',
          gcsPath: 'd1://eduguide-db/python-bulk/bulk-moe-2026-abcd1234',
          pdfGcsPath: 'https://www.moe.go.kr/upload/guide.pdf',
          sha256Short: 'abcd1234',
          collectedAt: '2026-11-25 21:55 KST',
          sourceChannel: 'agency_portal',
          sourceUrl: 'https://www.moe.go.kr/upload/guide.pdf',
          sourceBoardName: '교육부 공개 자료실',
          summary: '실제 PDF 본문에서 추출한 요약입니다.',
          tags: ['교육부', 'PDF'],
          sections: [
            {
              id: 'bulk-moe-2026-abcd1234-s1',
              clauseNumber: '제1장',
              title: '사안 접수',
              page: 1,
              content: '학교장 보고 및 전담조사관 배정 절차 안내',
            },
          ],
        },
        {
          id: 'blocked-internal-doc',
          title: '내부망 문서 테스트',
          agencyId: 'seoul',
          category: '학교회계·예산',
          year: 2026,
          effectiveDate: '2026-03-01',
          status: 'active',
          fileFormat: 'pdf',
          fileName: 'internal.pdf',
          fileSizeKB: 100,
          pageCount: 1,
          textExtracted: true,
          pdfConverted: true,
          extractionEngine: 'pypdf',
          gcsPath: 'd1://eduguide-db/python-bulk/blocked',
          sha256Short: 'deadbeef',
          collectedAt: '2026-11-25 21:55 KST',
          sourceChannel: 'agency_portal',
          sourceUrl: 'https://edufine.sen.go.kr/internal.pdf',
          sourceBoardName: '내부망',
          summary: '차단되어야 합니다.',
          tags: [],
          sections: [],
        },
      ],
    };

    const okResp = await worker.fetch(
      new Request('https://worker.test/api/admin/guidelines/bulk-upsert', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Crawl-Token': 'crawl-secret-ok',
        },
        body: JSON.stringify(payload),
      }),
      env,
      dummyCtx
    );
    expect(okResp.status).toBe(200);
    const json = (await okResp.json()) as {
      upserted: number;
      rejected: Array<{ id?: string; reason: string }>;
      totalDocs: number;
    };
    expect(json.upserted).toBe(1);
    expect(json.rejected).toHaveLength(1);
    expect(json.rejected[0].id).toBe('blocked-internal-doc');
    expect(json.totalDocs).toBeGreaterThanOrEqual(19);
  });
});
