import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { splitIntoAreas } from '../src/repo/areas.ts';
import { git, readGitState } from '../src/repo/git.ts';
import { findSecretNames, isSecretFile, takeInventory } from '../src/repo/inventory.ts';
import { checkBranchName, checkLocalFolder, looksLikeFolder, parseRemote } from '../src/repo/source.ts';

const hosts = { githubHost: null, gitlabHost: 'code.corp.test' };
const temp = await mkdtemp(path.join(os.tmpdir(), 'surveyor-repo-'));
after(() => rm(temp, { recursive: true, force: true }));

test('repository links are read the way people paste them', () => {
  const cases: [string, string, string | null, string | null][] = [
    ['https://github.com/owner/name', 'https://github.com/owner/name.git', 'github', null],
    ['github.com/owner/name.git', 'https://github.com/owner/name.git', 'github', null],
    ['git@github.com:owner/name.git', 'https://github.com/owner/name.git', 'github', null],
    ['https://github.com/owner/name/tree/feature/x', 'https://github.com/owner/name.git', 'github', 'feature/x'],
    ['https://github.com/owner/name/issues/4', 'https://github.com/owner/name.git', 'github', null],
    ['https://gitlab.com/group/sub/name', 'https://gitlab.com/group/sub/name.git', 'gitlab', null],
    ['https://gitlab.com/group/sub/name/-/tree/dev', 'https://gitlab.com/group/sub/name.git', 'gitlab', 'dev'],
    ['https://code.corp.test/team/name', 'https://code.corp.test/team/name.git', 'gitlab', null],
    ['https://bitbucket.org/owner/name', 'https://bitbucket.org/owner/name.git', null, null],
  ];
  for (const [input, cloneUrl, provider, branch] of cases) {
    const got = parseRemote(input, hosts);
    assert.equal(got.remote.cloneUrl, cloneUrl, input);
    assert.equal(got.remote.provider, provider, input);
    assert.equal(got.branch, branch, input);
  }
});

test('links that could run something or leak a token are refused', () => {
  for (const bad of [
    'ext::sh -c calc', 'file:///c:/x/y', 'http://github.com/o/n', 'https://user:tok@github.com/o/n',
    'https://github.com/owner', '--upload-pack=calc', 'https://github.com/o/..', '',
  ]) {
    assert.throws(() => parseRemote(bad, hosts), { name: 'UserError' }, bad);
  }
  for (const bad of ['--upload-pack=x', '-b', 'a..b', 'a b', 'x@{1}']) {
    assert.throws(() => checkBranchName(bad), { name: 'UserError' }, bad);
  }
  assert.equal(checkBranchName('feature/JIRA-1_x'), 'feature/JIRA-1_x');
});

test('folders and links are told apart', async () => {
  assert.ok(looksLikeFolder('C:\\Work\\app'));
  assert.ok(looksLikeFolder('"C:/Work/app"'));
  assert.ok(looksLikeFolder('/home/me/app'));
  assert.ok(!looksLikeFolder('https://github.com/o/n'));
  assert.ok(!looksLikeFolder('github.com/o/n'));
  assert.equal(await checkLocalFolder(`"${temp}"`), temp);
  await assert.rejects(checkLocalFolder(path.join(temp, 'nope')), /There is no folder/);
  await assert.rejects(checkLocalFolder('relative/path'), /full folder path/);
  await assert.rejects(checkLocalFolder(path.parse(temp).root), /not a whole drive/);
});

test('a token belongs only to the configured host', () => {
  assert.deepEqual([...loadConfig({ GITHUB_TOKEN: 'a' }).tokens], [['github.com', 'a']]);
  assert.deepEqual([...loadConfig({ GITLAB_TOKEN: 'b', GITLAB_HOST: 'Code.Corp' }).tokens], [['code.corp', 'b']]);
});

test('the inventory accounts for every file, and says why any were skipped', async () => {
  const root = path.join(temp, 'inv');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'node_modules/x'), { recursive: true });
  await writeFile(path.join(root, 'src/a.js'), 'one\ntwo\n');
  await writeFile(path.join(root, 'src/b.js'), 'one\ntwo');
  await writeFile(path.join(root, '.env'), 'KEY=1');
  await writeFile(path.join(root, '.env.example'), 'KEY=');
  await writeFile(path.join(root, 'package-lock.json'), '{}');
  await writeFile(path.join(root, 'blob'), Buffer.from([1, 0, 2]));
  await writeFile(path.join(root, 'node_modules/x/i.js'), 'x');
  const plain = await takeInventory(root);
  assert.deepEqual(plain.files, [
    { path: '.env.example', lines: 1 }, { path: 'src/a.js', lines: 2 }, { path: 'src/b.js', lines: 2 },
  ]);
  assert.deepEqual(Object.fromEntries(plain.skipped.map((s) => [s.path, s.reason])), {
    '.env': 'may hold secrets', 'package-lock.json': 'generated', blob: 'not text',
  });

  // In a git repository, ignored files are left out and new ones are included.
  await writeFile(path.join(root, '.gitignore'), 'src/b.js\nnode_modules\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  const tracked = await takeInventory(root);
  assert.deepEqual(tracked.files.map((f) => f.path), ['.env.example', '.gitignore', 'src/a.js']);
  const state = await readGitState(root);
  assert.deepEqual([state.commit, state.dirty, state.originUrl], [null, true, null]);
});

