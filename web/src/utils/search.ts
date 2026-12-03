import { AGENCIES, getAgencyById, SOURCE_CHANNEL_LABELS } from '../data/agencies';
import { COMPARISON_METRIC_LABELS } from '../data/mockGuidelines';
import { MOCK_LAW_BUNDLES } from '../data/mockLaws';
import type {
  Agency,
  FileFormat,
  GuidelineDocument,
  RagAnswer,
  RagCitation,
  SearchFilters,
} from '../types/guideline';
import {
  buildFlexibleKoreanRegexPattern,
  escapeRegExp,
  expandTokenAliases,
  isAgencyIdentifierToken,
  normalizeKoreanSearchText,
  stripKoreanParticle,
  tokenizeQuery,
} from './koreanText';
import { findLegalBasisForQuery } from './law';

export {
  escapeRegExp,
  expandTokenAliases,
  normalizeKoreanSearchText,
  stripKoreanParticle,
  tokenizeQuery,
};

function getDocumentSearchCorpus(doc: GuidelineDocument): {
  title: string;
  agencyText: string;
  tags: string;
  summary: string;
  metricsText: string;
  sectionTitles: string;
  sectionBodies: string;
} {
  const agency = getAgencyById(doc.agencyId);
  const metricsText = doc.comparisonMetrics
    ? Object.entries(doc.comparisonMetrics)
        .map(([k, v]) => `${k} ${v}`)
        .join(' ')
    : '';

  const sectionTitles = doc.sections
    .map((s) => `${s.clauseNumber} ${s.title}`)
    .join(' ');

  const sectionBodies = doc.sections
    .map((s) => {
      const tableText = s.table
        ? `${s.table.caption} ${s.table.headers.join(' ')} ${s.table.rows.flat().join(' ')}`
        : '';
      return `${s.content} ${tableText}`;
    })
    .join(' ');

  return {
    title: doc.title.toLowerCase(),
    agencyText: `${agency.name} ${agency.shortName} ${agency.region}`.toLowerCase(),
    tags: doc.tags.join(' ').toLowerCase(),
    summary: doc.summary.toLowerCase(),
    metricsText: metricsText.toLowerCase(),
    sectionTitles: sectionTitles.toLowerCase(),
    sectionBodies: sectionBodies.toLowerCase(),
  };
}

function matchFieldVariant(
  rawField: string,
  normField: string,
  tokenLower: string,
  tokenNorm: string,
  aliases: string[]
): 'verbatim' | 'normalized' | 'alias' | null {
  if (rawField.includes(tokenLower)) {
    return 'verbatim';
  }
  if (tokenNorm.length >= 2 && normField.includes(tokenNorm)) {
    return 'normalized';
  }
  for (const alias of aliases) {
    if (alias === tokenLower || alias === tokenNorm) continue;
    const normAlias = normalizeKoreanSearchText(alias);
    if (
      rawField.includes(alias) ||
      (normAlias.length >= 2 && normField.includes(normAlias))
    ) {
      return 'alias';
    }
  }
  return null;
}

export function scoreDocumentMatch(doc: GuidelineDocument, tokens: string[]): {
  matchedTokens: number;
  directHits: number;
  hasNonAgencyTokenHit: boolean;
  score: number;
} {
  if (tokens.length === 0) {
    return {
      matchedTokens: 0,
      directHits: 0,
      hasNonAgencyTokenHit: false,
      score: 0,
    };
  }

  const corpus = getDocumentSearchCorpus(doc);
  const normCorpus = {
    title: normalizeKoreanSearchText(corpus.title),
    agencyText: normalizeKoreanSearchText(corpus.agencyText),
    tags: normalizeKoreanSearchText(corpus.tags),
    summary: normalizeKoreanSearchText(corpus.summary),
    sectionTitles: normalizeKoreanSearchText(corpus.sectionTitles),
    metricsText: normalizeKoreanSearchText(corpus.metricsText),
    sectionBodies: normalizeKoreanSearchText(corpus.sectionBodies),
  };

  let matchedTokens = 0;
  let directHits = 0;
  let hasNonAgencyTokenHit = false;
  let score = 0;

  const weightedFields: Array<{
    key: keyof typeof corpus;
    weight: number;
  }> = [
    { key: 'title', weight: 12 },
    { key: 'agencyText', weight: 10 },
    { key: 'tags', weight: 7 },
    { key: 'summary', weight: 5 },
    { key: 'sectionTitles', weight: 5 },
    { key: 'metricsText', weight: 4 },
    { key: 'sectionBodies', weight: 3 },
  ];

  for (const rawToken of tokens) {
    const tokenLower = rawToken.toLowerCase();
    const tokenNorm = normalizeKoreanSearchText(tokenLower);
    const aliases = expandTokenAliases(tokenLower);
    const isAgencyTok = isAgencyIdentifierToken(tokenLower, tokenNorm);
    let hit = false;
    let tokenDirect = false;

    for (const { key, weight } of weightedFields) {
      const kind = matchFieldVariant(
        corpus[key],
        normCorpus[key],
        tokenLower,
        tokenNorm,
        aliases
      );
      if (!kind) continue;
      hit = true;
      if (kind === 'verbatim') {
        tokenDirect = true;
        score += weight + 2;
      } else if (kind === 'normalized') {
        tokenDirect = true;
        score += weight;
      } else {
        score += Math.max(2, Math.round(weight * 0.6));
      }
    }

    if (hit) {
      matchedTokens += 1;
      if (tokenDirect) directHits += 1;
      if (!isAgencyTok) hasNonAgencyTokenHit = true;
    }
  }

  if (doc.status === 'active') {
    score += 1;
  }

  return { matchedTokens, directHits, hasNonAgencyTokenHit, score };
}

