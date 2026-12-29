import assert from 'node:assert/strict';
import { test } from 'node:test';
import { drawMap } from '../src/repo/map.ts';

const files = (...list: [string, number][]) => list.map(([path, lines]) => ({ path, lines }));

test('the map opens up large folders and keeps small ones whole', () => {
  const map = drawMap(files(
    ['README.md', 20], ['src/main.ts', 300], ['src/api/a.ts', 400], ['src/api/b.ts', 200], ['src/db/x/deep.ts', 60], ['src/db/y.ts', 40], ['test/a.ts', 80],
  ), new Set(['src/api/a.ts', 'src/main.ts']));
  assert.deepEqual(map, [
    { path: 'src/api/', files: 2, lines: 600, read: 1 },
    { path: 'src/', files: 1, lines: 300, read: 1 },
    { path: 'src/db/', files: 1, lines: 40, read: 0 },
    { path: 'src/db/x/', files: 1, lines: 60, read: 0 },
    { path: 'test/', files: 1, lines: 80, read: 0 },
    { path: '', files: 1, lines: 20, read: 0 },
  ].sort((a, b) => b.lines - a.lines));
});

test('every file is on the map exactly once, however the folders are laid out', () => {
  const many = files(...Array.from({ length: 400 }, (_, i): [string, number] => [`pkg${i % 90}/${i % 3 ? 'lib/' : ''}f${i}.js`, 10 + (i * 37) % 900]));
  for (const list of [many, files(['a.js', 5]), files(['one/two/three/a.js', 5], ['one/two/three/b.js', 9]), []]) {
    const map = drawMap(list, new Set(list.map((f) => f.path)));
    assert.ok(map.length <= 28, `${map.length} tiles`);
    assert.equal(new Set(map.map((t) => t.path)).size, map.length);
    assert.equal(map.reduce((n, t) => n + t.files, 0), list.length);
    assert.equal(map.reduce((n, t) => n + t.read, 0), list.length);
    assert.equal(map.reduce((n, t) => n + t.lines, 0), list.reduce((n, f) => n + f.lines, 0));
  }
  assert.deepEqual(drawMap(files(['one/two/three/a.js', 5]), new Set()).map((t) => t.path), ['one/two/three/']);
});
