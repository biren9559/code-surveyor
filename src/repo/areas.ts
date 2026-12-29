import type { SourceFile } from './inventory.ts';

export interface Area {
  name: string;
  files: SourceFile[];
  lines: number;
}

export interface AreaLimits {
  maxLines: number;
  maxFiles: number;
}

export const DEFAULT_LIMITS: AreaLimits = { maxLines: 5000, maxFiles: 40 };

/**
 * Splits the repository into parts one reviewer can read in full. Folders stay
 * together when they fit, so a reviewer sees related code; every file lands in
 * exactly one area.
 */
export function splitIntoAreas(files: SourceFile[], limits: AreaLimits = DEFAULT_LIMITS): Area[] {
  const fits = (list: SourceFile[]) => list.length <= limits.maxFiles && sum(list) <= limits.maxLines;

  const split = (list: SourceFile[], depth: number): SourceFile[][] => {
    if (fits(list)) return [list];
    const groups = new Map<string, SourceFile[]>();
    for (const file of list) {
      const parts = file.path.split('/');
      const key = parts.length > depth + 1 ? parts[depth]! : '';
      groups.set(key, [...(groups.get(key) ?? []), file]);
    }
    // Only loose files left in this folder: pack them in order.
    if (groups.size === 1 && groups.has('')) return pack(list.map((f) => [f]), fits);
    const pieces = [...groups].flatMap(([key, group]) => (key ? split(group, depth + 1) : pack(group.map((f) => [f]), fits)));
    return pack(pieces, fits);
  };

  if (!files.length) return [];
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : 1));
  const lists = split(sorted, 0);
  const mixed = lists.length === 1 ? 'whole repository' : 'top-level files and small folders';
  const areas = lists.map((list) => ({ name: nameFor(list) || mixed, files: list, lines: sum(list) }));
  return numberDuplicates(areas);
}

/** Joins neighbouring pieces while the result still fits, so small folders don't each cost a session. */
function pack(pieces: SourceFile[][], fits: (list: SourceFile[]) => boolean): SourceFile[][] {
  const result: SourceFile[][] = [];
  for (const piece of pieces) {
    const joined = [...(result.at(-1) ?? []), ...piece];
    if (result.length && fits(joined)) result[result.length - 1] = joined;
    else result.push(piece);
  }
  return result;
}

function sum(files: SourceFile[]): number {
  return files.reduce((total, f) => total + f.lines, 0);
}

/** Empty when the files have no folder in common that would describe them. */
function nameFor(files: SourceFile[]): string {
  if (files.length === 1) return files[0]!.path;
  const folders = files.map((f) => f.path.split('/').slice(0, -1));
  const common: string[] = [];
  for (let i = 0; folders.every((f) => f[i] !== undefined && f[i] === folders[0]![i]); i++) common.push(folders[0]![i]!);
  const prefix = common.length ? `${common.join('/')}/` : '';
  const tops = [...new Set(folders.map((f) => f[common.length]).filter((x) => x !== undefined))];
  if (tops.length === 0) return prefix || 'top-level files';
  const loose = folders.some((f) => f.length === common.length);
  if (tops.length > 3 || loose) return prefix;
  return tops.map((t) => `${prefix}${t}/`).join(', ');
}

function numberDuplicates(areas: Area[]): Area[] {
  const totals = new Map<string, number>();
  for (const a of areas) totals.set(a.name, (totals.get(a.name) ?? 0) + 1);
  const seen = new Map<string, number>();
  return areas.map((a) => {
    if (totals.get(a.name) === 1) return a;
    const n = (seen.get(a.name) ?? 0) + 1;
    seen.set(a.name, n);
    return { ...a, name: `${a.name} (part ${n})` };
  });
}
