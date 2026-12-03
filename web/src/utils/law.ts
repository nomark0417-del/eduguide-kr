import { getAgencyById } from '../data/agencies';
import { LAW_LEVEL_META } from '../data/mockLaws';
import type {
  EducationOrdinance,
  GuidelineCategory,
  LawBundle,
  LawClauseRef,
  LegalBasisCitation,
  OrdinanceListResponse,
  ThreeTierRow,
} from '../types/guideline';
import {
  expandTokenAliases,
  normalizeKoreanSearchText,
  tokenizeQuery,
} from './koreanText';
export { normalizeKoreanSearchText };

export interface LawRowMatch {
  bundle: LawBundle;
  row: ThreeTierRow;
  score: number;
}

function getClauseSearchText(clause: LawClauseRef | null | undefined): string {
  if (!clause) return '';
  return `${clause.lawName} ${clause.articleNumber} ${clause.articleTitle} ${clause.content}`;
}

export function getRowSearchText(bundle: LawBundle, row: ThreeTierRow): string {
  const ordText = (row.relatedOrdinances ?? [])
    .map((o) => `${getAgencyById(o.agencyId).name} ${getClauseSearchText(o)}`)
    .join(' ');
  return [
    bundle.title,
    bundle.statuteName,
    bundle.decreeName,
    bundle.ruleName,
    bundle.tags.join(' '),
    row.topic,
    getClauseSearchText(row.statute),
    getClauseSearchText(row.decree),
    getClauseSearchText(row.rule),
    getClauseSearchText(row.delegatedAdminRule),
    ordText,
  ]
    .join(' ')
    .toLowerCase();
}

export function searchLawRows(
  bundles: LawBundle[],
  query: string,
  category?: GuidelineCategory | 'all'
): LawRowMatch[] {
  const tokens = tokenizeQuery(query);
  const filteredBundles =
    category && category !== 'all'
      ? bundles.filter((b) => b.category === category)
      : bundles;

  const results: LawRowMatch[] = [];

  for (const bundle of filteredBundles) {
    for (const row of bundle.rows) {
      if (tokens.length === 0) {
        results.push({ bundle, row, score: 1 });
        continue;
      }

      const corpus = getRowSearchText(bundle, row);
      const normalizedCorpus = normalizeKoreanSearchText(corpus);
      const topicLower = `${row.topic} ${bundle.statuteName} ${row.statute.articleNumber} ${row.decree?.articleNumber ?? ''}`.toLowerCase();
      const normalizedTopic = normalizeKoreanSearchText(topicLower);

      let hits = 0;
      let score = 0;
      for (const token of tokens) {
        const t = token.toLowerCase();
        const normToken = normalizeKoreanSearchText(t);
        const matched =
          corpus.includes(t) ||
          (normToken.length > 0 && normalizedCorpus.includes(normToken));
        if (matched) {
          hits += 1;
          const isTopic =
            topicLower.includes(t) ||
            (normToken.length > 0 && normalizedTopic.includes(normToken));
          score += isTopic ? 8 : 3;
        }
      }

      const minRequired =
        tokens.length <= 2
          ? tokens.length
          : Math.max(2, Math.ceil(tokens.length * 0.5));

      if (hits >= minRequired) {
        results.push({ bundle, row, score });
      }
    }
  }

  return results.sort((a, b) => b.score - a.score);
}

export function getLawRowsForDocument(
  docId: string,
  bundles: LawBundle[]
): Array<{ bundle: LawBundle; row: ThreeTierRow }> {
  const list: Array<{ bundle: LawBundle; row: ThreeTierRow }> = [];
  for (const bundle of bundles) {
    for (const row of bundle.rows) {
      if (row.relatedGuidelineIds.includes(docId)) {
        list.push({ bundle, row });
      }
    }
  }
  return list;
}

export function findLegalBasisForQuery(
  query: string,
  bundles: LawBundle[],
  limit = 3
): LegalBasisCitation[] {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [];

  const matches = searchLawRows(bundles, query);
  return matches.slice(0, limit).map(({ bundle, row }) => ({
    bundleId: bundle.id,
    rowId: row.id,
    lawName: row.statute.lawName,
    articleNumber: row.statute.articleNumber,
    articleTitle: row.statute.articleTitle,
    levelLabel: LAW_LEVEL_META[row.statute.lawLevel].label,
    summary: row.topic,
    lawGoKrUrl: row.statute.lawGoKrUrl,
  }));
}

function escapeCsvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function formatClauseForCsv(clause: LawClauseRef | null | undefined): string {
  if (!clause) return '-';
  return `${clause.lawName} ${clause.articleNumber} (${clause.articleTitle}): ${clause.content}`;
}

export function formatLawThreeTierCsv(
  bundle: LawBundle,
  rows: ThreeTierRow[]
): string {
  const headers = [
    '법령 세트',
    '비교 주제',
    '1단 법률',
    '2단 시행령',
    '3단 시행규칙/행정규칙',
    '연계 자치법규(시도 조례)',
    '국가법령정보센터 URL',
  ];

  const csvRows = rows.map((row) => {
    const ordText =
      row.relatedOrdinances && row.relatedOrdinances.length > 0
        ? row.relatedOrdinances
            .map(
              (o) =>
                `[${getAgencyById(o.agencyId).shortName}] ${formatClauseForCsv(o)}`
            )
            .join(' / ')
        : '-';

    return [
      bundle.title,
      row.topic,
      formatClauseForCsv(row.statute),
      formatClauseForCsv(row.decree),
      formatClauseForCsv(row.rule ?? row.delegatedAdminRule),
      ordText,
      row.statute.lawGoKrUrl,
    ]
      .map(escapeCsvCell)
      .join(',');
  });

  return '\uFEFF' + [headers.map(escapeCsvCell).join(','), ...csvRows].join('\r\n');
}

export function filterEducationOrdinances(
  allOrdinances: EducationOrdinance[],
  params: { agencyId?: string; kind?: string; q?: string; limit?: number } = {},
  sourceMode: 'd1' | 'live' | 'seed' = 'seed'
): OrdinanceListResponse {
  const agencyId = (params.agencyId ?? '').trim();
  const kind = (params.kind ?? '').trim();
  const tokens = tokenizeQuery(params.q ?? '');
  const limit = Math.min(200, Math.max(1, Number(params.limit ?? 50) || 50));

  const queryMatched = allOrdinances.filter((ord) => {
    if (kind && kind !== 'all') {
      const matchesRuleVariant =
        kind === '규칙' &&
        (ord.ordinanceKind === '규칙' || ord.ordinanceKind === '교육규칙');
      if (!matchesRuleVariant && ord.ordinanceKind !== kind) {
        return false;
      }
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
    sourceMode,
  };
}

export function formatOrdinancesCsv(ordinances: EducationOrdinance[]): string {
  const headers = ['기관명', '자치법규명', '구분', '공포일자', '제개정구분', '국가법령정보센터 URL'];
  const csvRows = ordinances.map((o) =>
    [o.agencyName, o.title, o.ordinanceKind, o.promulgationDate, o.revisionType, o.lawGoKrUrl]
      .map(escapeCsvCell)
      .join(',')
  );
  return '\uFEFF' + [headers.map(escapeCsvCell).join(','), ...csvRows].join('\r\n');
}
