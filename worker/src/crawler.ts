import { getAgencyById } from '../../web/src/data/agencies';
import type {
  BoardHealthReportItem,
  BoardWatchRunResponse,
  CrawlIngestedDocSummary,
  CrawlRunRequest,
  CrawlRunResponse,
  DocumentSection,
  EducationOrdinance,
  FileFormat,
  GuidelineCategory,
  GuidelineDocument,
  SourceChannel,
} from '../../web/src/types/guideline';
import {
  expandTokenAliases,
  normalizeKoreanSearchText,
  tokenizeQuery,
} from '../../web/src/utils/search';
import { AGENCIES_WITH_BOARDS, BOARD_LABELS } from './data/agencyBoards';
import {
  applyLifecycleSuperseding,
  countCoveredAgencies,
  getBoardHealthSummary,
  getCooldownRemainingMs,
  loadCrawlDedupIndex,
  recordBoardHealthBatch,
  saveBatchSummary,
  selectStaleBoardsForWatch,
  setCooldownUntil,
  upsertGuideline,
  upsertOrdinances,
  WORKER_EDGE_RESTRICTED_PREFIX,
} from './repository';
import { assertPublicUrl, SecurityPolicyError, sha256HexShort } from './security';

const CRAWLER_USER_AGENT = 'Mozilla/5.0 (compatible; EduGuidePublicCrawler/1.0)';
const DEFAULT_FETCH_TIMEOUT_MS = 8000;
const SUPPORTED_EXTENSIONS = ['.hwpx', '.hwp', '.pdf'] as const;
const UNSUPPORTED_EXTENSIONS = [
  '.xlsx',
  '.xls',
  '.zip',
  '.7z',
  '.rar',
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.bmp',
  '.webp',
  '.ppt',
  '.pptx',
  '.doc',
  '.docx',
  '.mp4',
  '.mp3',
  '.avi',
  '.mov',
  '.csv',
] as const;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hasUnsupportedExtension(textOrUrl: string): boolean {
  if (!textOrUrl || inferFileFormat(textOrUrl)) return false;
  const lower = textOrUrl.toLowerCase();
  return UNSUPPORTED_EXTENSIONS.some((ext) =>
    new RegExp(`${escapeRegExp(ext)}(?:$|[^a-z0-9])`).test(lower)
  );
}

function repairMojibakeFilename(name: string): string {
  if (!name) return name;
  const bytes = new Uint8Array(name.length);
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code > 0xff) return name;
    bytes[i] = code;
  }
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (decoded !== name) return decoded;
  } catch {
    // Try EUC-KR / CP949 fallback below
  }
  try {
    const decodedKr = new TextDecoder('euc-kr', { fatal: true }).decode(bytes);
    if (decodedKr !== name && /[\uac00-\ud7a3]/.test(decodedKr)) {
      return decodedKr;
    }
  } catch {
    // Ignore decode failure
  }
  return name;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
const POST_DETAIL_PATTERNS = [
  'selectnttinfo',
  'bbsview',
  'boardview',
  'view.do',
  'bd_selectbbs.do',
  'view.jbe',
  'view.jje',
  'viewrenew.do',
  'board.php?mode=view',
  'mode=view',
  'nttsn=',
  'boardseq=',
  'nttid=',
  'articleno=',
];
const ATTACHMENT_ENDPOINT_PATTERNS = [
  'filedown',
  'download.do',
  'download.jbe',
  'download.jje',
  'atchfile',
  'getfile',
  'filedownload',
];

const SITE_CHROME_NOISE_PATTERNS = [
  'waqc',
  '접근성',
  '품질인증',
  '누리집가이드',
  '누리집 가이드',
  '누리집 이용안내',
  '누리집 안내서',
  '홈페이지 운영지침',
  '정보주체의 동의',
  '개인정보처리방침',
  '개인정보 처리방침',
  '뷰어 다운로드',
  '아크로뱃',
  '한글뷰어',
] as const;

export function isSiteChromeNoise(textOrUrl: string): boolean {
  const lower = (textOrUrl ?? '').toLowerCase();
  return SITE_CHROME_NOISE_PATTERNS.some((pat) => lower.includes(pat));
}

function stripChromeSections(html: string): string {
  return html.replace(/<(header|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
}

export function extractPostBodyExcerpt(detailHtml: string): string {
  if (!detailHtml) return '';
  const cleaned = stripChromeSections(
    detailHtml
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
  );

  let region = cleaned;
  const containerMatch = cleaned.match(
    /<(div|section|td)\b[^>]*class="[^"]*(?:bbs_view|board_view|view_con|view_cont|con_box|ntt_cn|board_txt)[^"]*"[^>]*>([\s\S]*?)<\/\1>/i
  );
  if (containerMatch?.[2]) {
    region = containerMatch[2];
  } else {
    const articleMatch = cleaned.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
    if (articleMatch?.[1]) region = articleMatch[1];
  }

  const text = stripTags(region);
  const hangulCount = (text.match(/[가-힣]/g) ?? []).length;
  if (hangulCount < 20 || isSiteChromeNoise(text)) return '';
  return text.slice(0, 280).trim();
}
const PREVIEW_URL_PATTERNS = [
  'synapviewer',
  '/synap/',
  'preview.do',
  'opengen_view.php',
  'fileview.do',
  'docview.do',
];

export function isPreviewOrHtmlUrl(url: string): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  if (PREVIEW_URL_PATTERNS.some((pat) => lower.includes(pat))) {
    return true;
  }
  try {
    const pathname = new URL(lower).pathname;
    return (
      pathname.endsWith('.htm') ||
      pathname.endsWith('.html') ||
      pathname.endsWith('.shtml')
    );
  } catch {
    return false;
  }
}
const GENERIC_LINK_LABELS = new Set([
  '다운로드',
  '첨부파일',
  '파일받기',
  '내려받기',
  'download',
  '첨부',
]);

const CATEGORY_KEYWORD_RULES: Array<[GuidelineCategory, string[]]> = [
  ['학교회계·예산', ['학교회계', '예산', '이월금', '불용액', '결산', '추경', '세입', '세출', '목적사업비', '계약']],
  ['학원·교습소', ['학원', '교습소', '교습비', '개인과외', '교습시간', '학원법']],
  ['인사·복무', ['인사', '복무', '교원', '공무원', '휴직', '연가', '병가', '채용', '근무성적', '승진', '전보']],
  ['시설·안전', ['안전', '현장체험학습', '수학여행', '시설', '소방', '내진', '급식', '보건', '석면', '재난']],
  ['감사·청렴', ['감사', '청렴', '징계', '부패', '공직자', '행동강령', '갑질', '신고']],
  ['정보공개·민원', ['정보공개', '민원', '회의록', '공시', '개인정보', '국민신문고']],
  ['학사·교육과정', ['학사', '교육과정', '수업', '성적', '출결', '학교폭력', '방과후', '돌봄', '입학']],
];

export interface DiscoveredGuidelineFile {
  agencyId: string;
  boardUrl: string;
  boardName: string;
  title: string;
  fileUrl: string;
  fileFormat: FileFormat | 'unknown';
  fileName: string;
  sourceChannel: SourceChannel;
  year: number;
  effectiveDate: string;
  postExcerpt?: string;
}

interface ParsedAnchor {
  attrs: Record<string, string>;
  text: string;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&middot;|&centerdot;/gi, '·')
    .replace(/&lsquo;/gi, '‘')
    .replace(/&rsquo;/gi, '’')
    .replace(/&ldquo;/gi, '“')
    .replace(/&rdquo;/gi, '”')
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseAnchors(html: string): ParsedAnchor[] {
  const anchors: ParsedAnchor[] = [];
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(html)) !== null) {
    const attrRaw = match[1] ?? '';
    const innerHtml = match[2] ?? '';
    const attrs: Record<string, string> = {};
    const attrRe = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
    let aMatch: RegExpExecArray | null;
    while ((aMatch = attrRe.exec(attrRaw)) !== null) {
      const key = aMatch[1].toLowerCase();
      const val = decodeHtmlEntities(aMatch[2] ?? aMatch[3] ?? aMatch[4] ?? '');
      attrs[key] = val;
    }
    anchors.push({ attrs, text: stripTags(innerHtml) });
  }
  return anchors;
}

export function inferFileFormat(
  urlOrName: string,
  contentDisposition = ''
): FileFormat | null {
  const candidates = [contentDisposition.toLowerCase(), urlOrName.toLowerCase()];
  for (const item of candidates) {
    for (const ext of SUPPORTED_EXTENSIONS) {
      if (item.includes(ext)) {
        return ext.slice(1) as FileFormat;
      }
    }
  }
  return null;
}

