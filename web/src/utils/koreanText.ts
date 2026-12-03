import { AGENCIES } from '../data/agencies';

const STOP_WORDS = new Set([
  '및',
  '또는',
  '대한',
  '관련',
  '대해',
  '어떻게',
  '무엇',
  '얼마',
  '알려줘',
  '알려주세요',
  '되나요',
  '있나요',
  '인가요',
  '합니까',
  '하는',
  '경우',
]);

export function normalizeKoreanSearchText(input: string): string {
  return input.toLowerCase().replace(/[·ㆍ•・\s]+/g, '');
}

export const KOREAN_DOMAIN_ALIAS_GROUPS: ReadonlyArray<readonly string[]> = [
  ['학폭', '학교폭력'],
  ['방과후', '늘봄', '늘봄학교', '돌봄', '초등돌봄'],
  ['교습비', '수강료', '교습료'],
  ['이월금', '이월액', '명시이월', '사고이월'],
  ['생기부', '학교생활기록부'],
  ['학운위', '학교운영위원회'],
  ['체험학습', '현장체험학습', '수학여행'],
  ['계약제교원', '기간제교원', '기간제교사'],
  ['초등', '초등학교'],
  ['중등', '중고등학교'],
];

const COMPOUND_QUERY_TERMS: ReadonlySet<string> = new Set([
  ...KOREAN_DOMAIN_ALIAS_GROUPS.flat().map(normalizeKoreanSearchText),
  '학교회계',
  '교육과정',
  '교원인사',
  '예산편성',
  '생활지도',
]);

export function expandTokenAliases(token: string): string[] {
  const lower = token.trim().toLowerCase();
  if (!lower) return [];
  const norm = normalizeKoreanSearchText(lower);
  const variants: string[] = [lower];
  if (norm && norm !== lower) {
    variants.push(norm);
  }
  for (const group of KOREAN_DOMAIN_ALIAS_GROUPS) {
    if (group.some((item) => item === lower || item === norm)) {
      for (const item of group) {
        if (!variants.includes(item)) {
          variants.push(item);
        }
      }
    }
  }
  return variants;
}

export function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildFlexibleKoreanRegexPattern(term: string): string {
  const rawEscaped = escapeRegExp(term);
  const norm = normalizeKoreanSearchText(term);
  if (norm.length >= 2 && norm.length <= 20 && /^[가-힣a-z0-9]+$/i.test(norm)) {
    return Array.from(norm).map(escapeRegExp).join('[\\s·ㆍ•・]*');
  }
  return rawEscaped;
}

export function stripKoreanParticle(token: string): string {
  const cleaned = token
    .replace(/[?!.,'"()[\]{}]+$/g, '')
    .replace(/^[('"[{]+/g, '');
  if (cleaned.length <= 2) return cleaned;

  const twoCharParticles = ['에서', '으로', '에게', '까지', '부터', '처럼', '보다'];
  for (const suffix of twoCharParticles) {
    if (cleaned.endsWith(suffix) && cleaned.length - suffix.length >= 2) {
      return cleaned.slice(0, -suffix.length);
    }
  }

  const oneCharParticles = ['은', '는', '이', '가', '을', '를', '의', '에', '와', '과', '도', '만'];
  for (const suffix of oneCharParticles) {
    if (cleaned.endsWith(suffix) && cleaned.length - 1 >= 2) {
      return cleaned.slice(0, -1);
    }
  }

  return cleaned;
}

export function tokenizeQuery(query: string): string[] {
  const raw = query
    .trim()
    .split(/\s+/)
    .map((part) => part.replace(/[?!.,]+$/g, '').trim())
    .filter(Boolean);

  const stemmed: string[] = [];
  for (const part of raw) {
    if (STOP_WORDS.has(part)) continue;
    const stem = stripKoreanParticle(part);
    const chosen = stem.length >= 2 ? stem : part;
    if (chosen) {
      stemmed.push(chosen);
    }
  }

  const coalesced: string[] = [];
  let idx = 0;
  while (idx < stemmed.length) {
    let matchedSpan = 1;
    let chosenToken = stemmed[idx];
    const maxSpan = Math.min(4, stemmed.length - idx);
    for (let span = maxSpan; span >= 2; span -= 1) {
      const joined = normalizeKoreanSearchText(
        stemmed.slice(idx, idx + span).join('')
      );
      if (COMPOUND_QUERY_TERMS.has(joined)) {
        matchedSpan = span;
        chosenToken = joined;
        break;
      }
    }
    coalesced.push(chosenToken);
    idx += matchedSpan;
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of coalesced) {
    const key = token.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(token);
    }
  }

  return result;
}

const GENERIC_AGENCY_TOKENS = [
  '교육청',
  '시교육청',
  '도교육청',
  '특별자치시교육청',
  '특별자치도교육청',
  '특별시',
  '광역시',
  '특별자치시',
  '특별자치도',
  '서울시',
  '부산시',
  '대구시',
  '인천시',
  '광주시',
  '대전시',
  '울산시',
  '세종시',
  '강원도',
  '충북도',
  '충남도',
  '전북도',
  '전남도',
  '경북도',
  '경남도',
  '제주도',
];

const AGENCY_SEARCH_TOKEN_SET: Set<string> = new Set([
  ...GENERIC_AGENCY_TOKENS,
  ...AGENCIES.flatMap((agency) => {
    const strippedFull = agency.name.replace(/교육청$/, '').trim();
    const strippedShort = agency.shortName.replace(/교육청$/, '').trim();
    return [
      agency.name.toLowerCase(),
      normalizeKoreanSearchText(agency.name),
      strippedFull.toLowerCase(),
      normalizeKoreanSearchText(strippedFull),
      agency.shortName.toLowerCase(),
      normalizeKoreanSearchText(agency.shortName),
      strippedShort.toLowerCase(),
      agency.region.toLowerCase(),
      normalizeKoreanSearchText(agency.region),
    ];
  }).filter(Boolean),
]);

export function isAgencyIdentifierToken(
  tokenLower: string,
  tokenNorm: string
): boolean {
  return (
    AGENCY_SEARCH_TOKEN_SET.has(tokenLower) ||
    (tokenNorm.length > 0 && AGENCY_SEARCH_TOKEN_SET.has(tokenNorm))
  );
}