export interface SearchFilterResult {
  documents: GuidelineDocument[];
  usedPartialFallback: boolean;
}

export function filterAndRankGuidelinesWithMeta(
  docs: GuidelineDocument[],
  filters: SearchFilters
): SearchFilterResult {
  const tokens = tokenizeQuery(filters.query);

  const preAgencyFiltered = docs.filter((doc) => {
    if (filters.activeOnly && doc.status === 'deprecated') {
      return false;
    }
    if (filters.categories.length > 0 && !filters.categories.includes(doc.category)) {
      return false;
    }
    if (filters.years.length > 0 && !filters.years.includes(doc.year)) {
      return false;
    }
    if (filters.formats.length > 0 && !filters.formats.includes(doc.fileFormat)) {
      return false;
    }
    if (
      filters.sourceChannels.length > 0 &&
      !filters.sourceChannels.includes(doc.sourceChannel)
    ) {
      return false;
    }
    return true;
  });

  if (tokens.length === 0) {
    const filtered =
      filters.agencyIds.length > 0
        ? preAgencyFiltered.filter((doc) => filters.agencyIds.includes(doc.agencyId))
        : preAgencyFiltered;
    const sorted = [...filtered].sort((a, b) => {
      if (filters.sortBy === 'agency') {
        return getAgencyById(a.agencyId).name.localeCompare(
          getAgencyById(b.agencyId).name,
          'ko'
        );
      }
      if (b.year !== a.year) return b.year - a.year;
      return b.effectiveDate.localeCompare(a.effectiveDate);
    });
    return { documents: sorted, usedPartialFallback: false };
  }

  const minRequired =
    tokens.length <= 2
      ? tokens.length
      : Math.max(2, Math.ceil(tokens.length * 0.55));

  const allScored = preAgencyFiltered.map((doc) => ({
    doc,
    ...scoreDocumentMatch(doc, tokens),
  }));

  const hasAnyNonAgencyQueryToken = tokens.some(
    (tok) => !isAgencyIdentifierToken(tok.toLowerCase(), normalizeKoreanSearchText(tok))
  );

  const primary = allScored.filter(
    (entry) =>
      entry.matchedTokens >= minRequired &&
      (!hasAnyNonAgencyQueryToken || entry.hasNonAgencyTokenHit)
  );
  const fallbackCandidates =
    primary.length === 0 && tokens.length >= 2
      ? allScored.filter(
          (entry) =>
            entry.matchedTokens >= 1 &&
            (hasAnyNonAgencyQueryToken ? entry.hasNonAgencyTokenHit : true)
        )
      : [];
  const globalFallbackUsed = primary.length === 0 && fallbackCandidates.length > 0;
  const globalSelected = primary.length > 0 ? primary : fallbackCandidates;

  const agencySelected =
    filters.agencyIds.length > 0
      ? globalSelected.filter((entry) => filters.agencyIds.includes(entry.doc.agencyId))
      : globalSelected;

  const sorted = agencySelected
    .sort((a, b) => {
      if (filters.sortBy === 'latest') {
        if (b.matchedTokens !== a.matchedTokens) return b.matchedTokens - a.matchedTokens;
        if (b.directHits !== a.directHits) return b.directHits - a.directHits;
        if (b.doc.year !== a.doc.year) return b.doc.year - a.doc.year;
        return b.score - a.score;
      }
      if (filters.sortBy === 'agency') {
        const cmp = getAgencyById(a.doc.agencyId).name.localeCompare(
          getAgencyById(b.doc.agencyId).name,
          'ko'
        );
        if (cmp !== 0) return cmp;
        return b.score - a.score;
      }
      if (b.matchedTokens !== a.matchedTokens) return b.matchedTokens - a.matchedTokens;
      if (b.directHits !== a.directHits) return b.directHits - a.directHits;
      if (b.score !== a.score) return b.score - a.score;
      return b.doc.year - a.doc.year;
    })
    .map((entry) => entry.doc);

  return {
    documents: sorted,
    usedPartialFallback: globalFallbackUsed && sorted.length > 0,
  };
}

