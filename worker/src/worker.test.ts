import { describe, expect, it } from 'vitest';
import {
  buildPaginatedBoardUrl,
  computeCronRotationSlot,
  detectFormatFromHeaderBytes,
  extractAttachmentLinksFromDetailHtml,
  extractPostBodyExcerpt,
  extractPostLinksFromHtml,
  fetchRecentOrdinancesFromElis,
  parseContentDispositionFilename,
  parseElisEduLawHtml,
  runCrawlPipeline,
  selectBoardsForWorkerRun,
} from './crawler';
import { AGENCIES_WITH_BOARDS, BOARD_LABELS } from './data/agencyBoards';
import worker, { resolveScheduledSlice, type WorkerEnv } from './index';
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
  const ordinances = new Map<string, { id: string; agency_id: string; promulgation_date: string; payload_json: string }>();
  const boardHealth = new Map<
    string,
    {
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
      updated_at: string;
    }
  >();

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
    if (norm.startsWith('INSERT OR IGNORE INTO ordinances')) {
      const [id, agency_id, , , , promulgation_date, , , , , , payload_json] = params as string[];
      if (!ordinances.has(id)) {
        ordinances.set(id, { id, agency_id, promulgation_date, payload_json });
      }
      return { success: true, meta: emptyMeta };
    }
    if (norm.startsWith('INSERT INTO ordinances')) {
      const [id, agency_id, , , , promulgation_date, , , , , , payload_json] = params as string[];
      ordinances.set(id, { id, agency_id, promulgation_date, payload_json });
      return { success: true, meta: emptyMeta };
    }
    if (norm.startsWith("DELETE FROM ordinances WHERE id LIKE 'ordin-%-seed-%'")) {
      for (const key of Array.from(ordinances.keys())) {
        if (/^ordin-.+-seed-/.test(key)) {
          ordinances.delete(key);
        }
      }
      return { success: true, meta: emptyMeta };
    }
    if (norm.startsWith('INSERT INTO board_health')) {
      const [
        board_url,
        agency_id,
        board_name,
        last_checked_at,
        ,
        last_item_count,
        last_error,
        ,
        ,
        last_top_post_url,
        updated_at,
      ] = params as [
        string,
        string,
        string,
        string,
        string | null,
        number,
        string | null,
        number,
        number,
        string | null,
        string
      ];
      const existing = boardHealth.get(board_url);
      const hasErr = last_error !== null;
      const isEdgeRestricted =
        typeof last_error === 'string' &&
        last_error.startsWith('[worker_edge_restricted] ');
      boardHealth.set(board_url, {
        board_url,
        agency_id,
        board_name,
        last_checked_at,
        last_ok_at: !hasErr ? last_checked_at : (existing?.last_ok_at ?? null),
        last_item_count: isEdgeRestricted
          ? (existing?.last_item_count ?? 0)
          : last_item_count,
        last_error,
        consecutive_failures: !hasErr
          ? 0
          : isEdgeRestricted
            ? (existing?.consecutive_failures ?? 0)
            : (existing?.consecutive_failures ?? 0) + 1,
        consecutive_zero_items:
          !hasErr && last_item_count === 0
            ? (existing?.consecutive_zero_items ?? 0) + 1
            : isEdgeRestricted
              ? (existing?.consecutive_zero_items ?? 0)
              : 0,
        last_top_post_url: last_top_post_url ?? existing?.last_top_post_url ?? null,
        updated_at,
      });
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
        if (norm.startsWith('SELECT COUNT(DISTINCT agency_id) AS cnt FROM guidelines')) {
          const agencies = new Set(Array.from(guidelines.values()).map((r) => r.agency_id));
          return { cnt: agencies.size } as T;
        }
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
        if (norm.startsWith('SELECT COUNT(*) AS cnt FROM ordinances')) {
          return { cnt: ordinances.size } as T;
        }
        return null as T;
      },
      async all<T = unknown>() {
        if (norm.startsWith('SELECT sha256_short, json_extract(doc_json')) {
          const rows = Array.from(guidelines.values()).map((row) => {
            let sourceUrl: string | null = null;
            try {
              sourceUrl = (JSON.parse(row.doc_json) as { sourceUrl?: string }).sourceUrl ?? null;
            } catch {
              sourceUrl = null;
            }
            return { sha256_short: row.sha256_short, source_url: sourceUrl };
          });
          return { success: true, meta: emptyMeta, results: rows as T[] };
        }
        if (norm.startsWith('SELECT id, json_extract(doc_json')) {
          const wanted = new Set(params.map((p) => String(p)));
          const matches: Array<{ id: string; source_url: string }> = [];
          for (const row of guidelines.values()) {
            try {
              const parsed = JSON.parse(row.doc_json) as {
                id?: string;
                sourceUrl?: string;
              };
              if (parsed.sourceUrl && wanted.has(parsed.sourceUrl)) {
                matches.push({
                  id: parsed.id ?? row.id,
                  source_url: parsed.sourceUrl,
                });
              }
            } catch {
              // ignore malformed JSON in mock
            }
          }
          return { success: true, meta: emptyMeta, results: matches as T[] };
        }
        if (norm.startsWith('SELECT doc_json FROM guidelines')) {
          const list = Array.from(guidelines.values())
            .sort((a, b) => b.year - a.year || b.updated_at.localeCompare(a.updated_at))
            .map((r) => ({ doc_json: r.doc_json }));
          return { success: true, meta: emptyMeta, results: list as T[] };
        }
        if (norm.startsWith('SELECT payload_json FROM ordinances')) {
          const list = Array.from(ordinances.values())
            .sort(
              (a, b) =>
                b.promulgation_date.localeCompare(a.promulgation_date) ||
                b.id.localeCompare(a.id)
            )
            .map((r) => ({ payload_json: r.payload_json }));
          return { success: true, meta: emptyMeta, results: list as T[] };
        }
        if (norm.includes('FROM board_health')) {
          const list = Array.from(boardHealth.values());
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

function createMemoryR2Bucket(): R2Bucket {
  const store = new Map<
    string,
    { bytes: Uint8Array; httpMetadata?: R2HTTPMetadata; customMetadata?: Record<string, string> }
  >();

  return {
    async head(key: string) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        version: 'v1',
        size: entry.bytes.byteLength,
        etag: 'etag-1',
        httpEtag: '"etag-1"',
        uploaded: new Date(),
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
        storageClass: 'Standard',
        writeHttpMetadata() {},
      } as unknown as R2Object;
    },
    async get(key: string) {
      const entry = store.get(key);
      if (!entry) return null;
      const copy = entry.bytes.slice();
      return {
        key,
        version: 'v1',
        size: copy.byteLength,
        etag: 'etag-1',
        httpEtag: '"etag-1"',
        uploaded: new Date(),
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
        storageClass: 'Standard',
        bodyUsed: false,
        get body() {
          return new ReadableStream({
            start(controller) {
              controller.enqueue(copy);
              controller.close();
            },
          });
        },
        async arrayBuffer() {
          return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
        },
        async bytes() {
          return copy;
        },
        async text() {
          return new TextDecoder().decode(copy);
        },
        writeHttpMetadata() {},
      } as unknown as R2ObjectBody;
    },
    async put(key: string, value: ArrayBuffer | ArrayBufferView | string | Blob | ReadableStream | null, options?: R2PutOptions) {
      let bytes: Uint8Array = new Uint8Array(0);
      if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value.slice(0));
      } else if (ArrayBuffer.isView(value)) {
        bytes = Uint8Array.from(
          new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        );
      } else if (typeof value === 'string') {
        bytes = new TextEncoder().encode(value);
      }
      store.set(key, {
        bytes,
        httpMetadata: options?.httpMetadata as R2HTTPMetadata | undefined,
        customMetadata: options?.customMetadata,
      });
      return {
        key,
        version: 'v1',
        size: bytes.byteLength,
        etag: 'etag-1',
        httpEtag: '"etag-1"',
      } as unknown as R2Object;
    },
    async delete() {},
    async list() {
      return { objects: [], truncated: false, delimitedPrefixes: [] } as unknown as R2Objects;
    },
  } as unknown as R2Bucket;
}

