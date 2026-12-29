import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { openStore } from '../src/db.ts';
import { fetchComments, fetchIssues } from '../src/tracker.ts';
import type { FindingContent, RemoteRepo, RunOptions } from '../src/types.ts';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const remote: RemoteRepo = {
  provider: 'github', host: 'github.com', path: 'o/n', cloneUrl: 'https://github.com/o/n.git', webUrl: 'https://github.com/o/n',
};
const options: RunOptions = { scope: 'review', categories: ['defect'], issueIds: [], depth: 'standard', model: 'opus', budgetUsd: 5 };
const content: FindingContent = {
  category: 'defect', subcategory: 'logic', title: 'T', priority: 'high', effort: 'small', problem: 'p', impact: 'i',
  evidence: [{ file: 'a.js', startLine: 1, endLine: 2, code: 'x' }], solution: 's', steps: ['1'], filesToChange: [],
  acceptanceCriteria: ['a'], tests: [], risks: [], correction: null,
};

test('importing again updates tickets, drops closed ones, and keeps answers and hand-written ones', () => {
  const store = openStore(':memory:');
  const p = store.projects.create({ name: 'n', sourceType: 'git', location: remote.cloneUrl, branch: null, remote });
  const ticket = (number: number, title: string) => ({ number, title, body: '', url: null, labels: ['bug'], updatedAt: '2026-01-01' });
  store.issues.updateTracker(p.id, [ticket(1, 'one'), ticket(2, 'two')], true);
  store.issues.addManual(p.id, 'by hand', 'body');
  const one = store.issues.list(p.id).find((i) => i.number === 1)!;
  store.issues.setTriage(one.id, { status: 'actionable', explanation: 'e', questions: [] });

  store.issues.updateTracker(p.id, [ticket(1, 'one, renamed')], false);
  assert.equal(store.issues.list(p.id).length, 3, 'a partial list says nothing about the tickets missing from it');
  store.issues.updateTracker(p.id, [ticket(1, 'one, renamed')], true);
  const after = store.issues.list(p.id);
  assert.deepEqual(after.map((i) => i.title).sort(), ['by hand', 'one, renamed']);
  assert.equal(after.find((i) => i.number === 1)!.triage?.status, 'actionable');
  assert.deepEqual(store.projects.get(p.id)?.remote, remote);
});

test('a finding seen again keeps the decision made about it, but a finished one reopens', () => {
  const store = openStore(':memory:');
  const p = store.projects.create({ name: 'n', sourceType: 'local', location: '/x', branch: null, remote: null });
  const r1 = store.runs.create(p.id, options);
  const id = store.findings.create(p.id, r1.id, null, content, 'confirmed', 'yes');
  store.findings.setStatus(id, 'dismissed');
  const r2 = store.runs.create(p.id, options);
  store.findings.refresh(id, r2.id, { ...content, title: 'T2' }, 'confirmed', 'again');
  let f = store.findings.get(id)!;
  assert.deepEqual([f.status, f.title, f.firstRunId, f.lastRunId], ['dismissed', 'T2', r1.id, r2.id]);
  store.findings.setStatus(id, 'done');
  store.findings.refresh(id, r2.id, content, 'confirmed', 'again');
  f = store.findings.get(id)!;
  assert.equal(f.status, 'open');
  store.projects.delete(p.id);
  assert.equal(store.findings.get(id), undefined, 'deleting a project removes its findings');
});

test('a review that was cut off is marked so once the app serves again, not by a second copy that never does', () => {
  const store = openStore(':memory:');
  const p = store.projects.create({ name: 'n', sourceType: 'local', location: '/x', branch: null, remote: null });
  const { id } = store.runs.create(p.id, options);
  store.tasks.create(id, 'review', 'src/');
  store.endUnfinished();
  assert.deepEqual([store.runs.get(id)!.status, store.tasks.list(id)[0]!.status], ['failed', 'skipped']);
});

test('GitHub issues: pages are followed and pull requests left out', async () => {
  const seen: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push(`${url} ${(init.headers as Record<string, string>).Authorization ?? '-'} ${init.redirect}`);
    const page = Number(new URL(url).searchParams.get('page'));
    const n = page === 1 ? 100 : 2;
    return Response.json(Array.from({ length: n }, (_, i) => ({
      number: page * 1000 + i, title: 't', body: null, html_url: 'u', labels: [{ name: 'bug' }], updated_at: 'd',
      ...(i === 0 ? { pull_request: {} } : {}),
    })));
  }) as typeof fetch;
  const { issues, complete } = await fetchIssues(remote, loadConfig({ GITHUB_TOKEN: 'tok' }));
  assert.equal(issues.length, 100);
  assert.ok(complete);
  assert.deepEqual(issues[0], { number: 1001, title: 't', body: '', url: 'u', labels: ['bug'], updatedAt: 'd' });
  assert.match(seen[0]!, /^https:\/\/api\.github\.com\/repos\/o\/n\/issues\?.* Bearer tok error$/);
});

test('GitLab issues use the encoded project path, and no token goes to an unconfigured host', async () => {
  let call = '';
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    call = `${url} ${JSON.stringify(init.headers)}`;
    return Response.json([{ iid: 7, title: 't', description: 'd', web_url: 'u', labels: ['x'], updated_at: 'd' }]);
  }) as typeof fetch;
  const lab: RemoteRepo = { ...remote, provider: 'gitlab', host: 'gitlab.example.com', path: 'g/s/n' };
  const { issues } = await fetchIssues(lab, loadConfig({ GITLAB_TOKEN: 'secret' }));
  assert.deepEqual([issues[0]!.number, issues[0]!.body, issues[0]!.labels], [7, 'd', ['x']]);
  assert.match(call, /gitlab\.example\.com\/api\/v4\/projects\/g%2Fs%2Fn\/issues/);
  assert.doesNotMatch(call, /secret/);
});

test('tracker failures say what to do, and missing comments do not block', async () => {
  globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;
  await assert.rejects(fetchIssues(remote, loadConfig({})), /did not give access/);
  assert.deepEqual(await fetchComments(remote, 1, loadConfig({})), []);
  globalThis.fetch = (async () => new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0' } })) as typeof fetch;
  await assert.rejects(fetchIssues(remote, loadConfig({})), /Add one to the \.env file/);
  await assert.rejects(fetchIssues({ ...remote, provider: null }, loadConfig({})), /add them by hand/);
});