export function filterAndRankGuidelines(
  docs: GuidelineDocument[],
  filters: SearchFilters
): GuidelineDocument[] {
  return filterAndRankGuidelinesWithMeta(docs, filters).documents;
}

export interface AgencySearchSummary {
  agency: Agency;
  count: number;
  topDoc: GuidelineDocument | null;
  formats: FileFormat[];
}

export interface AgencyOverviewResult {
  totalMatchedDocs: number;
  coveredAgencyCount: number;
  usedPartialFallback: boolean;
  items: AgencySearchSummary[];
}

export function summarizeAgenciesForSearch(
  docs: GuidelineDocument[],
  filters: SearchFilters
): AgencyOverviewResult {
  const { documents: matched, usedPartialFallback } =
    filterAndRankGuidelinesWithMeta(docs, {
      ...filters,
      agencyIds: [],
    });

  const grouped = new Map<
    string,
    { count: number; topDoc: GuidelineDocument | null; formats: Set<FileFormat> }
  >();

  for (const doc of matched) {
    const existing = grouped.get(doc.agencyId);
    if (!existing) {
      grouped.set(doc.agencyId, {
        count: 1,
        topDoc: doc,
        formats: new Set<FileFormat>([doc.fileFormat]),
      });
    } else {
      existing.count += 1;
      existing.formats.add(doc.fileFormat);
    }
  }

  const items: AgencySearchSummary[] = AGENCIES.map((agency) => {
    const entry = grouped.get(agency.id);
    return {
      agency,
      count: entry?.count ?? 0,
      topDoc: entry?.topDoc ?? null,
      formats: entry ? Array.from(entry.formats) : [],
    };
  });

  const coveredAgencyCount = items.filter((item) => item.count > 0).length;
  return {
    totalMatchedDocs: matched.length,
    coveredAgencyCount,
    usedPartialFallback,
    items,
  };
}

export interface SnippetMatch {
  sectionId: string;
  clauseNumber: string;
  sectionTitle: string;
  page: number;
  text: string;
}

export function findBestSnippet(
  doc: GuidelineDocument,
  query: string
): SnippetMatch | null {
  const tokens = tokenizeQuery(query);
  if (doc.sections.length === 0) return null;

  let bestSection = doc.sections[0];
  let bestText = doc.sections[0].content;
  let bestHits = -1;

  for (const section of doc.sections) {
    const tableStr = section.table
      ? ` ${section.table.caption} ${section.table.rows.map((r) => r.join(' · ')).join(' / ')}`
      : '';
    const fullText = `${section.content}${tableStr}`;
    const lower = fullText.toLowerCase();
    const normLower = normalizeKoreanSearchText(lower);

    let hits = 0;
    for (const token of tokens) {
      const aliases = expandTokenAliases(token);
      if (
        aliases.some((alias) => {
          const normAlias = normalizeKoreanSearchText(alias);
          return (
            lower.includes(alias.toLowerCase()) ||
            (normAlias.length >= 2 && normLower.includes(normAlias))
          );
        })
      ) {
        hits += 1;
      }
    }

    if (hits > bestHits) {
      bestHits = hits;
      bestSection = section;
      bestText = fullText;
    }
  }

  let excerpt = bestText;
  if (tokens.length > 0 && bestText.length > 170) {
    const lower = bestText.toLowerCase();
    let firstIdx = -1;
    const candidateTerms = tokens.flatMap((t) => expandTokenAliases(t));
    for (const term of candidateTerms) {
      const idx = lower.indexOf(term.toLowerCase());
      if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
        firstIdx = idx;
      }
    }
    if (firstIdx === -1) {
      for (const term of candidateTerms) {
        const pattern = buildFlexibleKoreanRegexPattern(term);
        try {
          const flexIdx = bestText.search(new RegExp(pattern, 'i'));
          if (flexIdx !== -1 && (firstIdx === -1 || flexIdx < firstIdx)) {
            firstIdx = flexIdx;
          }
        } catch {
          // Ignore malformed dynamic regex
        }
      }
    }
    if (firstIdx !== -1) {
      const start = Math.max(0, firstIdx - 45);
      const end = Math.min(bestText.length, start + 175);
      excerpt =
        (start > 0 ? '…' : '') +
        bestText.slice(start, end).trim() +
        (end < bestText.length ? '…' : '');
    } else {
      excerpt = bestText.slice(0, 170).trim() + '…';
    }
  }

  return {
    sectionId: bestSection.id,
    clauseNumber: bestSection.clauseNumber,
    sectionTitle: bestSection.title,
    page: bestSection.page,
    text: excerpt,
  };
}