test('looking at a folder never runs the commands in its git settings', async () => {
  const root = await mkdtemp(path.join(temp, 'filter-'));
  const run = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
  await writeFile(path.join(root, 'a.txt'), 'one\n');
  run('init', '-q');
  run('add', '.');
  run('commit', '-qm', 'x');
  await writeFile(path.join(root, '.gitattributes'), '*.txt filter=a.b\n');
  run('config', 'filter.a.b.clean', 'touch RAN; cat');
  await writeFile(path.join(root, 'a.txt'), 'two\n');
  const state = await readGitState(root);
  assert.equal(state.dirty, true);
  assert.deepEqual((await takeInventory(root)).files.map((f) => f.path), ['.gitattributes', 'a.txt']);
  run('add', 'a.txt'); // The same folder does run it when nobody is careful.
  assert.ok((await readdir(root)).includes('RAN'));
});

test('a folder cannot allow itself a way to run commands through git', async () => {
  const root = await mkdtemp(path.join(temp, 'protocol-'));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root });
  run('init', '-q');
  run('config', 'protocol.ext.allow', 'always');
  run('config', 'remote.origin.url', 'ext::sh -c touch% RAN');
  await assert.rejects(git(root, ['fetch', 'origin']), /transport 'ext' not allowed/);
  assert.ok(!(await readdir(root)).includes('RAN'));
});

test('a program in the folder is not mistaken for git', { skip: process.platform !== 'win32' && 'only Windows looks there' }, async () => {
  const root = await mkdtemp(path.join(temp, 'program-'));
  await copyFile(process.execPath, path.join(root, 'git.exe'));
  assert.match(await git(root, ['--version']), /^git version/);
});

test('secret files are found wherever they are, also when git ignores them', async () => {
  const root = await mkdtemp(path.join(temp, 'secrets-'));
  for (const f of ['.env.prod', 'app/.ENV', 'build/.env.backup', '.env.example', 'node_modules/x/.env.x', 'a.js']) {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), 'x');
  }
  assert.deepEqual((await findSecretNames(root)).sort(), ['.ENV', '.env.backup', '.env.prod']);
});

test('secret files are recognised, their examples are not', () => {
  for (const f of ['.env', 'app/.env.local', 'keys/server.pem', '.npmrc', 'id_rsa', '.git-credentials', 'infra/prod.tfvars']) assert.ok(isSecretFile(f), f);
  for (const f of ['.env.example', 'src/env.ts', 'keyboard.key.ts', 'monkey.js']) assert.ok(!isSecretFile(f), f);
});

test('areas cover every file once, within the limits', () => {
  const files = [
    ...Array.from({ length: 30 }, (_, i) => ({ path: `src/api/f${i}.ts`, lines: 100 })),
    ...Array.from({ length: 5 }, (_, i) => ({ path: `src/ui/f${i}.ts`, lines: 50 })),
    { path: 'src/huge.ts', lines: 9000 },
    { path: 'README.md', lines: 20 },
    { path: 'docs/a.md', lines: 10 },
  ];
  const limits = { maxLines: 1000, maxFiles: 8 };
  const areas = splitIntoAreas(files, limits);
  assert.deepEqual(areas.flatMap((a) => a.files.map((f) => f.path)).sort(), files.map((f) => f.path).sort());
  for (const a of areas) {
    assert.ok(a.files.length === 1 || (a.lines <= limits.maxLines && a.files.length <= limits.maxFiles), a.name);
  }
  assert.equal(new Set(areas.map((a) => a.name)).size, areas.length, 'names are unique');
  assert.deepEqual(splitIntoAreas([]), []);
  assert.deepEqual(splitIntoAreas(files.slice(-2)).map((a) => a.name), ['whole repository'], 'a small repository is one area');
  assert.ok(areas.every((a) => a.name && a.name !== 'whole repository'), 'and a part is never called the whole');
});
