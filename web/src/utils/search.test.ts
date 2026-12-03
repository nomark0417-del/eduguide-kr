import { describe, expect, it } from 'vitest';
import { MOCK_GUIDELINES } from '../data/mockGuidelines';
import type { SearchFilters } from '../types/guideline';
import {
  buildBundleHtml,
  buildComparisonRows,
  escapeRegExp,
  filterAndRankGuidelines,
  findBestSnippet,
  formatComparisonCsv,
  formatDocumentsCsv,
  generateRagAnswer,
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
});