export function generateRagAnswer(
  query: string,
  allDocs: GuidelineDocument[]
): RagAnswer | null {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return null;

  const deprecatedMatches = filterAndRankGuidelines(
    allDocs.filter((d) => d.status === 'deprecated'),
    {
      query,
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
    query,
    agencyIds: [],
    categories: [],
    years: [],
    formats: [],
    sourceChannels: [],
    activeOnly: true,
    sortBy: 'relevance',
  });

  if (currentMatches.length === 0) {
    return {
      query,
      summary:
        '현행 공개 지침·매뉴얼에서 입력하신 질의와 직접 일치하는 조항을 찾지 못했습니다. 기관 필터를 넓히거나 핵심 키워드(예: 이월금, 교습비, 회의록, 안전요원)로 다시 검색해 주세요.',
      keyPoints: [],
      citations: [],
      legalBasis: findLegalBasisForQuery(query, MOCK_LAW_BUNDLES),
      excludedDeprecatedCount: deprecatedMatches.length,
      engineLabel: 'Gemini File Search 시뮬레이션 · 현행 지침 우선 필터 적용',
    };
  }

  const topDocs = currentMatches.slice(0, 3);
  const citations: RagCitation[] = [];
  const keyPoints: string[] = [];

  topDocs.forEach((doc, idx) => {
    const agency = getAgencyById(doc.agencyId);
    const snippet = findBestSnippet(doc, query);
    const section =
      doc.sections.find((s) => s.id === snippet?.sectionId) ?? doc.sections[0];

    const citationIndex = idx + 1;
    citations.push({
      index: citationIndex,
      docId: doc.id,
      docTitle: doc.title,
      agencyShortName: agency.shortName,
      year: doc.year,
      sectionId: section.id,
      clauseNumber: section.clauseNumber,
      page: section.page,
      excerpt: snippet?.text ?? doc.summary,
    });

    keyPoints.push(
      `[${citationIndex}] ${agency.shortName}(${doc.year}) · ${section.clauseNumber} ${section.title} (p.${section.page}): ${snippet?.text ?? doc.summary}`
    );
  });

  const leadAgency = getAgencyById(topDocs[0].agencyId).shortName;
  const leadSnippet = findBestSnippet(topDocs[0], query);
  const summary =
    topDocs.length === 1
      ? `${leadAgency}의 현행 지침 「${topDocs[0].title}」(${leadSnippet?.clauseNumber ?? ''}, p.${leadSnippet?.page ?? 1})에 따르면, ${leadSnippet?.text ?? topDocs[0].summary}`
      : `질의하신 내용과 관련해 ${leadAgency} 등 총 ${currentMatches.length}건의 현행 지침이 확인되었습니다. 대표 근거인 「${topDocs[0].title}」 및 시도별 기준은 아래와 같으며, 인용 번호를 누르면 해당 조항 원문 위치로 바로 이동합니다.`;

  return {
    query,
    summary,
    keyPoints,
    citations,
    legalBasis: findLegalBasisForQuery(query, MOCK_LAW_BUNDLES),
    excludedDeprecatedCount: deprecatedMatches.length,
    engineLabel: 'Gemini File Search 시뮬레이션 · 현행 지침 우선 필터 적용',
  };
}

export interface ComparisonRow {
  metric: string;
  values: Array<{ docId: string; value: string }>;
  hasDifference: boolean;
}