function makeTestEnv(overrides: Partial<WorkerEnv> = {}): WorkerEnv {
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
    expect(assertPublicUrl('https://www.elis.go.kr/edulaw/eduLawList')).toContain('elis.go.kr');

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

    // goFileDown (/comm/, /goe/na/ntt/comm/, /common/) and .xlsx filtering
    const cbeDetail = `
      <script>function goFileDown(dwldUrl){ $("#nttViewForm").attr("action", "/comm/nttFileDownload.do?fileKey="+dwldUrl).submit(); }</script>
      <a href="javaScript:goFileDown('k1');" title="표.xlsx 다운로드">표.xlsx</a>
      <a href="javaScript:goFileDown('k2');" title="지침.hwp 다운로드">지침.hwp</a>
    `;
    const cbeFiles = extractAttachmentLinksFromDetailHtml(
      cbeDetail,
      'https://www.cbe.go.kr/cbe/na/ntt/selectNttInfo.do?mi=11798&bbsId=1723&nttSn=1',
      'chungbuk',
      '충북교육청 공개 자료실',
      '종합감사 서식'
    );
    expect(cbeFiles).toHaveLength(1);
    expect(cbeFiles[0].fileUrl).toBe('https://www.cbe.go.kr/comm/nttFileDownload.do?fileKey=k2');
    expect(cbeFiles[0].fileFormat).toBe('hwp');

    const sjeDetail = `
      <script>function goFileDown(dwldUrl){ $("#nttViewForm").attr("action", "/comm/nttFileDownload.do?fileKey="+dwldUrl).submit(); }</script>
      <a href="javaScript:goFileDown('sje1');" title="민원편람.hwpx 다운로드">민원편람.hwpx</a>
      <a href="/common/nttFileDownload.do?fileKey=footer">누리집 안내서</a>
    `;
    const sjeFiles = extractAttachmentLinksFromDetailHtml(
      sjeDetail,
      'https://www.sje.go.kr/sje/na/ntt/selectNttInfo.do?mi=52508&bbsId=118&nttSn=2',
      'sejong',
      '세종교육청 공개 자료실'
    );
    expect(sjeFiles[0].fileUrl).toBe('https://www.sje.go.kr/common/nttFileDownload.do?fileKey=sje1');
    expect(sjeFiles[0].fileFormat).toBe('hwpx');

    // Jeonnam xFreeUploader
    const jgeDetail = `<script>wFileUpload.fileAttachAddTxt("전남 지침(2026).pdf","/upload/open/doc.pdf","999");</script>`;
    const jgeFiles = extractAttachmentLinksFromDetailHtml(
      jgeDetail,
      'https://www.jge.go.kr/open/na/ntt/selectNttInfo.do?mi=554&bbsId=298&nttSn=3',
      'jeonnam',
      '전남교육청 공개 자료실',
      '전남 지침'
    );
    expect(jgeFiles).toHaveLength(1);
    expect(jgeFiles[0].fileUrl).toBe('https://www.jge.go.kr/upload/open/doc.pdf');
    expect(jgeFiles[0].fileName).toBe('전남 지침(2026).pdf');

    // Gangwon /main/bbs/list.do goView('<bbsSn>', '<stype>')
    const gweList = `
      <a href="#none" onclick="goView('58280', 'N');">나이스 매뉴얼</a>
      <a href="#none" onclick="goView('58281', 'Y');">비밀글</a>
    `;
    const gwePosts = extractPostLinksFromHtml(
      gweList,
      'https://www.gwe.go.kr/main/bbs/list.do?key=bTIzMDcyMTExOTg1NTA='
    );
    expect(gwePosts).toHaveLength(1);
    expect(gwePosts[0].url).toBe('https://www.gwe.go.kr/main/bbs/view.do?key=bTIzMDcyMTExOTg1NTA%3D&bbsSn=58280');

    // Mojibake + doubled quotes Content-Disposition (UTF-8 and EUC-KR/CP949)
    const utf8Bytes = new TextEncoder().encode('학생맞춤통합지원.pdf');
    const latin1Mojibake = Array.from(utf8Bytes, (b) => String.fromCharCode(b)).join('');
    expect(
      parseContentDispositionFilename(`attachment; filename=""${latin1Mojibake}""`)
    ).toBe('학생맞춤통합지원.pdf');

    const cp949Bytes = [
      0xba, 0xd9, 0xc0, 0xd3, 0x31, 0x5f, 0x32, 0x30, 0x32, 0x36, 0xb3, 0xe2,
      0x2e, 0x68, 0x77, 0x70, 0x78,
    ];
    const cp949Mojibake = cp949Bytes.map((b) => String.fromCharCode(b)).join('');
    expect(
      parseContentDispositionFilename(`attachment; filename="${cp949Mojibake}"`)
    ).toBe('붙임1_2026년.hwpx');

    // Reject HTML payload even with pdf/hwp fallback & skip HTML preview URLs
    const htmlHeaderBytes = new TextEncoder().encode('<!DOCTYPE html><html><body>viewer</body></html>');
    expect(detectFormatFromHeaderBytes(htmlHeaderBytes, 'pdf')).toBeNull();

    const viewerDetail = `
      <a href="/board/download.jje?boardId=BBS_1&amp;fileSid=10">2026_안내.hwp</a>
      <a href="/board/SynapViewer.jje?boardId=BBS_1&amp;fileSid=10">바로보기</a>
      <a href="/cmm/preview.do?fileId=1">미리보기</a>
      <a href="/opengen/xboard/opengen_view.php?id=1">바로보기</a>
      <a href="/upload/doc.htm">문서</a>
      <a href="/open/board/download.jbe?boardId=BBS_2&amp;fileSid=20">2026_기록물관리.pdf</a>
    `;
    const filteredFiles = extractAttachmentLinksFromDetailHtml(
      viewerDetail,
      'https://www.jje.go.kr/board/view.jje?boardId=BBS_1',
      'jeju',
      '제주교육청 공개 자료실',
      '테스트',
      10
    );
    expect(filteredFiles.map((f) => f.fileUrl)).toEqual([
      'https://www.jje.go.kr/board/download.jje?boardId=BBS_1&fileSid=10',
      'https://www.jje.go.kr/open/board/download.jbe?boardId=BBS_2&fileSid=20',
    ]);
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

  it('serves tokenless /api/crawl/realtime with origin guard and per-agency cooldown while /api/crawl/run stays protected', async () => {
    const env = makeTestEnv();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('network disabled in test');
    }) as typeof fetch;

    const callRealtime = (body: unknown, origin?: string) =>
      worker.fetch(
        new Request('https://worker.test/api/crawl/realtime', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(origin ? { Origin: origin } : {}),
          },
          body: JSON.stringify(body),
        }),
        env,
        dummyCtx
      );

    try {
      const crossOrigin = await callRealtime(
        { agencyIds: ['moe'] },
        'https://evil.example.com'
      );
      expect(crossOrigin.status).toBe(403);

      const nullResp = await worker.fetch(
        new Request('https://worker.test/api/crawl/realtime', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://worker.test',
          },
          body: 'null',
        }),
        makeTestEnv(),
        dummyCtx
      );
      expect(nullResp.status).toBe(200);
      const nullJson = (await nullResp.json()) as { agenciesProcessed: number };
      expect(nullJson.agenciesProcessed).toBe(3);

      const first = await callRealtime(
        { agencyIds: ['moe'], maxDocsPerAgency: 99, maxPages: 2.7, query: ' 늘봄학교 ' },
        'https://worker.test'
      );
      expect(first.status).toBe(200);
      const firstJson = (await first.json()) as {
        dryRun: boolean;
        agenciesProcessed: number;
        cooldownSeconds: number;
        cooldownSkippedAgencies: string[];
        ingestedDocs: unknown[];
      };
      expect(firstJson.dryRun).toBe(false);
      expect(firstJson.agenciesProcessed).toBe(1);
      expect(firstJson.cooldownSeconds).toBe(90);
      expect(firstJson.cooldownSkippedAgencies).toEqual([]);
      expect(firstJson.ingestedDocs).toEqual([]);

      const repeat = await callRealtime({ agencyIds: ['moe'] });
      expect(repeat.status).toBe(429);
      expect(Number(repeat.headers.get('Retry-After'))).toBeGreaterThan(0);

      const mixed = await callRealtime({ agencyIds: ['moe', 'seoul'] });
      expect(mixed.status).toBe(200);
      const mixedJson = (await mixed.json()) as {
        agenciesProcessed: number;
        cooldownSkippedAgencies: string[];
      };
      expect(mixedJson.agenciesProcessed).toBe(1);
      expect(mixedJson.cooldownSkippedAgencies).toEqual(['moe']);

      const adminDenied = await worker.fetch(
        new Request('https://worker.test/api/crawl/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dryRun: false }),
        }),
        env,
        dummyCtx
      );
      expect(adminDenied.status).toBe(403);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('extracts a clean Korean post body excerpt and skips site chrome', () => {
    const html = `
      <header><a href="/x">누리집 가이드</a></header>
      <div class="board_view">
        <p>2026학년도 학교회계 예산편성 기본지침을 안내하오니 각급 학교에서는 업무에 참고하시기 바랍니다.</p>
      </div>
      <footer>개인정보처리방침 웹접근성 품질인증</footer>`;
    const excerpt = extractPostBodyExcerpt(html);
    expect(excerpt).toContain('학교회계 예산편성 기본지침');
    expect(excerpt).not.toContain('누리집');
    expect(excerpt).not.toContain('개인정보처리방침');

    expect(extractPostBodyExcerpt('<div class="board_view">짧음</div>')).toBe('');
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

  it('proxies original binary download with Referer for python-bulk documents', async () => {
    const env = makeTestEnv();
    const bulkPayload = {
      documents: [
        {
          id: 'bulk-gwe-2026-12345678',
          title: '2026 강원 나이스 매뉴얼',
          agencyId: 'gangwon',
          category: '학사·교육과정',
          year: 2026,
          effectiveDate: '2026-03-01',
          status: 'active',
          fileFormat: 'pdf',
          fileName: 'neis_manual.pdf',
          fileSizeKB: 512,
          pageCount: 10,
          textExtracted: true,
          pdfConverted: true,
          extractionEngine: 'pypdf',
          gcsPath: 'd1://eduguide-db/python-bulk/bulk-gwe-2026-12345678',
          pdfGcsPath: 'https://www.gwe.go.kr/cmm/fileDown.do?encKey=MTMyNTg1&type=bbs',
          sha256Short: '12345678',
          collectedAt: '2026-11-30 16:00 KST',
          sourceChannel: 'agency_portal',
          sourceUrl: 'https://www.gwe.go.kr/cmm/fileDown.do?encKey=MTMyNTg1&type=bbs',
          sourceBoardName: '강원교육청 공개 자료실',
          summary: '강원 나이스 매뉴얼 요약',
          tags: ['강원교육청', 'PDF'],
          sections: [],
        },
      ],
    };

    const upsertResp = await worker.fetch(
      new Request('https://worker.test/api/admin/guidelines/bulk-upsert', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Crawl-Token': 'crawl-secret-ok',
        },
        body: JSON.stringify(bulkPayload),
      }),
      env,
      dummyCtx
    );
    expect(upsertResp.status).toBe(200);

    const originalFetch = globalThis.fetch;
    let capturedReferer = '';
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const hdrs = new Headers(init?.headers);
      capturedReferer = hdrs.get('Referer') ?? '';
      return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      });
    }) as typeof fetch;

    try {
      const dlResp = await worker.fetch(
        new Request('https://worker.test/api/guidelines/bulk-gwe-2026-12345678/download'),
        env,
        dummyCtx
      );
      expect(dlResp.status).toBe(200);
      expect(dlResp.headers.get('Content-Type')).toBe('application/pdf');
      expect(capturedReferer).toBe('https://www.gwe.go.kr/');
      const bytes = new Uint8Array(await dlResp.arrayBuffer());
      expect(Array.from(bytes)).toEqual([0x25, 0x50, 0x44, 0x46, 0x2d]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('covers all 18 unique agencies across 3 daily cron triggers', () => {
    const w1 = resolveScheduledSlice('0 18 * * *');
    const w2 = resolveScheduledSlice('10 18 * * *');
    const w3 = resolveScheduledSlice('20 18 * * *');

    expect(w1.sliceIdx).toBe(0);
    expect(w1.includeOpenGoKr).toBe(true);
    expect(w2.sliceIdx).toBe(1);
    expect(w2.includeOpenGoKr).toBe(false);
    expect(w3.sliceIdx).toBe(2);
    expect(w3.includeOpenGoKr).toBe(false);

    const combined = [...w1.agencyIds, ...w2.agencyIds, ...w3.agencyIds];
    expect(combined).toHaveLength(18);
    expect(new Set(combined).size).toBe(18);
  });

  it('falls back cleanly to extracted text when upstream download fails or aborts', async () => {
    const env = makeTestEnv();
    const upsertResp = await worker.fetch(
      new Request('https://worker.test/api/admin/guidelines/bulk-upsert', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Crawl-Token': 'crawl-secret-ok',
        },
        body: JSON.stringify({
          documents: [
            {
              id: 'bulk-jge-2026-deadbeef',
              title: '2026 전남 계약제교원 운영 지침',
              agencyId: 'jeonnam',
              category: '인사·복무',
              year: 2026,
              effectiveDate: '2026-03-01',
              status: 'active',
              fileFormat: 'hwp',
              fileName: 'contract.hwp',
              fileSizeKB: 128,
              pageCount: 4,
              textExtracted: true,
              pdfConverted: false,
              extractionEngine: 'olefile-hwp-linux',
              gcsPath: 'd1://eduguide-db/python-bulk/bulk-jge-2026-deadbeef',
              sha256Short: 'deadbeef',
              collectedAt: '2026-11-30 16:40 KST',
              sourceChannel: 'agency_portal',
              sourceUrl: 'https://www.jge.go.kr/upload/open/contract.hwp',
              sourceBoardName: '전남교육청 공개 자료실',
              summary: '전남 계약제교원 운영 기준',
              tags: ['전남교육청'],
              sections: [
                {
                  id: 'bulk-jge-2026-deadbeef-s1',
                  clauseNumber: '제1조',
                  title: '채용 절차',
                  page: 1,
                  content: '기간제교원 공개 채용 원칙',
                },
              ],
            },
          ],
        }),
      }),
      env,
      dummyCtx
    );
    expect(upsertResp.status).toBe(200);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new DOMException('The operation was aborted', 'AbortError');
    }) as typeof fetch;

    try {
      const dlResp = await worker.fetch(
        new Request('https://worker.test/api/guidelines/bulk-jge-2026-deadbeef/download'),
        env,
        dummyCtx
      );
      expect(dlResp.status).toBe(200);
      expect(dlResp.headers.get('Content-Type')).toContain('text/plain');
      expect(dlResp.headers.get('X-Download-Fallback')).toBe('extracted-text');
      expect(dlResp.headers.get('X-Storage-Source')).toBe('d1-extracted-text');
      const txt = await dlResp.text();
      expect(txt).toContain('전남 계약제교원 운영 지침');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('supports optional R2 upload and serves cached original and PDF binaries from R2', async () => {
    const envNoR2 = makeTestEnv();
    const healthNoR2 = await (
      await worker.fetch(new Request('https://worker.test/health'), envNoR2, dummyCtx)
    ).json() as { modes: { r2: string; gcs: string } };
    expect(healthNoR2.modes.r2).toBe('unconfigured');

    const r2Denied = await worker.fetch(
      new Request('https://worker.test/api/admin/files/moe-budget-2026?kind=original', {
        method: 'PUT',
        headers: { 'X-Crawl-Token': 'crawl-secret-ok' },
        body: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]),
      }),
      envNoR2,
      dummyCtx
    );
    expect(r2Denied.status).toBe(503);

    const r2Bucket = createMemoryR2Bucket();
    const env = makeTestEnv({ FILES_BUCKET: r2Bucket });

    const healthLive = await (
      await worker.fetch(new Request('https://worker.test/health'), env, dummyCtx)
    ).json() as { modes: { r2: string; gcs: string } };
    expect(healthLive.modes.r2).toBe('live');
    expect(healthLive.modes.gcs).toBe('live');

    const docResp = await worker.fetch(
      new Request('https://worker.test/api/admin/guidelines/bulk-upsert', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Crawl-Token': 'crawl-secret-ok',
        },
        body: JSON.stringify({
          documents: [
            {
              id: 'r2-cbe-2026-11223344',
              title: '2026 충북 교육행정 지침',
              agencyId: 'chungbuk',
              category: '학교회계·예산',
              year: 2026,
              effectiveDate: '2026-03-01',
              status: 'active',
              fileFormat: 'pdf',
              fileName: 'cbe_guide.pdf',
              fileSizeKB: 100,
              pageCount: 5,
              textExtracted: true,
              pdfConverted: true,
              extractionEngine: 'pypdf',
              gcsPath: 'd1://eduguide-db/python-bulk/r2-cbe-2026-11223344',
              pdfGcsPath: 'https://www.cbe.go.kr/comm/nttFileDownload.do?fileKey=xyz',
              sha256Short: '11223344',
              collectedAt: '2026-11-30 16:45 KST',
              sourceChannel: 'agency_portal',
              sourceUrl: 'https://www.cbe.go.kr/comm/nttFileDownload.do?fileKey=xyz',
              sourceBoardName: '충북교육청 공개 자료실',
              summary: '충북 지침 요약',
              tags: ['충북교육청'],
              sections: [],
            },
          ],
        }),
      }),
      env,
      dummyCtx
    );
    expect(docResp.status).toBe(200);

    const authFail = await worker.fetch(
      new Request('https://worker.test/api/admin/files/r2-cbe-2026-11223344?kind=original', {
        method: 'PUT',
        body: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]),
      }),
      env,
      dummyCtx
    );
    expect(authFail.status).toBe(403);

    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
    const uploadResp = await worker.fetch(
      new Request('https://worker.test/api/admin/files/r2-cbe-2026-11223344?kind=original', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/pdf',
          'X-Crawl-Token': 'crawl-secret-ok',
        },
        body: pdfBytes,
      }),
      env,
      dummyCtx
    );
    expect(uploadResp.status).toBe(200);
    const uploadJson = (await uploadResp.json()) as {
      ok: boolean;
      gcsPath: string;
      pdfGcsPath: string;
    };
    expect(uploadJson.ok).toBe(true);
    expect(uploadJson.gcsPath).toBe('r2://eduguide-files/originals/chungbuk/2026/r2-cbe-2026-11223344.pdf');
    expect(uploadJson.pdfGcsPath).toBe(uploadJson.gcsPath);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('Upstream fetch must not run when cached in R2');
    }) as typeof fetch;

    try {
      const r2Dl = await worker.fetch(
        new Request('https://worker.test/api/guidelines/r2-cbe-2026-11223344/download'),
        env,
        dummyCtx
      );
      expect(r2Dl.status).toBe(200);
      expect(r2Dl.headers.get('X-Storage-Source')).toBe('cloudflare-r2');
      expect(new Uint8Array(await r2Dl.arrayBuffer())).toEqual(pdfBytes);

      const r2HeadPdf = await worker.fetch(
        new Request('https://worker.test/api/guidelines/r2-cbe-2026-11223344/pdf', {
          method: 'HEAD',
        }),
        env,
        dummyCtx
      );
      expect(r2HeadPdf.status).toBe(200);
      expect(r2HeadPdf.headers.get('X-Storage-Source')).toBe('cloudflare-r2');
      expect(r2HeadPdf.headers.get('Content-Length')).toBe(String(pdfBytes.byteLength));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('sends top 5 matched docs with table context to Gemini RAG', async () => {
    const originalFetch = globalThis.fetch;
    let sentPrompt = '';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        sentPrompt = parsed.contents?.[0]?.parts?.[0]?.text ?? '';
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '[1] 기준에 따라 처리합니다.' }] } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${urlStr}`);
    }) as typeof fetch;

    try {
      const env = makeTestEnv({ GEMINI_API_KEY: 'test-gemini-key' });
      const bulkDocs = [1, 2, 3, 4, 5].map((i) => ({
        id: `rag-doc-${i}`,
        title: `2026 학교안전 매뉴얼 ${i}`,
        agencyId: 'moe',
        category: '시설·안전',
        year: 2026,
        effectiveDate: '2026-03-01',
        status: 'active',
        fileFormat: 'hwpx',
        fileName: `safety_${i}.hwpx`,
        fileSizeKB: 256,
        pageCount: 5,
        textExtracted: true,
        pdfConverted: false,
        extractionEngine: 'hwpx-xml-linux',
        gcsPath: `d1://eduguide-db/python-bulk/rag-doc-${i}`,
        sha256Short: `0000000${i}`,
        collectedAt: '2026-11-30 16:45 KST',
        sourceChannel: 'agency_portal',
        sourceUrl: `https://www.moe.go.kr/upload/safety_${i}.hwpx`,
        sourceBoardName: '교육부 공개 자료실',
        summary: `학교안전 특화 기준 ${i}`,
        tags: ['교육부'],
        sections: [
          {
            id: `rag-doc-${i}-s1`,
            clauseNumber: `제${i}조`,
            title: '학교안전점검 기준',
            page: 1,
            content: `특수키워드학교안전배치기준 상세 내용 ${i} `.repeat(15),
            table: {
              caption: '배치 인원 기준표',
              headers: ['구분', '인원'],
              rows: [['30명 이상', '2명']],
            },
          },
        ],
      }));

      await worker.fetch(
        new Request('https://worker.test/api/admin/guidelines/bulk-upsert', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Crawl-Token': 'crawl-secret-ok',
          },
          body: JSON.stringify({ documents: bulkDocs }),
        }),
        env,
        dummyCtx
      );

      const ragResp = await worker.fetch(
        new Request('https://worker.test/api/rag/ask', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: '특수키워드학교안전배치기준' }),
        }),
        env,
        dummyCtx
      );
      expect(ragResp.status).toBe(200);
      const ragJson = (await ragResp.json()) as { citations: unknown[] };
      expect(ragJson.citations).toHaveLength(5);
      expect(sentPrompt).toContain('[5]');
      expect(sentPrompt).toContain('배치 인원 기준표');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('filters out footer, header, WAQC, and privacy chrome links from detail HTML', () => {
    const html = `
      <html><body>
        <header><a href="/upload/header.pdf">누리집 가이드.pdf</a></header>
        <div class="board_view">
          <a href="/comm/nttFileDownload.do?fileKey=real1" title="2026 학사운영 지침.hwpx 다운로드">2026 학사운영 지침.hwpx</a>
          <a href="/comm/nttFileDownload.do?fileKey=waqc1">WAQC_품질인증서.pdf</a>
          <a href="/comm/nttFileDownload.do?fileKey=priv1">개인정보처리방침.hwp</a>
        </div>
        <footer>
          <a href="/upload/footer_cert.pdf">웹접근성 품질인증서.pdf</a>
        </footer>
      </body></html>
    `;
    const files = extractAttachmentLinksFromDetailHtml(
      html,
      'https://www.cbe.go.kr/cbe/na/ntt/selectNttInfo.do?mi=11456&bbsId=1770&nttSn=1',
      'chungbuk',
      '충북교육청 공개 자료실',
      '2026 학사운영 지침',
      10
    );
    expect(files).toHaveLength(1);
    expect(files[0].fileUrl).toBe('https://www.cbe.go.kr/comm/nttFileDownload.do?fileKey=real1');
    expect(files[0].fileName).toBe('2026 학사운영 지침.hwpx');
  });

  it('covers all 18 agencies with expanded verified department boards (>= 4 each, >= 200 total) and selects rotated/query-prioritized subsets for Worker', () => {
    expect(AGENCIES_WITH_BOARDS).toHaveLength(18);
    let totalBoards = 0;
    for (const agency of AGENCIES_WITH_BOARDS) {
      expect(agency.boardUrls.length).toBeGreaterThanOrEqual(4);
      totalBoards += agency.boardUrls.length;
      for (const boardUrl of agency.boardUrls) {
        expect(() => assertPublicUrl(boardUrl)).not.toThrow();
        expect(BOARD_LABELS[boardUrl]).toBeTruthy();
      }
    }
    expect(totalBoards).toBeGreaterThanOrEqual(200);

    const seoul = AGENCIES_WITH_BOARDS.find((a) => a.id === 'seoul')!;
    const querySelected = selectBoardsForWorkerRun(
      seoul.boardUrls,
      BOARD_LABELS,
      ['감사'],
      4,
      0
    );
    expect(querySelected).toHaveLength(4);
    expect(querySelected.some((b) => b.label.includes('감사'))).toBe(true);

    const rot0 = selectBoardsForWorkerRun(seoul.boardUrls, BOARD_LABELS, [], 4, 0);
    const rot1 = selectBoardsForWorkerRun(seoul.boardUrls, BOARD_LABELS, [], 4, 4);
    expect(rot0).toHaveLength(4);
    expect(rot1).toHaveLength(4);
    expect(rot0.map((b) => b.url)).not.toEqual(rot1.map((b) => b.url));

    // Multi-day scheduled cron at fixed UTC 18:00 must rotate across all 12 boards over 3 days
    const pickedUrlsOver3Days = new Set<string>();
    for (let dayOffset = 0; dayOffset < 3; dayOffset += 1) {
      const fixedHourUtc = Date.UTC(2026, 11, 3 + dayOffset, 18, 0, 0);
      const slot = computeCronRotationSlot(fixedHourUtc, 0);
      const chosen = selectBoardsForWorkerRun(seoul.boardUrls, BOARD_LABELS, [], 4, slot);
      chosen.forEach((b) => pickedUrlsOver3Days.add(b.url));
    }
    expect(pickedUrlsOver3Days.size).toBe(12);
  });

  it('builds paginated board URLs across all 5 Korean education CMS families', () => {
    expect(
      buildPaginatedBoardUrl(
        'https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316&m=0302&s=moe',
        1
      )
    ).toBe('https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316&m=0302&s=moe');

    const moeP2 = buildPaginatedBoardUrl(
      'https://www.moe.go.kr/boardCnts/listRenew.do?boardID=316&m=0302&s=moe',
      2
    );
    expect(moeP2).toContain('page=2');
    expect(moeP2).toContain('type=default');

    expect(
      buildPaginatedBoardUrl(
        'https://www.pen.go.kr/main/na/ntt/selectNttList.do?mi=30161&bbsId=2304',
        2
      )
    ).toContain('currPage=2');

    expect(
      buildPaginatedBoardUrl(
        'https://buseo.sen.go.kr/buseo/bu05/user/bbs/BD_selectBbsList.do?q_bbsSn=1199',
        3
      )
    ).toContain('q_currPage=3');

    expect(
      buildPaginatedBoardUrl(
        'https://www.jbe.go.kr/open/board/list.jbe?boardId=BBS_0000113',
        2
      )
    ).toContain('startPage=2');

    expect(
      buildPaginatedBoardUrl(
        'https://www.gwe.go.kr/main/bbs/list.do?key=bTIzMDcyMTExOTg1NTA=',
        2
      )
    ).toContain('pageIndex=2');
  });

  it('prioritizes query-matched and alias-matched posts across page 2 without starving multi-agency batches', async () => {
    const env = makeTestEnv();
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('boardID=316') && urlStr.includes('page=2')) {
        return new Response(
          `<a href="#none" onclick="goView('316', '2001', '0');">일반 안내</a>
           <a href="#none" onclick="goView('316', '2002', '0');">2026 늘봄학교 운영 지침</a>`,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      if (urlStr.includes('boardCnts/listRenew.do')) {
        return new Response(
          `<a href="https://www.moe.go.kr/boardCnts/list.do?boardID=316">2026학년도 공립 초·중등학교 회계 예산편성 기본지침.hwpx</a>`,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      if (urlStr.includes('boardSeq=2002')) {
        return new Response(
          `<div class="board_view"><p>2026학년도 늘봄학교 운영 기본지침 안내문입니다. 각급 학교에서는 참고 바랍니다.</p><a href="/upload/neulbom_2026.hwpx">늘봄학교_운영지침.hwpx</a></div>`,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      if (urlStr.includes('boardSeq=2001')) {
        return new Response(
          `<div class="board_view"><a href="/upload/other_2026.pdf">일반안내.pdf</a></div>`,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      if (urlStr.includes('/upload/neulbom_2026.hwpx')) {
        if ((init?.method ?? 'GET') === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: {
              'content-disposition': 'attachment; filename="neulbom_2026.hwpx"',
              'content-length': '2048',
            },
          });
        }
        return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    try {
      const result = await runCrawlPipeline(env.DB, env, {
        dryRun: false,
        agencyIds: ['moe'],
        maxDocsPerAgency: 1,
        maxPages: 2,
        query: '늘봄학교',
        includeOpenGoKr: false,
      });

      expect(result.documentsIngested).toBe(1);
      expect(result.ingestedDocs?.[0].title).toContain('늘봄학교');
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Alias-aware post title scoring + 3-agency batch starvation + probing reserve guard
    const envMulti = makeTestEnv();
    const visitedUrls: string[] = [];
    let detailFetchOrder: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      visitedUrls.push(urlStr);
      if (urlStr.includes('moe.go.kr/boardCnts')) {
        return new Response(
          Array.from({ length: 8 }, (_, idx) =>
            `<a href="#none" onclick="goView('316', '90${idx}', '0');">일반 공지 ${idx}</a>`
          ).join('\n'),
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      if (urlStr.includes('sen.go.kr') && !urlStr.includes('BD_selectBbs.do')) {
        return new Response(
          `<a href="BD_selectBbs.do?q_bbsSn=1199&q_bbscttSn=701">일반 공지 A</a>
           <a href="BD_selectBbs.do?q_bbsSn=1199&q_bbscttSn=702">2026학년도 학교폭력 사안처리 가이드</a>`,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      if (urlStr.includes('pen.go.kr') && !urlStr.includes('nttSn')) {
        return new Response(
          `<a href="/upload/busan_guide_2026.pdf">2026 부산 학교폭력 예방 계획.pdf</a>`,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      if (urlStr.includes('boardView.do') || urlStr.includes('BD_selectBbs.do')) {
        detailFetchOrder.push(urlStr);
        if (urlStr.includes('q_bbscttSn=702')) {
          return new Response(
            `<div class="board_view"><a href="/upload/seoul_violence_2026.pdf">학교폭력_사안처리_2026.pdf</a></div>`,
            { status: 200, headers: { 'Content-Type': 'text/html' } }
          );
        }
        return new Response('<div class="board_view"><p>첨부 없음</p></div>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      if (urlStr.endsWith('.pdf')) {
        if ((init?.method ?? 'GET') === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'content-length': '1024' },
          });
        }
        return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    try {
      const multiReq = new Request('https://worker.test/api/crawl/realtime', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://worker.test',
        },
        body: JSON.stringify({
          agencyIds: ['moe', 'seoul', 'busan'],
          maxDocsPerAgency: 3,
          maxPages: 2,
          query: '학폭',
        }),
      });
      const multiResp = await worker.fetch(multiReq, envMulti, dummyCtx);
      expect(multiResp.status).toBe(200);
      const multiJson = (await multiResp.json()) as {
        agenciesProcessed: number;
        documentsDiscovered: number;
        documentsIngested: number;
        ingestedDocs: Array<{ agencyId: string; title: string }>;
      };
      expect(multiJson.agenciesProcessed).toBe(3);
      // Agency 1 (moe) noise must NOT starve agency 2 (seoul) or agency 3 (busan)
      expect(visitedUrls.some((u) => u.includes('sen.go.kr'))).toBe(true);
      expect(visitedUrls.some((u) => u.includes('pen.go.kr'))).toBe(true);
      // Alias '학폭' -> prioritizes q_bbscttSn=702 ('학교폭력') before 701 ('일반 공지 A')
      const seoulDetails = detailFetchOrder.filter((u) => u.includes('q_bbscttSn='));
      expect(seoulDetails[0]).toContain('q_bbscttSn=702');
      // Reserved probing budget ensures every discovered item gets ingested
      expect(multiJson.documentsDiscovered).toBeGreaterThanOrEqual(2);
      expect(multiJson.documentsIngested).toBe(multiJson.documentsDiscovered);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('parses elis.go.kr edulaw HTML (5-column & 4-column) and serves D1 ordinance upsert, filtering, and search integration', async () => {
    const unfilteredHtml = `
      <table>
        <tr><th>자치단체</th><th>법규명</th><th>법규구분</th><th>공포일자</th><th>제·개정구분</th></tr>
        <tr>
          <td>경상남도교육청</td>
          <td class="a-l"><a href="javascript:void(0)" onclick="fnSrchDtls('/DRF/lawService.do?OC=juminegov&target=ordin&MST=2191075&type=HTML');">경상남도교육청 도민감사관 및 청렴옴부즈만 운영 규정</a></td>
          <td>훈령</td>
          <td>2026-12-03</td>
          <td>일부개정</td>
        </tr>
        <tr>
          <td>전남광주통합특별시교육청</td>
          <td class="a-l"><a href="javascript:void(0)" onclick="fnSrchDtls('/DRF/lawService.do?OC=juminegov&target=ordin&MST=2190001&type=HTML');">전남광주통합특별시 학원 설립·운영 조례</a></td>
          <td>조례</td>
          <td>2026-11-28</td>
          <td>제정</td>
        </tr>
      </table>
    `;
    const parsed5 = parseElisEduLawHtml(unfilteredHtml);
    expect(parsed5).toHaveLength(2);
    expect(parsed5[0]).toMatchObject({
      agencyId: 'gyeongnam',
      title: '경상남도교육청 도민감사관 및 청렴옴부즈만 운영 규정',
      ordinanceKind: '훈령',
      promulgationDate: '2026-12-03',
      mstId: '2191075',
      lawGoKrUrl: 'https://www.law.go.kr/LSW/ordinInfoP.do?ordinSeq=2191075',
    });
    expect(parsed5[1].agencyId).toBe('jeonnam');

    const filtered4Html = `
      <table>
        <tr>
          <td class="a-l"><a href="javascript:void(0)" onclick="fnSrchDtls('/DRF/lawService.do?OC=juminegov&target=ordin&MST=2180959&type=HTML');">서울특별시교육청 학교운영위원회 조례</a></td>
          <td>조례</td>
          <td>2026-11-05</td>
          <td>일부개정</td>
        </tr>
      </table>
    `;
    const parsed4 = parseElisEduLawHtml(filtered4Html, '서울특별시교육청', 'seoul');
    expect(parsed4).toHaveLength(1);
    expect(parsed4[0]).toMatchObject({
      id: 'ordin-seoul-2180959',
      agencyId: 'seoul',
      agencyName: '서울특별시교육청',
      ordinanceKind: '조례',
    });

    const env = makeTestEnv();
    const denied = await worker.fetch(
      new Request('https://worker.test/api/admin/ordinances/bulk-upsert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ordinances: parsed5 }),
      }),
      env,
      dummyCtx
    );
    expect(denied.status).toBe(403);

    const bulkResp = await worker.fetch(
      new Request('https://worker.test/api/admin/ordinances/bulk-upsert', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Crawl-Token': 'crawl-secret-ok',
        },
        body: JSON.stringify({
          ordinances: [
            ...parsed5,
            ...parsed4,
            {
              ...parsed4[0],
              id: 'bad-ord',
              lawGoKrUrl: 'https://evil.example.com/bad',
            },
          ],
        }),
      }),
      env,
      dummyCtx
    );
    expect(bulkResp.status).toBe(200);
    const bulkJson = (await bulkResp.json()) as {
      upserted: number;
      rejected: Array<{ id?: string }>;
    };
    expect(bulkJson.upserted).toBe(3);
    expect(bulkJson.rejected).toHaveLength(1);

    const listResp = await worker.fetch(
      new Request(
        'https://worker.test/api/laws/ordinances?agencyId=seoul&kind=' +
          encodeURIComponent('조례') +
          '&q=' +
          encodeURIComponent('학운위')
      ),
      env,
      dummyCtx
    );
    expect(listResp.status).toBe(200);
    const listJson = (await listResp.json()) as {
      totalCount: number;
      items: Array<{ id: string; title: string }>;
      agencyCounts: Record<string, number>;
    };
    expect(listJson.totalCount).toBe(1);
    expect(listJson.items[0].id).toBe('ordin-seoul-2180959');

    const lawOrdinSearch = await worker.fetch(
      new Request(
        'https://worker.test/api/laws/search?target=ordin&query=' +
          encodeURIComponent('도민감사관')
      ),
      env,
      dummyCtx
    );
    expect(lawOrdinSearch.status).toBe(200);
    const ordinSearchJson = (await lawOrdinSearch.json()) as {
      items: Array<{ lawName: string; target: string }>;
    };
    expect(
      ordinSearchJson.items.some((i) => i.lawName.includes('도민감사관') && i.target === 'ordin')
    ).toBe(true);
  });

  it('decodes Korean HTML entities, avoids polluting D1 with seeds, surfaces D1 write failures, and handles refresh=1 & service lookup', async () => {
    const entityHtml = `
      <table><tr>
        <td>서울특별시교육청</td>
        <td class="a-l"><a onclick="fnSrchDtls('MST=99001');">서울특별시 &lsquo;학생&middot;교직원&#183;학부모&#xB7;지역사회&rsquo; 협력 조례</a></td>
        <td>조례</td>
        <td>2026-12-01</td>
        <td>제정</td>
      </tr></table>
    `;
    const decoded = parseElisEduLawHtml(entityHtml);
    expect(decoded).toHaveLength(1);
    expect(decoded[0].title).toBe('서울특별시 ‘학생·교직원·학부모·지역사회’ 협력 조례');

    // Empty D1 must report sourceMode='seed' without persisting ordin-*-seed-* into D1
    const env = makeTestEnv();
    const emptyRes = await worker.fetch(
      new Request('https://worker.test/api/laws/ordinances?agencyId=jeju'),
      env,
      dummyCtx
    );
    expect(emptyRes.status).toBe(200);
    const emptyJson = (await emptyRes.json()) as {
      sourceMode: string;
      totalCount: number;
      items: Array<{ agencyId: string }>;
    };
    expect(emptyJson.sourceMode).toBe('seed');
    expect(emptyJson.totalCount).toBeGreaterThanOrEqual(1);
    expect(emptyJson.items[0].agencyId).toBe('jeju');

    // Batch > 100 must return 400
    const overLimit = await worker.fetch(
      new Request('https://worker.test/api/admin/ordinances/bulk-upsert', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Crawl-Token': 'crawl-secret-ok',
        },
        body: JSON.stringify({
          ordinances: Array.from({ length: 101 }, (_, i) => ({
            ...decoded[0],
            id: `ordin-seoul-${i}`,
          })),
        }),
      }),
      env,
      dummyCtx
    );
    expect(overLimit.status).toBe(400);

    // D1 write failure on bulk-upsert must return 500 rather than silent 200
    const brokenDb = {
      prepare: () => ({
        bind: () => ({
          first: async () => null,
          all: async () => ({ success: true, meta: {}, results: [] }),
          run: async () => {
            throw new Error('D1_ERROR: table ordinances locked');
          },
        }),
        first: async () => null,
        all: async () => ({ success: true, meta: {}, results: [] }),
        run: async () => {
          throw new Error('D1_ERROR: table ordinances locked');
        },
      }),
      batch: async () => {
        throw new Error('D1_ERROR: write failed');
      },
    } as unknown as D1Database;
    const failedBulk = await worker.fetch(
      new Request('https://worker.test/api/admin/ordinances/bulk-upsert', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Crawl-Token': 'crawl-secret-ok',
        },
        body: JSON.stringify({ ordinances: decoded }),
      }),
      { ...env, DB: brokenDb },
      dummyCtx
    );
    expect(failedBulk.status).toBe(500);

    // Mocked fetch for jeonnam (queries both 7140000 and 8490000) and refresh=1 + service detail
    const seenOrgs: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (u.hostname.includes('elis.go.kr')) {
        const org = u.searchParams.get('org') ?? '';
        seenOrgs.push(org);
        if (org === '8490000') {
          return new Response(
            `<table><tr><td class="a-l"><a onclick="fnSrchDtls('MST=849001');">전라남도교육청 학교안전 조례</a></td><td>조례</td><td>2026-10-12</td><td>일부개정</td></tr></table>`,
            { status: 200 }
          );
        }
        return new Response(
          `<table><tr><td class="a-l"><a onclick="fnSrchDtls('MST=714001');">전남광주통합특별시교육청 독서교육 조례</a></td><td>조례</td><td>2026-11-12</td><td>제정</td></tr></table>`,
          { status: 200 }
        );
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    try {
      const jn = await fetchRecentOrdinancesFromElis({ agencyId: 'jeonnam' });
      expect(seenOrgs).toContain('7140000');
      expect(seenOrgs).toContain('8490000');
      expect(jn).toHaveLength(2);

      const liveRefresh = await worker.fetch(
        new Request('https://worker.test/api/laws/ordinances?agencyId=jeonnam&refresh=1'),
        env,
        dummyCtx
      );
      expect(liveRefresh.status).toBe(200);
      const liveJson = (await liveRefresh.json()) as {
        sourceMode: string;
        items: Array<{ id: string }>;
      };
      expect(liveJson.sourceMode).toBe('live');
      expect(liveJson.items.some((i) => i.id === 'ordin-jeonnam-849001')).toBe(true);

      const detailRes = await worker.fetch(
        new Request('https://worker.test/api/laws/service/ordin/714001'),
        env,
        dummyCtx
      );
      expect(detailRes.status).toBe(200);
      const detailJson = (await detailRes.json()) as {
        target: string;
        data: { id?: string } | null;
      };
      expect(detailJson.target).toBe('ordin');
      expect(detailJson.data?.id).toBe('ordin-jeonnam-714001');

      // Periodic cron/crawl pipeline with includeOpenGoKr=true also refreshes elis.go.kr within budget
      seenOrgs.length = 0;
      await runCrawlPipeline(env.DB, env, {
        dryRun: false,
        agencyIds: ['sejong'],
        maxDocsPerAgency: 1,
        maxPages: 1,
        includeOpenGoKr: true,
      });
      expect(seenOrgs).toContain('');
    } finally {
      globalThis.fetch = originalFetch;
    }

    // refresh=1 network failure gracefully preserves cached D1 ordinances with sourceMode='d1'
    globalThis.fetch = (async () => new Response('down', { status: 503 })) as typeof fetch;
    try {
      const degradedRefresh = await worker.fetch(
        new Request('https://worker.test/api/laws/ordinances?agencyId=jeonnam&refresh=1'),
        env,
        dummyCtx
      );
      expect(degradedRefresh.status).toBe(200);
      const degradedJson = (await degradedRefresh.json()) as {
        sourceMode: string;
        items: Array<{ id: string }>;
      };
      expect(degradedJson.sourceMode).toBe('d1');
      expect(degradedJson.items.some((i) => i.id === 'ordin-jeonnam-714001')).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('GitHub Actions bulk crawl dispatch proxy', () => {
  it('reports modes.githubDispatch in /health based on GITHUB_DISPATCH_TOKEN', async () => {
    const unconfiguredResp = await worker.fetch(
      new Request('https://worker.test/health'),
      makeTestEnv(),
      dummyCtx
    );
    expect(unconfiguredResp.status).toBe(200);
    const unconfiguredJson = (await unconfiguredResp.json()) as {
      modes: { githubDispatch?: string };
    };
    expect(unconfiguredJson.modes.githubDispatch).toBe('unconfigured');

    const liveResp = await worker.fetch(
      new Request('https://worker.test/health'),
      makeTestEnv({ GITHUB_DISPATCH_TOKEN: 'ghp_test_token_123' } as Partial<WorkerEnv>),
      dummyCtx
    );
    expect(liveResp.status).toBe(200);
    const liveJson = (await liveResp.json()) as {
      modes: { githubDispatch?: string };
    };
    expect(liveJson.modes.githubDispatch).toBe('live');
  });

  it('rejects missing/invalid X-Crawl-Token with 403 and missing GITHUB_DISPATCH_TOKEN with 503', async () => {
    const noTokenDispatch = await worker.fetch(
      new Request('https://worker.test/api/admin/bulk-crawl/dispatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agencies: 'all' }),
      }),
      makeTestEnv({ GITHUB_DISPATCH_TOKEN: 'ghp_test_token_123' } as Partial<WorkerEnv>),
      dummyCtx
    );
    expect(noTokenDispatch.status).toBe(403);

    const wrongTokenStatus = await worker.fetch(
      new Request('https://worker.test/api/admin/bulk-crawl/status', {
        headers: { 'X-Crawl-Token': 'wrong-token' },
      }),
      makeTestEnv({ GITHUB_DISPATCH_TOKEN: 'ghp_test_token_123' } as Partial<WorkerEnv>),
      dummyCtx
    );
    expect(wrongTokenStatus.status).toBe(403);

    const unconfiguredDispatch = await worker.fetch(
      new Request('https://worker.test/api/admin/bulk-crawl/dispatch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Crawl-Token': 'crawl-secret-ok',
        },
        body: JSON.stringify({ agencies: 'all' }),
      }),
      makeTestEnv(),
      dummyCtx
    );
    expect(unconfiguredDispatch.status).toBe(503);

    const unconfiguredStatus = await worker.fetch(
      new Request('https://worker.test/api/admin/bulk-crawl/status', {
        headers: { 'X-Crawl-Token': 'crawl-secret-ok' },
      }),
      makeTestEnv(),
      dummyCtx
    );
    expect(unconfiguredStatus.status).toBe(503);
  });

  it('validates agencies input, dispatches workflow_dispatch on main, and parses workflow runs without leaking tokens', async () => {
    const env = makeTestEnv({
      GITHUB_DISPATCH_TOKEN: 'ghp_super_secret_do_not_leak',
    } as Partial<WorkerEnv>);

    const badAgencyResp = await worker.fetch(
      new Request('https://worker.test/api/admin/bulk-crawl/dispatch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Crawl-Token': 'crawl-secret-ok',
        },
        body: JSON.stringify({ agencies: 'invalid_agency_id' }),
      }),
      env,
      dummyCtx
    );
    expect(badAgencyResp.status).toBe(400);

    const capturedRequests: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
    }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = String(input);
      const headersRecord: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((v, k) => {
          headersRecord[k.toLowerCase()] = v;
        });
      }
      capturedRequests.push({
        url: reqUrl,
        method: init?.method ?? 'GET',
        headers: headersRecord,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });

      if (reqUrl.endsWith('/dispatches')) {
        return new Response(null, { status: 204 });
      }
      if (reqUrl.includes('/runs')) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 987654321,
                run_number: 42,
                status: 'queued',
                conclusion: null,
                event: 'workflow_dispatch',
                created_at: '2026-12-03T08:00:00Z',
                updated_at: '2026-12-03T08:00:02Z',
                html_url:
                  'https://github.com/nomark0417-del/eduguide-kr/actions/runs/987654321',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    try {
      const dispatchResp = await worker.fetch(
        new Request('https://worker.test/api/admin/bulk-crawl/dispatch', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Crawl-Token': 'crawl-secret-ok',
          },
          body: JSON.stringify({
            agencies: 'moe, seoul',
            maxPages: 7,
            maxDocsPerAgency: 80,
          }),
        }),
        env,
        dummyCtx
      );
      expect(dispatchResp.status).toBe(200);
      const dispatchJson = (await dispatchResp.json()) as {
        ok: boolean;
        dispatched: boolean;
        repo: string;
        workflowFile: string;
        ref: string;
        inputs: {
          agencies: string;
          max_pages: string;
          max_docs_per_agency: string;
        };
        actionsUrl: string;
        latestRun?: { id: number; runNumber: number; status: string } | null;
      };
      expect(dispatchJson.ok).toBe(true);
      expect(dispatchJson.dispatched).toBe(true);
      expect(dispatchJson.repo).toBe('nomark0417-del/eduguide-kr');
      expect(dispatchJson.workflowFile).toBe('daily-bulk-crawl.yml');
      expect(dispatchJson.ref).toBe('main');
      expect(dispatchJson.inputs).toEqual({
        agencies: 'moe,seoul',
        max_pages: '7',
        max_docs_per_agency: '80',
      });
      expect(dispatchJson.latestRun?.id).toBe(987654321);
      expect(dispatchJson.latestRun?.runNumber).toBe(42);
      expect(JSON.stringify(dispatchJson)).not.toContain('ghp_super_secret_do_not_leak');

      expect(capturedRequests[0].url).toBe(
        'https://api.github.com/repos/nomark0417-del/eduguide-kr/actions/workflows/daily-bulk-crawl.yml/dispatches'
      );
      expect(capturedRequests[0].method).toBe('POST');
      expect(capturedRequests[0].headers['authorization']).toBe(
        'Bearer ghp_super_secret_do_not_leak'
      );
      expect(capturedRequests[0].headers['x-github-api-version']).toBe('2022-11-28');
      expect(JSON.parse(capturedRequests[0].body ?? '{}')).toEqual({
        ref: 'main',
        inputs: {
          agencies: 'moe,seoul',
          max_pages: '7',
          max_docs_per_agency: '80',
        },
      });

      const statusResp = await worker.fetch(
        new Request('https://worker.test/api/admin/bulk-crawl/status', {
          headers: { 'X-Crawl-Token': 'crawl-secret-ok' },
        }),
        env,
        dummyCtx
      );
      expect(statusResp.status).toBe(200);
      const statusJson = (await statusResp.json()) as {
        ok: boolean;
        runs: Array<{ id: number; runNumber: number; htmlUrl: string }>;
      };
      expect(statusJson.ok).toBe(true);
      expect(statusJson.runs).toHaveLength(1);
      expect(statusJson.runs[0].htmlUrl).toBe(
        'https://github.com/nomark0417-del/eduguide-kr/actions/runs/987654321'
      );

      // GitHub API 403 maps cleanly without leaking the token
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({ message: 'Resource not accessible by personal access token' }),
          { status: 403 }
        )) as typeof fetch;

      const forbiddenDispatch = await worker.fetch(
        new Request('https://worker.test/api/admin/bulk-crawl/dispatch', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Crawl-Token': 'crawl-secret-ok',
          },
          body: JSON.stringify({ agencies: 'all' }),
        }),
        env,
        dummyCtx
      );
      expect(forbiddenDispatch.status).toBe(502);
      const forbiddenBody = await forbiddenDispatch.text();
      expect(forbiddenBody).not.toContain('ghp_super_secret_do_not_leak');
      expect(forbiddenBody).toContain('Actions');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('Board health telemetry and lightweight hourly watch', () => {
  it('enforces X-Crawl-Token on /api/admin/board-health/report, tracks zero-item warnings & errors across 211 boards, and serves /api/board-health', async () => {
    const env = makeTestEnv();
    const unauth = await worker.fetch(
      new Request('https://worker.test/api/admin/board-health/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reports: [] }),
      }),
      env,
      dummyCtx
    );
    expect(unauth.status).toBe(403);

    const moeBoard = AGENCIES_WITH_BOARDS[0].boardUrls[0];
    const seoulBoard = AGENCIES_WITH_BOARDS[1].boardUrls[0];
    const busanBoard = AGENCIES_WITH_BOARDS[2].boardUrls[0];

    // Send 3 consecutive zero-item reports for seoulBoard + 1 error for busanBoard + healthy for moeBoard
    for (let round = 0; round < 3; round += 1) {
      const rep = await worker.fetch(
        new Request('https://worker.test/api/admin/board-health/report', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Crawl-Token': 'crawl-secret-ok',
          },
          body: JSON.stringify({
            reports: [
              {
                boardUrl: moeBoard,
                agencyId: 'moe',
                boardName: BOARD_LABELS[moeBoard] ?? '교육부',
                itemCount: 5,
                topPostUrl: 'https://www.moe.go.kr/boardCnts/viewRenew.do?boardID=316&boardSeq=100',
              },
              {
                boardUrl: seoulBoard,
                agencyId: 'seoul',
                boardName: BOARD_LABELS[seoulBoard] ?? '서울',
                itemCount: 0,
              },
              ...(round === 2
                ? [
                    {
                      boardUrl: busanBoard,
                      agencyId: 'busan',
                      boardName: BOARD_LABELS[busanBoard] ?? '부산',
                      itemCount: 0,
                      errorMessage: 'HTTP 503 Service Unavailable',
                    },
                  ]
                : []),
            ],
          }),
        }),
        env,
        dummyCtx
      );
      expect(rep.status).toBe(200);
    }

    const summaryResp = await worker.fetch(
      new Request('https://worker.test/api/board-health?onlyIssues=1'),
      env,
      dummyCtx
    );
    expect(summaryResp.status).toBe(200);
    const summaryJson = (await summaryResp.json()) as {
      ok: boolean;
      totalBoards: number;
      healthyBoards: number;
      warningZeroBoards: number;
      errorBoards: number;
      neverCheckedBoards: number;
      items: Array<{
        boardUrl: string;
        status: string;
        consecutiveZeroItems: number;
        consecutiveFailures: number;
      }>;
    };
    expect(summaryJson.ok).toBe(true);
    expect(summaryJson.totalBoards).toBe(211);
    expect(summaryJson.healthyBoards).toBe(1);
    expect(summaryJson.warningZeroBoards).toBe(1);
    expect(summaryJson.errorBoards).toBe(1);
    expect(summaryJson.neverCheckedBoards).toBe(208);

    const busanEntry = summaryJson.items.find((i) => i.boardUrl === busanBoard);
    const seoulEntry = summaryJson.items.find((i) => i.boardUrl === seoulBoard);
    expect(busanEntry?.status).toBe('error');
    expect(busanEntry?.consecutiveFailures).toBe(1);
    expect(seoulEntry?.status).toBe('warning_zero');
    expect(seoulEntry?.consecutiveZeroItems).toBe(3);
    // Healthy moeBoard excluded when onlyIssues=1
    expect(summaryJson.items.some((i) => i.boardUrl === moeBoard)).toBe(false);
  });

  it('runs lightweight board watch prioritizing stale boards and auto-dispatches ONLY changed agencies with cooldown protection', async () => {
    const env = makeTestEnv({
      GITHUB_DISPATCH_TOKEN: 'ghp_watch_secret_token',
    } as Partial<WorkerEnv>);

    const moeBoard = AGENCIES_WITH_BOARDS[0].boardUrls[0];
    const seoulBoard = AGENCIES_WITH_BOARDS[1].boardUrls[0];

    // Pre-seed moeBoard & seoulBoard baselines with an older top_post_url and all other 209 boards as recently checked
    const seedReports = AGENCIES_WITH_BOARDS.flatMap((ag) =>
      ag.boardUrls.map((url) => ({
        boardUrl: url,
        agencyId: ag.id,
        boardName: BOARD_LABELS[url] ?? ag.name,
        itemCount: 3,
        topPostUrl:
          url === moeBoard
            ? 'https://www.moe.go.kr/boardCnts/viewRenew.do?boardID=316&boardSeq=100'
            : `${url}#top-1`,
        checkedAt:
          url === moeBoard || url === seoulBoard
            ? '2026-12-03T00:00:00.000Z'
            : '2026-12-04T08:00:00.000Z',
      }))
    );

    const seedResp = await worker.fetch(
      new Request('https://worker.test/api/admin/board-health/report', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Crawl-Token': 'crawl-secret-ok',
        },
        body: JSON.stringify({ reports: seedReports }),
      }),
      env,
      dummyCtx
    );
    expect(seedResp.status).toBe(200);

    const dispatchedPayloads: Array<{ url: string; body: string }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = String(input);
      if (reqUrl.includes('/dispatches')) {
        dispatchedPayloads.push({
          url: reqUrl,
          body: typeof init?.body === 'string' ? init.body : '',
        });
        return new Response(null, { status: 204 });
      }
      if (reqUrl.includes('/runs')) {
        return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
      }
      // moeBoard now has a NEW top post (boardSeq=200), seoulBoard has direct/unchanged HTML
      if (reqUrl === moeBoard) {
        return new Response(
          `<html><body><a href="#none" onclick="javascript:goView('316', '200', '0');">2026 신규 지침 공고</a></body></html>`,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      return new Response('<html><body><p>변경 없음</p></body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }) as typeof fetch;

    try {
      const watchResp = await worker.fetch(
        new Request('https://worker.test/api/admin/board-watch/run', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Crawl-Token': 'crawl-secret-ok',
          },
          body: JSON.stringify({ maxBoards: 2, triggerDispatch: true }),
        }),
        env,
        dummyCtx
      );
      expect(watchResp.status).toBe(200);
      const watchJson = (await watchResp.json()) as {
        ok: boolean;
        checkedBoards: number;
        changedAgencies: string[];
        dispatched: boolean;
      };
      expect(watchJson.ok).toBe(true);
      expect(watchJson.checkedBoards).toBe(2);
      expect(watchJson.changedAgencies).toEqual(['moe']);
      expect(watchJson.dispatched).toBe(true);
      expect(dispatchedPayloads).toHaveLength(1);
      expect(JSON.parse(dispatchedPayloads[0].body).inputs.agencies).toBe('moe');

      // Second watch within cooldown does NOT double-dispatch GitHub Actions
      const secondWatch = await worker.fetch(
        new Request('https://worker.test/api/admin/board-watch/run', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Crawl-Token': 'crawl-secret-ok',
          },
          body: JSON.stringify({ maxBoards: 2, triggerDispatch: true }),
        }),
        env,
        dummyCtx
      );
      expect(secondWatch.status).toBe(200);
      const secondJson = (await secondWatch.json()) as { dispatched: boolean };
      expect(secondJson.dispatched).toBe(false);
      expect(dispatchedPayloads).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('triggers runLightweightBoardWatch when scheduled cron is 30 * * * *', async () => {
    const env = makeTestEnv();
    const waitPromises: Array<Promise<unknown>> = [];
    const scheduledCtx = {
      waitUntil(p: Promise<unknown>) {
        waitPromises.push(p);
      },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('<html><body><p>ok</p></body></html>', { status: 200 })) as typeof fetch;

    try {
      await worker.scheduled(
        { cron: '30 * * * *', scheduledTime: Date.now(), noRetry() {} } as ScheduledController,
        env,
        scheduledCtx
      );
      await Promise.all(waitPromises);
      const summaryResp = await worker.fetch(
        new Request('https://worker.test/api/board-health'),
        env,
        dummyCtx
      );
      const summary = (await summaryResp.json()) as { healthyBoards: number };
      expect(summary.healthyBoards).toBe(36);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('classifies HTTP 526 and edge aborts as worker_restricted, sends browser headers, delegates stale edge-restricted agencies to Python, and restores healthy on Python report', async () => {
    const env = makeTestEnv({
      GITHUB_DISPATCH_TOKEN: 'ghp_watch_secret_token',
    } as Partial<WorkerEnv>);

    const gangwonBoard = AGENCIES_WITH_BOARDS.find((a) => a.id === 'gangwon')!.boardUrls[0];
    const jeonnamBoard = AGENCIES_WITH_BOARDS.find((a) => a.id === 'jeonnam')!.boardUrls[0];
    const moeBoard = AGENCIES_WITH_BOARDS.find((a) => a.id === 'moe')!.boardUrls[0];

    // Seed all other 209 boards as recent, leave gangwon & jeonnam oldest with NO lastOkAt (or stale)
    const seedReports = AGENCIES_WITH_BOARDS.flatMap((ag) =>
      ag.boardUrls
        .filter((u) => u !== gangwonBoard && u !== jeonnamBoard)
        .map((url) => ({
          boardUrl: url,
          agencyId: ag.id,
          boardName: BOARD_LABELS[url] ?? ag.name,
          itemCount: 3,
          topPostUrl: `${url}#top-1`,
          checkedAt: '2026-12-04T08:00:00.000Z',
        }))
    );

    await worker.fetch(
      new Request('https://worker.test/api/admin/board-health/report', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Crawl-Token': 'crawl-secret-ok',
        },
        body: JSON.stringify({ reports: seedReports }),
      }),
      env,
      dummyCtx
    );

    const dispatchedAgencies: string[] = [];
    let capturedUserAgent = '';
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = String(input);
      if (reqUrl.includes('/dispatches')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          inputs?: { agencies?: string };
        };
        dispatchedAgencies.push(parsed.inputs?.agencies ?? '');
        return new Response(null, { status: 204 });
      }
      if (reqUrl.includes('/runs')) {
        return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
      }
      capturedUserAgent = new Headers(init?.headers).get('User-Agent') ?? '';
      if (reqUrl === gangwonBoard) {
        return new Response('SSL handshake failed', { status: 526 });
      }
      if (reqUrl === jeonnamBoard) {
        const abortErr = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      return new Response('<html><body>ok</body></html>', { status: 200 });
    }) as typeof fetch;

    try {
      const watchResp = await worker.fetch(
        new Request('https://worker.test/api/admin/board-watch/run', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Crawl-Token': 'crawl-secret-ok',
          },
          body: JSON.stringify({ maxBoards: 2, triggerDispatch: true }),
        }),
        env,
        dummyCtx
      );
      expect(watchResp.status).toBe(200);
      const watchJson = (await watchResp.json()) as {
        checkedBoards: number;
        edgeRestrictedAgencies?: string[];
        dispatched: boolean;
        errorBoards: number;
        workerRestrictedBoards: number;
      };
      expect(watchJson.checkedBoards).toBe(2);
      expect(watchJson.errorBoards).toBe(0);
      expect(watchJson.workerRestrictedBoards).toBe(2);
      expect(watchJson.edgeRestrictedAgencies?.sort()).toEqual(['gangwon', 'jeonnam']);
      expect(watchJson.dispatched).toBe(true);
      expect(dispatchedAgencies[0].split(',').sort()).toEqual(['gangwon', 'jeonnam']);
      expect(capturedUserAgent).toContain('Chrome/');

      const healthResp = await worker.fetch(
        new Request('https://worker.test/api/board-health?onlyIssues=1'),
        env,
        dummyCtx
      );
      const healthJson = (await healthResp.json()) as {
        errorBoards: number;
        workerRestrictedBoards: number;
        items: Array<{ boardUrl: string; status: string; consecutiveFailures: number }>;
      };
      expect(healthJson.errorBoards).toBe(0);
      expect(healthJson.workerRestrictedBoards).toBe(2);
      expect(healthJson.items.every((i) => i.status === 'worker_restricted')).toBe(true);
      expect(healthJson.items.every((i) => i.consecutiveFailures === 0)).toBe(true);

      // Python bulk_sync_d1 reports gangwonBoard as healthy -> status flips back to healthy
      const pythonReportResp = await worker.fetch(
        new Request('https://worker.test/api/admin/board-health/report', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Crawl-Token': 'crawl-secret-ok',
          },
          body: JSON.stringify({
            reports: [
              {
                boardUrl: gangwonBoard,
                agencyId: 'gangwon',
                boardName: BOARD_LABELS[gangwonBoard] ?? '강원',
                itemCount: 5,
                errorMessage: null,
              },
              {
                boardUrl: moeBoard,
                agencyId: 'moe',
                boardName: BOARD_LABELS[moeBoard] ?? '교육부',
                itemCount: 5,
                errorMessage: null,
              },
            ],
          }),
        }),
        env,
        dummyCtx
      );
      expect(pythonReportResp.status).toBe(200);

      const postPythonHealth = (await (
        await worker.fetch(new Request('https://worker.test/api/board-health?onlyIssues=1'), env, dummyCtx)
      ).json()) as {
        workerRestrictedBoards: number;
        items: Array<{ boardUrl: string }>;
      };
      expect(postPythonHealth.workerRestrictedBoards).toBe(1);
      expect(postPythonHealth.items.some((i) => i.boardUrl === gangwonBoard)).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
