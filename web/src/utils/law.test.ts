import { describe, expect, it } from 'vitest';
import { AGENCIES } from '../data/agencies';
import { MOCK_GUIDELINES } from '../data/mockGuidelines';
import { MOCK_EDUCATION_ORDINANCES, MOCK_LAW_BUNDLES } from '../data/mockLaws';
import {
  filterEducationOrdinances,
  findLegalBasisForQuery,
  formatLawThreeTierCsv,
  formatOrdinancesCsv,
  getLawRowsForDocument,
  searchLawRows,
} from './law';

describe('national law three-tier integration', () => {
  it('bidirectionally links all 18 guidelines and contains no dangling guideline IDs', () => {
    const guidelineIds = new Set(MOCK_GUIDELINES.map((g) => g.id));
    const referencedIds = new Set<string>();

    for (const bundle of MOCK_LAW_BUNDLES) {
      for (const row of bundle.rows) {
        for (const id of row.relatedGuidelineIds) {
          expect(guidelineIds.has(id)).toBe(true);
          referencedIds.add(id);
        }
      }
    }

    for (const id of guidelineIds) {
      expect(referencedIds.has(id)).toBe(true);
      expect(getLawRowsForDocument(id, MOCK_LAW_BUNDLES).length).toBeGreaterThan(0);
    }
  });

  it('searches across statutes, decrees, rules, and ordinances by keyword and article number', () => {
    const curfewMatches = searchLawRows(MOCK_LAW_BUNDLES, '교습시간');
    expect(curfewMatches.length).toBeGreaterThan(0);
    expect(curfewMatches[0].bundle.id).toBe('law-hagwon');
    expect(curfewMatches[0].row.relatedOrdinances?.length).toBe(3);

    const articleMatches = searchLawRows(MOCK_LAW_BUNDLES, '제30조의2');
    expect(articleMatches.length).toBe(1);
    expect(articleMatches[0].row.id).toBe('el-row-budget');

    const carryoverBasis = findLegalBasisForQuery('이월금', MOCK_LAW_BUNDLES);
    expect(carryoverBasis.length).toBeGreaterThan(0);
    expect(carryoverBasis[0].lawName).toContain('초·중등교육법');

    const normalizedMatches = searchLawRows(MOCK_LAW_BUNDLES, '초중등교육법');
    expect(normalizedMatches.length).toBeGreaterThan(0);
    expect(normalizedMatches[0].bundle.id).toBe('law-elementary-secondary');
  });

  it('exports UTF-8 BOM CSV for three-tier law comparison including ordinances', () => {
    const hagwonBundle = MOCK_LAW_BUNDLES.find((b) => b.id === 'law-hagwon')!;
    const csv = formatLawThreeTierCsv(hagwonBundle, hagwonBundle.rows);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('1단 법률');
    expect(csv).toContain('2단 시행령');
    expect(csv).toContain('3단 시행규칙/행정규칙');
    expect(csv).toContain('서울교육청');
  });

  it('covers all 17 regional education offices in MOCK_EDUCATION_ORDINANCES, matches 규칙/교육규칙 uniformly, and neutralizes CSV formula injection', () => {
    const regionalIds = AGENCIES.filter((a) => a.id !== 'moe').map((a) => a.id);
    const seededAgencies = new Set(MOCK_EDUCATION_ORDINANCES.map((o) => o.agencyId));
    for (const id of regionalIds) {
      expect(seededAgencies.has(id)).toBe(true);
    }

    const ruleMatched = filterEducationOrdinances(
      [
        {
          ...MOCK_EDUCATION_ORDINANCES[0],
          id: 'ord-edu-rule-1',
          ordinanceKind: '교육규칙',
          title: '=HYPERLINK("https://evil.test","서울 교육규칙")',
        },
      ],
      { kind: '규칙' }
    );
    expect(ruleMatched.totalCount).toBe(1);

    const ordCsv = formatOrdinancesCsv(ruleMatched.items);
    expect(ordCsv.startsWith('\uFEFF')).toBe(true);
    expect(ordCsv).toContain("'=HYPERLINK");
  });
});