export function buildComparisonRows(docs: GuidelineDocument[]): ComparisonRow[] {
  if (docs.length === 0) return [];

  const groups = Array.from(
    new Set(docs.map((d) => d.comparisonGroup).filter((g): g is string => Boolean(g)))
  );

  const orderedKeys: string[] = [];
  const seenKeys = new Set<string>();

  for (const group of groups) {
    const presetOrder = COMPARISON_METRIC_LABELS[group] ?? [];
    for (const key of presetOrder) {
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        orderedKeys.push(key);
      }
    }
  }

  for (const doc of docs) {
    if (!doc.comparisonMetrics) continue;
    for (const key of Object.keys(doc.comparisonMetrics)) {
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        orderedKeys.push(key);
      }
    }
  }

  if (orderedKeys.length === 0) {
    return [
      {
        metric: '핵심 요약',
        values: docs.map((d) => ({ docId: d.id, value: d.summary })),
        hasDifference: docs.length > 1,
      },
      {
        metric: '주요 조항',
        values: docs.map((d) => ({
          docId: d.id,
          value: d.sections[0]
            ? `${d.sections[0].clauseNumber} ${d.sections[0].title} (p.${d.sections[0].page})`
            : '-',
        })),
        hasDifference: docs.length > 1,
      },
    ];
  }

  return orderedKeys.map((metric) => {
    const values = docs.map((doc) => ({
      docId: doc.id,
      value: doc.comparisonMetrics?.[metric] ?? '해당 지침 내 별도 명시 기준 없음',
    }));
    const uniqueValues = new Set(values.map((v) => v.value.trim()));
    return {
      metric,
      values,
      hasDifference: docs.length > 1 && uniqueValues.size > 1,
    };
  });
}