export function parseContentDispositionFilename(headerVal: string): string | null {
  if (!headerVal) return null;

  const rfc5987 = headerVal.match(/filename\*\s*=\s*[^']*'[^']*'\s*([^;]+)/i);
  if (rfc5987 && rfc5987[1]) {
    const raw = rfc5987[1].trim().replace(/^["']+|["']+$/g, '').replace(/;+$/, '');
    try {
      const decoded = repairMojibakeFilename(decodeURIComponent(raw.replace(/\+/g, ' ')));
      const base =
        decoded.split(/[\\/]/).pop()?.trim().replace(/^["']+|["']+$/g, '').replace(/;+$/, '') ?? '';
      if (base) return base;
    } catch {
      const repaired = repairMojibakeFilename(raw);
      if (repaired) return repaired;
    }
  }

  const stdMatch = headerVal.match(
    /filename\s*=\s*""([^"]+)""|filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)/i
  );
  if (stdMatch) {
    const raw = (stdMatch[1] ?? stdMatch[2] ?? stdMatch[3] ?? '')
      .trim()
      .replace(/;+$/, '')
      .replace(/^["']+|["']+$/g, '');
    try {
      const decoded = repairMojibakeFilename(decodeURIComponent(raw.replace(/\+/g, ' ')));
      const base =
        decoded.split(/[\\/]/).pop()?.trim().replace(/^["']+|["']+$/g, '').replace(/;+$/, '') ?? '';
      if (base) return base;
    } catch {
      const repaired = repairMojibakeFilename(raw);
      const base =
        repaired.split(/[\\/]/).pop()?.trim().replace(/^["']+|["']+$/g, '').replace(/;+$/, '') ?? '';
      if (base) return base;
    }
  }

  return null;
}

export function extractYearAndEffectiveDate(
  title: string,
  text = ''
): { year: number; effectiveDate: string } {
  const sample = `${title}\n${text.slice(0, 2000)}`;
  const fullDateMatch = sample.match(
    /(202\d)\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})/
  );
  if (fullDateMatch) {
    const year = Number(fullDateMatch[1]);
    const month = Number(fullDateMatch[2]);
    const day = Number(fullDateMatch[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return {
        year,
        effectiveDate: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      };
    }
  }

  const yearMatch = title.match(/(202\d)/) ?? sample.match(/(202\d)/);
  if (yearMatch) {
    const year = Number(yearMatch[1]);
    return { year, effectiveDate: `${year}-03-01` };
  }

  const kstYear = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
    }).format(new Date())
  );
  const safeYear = Number.isFinite(kstYear) ? kstYear : 2026;
  return { year: safeYear, effectiveDate: `${safeYear}-03-01` };
}

export function classifyCategory(title: string, text = ''): GuidelineCategory {
  const titleLower = title.toLowerCase();
  const bodyLower = text.slice(0, 3000).toLowerCase();
  let bestCat: GuidelineCategory = '학사·교육과정';
  let bestScore = 0;

  for (const [category, keywords] of CATEGORY_KEYWORD_RULES) {
    let score = 0;
    for (const kw of keywords) {
      if (titleLower.includes(kw)) score += 3;
      else if (bodyLower.includes(kw)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestCat = category;
    }
  }

  return bestCat;
}

export function extractLinksFromHtml(
  html: string,
  baseUrl: string,
  agencyId: string,
  boardName: string,
  limit = 5
): DiscoveredGuidelineFile[] {
  const discovered: DiscoveredGuidelineFile[] = [];
  const seen = new Set<string>();

  for (const anchor of parseAnchors(html)) {
    const href = (anchor.attrs.href ?? '').trim();
    const hrefLower = href.toLowerCase();
    if (!href || hrefLower.startsWith('#') || hrefLower.startsWith('javascript:')) continue;

    let absUrl: string;
    try {
      absUrl = new URL(href, baseUrl).toString();
    } catch {
      continue;
    }
    if (isPreviewOrHtmlUrl(absUrl)) continue;

    const fmt = inferFileFormat(absUrl) ?? inferFileFormat(anchor.text);
    if (!fmt) continue;

    let safeUrl: string;
    try {
      safeUrl = assertPublicUrl(absUrl);
    } catch {
      continue;
    }

    if (seen.has(safeUrl)) continue;
    seen.add(safeUrl);

    const parsedPath = new URL(safeUrl).pathname;
    let fileName = parsedPath.split('/').pop() || `${agencyId}_guideline.${fmt}`;
    if (!SUPPORTED_EXTENSIONS.some((ext) => fileName.toLowerCase().endsWith(ext))) {
      fileName = `${fileName}.${fmt}`;
    }

    const docTitle = anchor.text || fileName;
    const { year, effectiveDate } = extractYearAndEffectiveDate(docTitle);

    discovered.push({
      agencyId,
      boardUrl: baseUrl,
      boardName,
      title: docTitle,
      fileUrl: safeUrl,
      fileFormat: fmt,
      fileName,
      sourceChannel: 'agency_portal',
      year,
      effectiveDate,
    });
    if (discovered.length >= limit) break;
  }

  return discovered;
}

export function extractPostLinksFromHtml(
  html: string,
  baseUrl: string,
  limit = 10
): Array<{ url: string; title: string }> {
  const nativePosts: Array<{ url: string; title: string }> = [];
  const fallbackPosts: Array<{ url: string; title: string }> = [];
  const seenNative = new Set<string>();
  const seenFallback = new Set<string>();
  const parsedBase = new URL(baseUrl);
  const baseLower = baseUrl.toLowerCase();
  const isNttList = baseLower.includes('selectnttlist.do');
  const isBoardCntsList = baseLower.includes('boardcnts/list');
  const isBdList = baseLower.includes('bd_selectbbslist.do');
  const isBbsList = baseLower.includes('/bbs/list.do') && !isBoardCntsList;
  const preferNativeOnly = isNttList || isBoardCntsList || isBdList || isBbsList;

  for (const anchor of parseAnchors(html)) {
    const href = (anchor.attrs.href ?? '').trim();
    const hrefLower = href.toLowerCase();
    const onclick = (anchor.attrs.onclick ?? '').trim();
    const title = anchor.text;
    let candidateUrl: string | null = null;
    let isNative = false;

    const goViewMatch = `${onclick} ${href}`.match(
      /goView\(\s*['"]?(\d+)['"]?\s*,\s*['"]?(\d+)['"]?/
    );
    const gweMatch =
      !goViewMatch && isBbsList
        ? `${onclick} ${href}`.match(
          /goView\(\s*['"]?(\d+)['"]?\s*(?:,\s*['"]([^'"]*)['"])?/i
        )
        : null;

    if (goViewMatch) {
      isNative = true;
      const boardId = goViewMatch[1];
      const boardSeq = goViewMatch[2];
      const basePath = parsedBase.pathname || '/boardCnts/list.do';
      const detailPath = /listrenew\.do/i.test(basePath)
        ? basePath.replace(/listrenew\.do/i, 'viewRenew.do')
        : /list\.do/i.test(basePath)
          ? basePath.replace(/list\.do/i, 'view.do')
          : '/boardCnts/viewRenew.do';

      const params = new URLSearchParams({
        boardID: boardId,
        boardSeq,
        lev: '0',
        statusYN: 'W',
      });
      const sVal = parsedBase.searchParams.get('s');
      const mVal = parsedBase.searchParams.get('m');
      if (sVal) params.set('s', sVal);
      if (mVal) params.set('m', mVal);
      params.set('opType', 'N');
      candidateUrl = new URL(`${detailPath}?${params.toString()}`, baseUrl).toString();
    } else if (gweMatch) {
      const bbsSn = gweMatch[1];
      const stype = (gweMatch[2] ?? '').trim().toUpperCase();
      if (stype === 'E' || stype === 'Y') continue;
      isNative = true;
      const basePath = parsedBase.pathname || '/main/bbs/list.do';
      const viewPath = /list\.do$/i.test(basePath)
        ? basePath.replace(/list\.do$/i, 'view.do')
        : '/main/bbs/view.do';
      const params = new URLSearchParams();
      const keyVal = parsedBase.searchParams.get('key');
      const ctgryVal = parsedBase.searchParams.get('bbsCtgrySn');
      if (keyVal) params.set('key', keyVal);
      if (ctgryVal) params.set('bbsCtgrySn', ctgryVal);
      params.set('bbsSn', bbsSn);
      candidateUrl = new URL(`${viewPath}?${params.toString()}`, baseUrl).toString();
    } else if (isNttList && anchor.attrs['data-id']) {
      if (!title) continue;
      const nttSn = anchor.attrs['data-id'].trim();
      if (!/^[A-Za-z0-9_-]+$/.test(nttSn)) continue;
      isNative = true;
      const infoBase = baseUrl.replace(/selectnttlist\.do/i, 'selectNttInfo.do');
      const sep = infoBase.includes('?') ? '&' : '?';
      candidateUrl = `${infoBase}${sep}nttSn=${encodeURIComponent(nttSn)}`;
    } else if (href && !hrefLower.startsWith('#') && !hrefLower.startsWith('javascript:')) {
      try {
        const absUrl = new URL(href, baseUrl).toString();
        const lower = absUrl.toLowerCase();
        if (!inferFileFormat(absUrl)) {
          if (isBdList && lower.includes('bd_selectbbs.do')) {
            isNative = true;
            candidateUrl = absUrl;
          } else if (isBbsList && lower.includes('bbs/view.do')) {
            isNative = true;
            candidateUrl = absUrl;
          } else {
            const hasDataAttr =
              'data-ntt' in anchor.attrs ||
              'data-ntt-id' in anchor.attrs ||
              'data-seq' in anchor.attrs;
            if (
              hasDataAttr ||
              POST_DETAIL_PATTERNS.some((pat) => lower.includes(pat))
            ) {
              candidateUrl = absUrl;
            }
          }
        }
      } catch {
        // Ignore malformed relative href
      }
    }

    if (!candidateUrl) continue;

    let safeUrl: string;
    try {
      safeUrl = assertPublicUrl(candidateUrl);
    } catch {
      continue;
    }

    if (isNative) {
      if (seenNative.has(safeUrl)) continue;
      seenNative.add(safeUrl);
      nativePosts.push({ url: safeUrl, title });
      if (preferNativeOnly && nativePosts.length >= limit) break;
    } else {
      if (seenFallback.has(safeUrl)) continue;
      seenFallback.add(safeUrl);
      fallbackPosts.push({ url: safeUrl, title });
      if (!preferNativeOnly && nativePosts.length + fallbackPosts.length >= limit) {
        break;
      }
    }
  }

  if (preferNativeOnly) {
    return nativePosts.length > 0
      ? nativePosts.slice(0, limit)
      : fallbackPosts.slice(0, limit);
  }

  const combined: Array<{ url: string; title: string }> = [...nativePosts];
  const combinedSeen = new Set(seenNative);
  for (const post of fallbackPosts) {
    if (combined.length >= limit) break;
    if (!combinedSeen.has(post.url)) {
      combinedSeen.add(post.url);
      combined.push(post);
    }
  }
  return combined.slice(0, limit);
}

export function extractAttachmentLinksFromDetailHtml(
  html: string,
  baseUrl: string,
  agencyId: string,
  boardName: string,
  postTitle = '',
  limit = 5
): DiscoveredGuidelineFile[] {
  const discovered: DiscoveredGuidelineFile[] = [];
  const seen = new Set<string>();

  let downloadPrefix = '/comm/nttFileDownload.do?fileKey=';
  const gofdFnMatch = html.match(
    /function\s+goFileDown[\s\S]{0,400}?["']([^"']*nttFileDownload\.do\?fileKey=)["']/i
  );
  if (gofdFnMatch && gofdFnMatch[1]) {
    downloadPrefix = gofdFnMatch[1].trim();
  }
  if (
    downloadPrefix.toLowerCase() === '/comm/nttfiledownload.do?filekey=' &&
    /\/common\/nttFileDownload\.do\?fileKey=/i.test(html)
  ) {
    downloadPrefix = '/common/nttFileDownload.do?fileKey=';
  }

  const detailAnchors = parseAnchors(stripChromeSections(html));
  for (const anchor of detailAnchors) {
    const href = (anchor.attrs.href ?? '').trim();
    const hrefLower = href.toLowerCase();
    const onclick = (anchor.attrs.onclick ?? '').trim();
    const attrTitle = (anchor.attrs.title ?? '').replace(/\s+/g, ' ').trim();
    const attrTitleClean = attrTitle.replace(/\s*다운로드\s*$/, '').trim();
    if (isSiteChromeNoise(`${anchor.text} ${attrTitleClean} ${href}`)) {
      continue;
    }

    const gofdCall = `${href} ${onclick}`.match(
      /goFileDown\(\s*['"]([A-Za-z0-9_-]+)['"]\s*\)/i
    );

    let absUrl: string;
    let fmt: FileFormat | null;
    let effectiveLabel: string;

    if (gofdCall) {
      const fileKey = gofdCall[1].trim();
      try {
        absUrl = new URL(`${downloadPrefix}${fileKey}`, baseUrl).toString();
      } catch {
        continue;
      }
      if (hasUnsupportedExtension(`${anchor.text} ${attrTitleClean}`)) {
        continue;
      }
      effectiveLabel =
        attrTitleClean &&
          inferFileFormat(attrTitleClean) &&
          !inferFileFormat(anchor.text)
          ? attrTitleClean
          : anchor.text || attrTitleClean;
      fmt = inferFileFormat(effectiveLabel) ?? inferFileFormat(absUrl);
    } else {
      if (!href || hrefLower.startsWith('#') || hrefLower.startsWith('javascript:')) continue;

      try {
        absUrl = new URL(href, baseUrl).toString();
      } catch {
        continue;
      }

      const lower = absUrl.toLowerCase();
      fmt = inferFileFormat(absUrl) ?? inferFileFormat(anchor.text);
      const isAttachmentEndpoint = ATTACHMENT_ENDPOINT_PATTERNS.some((pat) =>
        lower.includes(pat)
      );
      if (!fmt && !isAttachmentEndpoint) continue;
      if (!fmt && hasUnsupportedExtension(`${anchor.text} ${absUrl}`)) continue;
      effectiveLabel = anchor.text;
    }

    if (isPreviewOrHtmlUrl(absUrl)) continue;

    let safeUrl: string;
    try {
      safeUrl = assertPublicUrl(absUrl);
    } catch {
      continue;
    }
    if (seen.has(safeUrl)) continue;
    seen.add(safeUrl);

    const rawName = new URL(safeUrl).pathname.split('/').pop() ?? '';
    let fileName: string;
    if (fmt && effectiveLabel && inferFileFormat(effectiveLabel)) {
      fileName = effectiveLabel;
    } else if (
      rawName &&
      SUPPORTED_EXTENSIONS.some((ext) => rawName.toLowerCase().endsWith(ext))
    ) {
      fileName = rawName;
    } else if (fmt) {
      fileName = `${rawName || `${agencyId}_guideline`}.${fmt}`;
    } else {
      fileName = rawName || `${agencyId}_attachment`;
    }

    const cleanText = GENERIC_LINK_LABELS.has(effectiveLabel.toLowerCase())
      ? ''
      : effectiveLabel;
    const docTitle = postTitle.trim() || cleanText || fileName;
    const { year, effectiveDate } = extractYearAndEffectiveDate(docTitle, fileName);

    discovered.push({
      agencyId,
      boardUrl: baseUrl,
      boardName,
      title: docTitle,
      fileUrl: safeUrl,
      fileFormat: fmt ?? 'unknown',
      fileName,
      sourceChannel: 'agency_portal',
      year,
      effectiveDate,
    });
    if (discovered.length >= limit) return discovered;
  }

  const raonkRe =
    /RAONKUPLOAD\.AddUploadedFile\(\s*'[^']*'\s*,\s*'([^']+)'\s*,\s*'([^']+)'/g;
  let rMatch: RegExpExecArray | null;
  while ((rMatch = raonkRe.exec(html)) !== null) {
    const origFilename = (rMatch[1] ?? '').trim();
    const uploadPath = (rMatch[2] ?? '').trim();
    const fmt = inferFileFormat(origFilename) ?? inferFileFormat(uploadPath);
    if (!fmt) continue;

    let absUrl: string;
    try {
      absUrl = new URL(uploadPath, baseUrl).toString();
    } catch {
      continue;
    }

    let safeUrl: string;
    try {
      safeUrl = assertPublicUrl(absUrl);
    } catch {
      continue;
    }
    if (seen.has(safeUrl)) continue;
    seen.add(safeUrl);

    const cleanName =
      origFilename.split(/[\\/]/).pop()?.trim() || `${agencyId}_guideline.${fmt}`;
    const docTitle = postTitle.trim() || cleanName.replace(/\.[^.]+$/, '');
    const { year, effectiveDate } = extractYearAndEffectiveDate(docTitle, cleanName);

    discovered.push({
      agencyId,
      boardUrl: baseUrl,
      boardName,
      title: docTitle,
      fileUrl: safeUrl,
      fileFormat: fmt,
      fileName: cleanName,
      sourceChannel: 'agency_portal',
      year,
      effectiveDate,
    });
    if (discovered.length >= limit) break;
  }

  const xfreeRe = /fileAttachAddTxt\(\s*(['"])([^'"]+)\1\s*,\s*(['"])([^'"]+)\3/g;
  let xMatch: RegExpExecArray | null;
  while (discovered.length < limit && (xMatch = xfreeRe.exec(html)) !== null) {
    const origFilename = (xMatch[2] ?? '').trim();
    const uploadPath = (xMatch[4] ?? '').trim();
    const fmt = inferFileFormat(origFilename) ?? inferFileFormat(uploadPath);
    if (!fmt) continue;

    let absUrl: string;
    try {
      absUrl = new URL(uploadPath, baseUrl).toString();
    } catch {
      continue;
    }

    let safeUrl: string;
    try {
      safeUrl = assertPublicUrl(absUrl);
    } catch {
      continue;
    }
    if (seen.has(safeUrl)) continue;
    seen.add(safeUrl);

    const cleanName =
      origFilename.split(/[\\/]/).pop()?.trim() || `${agencyId}_guideline.${fmt}`;
    const docTitle = postTitle.trim() || cleanName.replace(/\.[^.]+$/, '');
    const { year, effectiveDate } = extractYearAndEffectiveDate(docTitle, cleanName);

    discovered.push({
      agencyId,
      boardUrl: baseUrl,
      boardName,
      title: docTitle,
      fileUrl: safeUrl,
      fileFormat: fmt,
      fileName: cleanName,
      sourceChannel: 'agency_portal',
      year,
      effectiveDate,
    });
  }

  return discovered;
}

export function detectFormatFromHeaderBytes(
  prefixBytes: Uint8Array,
  fallback: FileFormat | 'unknown' | '' = ''
): FileFormat | null {
  if (
    prefixBytes.length >= 5 &&
    prefixBytes[0] === 0x25 &&
    prefixBytes[1] === 0x50 &&
    prefixBytes[2] === 0x44 &&
    prefixBytes[3] === 0x46 &&
    prefixBytes[4] === 0x2d
  ) {
    return 'pdf';
  }
  if (
    prefixBytes.length >= 8 &&
    prefixBytes[0] === 0xd0 &&
    prefixBytes[1] === 0xcf &&
    prefixBytes[2] === 0x11 &&
    prefixBytes[3] === 0xe0 &&
    prefixBytes[4] === 0xa1 &&
    prefixBytes[5] === 0xb1 &&
    prefixBytes[6] === 0x1a &&
    prefixBytes[7] === 0xe1
  ) {
    return 'hwp';
  }
  if (
    prefixBytes.length >= 4 &&
    prefixBytes[0] === 0x50 &&
    prefixBytes[1] === 0x4b &&
    prefixBytes[2] === 0x03 &&
    prefixBytes[3] === 0x04
  ) {
    return 'hwpx';
  }
  const headText = new TextDecoder('utf-8', { fatal: false })
    .decode(prefixBytes.slice(0, 64))
    .trimStart()
    .toLowerCase();
  if (
    headText.startsWith('<!doctype') ||
    headText.startsWith('<html') ||
    headText.startsWith('<script') ||
    headText.startsWith('<meta') ||
    headText.startsWith('<!--') ||
    headText.startsWith('<head') ||
    headText.startsWith('<?xml')
  ) {
    return null;
  }
  if (fallback === 'hwpx' || fallback === 'hwp' || fallback === 'pdf') {
    return fallback;
  }
  return null;
}

async function probeRemoteAttachmentMeta(
  item: DiscoveredGuidelineFile
): Promise<{
  fileName: string;
  fileFormat: FileFormat | null;
  fileSizeKB: number;
  shaShort: string;
  resolvedUrl: string;
}> {
  const safeUrl = assertPublicUrl(item.fileUrl);
  let targetUrl = safeUrl;
  let cd = '';
  let contentLength = 0;
  let contentType = '';
  let prefixBytes = new Uint8Array(0);
  let finalUrl = safeUrl;
  let shouldRetryCommon = false;

  const originReferer = (() => {
    try {
      return `${new URL(safeUrl).origin}/`;
    } catch {
      return '';
    }
  })();
  const effectiveReferer = item.boardUrl || originReferer;
  const baseHeaders: Record<string, string> = {
    'User-Agent': CRAWLER_USER_AGENT,
    ...(effectiveReferer ? { Referer: effectiveReferer } : {}),
  };

  try {
    const headResp = await fetchWithTimeout(
      targetUrl,
      {
        method: 'HEAD',
        redirect: 'follow',
        headers: baseHeaders,
      },
      6000
    );
    if (headResp.ok) {
      assertPublicUrl(headResp.url || targetUrl);
      finalUrl = headResp.url || targetUrl;
      cd = headResp.headers.get('content-disposition') ?? '';
      contentType = headResp.headers.get('content-type') ?? '';
      contentLength = Number(headResp.headers.get('content-length') ?? '0') || 0;
    } else if (
      headResp.status === 404 &&
      /\/comm\/nttfiledownload\.do\?filekey=/i.test(targetUrl)
    ) {
      shouldRetryCommon = true;
    }
  } catch {
    // Fall through to ranged/aborted GET probe
  }

  if (shouldRetryCommon) {
    targetUrl = assertPublicUrl(
      targetUrl.replace(
        /\/comm\/nttFileDownload\.do\?fileKey=/i,
        '/common/nttFileDownload.do?fileKey='
      )
    );
    finalUrl = targetUrl;
  }

  let detectedName = parseContentDispositionFilename(cd) ?? item.fileName;
  let detectedFmt: FileFormat | null =
    inferFileFormat(detectedName, cd) ??
    (contentType.includes('pdf')
      ? 'pdf'
      : item.fileFormat === 'unknown'
        ? null
        : item.fileFormat);

  if (!detectedFmt || !cd || shouldRetryCommon) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_FETCH_TIMEOUT_MS);
    try {
      let getResp = await fetch(targetUrl, {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          ...baseHeaders,
          Range: 'bytes=0-2047',
        },
      });
      if (
        getResp.status === 404 &&
        /\/comm\/nttfiledownload\.do\?filekey=/i.test(targetUrl)
      ) {
        await getResp.body?.cancel();
        targetUrl = assertPublicUrl(
          targetUrl.replace(
            /\/comm\/nttFileDownload\.do\?fileKey=/i,
            '/common/nttFileDownload.do?fileKey='
          )
        );
        getResp = await fetch(targetUrl, {
          method: 'GET',
          redirect: 'follow',
          signal: controller.signal,
          headers: {
            ...baseHeaders,
            Range: 'bytes=0-2047',
          },
        });
      }
      if (getResp.ok) {
        assertPublicUrl(getResp.url || targetUrl);
        finalUrl = getResp.url || targetUrl;
        cd = getResp.headers.get('content-disposition') ?? cd;
        contentType = getResp.headers.get('content-type') ?? contentType;
        contentLength =
          Number(getResp.headers.get('content-length') ?? '0') || contentLength;

        if (getResp.body) {
          const reader = getResp.body.getReader();
          const { value } = await reader.read();
          if (value) prefixBytes = value.slice(0, 64);
          await reader.cancel();
        }
      }
    } catch {
      // Ignore abort/probe failure and rely on metadata fallback
    } finally {
      clearTimeout(timer);
      controller.abort();
    }

    detectedName = parseContentDispositionFilename(cd) ?? item.fileName;
    detectedFmt =
      detectFormatFromHeaderBytes(
        prefixBytes,
        inferFileFormat(detectedName, cd) ??
        (contentType.includes('pdf')
          ? 'pdf'
          : item.fileFormat === 'unknown'
            ? ''
            : item.fileFormat)
      ) ??
      inferFileFormat(detectedName, cd) ??
      (item.fileFormat === 'unknown' ? null : item.fileFormat);
  }

  const normalizedName =
    detectedFmt && !SUPPORTED_EXTENSIONS.some((ext) => detectedName.toLowerCase().endsWith(ext))
      ? `${detectedName.replace(/\.+$/, '')}.${detectedFmt}`
      : detectedName;

  const shaShort = await sha256HexShort(
    `${finalUrl}|${normalizedName}|${contentLength}`,
    8
  );

  return {
    fileName: normalizedName,
    fileFormat: detectedFmt,
    fileSizeKB: contentLength > 0 ? Math.max(1, Math.round(contentLength / 1024)) : 512,
    shaShort,
    resolvedUrl: finalUrl,
  };
}

export interface OpenGoKrItemMeta {
  title: string;
  institutionName: string;
  agencyId: string;
  disclosureType: 'open_go_kr_full' | 'open_go_kr_partial';
  sourceUrl: string;
  attachmentUrl: string;
  fileName: string;
  publishedDate: string;
}

function mapInstitutionToAgency(instName: string): string {
  const mapping: Array<[string, string]> = [
    ['교육부', 'moe'],
    ['서울', 'seoul'],
    ['부산', 'busan'],
    ['대구', 'daegu'],
    ['인천', 'incheon'],
    ['광주', 'gwangju'],
    ['대전', 'daejeon'],
    ['울산', 'ulsan'],
    ['세종', 'sejong'],
    ['경기', 'gyeonggi'],
    ['강원', 'gangwon'],
    ['충북', 'chungbuk'],
    ['충청북', 'chungbuk'],
    ['충남', 'chungnam'],
    ['충청남', 'chungnam'],
    ['전북', 'jeonbuk'],
    ['전남', 'jeonnam'],
    ['전라남', 'jeonnam'],
    ['경북', 'gyeongbuk'],
    ['경상북', 'gyeongbuk'],
    ['경남', 'gyeongnam'],
    ['경상남', 'gyeongnam'],
    ['제주', 'jeju'],
  ];
  for (const [key, id] of mapping) {
    if (instName.includes(key)) return id;
  }
  return 'moe';
}

export const ELIS_EDULAW_URL = 'https://www.elis.go.kr/edulaw/eduLawList';

export const ELIS_AGENCY_ORG_CODES: Record<string, string[]> = {
  seoul: ['7010000'],
  busan: ['7150000'],
  daegu: ['7240000'],
  incheon: ['7310000'],
  gwangju: ['7380000'],
  daejeon: ['7430000'],
  ulsan: ['7480000'],
  sejong: ['9300000'],
  gyeonggi: ['7530000'],
  gangwon: ['7801000'],
  chungbuk: ['8000000'],
  chungnam: ['8140000'],
  jeonbuk: ['8321000'],
  jeonnam: ['7140000', '8490000'],
  gyeongbuk: ['8750000'],
  gyeongnam: ['9010000'],
  jeju: ['9290000'],
};

export function mapOrdinanceAgencyNameToId(agencyName: string): string {
  const clean = (agencyName ?? '').trim();
  if (!clean) return 'moe';
  if (clean.includes('전남광주')) return 'jeonnam';
  const mapping: Array<[string, string]> = [
    ['서울', 'seoul'],
    ['부산', 'busan'],
    ['대구', 'daegu'],
    ['인천', 'incheon'],
    ['광주', 'gwangju'],
    ['대전', 'daejeon'],
    ['울산', 'ulsan'],
    ['세종', 'sejong'],
    ['경기', 'gyeonggi'],
    ['강원', 'gangwon'],
    ['충북', 'chungbuk'],
    ['충청북', 'chungbuk'],
    ['충남', 'chungnam'],
    ['충청남', 'chungnam'],
    ['전북', 'jeonbuk'],
    ['전라북', 'jeonbuk'],
    ['전남', 'jeonnam'],
    ['전라남', 'jeonnam'],
    ['경북', 'gyeongbuk'],
    ['경상북', 'gyeongbuk'],
    ['경남', 'gyeongnam'],
    ['경상남', 'gyeongnam'],
    ['제주', 'jeju'],
    ['교육부', 'moe'],
  ];
  for (const [key, id] of mapping) {
    if (clean.includes(key)) return id;
  }
  return 'moe';
}

function stripTagsClean(fragment: string): string {
  return decodeHtmlEntities(fragment.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseElisEduLawHtml(
  html: string,
  defaultAgencyName = '',
  defaultAgencyId = ''
): EducationOrdinance[] {
  const results: EducationOrdinance[] = [];
  const seen = new Set<string>();
  const collectedLabel = `${formatKstTimestamp(new Date()).slice(0, 16)} KST`;
  const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowRe.exec(html)) !== null) {
    const rowHtml = rowMatch[1] ?? '';
    if (/<th[\s>]/i.test(rowHtml)) continue;
    const cells = Array.from(rowHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)).map(
      (m) => m[1] ?? ''
    );
    if (cells.length < 4 || cells.length > 6) continue;

    let rawAgency = defaultAgencyName;
    let titleHtml = '';
    let kind = '';
    let pubDate = '';
    let revType = '';

    if (cells.length >= 5) {
      rawAgency = stripTagsClean(cells[0]);
      titleHtml = cells[1];
      kind = stripTagsClean(cells[2]);
      pubDate = stripTagsClean(cells[3]);
      revType = stripTagsClean(cells[4]);
    } else {
      titleHtml = cells[0];
      kind = stripTagsClean(cells[1]);
      pubDate = stripTagsClean(cells[2]);
      revType = stripTagsClean(cells[3]);
    }

    const title = stripTagsClean(titleHtml);
    if (!title || title === '법규명') continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pubDate)) continue;

    const effectiveAgencyName =
      rawAgency ||
      stripTagsClean(title.split(/\s+/)[0] ?? '') ||
      '시도교육청';
    const agencyId =
      defaultAgencyId || mapOrdinanceAgencyNameToId(effectiveAgencyName);
    const mstMatch = titleHtml.match(/MST=(\d+)/i);
    const mstId = mstMatch ? mstMatch[1] : '';
    const lawGoKrUrl = mstId
      ? `https://www.law.go.kr/LSW/ordinInfoP.do?ordinSeq=${mstId}`
      : `https://www.law.go.kr/자치법규/${encodeURIComponent(title)}`;
    const elisUrl = `${ELIS_EDULAW_URL}?srchKwd=${encodeURIComponent(title)}`;
    const fallbackSlug = title.replace(/[^가-힣a-zA-Z0-9]/g, '').slice(0, 16) || 'item';
    const id = `ordin-${agencyId}-${mstId || fallbackSlug}`;

    if (seen.has(id)) continue;
    seen.add(id);

    results.push({
      id,
      agencyId,
      agencyName: effectiveAgencyName,
      title,
      ordinanceKind: kind || '기타',
      promulgationDate: pubDate,
      revisionType: revType || '기타',
      mstId: mstId || id,
      lawGoKrUrl,
      elisUrl,
      collectedAt: collectedLabel,
    });
  }

  return results;
}

export async function fetchRecentOrdinancesFromElis(options: {
  agencyId?: string;
  query?: string;
  page?: number;
  pageSize?: number;
} = {}): Promise<EducationOrdinance[]> {
  assertPublicUrl(ELIS_EDULAW_URL);
  const agencyId = (options.agencyId ?? '').trim();
  const orgCodes =
    agencyId && agencyId !== 'all' ? ELIS_AGENCY_ORG_CODES[agencyId] ?? [] : [];
  const targets = orgCodes.length > 0 ? orgCodes : [''];
  const q = (options.query ?? '').trim();
  const page = String(Math.max(1, options.page ?? 1));
  const pageSize = String(Math.min(100, Math.max(10, options.pageSize ?? 50)));
  const agencyName = agencyId && agencyId !== 'all' ? getAgencyById(agencyId).name : '';
  const merged: EducationOrdinance[] = [];
  const seen = new Set<string>();

  for (const orgCode of targets) {
    const url = new URL(ELIS_EDULAW_URL);
    if (orgCode) {
      url.searchParams.set('org', orgCode);
    }
    if (q) {
      url.searchParams.set('srchKwd', q);
    }
    url.searchParams.set('curPage', page);
    url.searchParams.set('pageSize', pageSize);

    const resp = await fetchWithTimeout(url.toString(), {
      redirect: 'follow',
      headers: { 'User-Agent': CRAWLER_USER_AGENT },
    });
    if (!resp.ok) continue;

    const html = await resp.text();
    const parsed = parseElisEduLawHtml(
      html,
      agencyName,
      agencyId && agencyId !== 'all' ? agencyId : ''
    );
    for (const item of parsed) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
  }

  return merged;
}

function readXmlTag(block: string, tagName: string): string {
  const match = block.match(
    new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)</${tagName}>`, 'i')
  );
  return match ? decodeHtmlEntities(match[1]).trim() : '';
}

export function parseOpenGoKrXml(xmlText: string): OpenGoKrItemMeta[] {
  const items: OpenGoKrItemMeta[] = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRe.exec(xmlText)) !== null) {
    const block = match[1] ?? '';
    const title = readXmlTag(block, 'infoSj') || readXmlTag(block, 'sj');
    if (!title) continue;

    const instName = readXmlTag(block, 'insttNm') || '교육부';
    const othbc = readXmlTag(block, 'othbcSeNm') || '공개';
    const sourceUrl =
      readXmlTag(block, 'infoUrl') ||
      'https://www.open.go.kr/othicInfo/infoList/orginlInfoList.do';
    const attachUrl = readXmlTag(block, 'atchFileUrl');
    const fileName = readXmlTag(block, 'atchFileNm') || `${title.slice(0, 30)}.pdf`;
    const pubDate = readXmlTag(block, 'prodDe') || '2026-01-01';

    try {
      const safeSource = assertPublicUrl(sourceUrl);
      const safeAttach = attachUrl ? assertPublicUrl(attachUrl) : '';
      items.push({
        title,
        institutionName: instName,
        agencyId: mapInstitutionToAgency(instName),
        disclosureType: othbc.includes('부분') ? 'open_go_kr_partial' : 'open_go_kr_full',
        sourceUrl: safeSource,
        attachmentUrl: safeAttach,
        fileName,
        publishedDate: pubDate,
      });
    } catch {
      continue;
    }
  }
  return items;
}

function formatKstTimestamp(date: Date): string {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
    .format(date)
    .replace(' ', ' ');
  return parts;
}

function computeNextDailyKst0300(now: Date): string {
  const kstNow = formatKstTimestamp(now);
  const kstHour = Number(kstNow.slice(11, 13));
  const targetRef =
    Number.isFinite(kstHour) && kstHour < 3
      ? now
      : new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const datePart = formatKstTimestamp(targetRef).slice(0, 10);
  return `${datePart} 03:00 KST`;
}

export function buildPaginatedBoardUrl(boardUrl: string, page: number): string {
  if (page <= 1) return boardUrl;
  let parsed: URL;
  try {
    parsed = new URL(boardUrl);
  } catch {
    return boardUrl;
  }

  const lowerPath = parsed.pathname.toLowerCase();
  if (lowerPath.includes('boardcnts/list')) {
    parsed.searchParams.set('page', String(page));
    if (!parsed.searchParams.has('type')) {
      parsed.searchParams.set('type', 'default');
    }
  } else if (lowerPath.includes('/bbs/list.do') && !lowerPath.includes('boardcnts/list')) {
    parsed.searchParams.set('pageIndex', String(page));
  } else if (lowerPath.includes('selectnttlist.do')) {
    parsed.searchParams.set('currPage', String(page));
  } else if (lowerPath.includes('bd_selectbbslist.do')) {
    parsed.searchParams.set('q_currPage', String(page));
  } else if (lowerPath.includes('list.jje') || lowerPath.includes('list.jbe')) {
    parsed.searchParams.set('startPage', String(page));
  } else {
    parsed.searchParams.set('page', String(page));
  }

  return parsed.toString();
}

function scorePostTitleForQuery(title: string, queryTokens: string[]): number {
  if (queryTokens.length === 0 || !title) return 0;
  const lower = title.toLowerCase();
  const compact = normalizeKoreanSearchText(lower);
  let score = 0;
  for (const tok of queryTokens) {
    const t = tok.toLowerCase();
    const compactTok = normalizeKoreanSearchText(t);
    if (lower.includes(t) || (compactTok.length > 0 && compact.includes(compactTok))) {
      score += 6;
      continue;
    }
    const aliases = expandTokenAliases(t);
    if (
      aliases.some((alias) => {
        if (alias === t || alias === compactTok) return false;
        const normAlias = normalizeKoreanSearchText(alias);
        return (
          lower.includes(alias) ||
          (normAlias.length >= 2 && compact.includes(normAlias))
        );
      })
    ) {
      score += 3;
    }
  }
  return score;
}

export function selectBoardsForWorkerRun(
  boardUrls: string[],
  boardLabels: Record<string, string>,
  queryTokens: string[],
  maxBoards = 4,
  rotationSlot = 0
): Array<{ url: string; label: string }> {
  const mapped = boardUrls.map((url) => ({
    url,
    label: boardLabels[url] ?? '',
  }));
  if (mapped.length <= maxBoards) {
    return mapped;
  }

  const len = mapped.length;
  const offset = ((rotationSlot % len) + len) % len;
  const rotated = [...mapped.slice(offset), ...mapped.slice(0, offset)];

  if (queryTokens.length > 0) {
    const scored = mapped
      .map((entry, idx) => ({
        entry,
        idx,
        score: scorePostTitleForQuery(entry.label, queryTokens),
      }))
      .filter((item) => item.score > 0)
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
      .slice(0, maxBoards)
      .map((item) => item.entry);

    if (scored.length >= maxBoards) {
      return scored;
    }
    const chosenUrls = new Set(scored.map((e) => e.url));
    for (const candidate of mapped) {
      if (scored.length >= maxBoards) break;
      if (!chosenUrls.has(candidate.url)) {
        chosenUrls.add(candidate.url);
        scored.push(candidate);
      }
    }
    return scored;
  }

  return rotated.slice(0, maxBoards);
}

export function computeCronRotationSlot(nowMs: number, agencyIdx: number): number {
  const dayBucket = Math.floor(nowMs / (24 * 60 * 60 * 1000));
  const hourBucket = Math.floor(nowMs / (60 * 60 * 1000));
  return dayBucket * 4 + hourBucket + agencyIdx * 2;
}

export async function runCrawlPipeline(
  db: D1Database,
  env: Env,
  request: CrawlRunRequest = {}
): Promise<CrawlRunResponse> {
  const started = new Date();
  const kstStr = formatKstTimestamp(started);
  const batchId = `batch-${kstStr.slice(0, 10)}-${kstStr.slice(11).replace(/:/g, '')}`;
  const dryRun = request.dryRun ?? true;
  const maxDocsPerAgency = Math.min(20, Math.max(1, request.maxDocsPerAgency ?? 2));
  const maxPages = Math.min(3, Math.max(1, request.maxPages ?? 1));
  const queryTokens = tokenizeQuery((request.query ?? '').trim());
  const includeOpenGoKr = request.includeOpenGoKr ?? true;

  const targetAgencies =
    request.agencyIds && request.agencyIds.length > 0
      ? AGENCIES_WITH_BOARDS.filter((a) => request.agencyIds!.includes(a.id))
      : dryRun
        ? AGENCIES_WITH_BOARDS
        : AGENCIES_WITH_BOARDS.slice(0, 6);

  const blockedUrls: string[] = [];
  const errors: string[] = [];

  if (dryRun) {
    let discoveredCount = 0;
    for (const agency of targetAgencies) {
      for (const boardUrl of agency.boardUrls) {
        try {
          assertPublicUrl(boardUrl);
          discoveredCount += 1;
        } catch (err) {
          blockedUrls.push(
            `${boardUrl} (${err instanceof Error ? err.message : String(err)})`
          );
        }
      }
    }

    const finished = new Date();
    await saveBatchSummary(db, {
      batchId,
      scheduledCron: '매일 03:00~03:20 (KST) · 전국 18개 기관 3배치 자동 수집',
      lastRunAt: `${formatKstTimestamp(finished).slice(0, 16)} KST`,
      nextRunAt: computeNextDailyKst0300(finished),
      agenciesCovered: targetAgencies.length,
      totalAgencies: AGENCIES_WITH_BOARDS.length,
      publicOnlyVerified: blockedUrls.length === 0,
      gcsBucket: 'd1://eduguide-db (Workers Streaming Proxy)',
      firestoreCollection: 'D1:guidelines',
    });

    return {
      batchId,
      dryRun: true,
      startedAt: started.toISOString(),
      finishedAt: finished.toISOString(),
      agenciesProcessed: targetAgencies.length,
      documentsDiscovered: discoveredCount,
      documentsIngested: 0,
      documentsSkippedDuplicate: 0,
      blockedUrls,
      errors,
    };
  }

  const { existingHashes, existingSourceUrls } = await loadCrawlDedupIndex(db);
  const ingestedDocs: CrawlIngestedDocSummary[] = [];

  const discoveredItems: DiscoveredGuidelineFile[] = [];
  const MAX_OUTBOUND_FETCHES = 42;
  const PROBE_RESERVE_PER_ITEM = 2;
  let outboundFetches = 0;
  let budgetExhausted = false;
  const earlySkippedUrls = new Set<string>();

  for (let agencyIdx = 0; agencyIdx < targetAgencies.length; agencyIdx += 1) {
    const agency = targetAgencies[agencyIdx];
    const agencyItems: DiscoveredGuidelineFile[] = [];
    const remainingDiscoveryBudget = (extraReserveItems = 0): number =>
      MAX_OUTBOUND_FETCHES -
      outboundFetches -
      (discoveredItems.length + agencyItems.length + extraReserveItems) *
      PROBE_RESERVE_PER_ITEM;

    if (remainingDiscoveryBudget() <= 0) {
      budgetExhausted = true;
      break;
    }

    const seenUrls = new Set<string>();
    const rotationSlot =
      queryTokens.length > 0
        ? 0
        : computeCronRotationSlot(Date.now(), agencyIdx);
    const selectedBoards = selectBoardsForWorkerRun(
      agency.boardUrls,
      BOARD_LABELS,
      queryTokens,
      4,
      rotationSlot
    );
    const boardQuota = Math.max(
      1,
      Math.ceil(maxDocsPerAgency / Math.max(1, selectedBoards.length))
    );
    const remainingAgencies = targetAgencies.length - agencyIdx;
    const availForAgency = remainingDiscoveryBudget();
    const agencyStartFetches = outboundFetches;
    const agencyDiscoveryCap =
      remainingAgencies <= 1
        ? availForAgency
        : Math.max(4, Math.floor(availForAgency / remainingAgencies));

    for (let boardIdx = 0; boardIdx < selectedBoards.length; boardIdx += 1) {
      const { url: boardUrl, label: boardLabel } = selectedBoards[boardIdx];
      const agencyRemainingBudget = Math.min(
        remainingDiscoveryBudget(),
        agencyDiscoveryCap - (outboundFetches - agencyStartFetches)
      );
      if (agencyRemainingBudget <= 0) {
        if (remainingDiscoveryBudget() <= 0) {
          budgetExhausted = true;
        }
        break;
      }

      let safeBoard: string;
      try {
        safeBoard = assertPublicUrl(boardUrl);
      } catch (err) {
        blockedUrls.push(
          `${boardUrl} (${err instanceof Error ? err.message : String(err)})`
        );
        continue;
      }

      const remainingBoards = Math.max(1, selectedBoards.length - boardIdx);
      const remainingAgency = maxDocsPerAgency - agencyItems.length;
      if (remainingAgency <= 0) break;
      const curBoardCap = Math.min(
        remainingAgency,
        Math.max(boardQuota, Math.ceil(remainingAgency / remainingBoards))
      );
      const boardStartFetches = outboundFetches;
      const boardDiscoveryCap =
        remainingBoards <= 1
          ? agencyRemainingBudget
          : Math.max(2, Math.floor(agencyRemainingBudget / remainingBoards));
      let boardCollected = 0;
      const seenPostUrls = new Set<string>();
      const boardName = boardLabel || `${agency.name} 공개 자료실`;

      const canFetchInBoard = (reserveExtra = 0): boolean =>
        remainingDiscoveryBudget() - reserveExtra > 0 &&
        outboundFetches - agencyStartFetches + reserveExtra < agencyDiscoveryCap &&
        outboundFetches - boardStartFetches + reserveExtra < boardDiscoveryCap;

      for (let pageNum = 1; pageNum <= maxPages; pageNum += 1) {
        if (
          !canFetchInBoard() ||
          agencyItems.length >= maxDocsPerAgency ||
          boardCollected >= curBoardCap
        ) {
          if (remainingDiscoveryBudget() <= 0) {
            budgetExhausted = true;
          }
          break;
        }

        const pageUrl = buildPaginatedBoardUrl(safeBoard, pageNum);
        let listHtml = '';
        try {
          outboundFetches += 1;
          const resp = await fetchWithTimeout(pageUrl, {
            redirect: 'follow',
            headers: { 'User-Agent': CRAWLER_USER_AGENT },
          });
          if (!resp.ok) {
            errors.push(`${agency.id} (${pageUrl}): HTTP ${resp.status}`);
            break;
          }
          listHtml = await resp.text();
        } catch (err) {
          errors.push(
            `${agency.id} (${pageUrl}): ${err instanceof Error ? err.message : String(err)}`
          );
          break;
        }

        let foundOnPage = false;
        const directLimit = Math.min(
          curBoardCap - boardCollected,
          maxDocsPerAgency - agencyItems.length
        );
        for (const directItem of extractLinksFromHtml(
          listHtml,
          pageUrl,
          agency.id,
          boardName,
          Math.max(directLimit, 5)
        )) {
          foundOnPage = true;
          if (existingSourceUrls.has(directItem.fileUrl)) {
            earlySkippedUrls.add(directItem.fileUrl);
            continue;
          }
          if (
            !seenUrls.has(directItem.fileUrl) &&
            boardCollected < curBoardCap &&
            agencyItems.length < maxDocsPerAgency &&
            remainingDiscoveryBudget(1) >= 0
          ) {
            seenUrls.add(directItem.fileUrl);
            agencyItems.push(directItem);
            boardCollected += 1;
          }
        }

        if (agencyItems.length < maxDocsPerAgency && boardCollected < curBoardCap) {
          const rawPosts = extractPostLinksFromHtml(
            listHtml,
            pageUrl,
            Math.max(curBoardCap * 2, 4)
          ).filter((post) => !seenPostUrls.has(post.url));

          const scoredPosts = rawPosts.map((post) => ({
            post,
            titleScore: scorePostTitleForQuery(post.title, queryTokens),
          }));
          const orderedPosts =
            queryTokens.length > 0
              ? [...scoredPosts].sort((a, b) => b.titleScore - a.titleScore)
              : scoredPosts;

          for (const { post, titleScore } of orderedPosts) {
            seenPostUrls.add(post.url);
            foundOnPage = true;
            if (
              agencyItems.length >= maxDocsPerAgency ||
              boardCollected >= curBoardCap
            ) {
              break;
            }
            const reserveNextPage =
              queryTokens.length > 0 && pageNum < maxPages && titleScore === 0
                ? 1
                : 0;
            if (!canFetchInBoard(reserveNextPage)) {
              if (remainingDiscoveryBudget() <= 0) {
                budgetExhausted = true;
              }
              break;
            }
            try {
              outboundFetches += 1;
              let detailResp = await fetchWithTimeout(post.url, {
                redirect: 'follow',
                headers: { 'User-Agent': CRAWLER_USER_AGENT },
              });
              if (
                (detailResp.status === 400 ||
                  detailResp.status === 502 ||
                  detailResp.status === 503 ||
                  detailResp.status === 504) &&
                canFetchInBoard()
              ) {
                outboundFetches += 1;
                detailResp = await fetchWithTimeout(post.url, {
                  redirect: 'follow',
                  headers: { 'User-Agent': CRAWLER_USER_AGENT },
                });
              }
              if (!detailResp.ok) {
                errors.push(`${agency.id} 상세(${post.url}): HTTP ${detailResp.status}`);
                continue;
              }
              const detailHtml = await detailResp.text();
              const postExcerpt = extractPostBodyExcerpt(detailHtml);
              const perPostLimit = Math.min(
                2,
                curBoardCap - boardCollected,
                maxDocsPerAgency - agencyItems.length
              );
              for (const att of extractAttachmentLinksFromDetailHtml(
                detailHtml,
                post.url,
                agency.id,
                boardName,
                post.title,
                Math.max(1, perPostLimit)
              )) {
                if (existingSourceUrls.has(att.fileUrl)) {
                  earlySkippedUrls.add(att.fileUrl);
                  continue;
                }
                if (
                  !seenUrls.has(att.fileUrl) &&
                  boardCollected < curBoardCap &&
                  agencyItems.length < maxDocsPerAgency &&
                  remainingDiscoveryBudget(1) >= 0
                ) {
                  seenUrls.add(att.fileUrl);
                  agencyItems.push(postExcerpt ? { ...att, postExcerpt } : att);
                  boardCollected += 1;
                }
              }
            } catch (err) {
              errors.push(
                `${agency.id} 상세(${post.url}): ${err instanceof Error ? err.message : String(err)}`
              );
            }
          }
        }

        if (!foundOnPage || budgetExhausted) break;
      }

      if (budgetExhausted || agencyItems.length >= maxDocsPerAgency) break;
    }

    discoveredItems.push(...agencyItems.slice(0, maxDocsPerAgency));
  }

  let ingested = 0;
  let skippedDup = earlySkippedUrls.size;

  for (const item of discoveredItems) {
    if (existingSourceUrls.has(item.fileUrl)) {
      skippedDup += 1;
      continue;
    }
    if (outboundFetches + 2 > MAX_OUTBOUND_FETCHES) {
      budgetExhausted = true;
      break;
    }

    let meta;
    try {
      outboundFetches += 2;
      meta = await probeRemoteAttachmentMeta(item);
    } catch (err) {
      if (err instanceof SecurityPolicyError) {
        blockedUrls.push(`${item.fileUrl} (${err.message})`);
      } else {
        errors.push(
          `메타 확인 실패 (${item.fileUrl}): ${err instanceof Error ? err.message : String(err)}`
        );
      }
      continue;
    }

    if (existingHashes.has(meta.shaShort)) {
      skippedDup += 1;
      continue;
    }

    if (!meta.fileFormat) {
      errors.push(`지원하지 않는 포맷 건너뜀 (${item.fileUrl})`);
      continue;
    }

    const { year, effectiveDate } = extractYearAndEffectiveDate(
      item.title,
      meta.fileName
    );
    const category = classifyCategory(item.title, meta.fileName);
    const agencyInfo = getAgencyById(item.agencyId);
    const docId = `${item.agencyId}-${year}-${meta.shaShort}`;
    const collectedLabel = `${formatKstTimestamp(new Date()).slice(0, 16)} KST`;

    const excerpt = item.postExcerpt?.trim() ?? '';
    const sections: DocumentSection[] = [
      {
        id: `${docId}-s1`,
        clauseNumber: '공개 원문 안내',
        title: item.title,
        page: 1,
        content: excerpt
          ? `${excerpt}\n\n${agencyInfo.name} 공개 자료실(${item.boardName})에서 실시간 수집된 ${year}년 ${category} 문서입니다. 원본 파일(${meta.fileName})은 즉시 다운로드·PDF 뷰어로 열람할 수 있으며, 본문 전체 추출은 매일 자동 동기화에서 보강됩니다.`
          : `${agencyInfo.name} 공개 자료실(${item.boardName})에서 자동 색인된 ${year}년 ${category} 문서입니다. 원본 파일(${meta.fileName})은 보안 프록시 다운로드 및 PDF 뷰어 탭을 통해 바로 열람할 수 있습니다.`,
      },
    ];

    const resolvedUrl = meta.resolvedUrl || item.fileUrl;
    if (existingSourceUrls.has(resolvedUrl)) {
      skippedDup += 1;
      continue;
    }

    const newDoc: GuidelineDocument = {
      id: docId,
      title: item.title,
      agencyId: item.agencyId,
      category,
      year,
      effectiveDate,
      status: 'active',
      fileFormat: meta.fileFormat,
      fileName: meta.fileName,
      fileSizeKB: meta.fileSizeKB,
      pageCount: 1,
      textExtracted: true,
      pdfConverted: meta.fileFormat === 'pdf',
      extractionEngine: 'cf-workers-metadata-crawler',
      gcsPath: `d1://eduguide-db/guidelines/${docId}`,
      pdfGcsPath: meta.fileFormat === 'pdf' ? resolvedUrl : null,
      sha256Short: meta.shaShort,
      collectedAt: collectedLabel,
      sourceChannel: item.sourceChannel,
      sourceUrl: resolvedUrl,
      sourceBoardName: item.boardName,
      summary: excerpt
        ? `${agencyInfo.shortName} 실시간 수집 · ${excerpt.slice(0, 180)}`
        : `${agencyInfo.shortName} 공개 자료실 수집 문서: ${item.title} (${meta.fileName})`,
      tags: [agencyInfo.shortName, category, meta.fileFormat.toUpperCase()],
      sections,
    };

    await upsertGuideline(db, newDoc);
    await applyLifecycleSuperseding(db, newDoc);
    existingHashes.add(meta.shaShort);
    existingSourceUrls.add(item.fileUrl);
    existingSourceUrls.add(resolvedUrl);
    ingested += 1;
    ingestedDocs.push({
      id: docId,
      agencyId: item.agencyId,
      title: item.title,
      fileFormat: meta.fileFormat,
      year,
    });
  }

  const openGoKrKey = (env.OPEN_GO_KR_API_KEY ?? '').trim();
  if (includeOpenGoKr && openGoKrKey) {
    if (outboundFetches >= MAX_OUTBOUND_FETCHES) {
      budgetExhausted = true;
    } else {
      outboundFetches += 1;
      try {
        const apiEndpoint =
          'https://apis.data.go.kr/1741000/OrginlInfoListService/getOrginlInfoList';
        assertPublicUrl(apiEndpoint);
        const url = new URL(apiEndpoint);
        url.searchParams.set('serviceKey', openGoKrKey);
        url.searchParams.set('pageNo', '1');
        url.searchParams.set('numOfRows', '10');
        url.searchParams.set('infoSj', '교육 지침');
        const apiResp = await fetchWithTimeout(url.toString(), {
          headers: { 'User-Agent': CRAWLER_USER_AGENT },
        });
        if (apiResp.ok) {
          const xmlText = await apiResp.text();
          if (
            xmlText.includes('OpenAPI_ServiceResponse') ||
            xmlText.includes('returnAuthMsg')
          ) {
            const authMsg =
              readXmlTag(xmlText, 'returnAuthMsg') ||
              readXmlTag(xmlText, 'errMsg');
            const reasonCode = readXmlTag(xmlText, 'returnReasonCode');
            if (authMsg) {
              errors.push(
                `open.go.kr API 오류${reasonCode ? ` (코드 ${reasonCode})` : ''}: ${authMsg}`
              );
            }
          }
          const disclosures = parseOpenGoKrXml(xmlText);
          for (const disc of disclosures) {
            const discHash = await sha256HexShort(disc.title, 8);
            if (existingHashes.has(discHash)) {
              skippedDup += 1;
              continue;
            }
            const docId = `open-${disc.agencyId}-${discHash}`;
            const category = classifyCategory(disc.title);
            const parsedYear = Number(disc.publishedDate.slice(0, 4));
            const year = Number.isFinite(parsedYear) && parsedYear > 2000 ? parsedYear : 2026;
            const discDoc: GuidelineDocument = {
              id: docId,
              title: disc.title,
              agencyId: disc.agencyId,
              category,
              year,
              effectiveDate: disc.publishedDate,
              status: 'active',
              fileFormat: 'pdf',
              fileName: disc.fileName,
              fileSizeKB: 512,
              pageCount: 1,
              textExtracted: true,
              pdfConverted: true,
              extractionEngine: 'open.go.kr-metadata-api',
              gcsPath: `d1://eduguide-db/open_go_kr/${docId}`,
              pdfGcsPath:
                disc.disclosureType === 'open_go_kr_full' && disc.attachmentUrl
                  ? disc.attachmentUrl
                  : null,
              sha256Short: discHash,
              collectedAt: `${formatKstTimestamp(new Date()).slice(0, 16)} KST`,
              sourceChannel: disc.disclosureType,
              sourceUrl: disc.attachmentUrl || disc.sourceUrl,
              sourceBoardName: '정보공개포털(open.go.kr) > 원문정보 API',
              summary: `${disc.institutionName} 공개 결재문서 (${disc.disclosureType})`,
              tags: ['정보공개포털', 'open.go.kr', category],
              sections: [
                {
                  id: `${docId}-s1`,
                  clauseNumber: '원문정보',
                  title: disc.title,
                  page: 1,
                  content: `생산기관: ${disc.institutionName} · 공개구분: ${disc.disclosureType}`,
                },
              ],
            };
            await upsertGuideline(db, discDoc);
            await applyLifecycleSuperseding(db, discDoc);
            existingHashes.add(discHash);
            ingested += 1;
          }
        } else {
          errors.push(`open.go.kr API HTTP ${apiResp.status}`);
        }
      } catch (err) {
        errors.push(
          `open.go.kr API 호출 실패: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  if (includeOpenGoKr && outboundFetches < MAX_OUTBOUND_FETCHES) {
    try {
      outboundFetches += 1;
      const ordPage = ((started.getUTCHours() + targetAgencies.length) % 3) + 1;
      const recentOrds = await fetchRecentOrdinancesFromElis({
        page: ordPage,
        pageSize: 50,
      });
      if (recentOrds.length > 0) {
        await upsertOrdinances(db, recentOrds);
      }
    } catch {
      // Optional periodic ordinance sync is best-effort
    }
  }

  if (budgetExhausted) {
    errors.push('Workers 서브요청 한도 보호를 위해 이번 배치 수집을 안전 종료했습니다.');
  }

  const finished = new Date();
  const coveredAgencies = await countCoveredAgencies(db);

  await saveBatchSummary(db, {
    batchId,
    scheduledCron: '매일 03:00~04:00 (KST) · 전국 18개 기관 자동 수집 + 앱 실시간 업데이트',
    lastRunAt: `${formatKstTimestamp(finished).slice(0, 16)} KST`,
    nextRunAt: computeNextDailyKst0300(finished),
    agenciesCovered: Math.max(coveredAgencies, targetAgencies.length),
    totalAgencies: AGENCIES_WITH_BOARDS.length,
    publicOnlyVerified: blockedUrls.length === 0,
    gcsBucket: 'd1://eduguide-db (Workers Streaming Proxy)',
    firestoreCollection: 'D1:guidelines',
  });

  return {
    batchId,
    dryRun: false,
    startedAt: started.toISOString(),
    finishedAt: finished.toISOString(),
    agenciesProcessed: targetAgencies.length,
    documentsDiscovered: discoveredItems.length,
    documentsIngested: ingested,
    documentsSkippedDuplicate: skippedDup,
    blockedUrls,
    errors,
    ingestedDocs,
  };
}

export const ALL_KNOWN_BOARDS: Array<{
  agencyId: string;
  boardUrl: string;
  boardName: string;
}> = AGENCIES_WITH_BOARDS.flatMap((agency) =>
  agency.boardUrls.map((boardUrl) => ({
    agencyId: agency.id,
    boardUrl,
    boardName: BOARD_LABELS[boardUrl] ?? `${agency.name} 공개 자료실`,
  }))
);

const AUTO_WATCH_DISPATCH_COOLDOWN_KEY = 'auto_watch_dispatch_cooldown';
const DEFAULT_WATCH_DISPATCH_COOLDOWN_MS = 25 * 60_000;
const PYTHON_FRESH_COVERAGE_WINDOW_MS = 12 * 3600_000;
const WATCH_TIMEOUT_MS = 10_000;
const WATCH_BATCH_CONCURRENCY = 4;
const WATCH_BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
} as const;

function classifyWatchNetworkException(err: unknown): {
  errorMessage: string;
  edgeRestricted: boolean;
} {
  const name = err instanceof Error ? err.name : '';
  const rawMsg = err instanceof Error ? err.message : String(err);
  if (
    name === 'AbortError' ||
    /abort|timeout|timed out|ssl|certificate|tls|handshake/i.test(rawMsg)
  ) {
    return {
      edgeRestricted: true,
      errorMessage: `${WORKER_EDGE_RESTRICTED_PREFIX}Worker 엣지 응답 지연/차단 (10초 초과 · Python 전용 보완)`,
    };
  }
  return {
    edgeRestricted: false,
    errorMessage: rawMsg,
  };
}

function needsPythonDelegation(lastOkAt: string | null, nowMs: number): boolean {
  if (!lastOkAt) return true;
  const parsed = Date.parse(lastOkAt);
  if (!Number.isFinite(parsed)) return true;
  return nowMs - parsed > PYTHON_FRESH_COVERAGE_WINDOW_MS;
}

export async function runLightweightBoardWatch(
  db: D1Database,
  env: Env & { GITHUB_DISPATCH_TOKEN?: string },
  options: {
    maxBoards?: number;
    triggerDispatch?: boolean;
    agencyIds?: string[];
    dispatchCooldownMs?: number;
    onTriggerDispatch?: (agenciesCsv: string) => Promise<{
      dispatched: boolean;
      actionsUrl?: string;
      detail?: string;
    }>;
  } = {}
): Promise<BoardWatchRunResponse> {
  const maxBoards = Math.min(38, Math.max(1, Math.trunc(options.maxBoards ?? 36)));
  const triggerDispatch = options.triggerDispatch ?? true;
  const cooldownMs = Math.max(
    0,
    options.dispatchCooldownMs ?? DEFAULT_WATCH_DISPATCH_COOLDOWN_MS
  );

  const selectedBoards = await selectStaleBoardsForWatch(
    db,
    ALL_KNOWN_BOARDS,
    maxBoards,
    options.agencyIds
  );
  const { existingSourceUrls } = await loadCrawlDedupIndex(db);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const reports: BoardHealthReportItem[] = [];
  const changedAgencySet = new Set<string>();
  const edgeRestrictedAgencySet = new Set<string>();
  const edgeRestrictedNeedsPythonSet = new Set<string>();

  const checkSingleBoard = async (board: {
    agencyId: string;
    boardUrl: string;
    boardName: string;
    prevTopPostUrl: string | null;
    lastOkAt: string | null;
  }): Promise<void> => {
    let safeBoard: string;
    try {
      safeBoard = assertPublicUrl(board.boardUrl);
    } catch (err) {
      reports.push({
        boardUrl: board.boardUrl,
        agencyId: board.agencyId,
        boardName: board.boardName,
        itemCount: 0,
        errorMessage: err instanceof Error ? err.message : String(err),
        checkedAt: nowIso,
      });
      return;
    }

    try {
      const resp = await fetchWithTimeout(
        safeBoard,
        { headers: WATCH_BROWSER_HEADERS },
        WATCH_TIMEOUT_MS
      );
      if (resp.status === 526) {
        edgeRestrictedAgencySet.add(board.agencyId);
        if (needsPythonDelegation(board.lastOkAt, nowMs)) {
          edgeRestrictedNeedsPythonSet.add(board.agencyId);
        }
        reports.push({
          boardUrl: board.boardUrl,
          agencyId: board.agencyId,
          boardName: board.boardName,
          itemCount: 0,
          errorMessage: `${WORKER_EDGE_RESTRICTED_PREFIX}HTTP 526 (기관 TLS 중간인증서 미송출 · Python 전용 수집)`,
          checkedAt: nowIso,
        });
        return;
      }
      if (!resp.ok) {
        reports.push({
          boardUrl: board.boardUrl,
          agencyId: board.agencyId,
          boardName: board.boardName,
          itemCount: 0,
          errorMessage: `HTTP ${resp.status}`,
          checkedAt: nowIso,
        });
        return;
      }

      const html = await resp.text();
      const directItems = extractLinksFromHtml(
        html,
        safeBoard,
        board.agencyId,
        board.boardName,
        10
      ).filter(
        (item) =>
          !isSiteChromeNoise(`${item.title} ${item.fileName} ${item.fileUrl}`)
      );
      const postLinks = extractPostLinksFromHtml(html, safeBoard, 10);
      const topPostUrl =
        postLinks[0]?.url ?? directItems[0]?.fileUrl ?? null;

      const hasUnseenDirect = directItems.some(
        (item) => !existingSourceUrls.has(item.fileUrl)
      );
      const hasNewTopPost = Boolean(
        topPostUrl &&
          board.prevTopPostUrl &&
          topPostUrl !== board.prevTopPostUrl
      );
      if (hasUnseenDirect || hasNewTopPost) {
        changedAgencySet.add(board.agencyId);
      }

      reports.push({
        boardUrl: board.boardUrl,
        agencyId: board.agencyId,
        boardName: board.boardName,
        itemCount: directItems.length + postLinks.length,
        errorMessage: null,
        topPostUrl,
        checkedAt: nowIso,
      });
    } catch (err) {
      const classified = classifyWatchNetworkException(err);
      if (classified.edgeRestricted) {
        edgeRestrictedAgencySet.add(board.agencyId);
        if (needsPythonDelegation(board.lastOkAt, nowMs)) {
          edgeRestrictedNeedsPythonSet.add(board.agencyId);
        }
      }
      reports.push({
        boardUrl: board.boardUrl,
        agencyId: board.agencyId,
        boardName: board.boardName,
        itemCount: 0,
        errorMessage: classified.errorMessage,
        checkedAt: nowIso,
      });
    }
  };

  for (let i = 0; i < selectedBoards.length; i += WATCH_BATCH_CONCURRENCY) {
    await Promise.allSettled(
      selectedBoards.slice(i, i + WATCH_BATCH_CONCURRENCY).map(checkSingleBoard)
    );
  }

  await recordBoardHealthBatch(db, reports);

  const changedAgencies = Array.from(changedAgencySet);
  const edgeRestrictedAgencies = Array.from(edgeRestrictedAgencySet);
  const dispatchTargetAgencies = Array.from(
    new Set([...changedAgencies, ...edgeRestrictedNeedsPythonSet])
  );
  let dispatched = false;
  let dispatchReason = 'no_changes';
  let actionsUrl: string | undefined;

  if (dispatchTargetAgencies.length > 0) {
    if (!triggerDispatch) {
      dispatchReason = 'trigger_disabled';
    } else if (!env.GITHUB_DISPATCH_TOKEN?.trim()) {
      dispatchReason = 'missing_github_token';
    } else {
      const remainingCooldown = await getCooldownRemainingMs(
        db,
        AUTO_WATCH_DISPATCH_COOLDOWN_KEY
      );
      if (remainingCooldown > 0) {
        dispatchReason = 'cooldown_active';
      } else if (options.onTriggerDispatch) {
        const outcome = await options.onTriggerDispatch(
          dispatchTargetAgencies.join(',')
        );
        dispatched = outcome.dispatched;
        actionsUrl = outcome.actionsUrl;
        dispatchReason = outcome.dispatched
          ? 'dispatched'
          : `dispatch_failed: ${outcome.detail ?? 'unknown'}`;
        if (dispatched && cooldownMs > 0) {
          await setCooldownUntil(
            db,
            AUTO_WATCH_DISPATCH_COOLDOWN_KEY,
            Date.now() + cooldownMs,
            { dispatchTargetAgencies }
          );
        }
      } else {
        dispatchReason = 'no_dispatcher';
      }
    }
  }

  const healthSummary = await getBoardHealthSummary(db, ALL_KNOWN_BOARDS);
  return {
    ok: true,
    checkedBoards: reports.length,
    changedAgencies,
    edgeRestrictedAgencies,
    dispatched,
    dispatchReason,
    errorBoards: healthSummary.errorBoards,
    warningZeroBoards: healthSummary.warningZeroBoards,
    workerRestrictedBoards: healthSummary.workerRestrictedBoards,
    ...(actionsUrl ? { actionsUrl } : {}),
  };
}
