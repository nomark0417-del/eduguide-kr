import { describe, expect, it } from 'vitest';
import { MOCK_GUIDELINES } from '../data/mockGuidelines';
import type { SearchFilters } from '../types/guideline';
import {
  buildBundleHtml,
  buildComparisonRows,
  escapeRegExp,
  expandTokenAliases,
  filterAndRankGuidelines,
  filterAndRankGuidelinesWithMeta,
  findBestSnippet,
  formatComparisonCsv,
  formatDocumentsCsv,
  generateRagAnswer,
  normalizeKoreanSearchText,
  summarizeAgenciesForSearch,
  tokenizeQuery,
} from './search';

const BASE_FILTERS: SearchFilters = {
  query: '',
  agencyIds: [],
  categories: [],
  years: [],
  formats: [],
  sourceChannels: [],
  activeOnly: true,
  sortBy: 'latest',
};

describe('search utilities', () => {
  it('excludes deprecated guidelines when activeOnly is true and includes them when false', () => {
    const activeOnlyResults = filterAndRankGuidelines(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      activeOnly: true,
    });
    expect(activeOnlyResults.some((d) => d.status === 'deprecated')).toBe(false);
    expect(activeOnlyResults.some((d) => d.status === 'upcoming')).toBe(true);

    const allResults = filterAndRankGuidelines(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      activeOnly: false,
    });
    expect(allResults.some((d) => d.status === 'deprecated')).toBe(true);
    expect(allResults.length).toBe(MOCK_GUIDELINES.length);
  });

  it('filters by agency, category, format, and sourceChannel', () => {
    const seoulBudget = filterAndRankGuidelines(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      agencyIds: ['seoul'],
      categories: ['학교회계·예산'],
      formats: ['hwpx'],
    });
    expect(seoulBudget.map((d) => d.id)).toEqual(['seoul-budget-2026']);

    const partialOpen = filterAndRankGuidelines(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      sourceChannels: ['open_go_kr_partial'],
    });
    expect(partialOpen.map((d) => d.id)).toEqual(['daegu-schoolviolence-2026']);
  });

  it('ranks natural language and keyword queries accurately', () => {
    const tokens = tokenizeQuery('서울 학원 교습비 미게시 1차 처분은?');
    expect(tokens).toContain('서울');
    expect(tokens).toContain('교습비');
    expect(tokens).toContain('처분');

    const results = filterAndRankGuidelines(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      query: '서울 학원 교습비 미게시 1차 처분은?',
      sortBy: 'relevance',
    });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].id).toBe('seoul-hagwon-2026');
  });

  it('safely escapes regex special characters without throwing', () => {
    const special = '[별표 2] (테스트).*+?^${}|\\';
    const escaped = escapeRegExp(special);
    expect(() => new RegExp(escaped, 'gi')).not.toThrow();

    const results = filterAndRankGuidelines(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      query: '[별표 2]',
    });
    expect(results.some((d) => d.id === 'seoul-hagwon-2026')).toBe(true);
  });

  it('extracts relevant snippet and builds RAG citations excluding deprecated docs', () => {
    const doc = MOCK_GUIDELINES.find((d) => d.id === 'seoul-budget-2026')!;
    const snippet = findBestSnippet(doc, '이월금');
    expect(snippet).not.toBeNull();
    expect(snippet?.clauseNumber).toContain('이월금');

    const rag = generateRagAnswer('이월금', MOCK_GUIDELINES);
    expect(rag).not.toBeNull();
    expect(rag!.citations.length).toBeGreaterThan(0);
    expect(rag!.excludedDeprecatedCount).toBeGreaterThanOrEqual(1);
    expect(
      rag!.citations.every(
        (c) =>
          MOCK_GUIDELINES.find((d) => d.id === c.docId)?.status !== 'deprecated'
      )
    ).toBe(true);
  });

  it('builds comparison rows and detects cross-agency differences', () => {
    const docs = ['moe-budget-2026', 'seoul-budget-2026', 'gyeonggi-budget-2026'].map(
      (id) => MOCK_GUIDELINES.find((d) => d.id === id)!
    );
    const rows = buildComparisonRows(docs);
    expect(rows.length).toBeGreaterThanOrEqual(5);
    const carryoverRow = rows.find((r) => r.metric === '이월금 관리 기준');
    expect(carryoverRow?.hasDifference).toBe(true);
  });

  it('generates UTF-8 BOM CSV with proper escaping and standalone HTML bundle', () => {
    const docs = MOCK_GUIDELINES.slice(0, 2);
    const csv = formatDocumentsCsv(docs);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('교육부');
    expect(csv).toContain('서울특별시교육청');

    const compRows = buildComparisonRows(docs);
    const compCsv = formatComparisonCsv(docs, compRows);
    expect(compCsv.startsWith('\uFEFF')).toBe(true);
    expect(compCsv).toContain('비교 항목');

    const html = buildBundleHtml(docs);
    expect(html).toContain('<!doctype html>');
    expect(html).toContain(docs[0].title);
    expect(html).toContain(docs[1].title);
  });

  it('summarizes matches across all 18 agencies ignoring agencyIds filter', () => {
    const overview = summarizeAgenciesForSearch(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      query: '이월금',
      agencyIds: ['seoul'],
      activeOnly: true,
    });

    expect(overview.items).toHaveLength(18);
    expect(overview.coveredAgencyCount).toBe(3);
    expect(overview.totalMatchedDocs).toBe(3);

    const moeItem = overview.items.find((item) => item.agency.id === 'moe');
    const seoulItem = overview.items.find((item) => item.agency.id === 'seoul');
    const busanItem = overview.items.find((item) => item.agency.id === 'busan');

    expect(moeItem?.count).toBe(1);
    expect(moeItem?.topDoc?.id).toBe('moe-budget-2026');
    expect(moeItem?.formats).toEqual(['hwpx']);
    expect(seoulItem?.count).toBe(1);
    expect(seoulItem?.topDoc?.id).toBe('seoul-budget-2026');
    expect(busanItem?.count).toBe(0);
    expect(busanItem?.topDoc).toBeNull();
  });

  it('normalizes Korean spacing and expands domain synonyms while prioritizing verbatim matches', () => {
    expect(normalizeKoreanSearchText('학교 회계 · 예산')).toBe('학교회계예산');
    expect(expandTokenAliases('학폭')).toContain('학교폭력');
    expect(expandTokenAliases('방과후')).toContain('늘봄학교');

    const spacedDoc = {
      ...MOCK_GUIDELINES[0],
      id: 'synthetic-spaced-neulbom',
      title: '2026학년도 초등 늘봄 학교 운영 안내',
      summary: '초등 방과후 돌봄 프로그램 안내',
      tags: ['초등'],
      sections: [
        {
          id: 'syn-s1',
          clauseNumber: '제1조',
          title: '운영 기준',
          page: 1,
          content: '초등 늘봄 학교 참여 신청 절차를 안내한다.',
        },
      ],
    };
    const spacedHit = filterAndRankGuidelines([spacedDoc], {
      ...BASE_FILTERS,
      query: '늘봄학교',
    });
    expect(spacedHit.map((d) => d.id)).toEqual(['synthetic-spaced-neulbom']);

    const aliasViolence = filterAndRankGuidelines(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      query: '학폭',
    });
    expect(aliasViolence.some((d) => d.id === 'daegu-schoolviolence-2026')).toBe(true);

    const aliasCommittee = filterAndRankGuidelines(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      query: '학운위',
    });
    expect(aliasCommittee.some((d) => d.id === 'gyeonggi-committee-2026')).toBe(true);

    const synonymOnlyViolenceDoc = {
      ...MOCK_GUIDELINES[0],
      id: 'synthetic-hakpok-only',
      title: '2026학년도 학폭 예방 안내',
      summary: '학폭 관련 예방 매뉴얼',
      tags: ['학폭'],
      sections: [
        {
          id: 'syn-v1',
          clauseNumber: '제1조',
          title: '학폭 예방',
          page: 1,
          content: '학폭 예방 교육 계획을 안내한다.',
        },
      ],
    };
    const verbatimDoc = MOCK_GUIDELINES.find((d) => d.id === 'daegu-schoolviolence-2026')!;
    const rankedViolence = filterAndRankGuidelines(
      [synonymOnlyViolenceDoc, verbatimDoc],
      {
        ...BASE_FILTERS,
        query: '학교폭력',
        sortBy: 'relevance',
      }
    );
    expect(rankedViolence[0].id).toBe('daegu-schoolviolence-2026');
    const violenceSnippet = findBestSnippet(verbatimDoc, '학폭');
    expect(violenceSnippet?.text).toContain('학교폭력');
  });

  it('falls back safely on partial multi-token queries without dumping agency-name-only false positives', () => {
    const agencyOnly = filterAndRankGuidelinesWithMeta(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      query: '서울 존재하지않는키워드',
    });
    expect(agencyOnly.documents).toEqual([]);
    expect(agencyOnly.usedPartialFallback).toBe(false);

    const partialContent = filterAndRankGuidelinesWithMeta(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      query: '대구 학폭 없는단어1 없는단어2 없는단어3',
      sortBy: 'relevance',
    });
    expect(partialContent.usedPartialFallback).toBe(true);
    expect(partialContent.documents.map((d) => d.id)).toContain(
      'daegu-schoolviolence-2026'
    );

    // Full administrative region prefixes & generic '교육청' must not trigger agency-only dumps
    for (const q of [
      '경기도 존재하지않는키워드',
      '서울특별시 존재하지않는키워드',
      '서울 교육청 존재하지않는키워드',
    ]) {
      const res = filterAndRankGuidelinesWithMeta(MOCK_GUIDELINES, {
        ...BASE_FILTERS,
        query: q,
      });
      expect(res.documents).toEqual([]);
      expect(res.usedPartialFallback).toBe(false);
    }

    // Spaced compound queries coalesce so synonyms expand & generic '학교' doesn't dump Seoul docs
    const spacedViolence = filterAndRankGuidelines(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      query: '학교 폭력',
    });
    expect(spacedViolence.some((d) => d.id === 'daegu-schoolviolence-2026')).toBe(true);
    const seoulSpacedViolence = filterAndRankGuidelinesWithMeta(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      query: '서울 학교 폭력',
    });
    expect(seoulSpacedViolence.usedPartialFallback).toBe(true);
    expect(seoulSpacedViolence.documents.some((d) => d.agencyId === 'seoul')).toBe(false);
    expect(seoulSpacedViolence.documents.map((d) => d.id)).toContain(
      'daegu-schoolviolence-2026'
    );

    const spacedCommittee = filterAndRankGuidelines(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      query: '학교 운영 위원회',
    });
    expect(spacedCommittee.some((d) => d.id === 'gyeonggi-committee-2026')).toBe(true);

    // Consistency between summarizeAgenciesForSearch (경기 0건) and agency-filtered list
    const seoulCarryoverOverview = summarizeAgenciesForSearch(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      query: '서울 이월금',
    });
    expect(seoulCarryoverOverview.items.find((i) => i.agency.id === 'gyeonggi')?.count).toBe(0);
    const gyeonggiFiltered = filterAndRankGuidelinesWithMeta(MOCK_GUIDELINES, {
      ...BASE_FILTERS,
      query: '서울 이월금',
      agencyIds: ['gyeonggi'],
    });
    expect(gyeonggiFiltered.documents).toEqual([]);
  });

  it('centers findBestSnippet even when spacing differs from query', () => {
    const longSpacedDoc = {
      ...MOCK_GUIDELINES[0],
      id: 'synthetic-long-spaced-neulbom',
      title: '2026 초등 돌봄 안내',
      sections: [
        {
          id: 'syn-ls1',
          clauseNumber: '제2조',
          title: '운영 시간',
          page: 2,
          content: `${'가'.repeat(180)} 초등 늘봄 학교 오전·오후 돌봄 연계 운영 기준을 상세히 안내합니다.`,
        },
      ],
    };
    const snippet = findBestSnippet(longSpacedDoc, '늘봄학교');
    expect(snippet?.text).toContain('늘봄 학교');
  });
});
