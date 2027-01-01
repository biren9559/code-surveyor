import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Budget } from '../src/review/budget.ts';
import { groundEvidence, locateQuote, maskCode, maskKeys } from '../src/review/evidence.ts';
import { pairUp } from '../src/review/match.ts';

const temp = await mkdtemp(path.join(os.tmpdir(), 'surveyor-ev-'));
after(() => rm(temp, { recursive: true, force: true }));

const source = 'a();\nif (x) {\n    run( y );\n}\n\nif (x) {\n    run( z );\n}\n';

test('a quote is found by its text, nearest the stated line', () => {
  assert.deepEqual(locateQuote(source, 'if (x) {', 6), { start: 6, end: 6 });
  assert.deepEqual(locateQuote(source, 'if (x) {', 1), { start: 2, end: 2 });
  assert.deepEqual(locateQuote(source, 'if (x) {\n  run( z );', 1), { start: 6, end: 7 });
  assert.deepEqual(locateQuote(source, '  6\tif (x) {\n  7\t    run( z );', 6), { start: 6, end: 7 });
  assert.deepEqual(locateQuote(source, 'run( y );\n// ...\nmissing()', 3), { start: 3, end: 3 });
});

test('invented or empty quotes are not found', () => {
  assert.equal(locateQuote(source, 'run(w);', 3), null);
  assert.equal(locateQuote(source, '', 3), null);
  assert.equal(locateQuote(source, '}', 4), null);
});

test('evidence carries the real lines and never leaves the repository', async () => {
  const root = path.join(temp, 'repo');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'a.js'), 'const x = 1;\r\nconst password = "hunter2hunter2";\r\n');
  await writeFile(path.join(root, '.env'), 'SECRET_THING=abcdef');
  await writeFile(path.join(temp, 'outside.js'), 'const outside = 1;');
  const got = await groundEvidence(root, [
    { file: '.\\a.js', startLine: 40, endLine: 41, quote: 'const password = "hunter2hunter2";' },
    { file: 'a.js', startLine: 1, endLine: 1, quote: 'const y = 1;' },
    { file: '../outside.js', startLine: 1, endLine: 1, quote: 'const outside = 1;' },
    { file: path.join(temp, 'outside.js'), startLine: 1, endLine: 1, quote: 'const outside = 1;' },
    { file: '.env', startLine: 1, endLine: 1, quote: 'SECRET_THING=abcdef' },
  ]);
  assert.deepEqual(got, { quoteMismatch: false, evidence: [{ file: 'a.js', startLine: 2, endLine: 2, code: 'const password = "[hidden]";' }] });
});

test('without a matching quote, the real lines are shown and the mismatch is flagged', async () => {
  const root = path.join(temp, 'repo2');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'a.js'), '// skip this file\nrun();\n');
  const at = (file: string, startLine: number, quote: string) => groundEvidence(root, [{ file, startLine, endLine: startLine, quote }]);
  assert.deepEqual(await at('a.js', 1, '(comment left out)'), {
    quoteMismatch: true, evidence: [{ file: 'a.js', startLine: 1, endLine: 1, code: '// skip this file' }],
  });
  const nothing = { quoteMismatch: false, evidence: [] };
  assert.deepEqual(await at('a.js', 90, 'eval(x)'), nothing, 'no such line');
  assert.deepEqual(await at('b.js', 1, 'eval(x)'), nothing, 'no such file');
});

test('keys are masked, ordinary code is not', () => {
  assert.equal(maskKeys(`use ghp_${'a'.repeat(36)} now`), 'use [hidden] now');
  assert.equal(maskCode('api_key: "abcdef123456"'), 'api_key: "[hidden]"');
  assert.equal(maskCode('db = connect("postgres://app:hunter2@db/shop")'), 'db = connect("postgres://app:[hidden]@db/shop")');
  assert.equal(maskCode('fetch("http://localhost:4700/a@b")'), 'fetch("http://localhost:4700/a@b")');
  assert.equal(maskCode('const token = readToken("file");'), 'const token = readToken("file");');
});

test('a crafted line cannot keep the app busy', () => {
  for (const piece of ['token', 'eyJaaaaaaaaaa-', 'password ', 'a://b:']) {
    const start = performance.now();
    maskCode(piece.repeat(400_000 / piece.length));
    assert.ok(performance.now() - start < 5000, piece);
  }
});

const finding = (id: number, title: string, startLine: number, sub = 'logic', file = 'a.js') => ({
  id, category: 'defect', subcategory: sub, title, filesToChange: [], evidence: [{ file, startLine, endLine: startLine + 3, code: '' }],
});

test('the same problem is recognised after rewording or moving; different ones stay apart', () => {
  const known = [finding(1, 'Division by zero when the cart is empty', 10), finding(2, 'Discount is applied twice', 11)];
  const reworded = finding(0, 'Average price divides by zero for an empty cart', 11);
  const second = finding(0, 'Discount applied twice for members', 10);
  const moved = finding(0, 'Discount is applied twice', 300);
  const other = finding(0, 'Wrong currency symbol', 200);
  const pairs = pairUp([reworded, second], known);
  assert.equal(pairs.get(reworded)?.id, 1);
  assert.equal(pairs.get(second)?.id, 2);
  assert.equal(pairUp([moved], known).get(moved)?.id, 2);
  assert.equal(pairUp([other], known).size, 0);

  // Real case: two reviewers filed the same broken script under different headings.
  const lint = { ...finding(3, 'npm run lint cannot work from a clean install: ESLint is not a dependency and has no configuration', 1, 'dependencies'), category: 'build' };
  const again = { ...finding(0, 'The lint command cannot run from a clean install because ESLint is not set up', 1, 'platform'), category: 'refactor' };
  const lock = { ...finding(0, 'No package-lock.json, so each install can pick different versions', 1, 'platform'), category: 'refactor' };
  assert.equal(pairUp([again], [lint]).get(again)?.id, 3);
  assert.equal(pairUp([lock], [lint]).size, 0, 'the same line alone is not enough');
  assert.equal(pairUp([{ ...again, category: 'feature' }], [lint]).size, 0, 'an idea is not a problem');
});

test('agents running together cannot pass the spending limit', async () => {
  const budget = new Budget(3, 3);
  const shares = [await budget.take(), await budget.take(), await budget.take()];
  assert.deepEqual(shares.map((s) => s!.toFixed(2)), ['1.00', '1.00', '1.00']);
  let fourth: number | null | undefined;
  const waiting = budget.take().then((s) => { fourth = s; });
  await Promise.resolve();
  assert.equal(fourth, undefined, 'waits while the money is held by others');
  budget.giveBack(shares[0]!, 0.1);
  await waiting;
  assert.equal(fourth!.toFixed(2), '0.90');
  budget.giveBack(fourth!, 0.9);
  budget.giveBack(shares[1]!, 1);
  budget.giveBack(shares[2]!, 0.98);
  assert.equal(await budget.take(), null, 'only cents are left');
  assert.equal(budget.spent.toFixed(2), '2.98');
  const last = new Budget(10, 3);
  last.giveBack((await last.take())!, 9);
  assert.equal((await last.take())!.toFixed(2), '1.00', 'the last agent gets all that is left, not a third of it');
});