function escapeCsvCell(value: string | number | boolean): string {
  const str = String(value ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatDocumentsCsv(docs: GuidelineDocument[]): string {
  const headers = [
    '문서ID',
    '기관명',
    '연도',
    '시행상태',
    '시행일',
    '분야',
    '제목',
    '원본포맷',
    '파일명',
    '파일크기(KB)',
    '페이지수',
    'PDF변환여부',
    '추출엔진',
    '수집출처',
    'GCS경로',
    '원문링크',
  ];

  const statusMap = {
    active: '현행',
    upcoming: '개정예정',
    deprecated: '폐지/구버전',
  };

  const rows = docs.map((doc) => {
    const agency = getAgencyById(doc.agencyId);
    return [
      doc.id,
      agency.name,
      doc.year,
      statusMap[doc.status],
      doc.effectiveDate,
      doc.category,
      doc.title,
      doc.fileFormat.toUpperCase(),
      doc.fileName,
      doc.fileSizeKB,
      doc.pageCount,
      doc.pdfConverted ? '변환완료' : '미변환',
      doc.extractionEngine,
      SOURCE_CHANNEL_LABELS[doc.sourceChannel].label,
      doc.gcsPath,
      doc.sourceUrl,
    ]
      .map(escapeCsvCell)
      .join(',');
  });

  return '\uFEFF' + [headers.map(escapeCsvCell).join(','), ...rows].join('\r\n');
}

export function formatComparisonCsv(
  docs: GuidelineDocument[],
  rows: ComparisonRow[]
): string {
  const headers = [
    '비교 항목',
    '차이 여부',
    ...docs.map((d) => `${getAgencyById(d.agencyId).shortName} (${d.year}) - ${d.title}`),
  ];

  const csvRows = rows.map((row) =>
    [
      row.metric,
      row.hasDifference ? '시도별 차이 있음' : '동일/유사',
      ...row.values.map((v) => v.value),
    ]
      .map(escapeCsvCell)
      .join(',')
  );

  return '\uFEFF' + [headers.map(escapeCsvCell).join(','), ...csvRows].join('\r\n');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildSignedTxtContent(doc: GuidelineDocument): string {
  const agency = getAgencyById(doc.agencyId);
  const lines: string[] = [
    `====================================================================`,
    `[전국 시도교육청·교육부 지침·매뉴얼 통합 검색 — 추출 원문 텍스트]`,
    `====================================================================`,
    `문서명      : ${doc.title}`,
    `소관기관    : ${agency.name}`,
    `적용연도    : ${doc.year} (시행일: ${doc.effectiveDate})`,
    `시효상태    : ${doc.status === 'active' ? '현행' : doc.status === 'upcoming' ? '개정예정' : '폐지/구버전'}`,
    `원본파일    : ${doc.fileName} (${doc.fileFormat.toUpperCase()}, ${doc.pageCount}p)`,
    `추출엔진    : ${doc.extractionEngine}`,
    `GCS 경로    : ${doc.gcsPath}`,
    `원문 출처   : ${SOURCE_CHANNEL_LABELS[doc.sourceChannel].label} (${doc.sourceUrl})`,
    `--------------------------------------------------------------------`,
    ``,
    `[요약]`,
    doc.summary,
    ``,
  ];

  if (doc.deprecatedReason) {
    lines.push(`[폐지/주의 안내] ${doc.deprecatedReason}`, ``);
  }

  for (const section of doc.sections) {
    lines.push(
      `--------------------------------------------------------------------`,
      `${section.clauseNumber} ${section.title} (p.${section.page})`,
      `--------------------------------------------------------------------`,
      section.content,
      ``
    );
    if (section.table) {
      lines.push(`[표] ${section.table.caption}`);
      lines.push(`| ${section.table.headers.join(' | ')} |`);
      for (const row of section.table.rows) {
        lines.push(`| ${row.join(' | ')} |`);
      }
      lines.push(``);
    }
  }

  return lines.join('\r\n');
}

export function buildBundleHtml(docs: GuidelineDocument[]): string {
  const docHtml = docs
    .map((doc) => {
      const agency = getAgencyById(doc.agencyId);
      const sectionsHtml = doc.sections
        .map((s) => {
          const tableHtml = s.table
            ? `<div class="tbl-wrap"><div class="tbl-cap">${escapeHtml(s.table.caption)}</div><table><thead><tr>${s.table.headers
                .map((h) => `<th>${escapeHtml(h)}</th>`)
                .join('')}</tr></thead><tbody>${s.table.rows
                .map(
                  (r) =>
                    `<tr>${r.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`
                )
                .join('')}</tbody></table></div>`
            : '';

          return `<section class="clause">
            <h3>${escapeHtml(s.clauseNumber)} ${escapeHtml(s.title)} <span class="page">p.${s.page}</span></h3>
            <p>${escapeHtml(s.content)}</p>
            ${tableHtml}
          </section>`;
        })
        .join('');

      return `<article class="doc">
        <div class="meta">${escapeHtml(agency.name)} · ${doc.year} · ${escapeHtml(doc.category)} · ${doc.fileFormat.toUpperCase()}</div>
        <h2>${escapeHtml(doc.title)}</h2>
        <p class="summary">${escapeHtml(doc.summary)}</p>
        <div class="links">원본 파일: <code>${escapeHtml(doc.fileName)}</code> | 원문 URL: <a href="${escapeHtml(doc.sourceUrl)}" target="_blank">${escapeHtml(doc.sourceUrl)}</a></div>
        ${sectionsHtml}
      </article>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <title>일괄수집 교육지침 번들 (${docs.length}건)</title>
  <style>
    body { font-family: 'Pretendard', 'Malgun Gothic', sans-serif; max-width: 960px; margin: 32px auto; padding: 0 20px; color: #0f172a; line-height: 1.6; }
    h1 { font-size: 22px; border-bottom: 2px solid #1b365d; padding-bottom: 10px; color: #1b365d; }
    .doc { border: 1px solid #cbd5e1; border-radius: 10px; padding: 20px; margin-bottom: 24px; background: #fff; }
    .meta { font-size: 12px; color: #1d4ed8; font-weight: 600; margin-bottom: 6px; }
    .summary { background: #f8fafc; padding: 10px 12px; border-radius: 6px; font-size: 14px; }
    .links { font-size: 12px; color: #475569; margin-bottom: 14px; word-break: break-all; }
    .clause { margin-top: 14px; padding-top: 12px; border-top: 1px dashed #e2e8f0; }
    .clause h3 { font-size: 15px; margin: 0 0 6px; }
    .page { font-size: 12px; color: #64748b; font-weight: 400; margin-left: 6px; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 13px; }
    th, td { border: 1px solid #cbd5e1; padding: 6px 8px; text-align: left; }
    th { background: #f1f5f9; }
    .tbl-cap { font-size: 12px; font-weight: 600; color: #334155; margin-top: 8px; }
  </style>
</head>
<body>
  <h1>전국 시도교육청·교육부 일괄수집 지침 번들 (총 ${docs.length}건)</h1>
  <p style="font-size:13px;color:#475569;">생성 시각: ${escapeHtml(new Date().toLocaleString('ko-KR'))} · 공개 자료실 및 정보공개포털 수집본</p>
  ${docHtml}
</body>
</html>`;
}

export function triggerBrowserDownload(
  content: string,
  fileName: string,
  mimeType: string
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
