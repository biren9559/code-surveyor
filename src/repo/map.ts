import type { MapTile } from '../types.ts';
import type { SourceFile } from './inventory.ts';

const MAX_TILES = 28;

/**
 * Divides the code into folders for the map: large folders are opened up, small ones stay
 * whole. A tile holds everything under its path except what has a tile of its own, so a
 * file belongs to the tile with the longest path it starts with.
 */
export function drawMap(files: SourceFile[], opened: ReadonlySet<string>): MapTile[] {
  const total = sum(files);
  const tiles: { path: string; files: SourceFile[]; settled: boolean }[] = files.length ? [{ path: '', files, settled: false }] : [];
  for (;;) {
    const next = tiles.filter((t) => !t.settled).sort((a, b) => sum(b.files) - sum(a.files))[0];
    if (!next || (next.path && sum(next.files) < total / 12)) break;
    next.settled = true;
    const folders = new Map<string, SourceFile[]>();
    for (const file of next.files) {
      const end = file.path.indexOf('/', next.path.length);
      if (end < 0) continue;
      const folder = file.path.slice(0, end + 1);
      folders.set(folder, [...(folders.get(folder) ?? []), file]);
    }
    const own = [...folders].filter(([, list]) => sum(list) >= total / 100)
      .sort((a, b) => sum(b[1]) - sum(a[1])).slice(0, MAX_TILES - tiles.length);
    const moved = new Set(own.flatMap(([, list]) => list));
    next.files = next.files.filter((f) => !moved.has(f));
    if (!next.files.length) tiles.splice(tiles.indexOf(next), 1);
    tiles.push(...own.map(([path, list]) => ({ path, files: list, settled: false })));
  }
  return tiles
    .map((t) => ({ path: t.path, files: t.files.length, lines: sum(t.files), read: t.files.filter((f) => opened.has(f.path)).length }))
    .sort((a, b) => b.lines - a.lines);
}

const sum = (files: SourceFile[]) => files.reduce((n, f) => n + f.lines, 0);
