import type { FindingContent } from '../types.ts';

type Comparable = Pick<FindingContent, 'category' | 'subcategory' | 'title' | 'evidence' | 'filesToChange'>;

const COMMON = new Set('a an and are as at be by can for from in into is it its not of on or that the this to when with without'.split(' '));

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9]+/g)?.filter((w) => w.length > 1 && !COMMON.has(w)) ?? []);
}

export function titleSimilarity(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return 0;
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / (x.size + y.size - shared);
}

/** 0 when two findings are different problems; higher means more surely the same one. */
export function sameness(a: Comparable, b: Comparable): number {
  const title = titleSimilarity(a.title, b.title);
  const sameCategory = a.category === b.category;
  // Two reviewers may file one problem under different headings, such as a broken
  // script under both "build" and "refactor". An idea is never the same as a problem.
  if (!sameCategory && [a.category, b.category].some((c) => c === 'feature' || c === 'issue')) return 0;
  const sameSub = sameCategory && a.subcategory === b.subcategory;
  const overlap = a.evidence.some((x) =>
    b.evidence.some((y) => x.file === y.file && x.startLine <= y.endLine && y.startLine <= x.endLine));
  if (overlap && (sameSub || title >= 0.3)) return (sameCategory ? 1 : 0.5) + title;
  if (!sameCategory) return 0;
  const files = (c: Comparable) => new Set([...c.evidence.map((e) => e.file), ...c.filesToChange.map((f) => f.path)]);
  const fa = files(a);
  const sameFile = [...files(b)].some((f) => fa.has(f));
  // Code moves between reviews, so matching wording in the same file is enough.
  if (sameFile && title >= 0.6) return title;
  // Suggestions such as "add CI" may point at no code at all.
  if ((!a.evidence.length || !b.evidence.length) && title >= 0.6) return title;
  return 0;
}

/**
 * Known findings that might be the same as one of these: close enough to be worth asking
 * the second reviewer about. Wording varies too much between reviews to decide it here.
 */
export function possibleRepeats<K extends Comparable>(fresh: Comparable[], known: K[]): K[] {
  const files = (c: Comparable) => [...c.evidence.map((e) => e.file), ...c.filesToChange.map((f) => f.path)];
  const touched = new Set(fresh.flatMap(files));
  const kinds = new Set(fresh.map((f) => f.category));
  const isIdea = (c: Comparable) => c.category === 'feature';
  return known
    .filter((k) => fresh.some((f) => isIdea(f) === isIdea(k)))
    .filter((k) => files(k).some((f) => touched.has(f)) || (!k.evidence.length && kinds.has(k.category)))
    .slice(-80);
}

/**
 * Pairs new findings with known ones, best match first. Each known finding is used
 * once, so two problems in the same lines never collapse into one.
 */
export function pairUp<N extends Comparable, K extends Comparable & { id: number }>(fresh: N[], known: K[]): Map<N, K> {
  const options = fresh
    .flatMap((f) => known.map((k) => ({ f, k, score: sameness(f, k) })))
    .filter((o) => o.score > 0)
    .sort((a, b) => b.score - a.score);
  const pairs = new Map<N, K>();
  const used = new Set<number>();
  for (const { f, k } of options) {
    if (pairs.has(f) || used.has(k.id)) continue;
    pairs.set(f, k);
    used.add(k.id);
  }
  return pairs;
}
