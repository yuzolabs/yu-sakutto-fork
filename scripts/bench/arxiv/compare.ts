import { FINDING_KINDS, type Finding, type Kind, type Run } from './model.ts';

export type Change = {
  id: string;
  category: string;
  page: number;
  metric: string;
  before: number;
  after: number;
  worse: boolean;
};
export type Exclusion = { id: string; page?: number; reason: string };
export type Comparison = {
  status: 'compatible' | 'incompatible';
  reason?: string;
  common: number;
  changes: Change[];
  excluded: Exclusion[];
  counts: Record<Kind, { before: number; after: number; improved: number; worsened: number }>;
};

function findingCounts(findings: Finding[]): Map<Kind, number> {
  const counts = new Map<Kind, number>();
  for (const { kind } of findings) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return counts;
}

export function compareRuns(before: Run, after: Run): Comparison {
  const result: Comparison = {
    status: 'compatible',
    common: 0,
    changes: [],
    excluded: [],
    counts: Object.fromEntries(
      FINDING_KINDS.map((kind) => [kind, { before: 0, after: 0, improved: 0, worsened: 0 }]),
    ) as Comparison['counts'],
  };
  if (
    before.schema !== after.schema ||
    Object.keys(after.rules).some(
      (key) => before.rules[key as keyof Run['rules']] !== after.rules[key as keyof Run['rules']],
    )
  ) {
    return {
      ...result,
      status: 'incompatible',
      reason: 'Result schema or inspection rules differ.',
    };
  }

  const old = new Map(before.papers.map((paper) => [paper.id, paper]));
  const current = new Map(after.papers.map((paper) => [paper.id, paper]));
  for (const id of new Set([...old.keys(), ...current.keys()])) {
    const previous = old.get(id);
    const paper = current.get(id);
    if (!previous || !paper) {
      result.excluded.push({ id, reason: previous ? 'Paper excluded from this run' : 'New paper' });
      continue;
    }
    if (previous.error || paper.error || !paper.hash || previous.hash !== paper.hash) {
      result.excluded.push({ id, reason: paper.error ?? previous.error ?? 'PDF checksum differs' });
      continue;
    }
    const oldPages = new Map(previous.pages.map((page) => [page.page, page]));
    const newPages = new Map(paper.pages.map((page) => [page.page, page]));
    for (const page of new Set([...oldPages.keys(), ...newPages.keys()])) {
      const prior = oldPages.get(page);
      const now = newPages.get(page);
      if (!prior || !now || 'error' in prior || 'error' in now) {
        result.excluded.push({
          id,
          page,
          reason: !prior || !now ? 'Page outside shared selection' : 'Page analysis failed',
        });
        continue;
      }
      result.common++;
      const record = (
        metric: string,
        from: number,
        to: number,
        tolerance = 0,
        higherIsWorse = true,
      ) => {
        if (Math.abs(to - from) <= tolerance) return;
        result.changes.push({
          id,
          category: paper.category,
          page,
          metric,
          before: from,
          after: to,
          worse: to > from === higherIsWorse,
        });
      };
      const beforeCounts = findingCounts(prior.findings);
      const afterCounts = findingCounts(now.findings);
      for (const kind of FINDING_KINDS) {
        const from = beforeCounts.get(kind) ?? 0;
        const to = afterCounts.get(kind) ?? 0;
        const count = result.counts[kind];
        count.before += from;
        count.after += to;
        count.improved += Math.max(0, from - to);
        count.worsened += Math.max(0, to - from);
        record(kind, from, to);
      }
      const a = prior.metrics;
      const b = now.metrics;
      const rules = after.rules;
      record('overlapPairs', a.overlapPairs, b.overlapPairs);
      record('overlapArea', a.overlapArea, b.overlapArea, rules.areaTolerance);
      record('crossColumnCovers', a.crossColumnCovers, b.crossColumnCovers);
      record('uncoveredSourceLines', a.uncoveredSourceLines, b.uncoveredSourceLines);
      record('underCoveredProse', a.underCoveredProse, b.underCoveredProse);
      record(
        'prosePaintedOnly',
        a.prosePaintedOnly,
        b.prosePaintedOnly,
        rules.shareTolerance,
        false,
      );
      if (a.minFontSize !== null && b.minFontSize !== null) {
        record('minFontSize', a.minFontSize, b.minFontSize, rules.fontTolerance, false);
      }
    }
  }
  return result;
}
