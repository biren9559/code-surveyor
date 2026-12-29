import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { openStore } from '../src/db.ts';
import type { AgentRequest, AgentResult } from '../src/engine/claude.ts';
import { AgentError } from '../src/engine/claude.ts';
import { createRunner } from '../src/review/run.ts';
import type { Draft, RunOptions } from '../src/types.ts';

const temp = await mkdtemp(path.join(os.tmpdir(), 'surveyor-run-'));
after(() => rm(temp, { recursive: true, force: true }));
await mkdir(path.join(temp, 'src'));
await writeFile(path.join(temp, 'src/a.js'), 'export function avg(list) {\n  return sum(list) / list.length;\n}\n');
await writeFile(path.join(temp, 'src/b.js'), 'export const open = () => connect();\n');

const draft = (over: Partial<Draft> = {}): Draft => ({
  category: 'defect', subcategory: 'edge-case', title: 'Average of an empty list is NaN', priority: 'high', effort: 'small',
  problem: 'p', impact: 'i', evidence: [{ file: 'src/a.js', startLine: 9, endLine: 9, quote: 'return sum(list) / list.length;' }],
  solution: 's', steps: ['do'], filesToChange: [{ path: 'src/a.js', change: 'c' }], acceptanceCriteria: ['a'], tests: [], risks: [], ...over,
});
const overviewAnswer = { summary: 'A library.', stack: ['JS'], architecture: '', conventions: [], buildCommand: '', testCommand: 'npm test' };
const kindOf = (r: AgentRequest) => {
  const p = JSON.stringify(r.schema);
  return p.includes('"checks"') ? 'verify' : p.includes('"testCommand"') ? 'overview' : p.includes('"suggestion"') ? 'issue' : 'review';
};
const all = ['src/a.js', 'src/b.js'];

function setup(answer: (kind: string, r: AgentRequest, n: number) => Partial<AgentResult> | Promise<Partial<AgentResult>>) {
  const store = openStore(':memory:');
  const calls: { kind: string; request: AgentRequest }[] = [];
  const runner = createRunner({
    store, config: loadConfig({}),
    engine: {
      async run(request) {
        const kind = kindOf(request);
        calls.push({ kind, request });
        const given = kind === 'overview' ? { output: overviewAnswer, filesRead: all } : await answer(kind, request, calls.filter((c) => c.kind === kind).length);
        return { output: null, costUsd: 0.1, filesRead: kind === 'review' ? all : [], ...given };
      },
    },
  });
  const project = store.projects.create({ name: 'x', sourceType: 'local', location: temp, branch: null, remote: null });
  const review = async (over: Partial<RunOptions> = {}) => {
    const run = runner.start(project, { scope: 'review', categories: ['defect'], issueIds: [], depth: 'standard', model: 'opus', budgetUsd: 5, ...over });
    await runner.wait(run.id);
    return store.runs.get(run.id)!;
  };
  return { store, runner, project, calls, review };
}
const checks = (...verdicts: string[]) => ({
  output: { checks: verdicts.map((verdict, i) => ({ number: i + 1, verdict, reason: `r${i + 1}`, priority: 'medium', correction: i ? 'do it differently' : '' })) },
});

test('findings are grounded, double-checked, and saved with the verdict', async () => {
  const { store, project, review, calls } = setup((kind) => kind === 'verify' ? checks('confirmed', 'rejected', 'confirmed') : {
    output: { findings: [
      draft(),
      draft({ title: 'Second problem in the same line', subcategory: 'edge-case' }),
      draft({ title: 'Invented', evidence: [{ file: 'src/none.js', startLine: 1, endLine: 1, quote: 'eval(input)' }] }),
      draft({ title: 'Described, not quoted', evidence: [{ file: 'src/b.js', startLine: 1, endLine: 1, quote: '(the connect call)' }] }),
      { category: 'defect', title: 'no problem text' },
    ] },
  });
  const run = await review();
  assert.equal(run.status, 'done');
  assert.equal(run.costUsd.toFixed(2), '0.30');
  assert.deepEqual([run.coverage?.files, run.coverage?.filesRead], [2, 2]);
  const found = store.findings.list(project.id);
  assert.deepEqual(Object.fromEntries(found.map((f) => [f.title, [f.verdict, f.priority, f.correction]])), {
    Invented: ['rejected', 'high', null],
    'Average of an empty list is NaN': ['confirmed', 'medium', null],
    'Second problem in the same line': ['rejected', 'medium', 'do it differently'],
    'Described, not quoted': ['confirmed', 'medium', 'do it differently'],
  });
  assert.equal(found.find((f) => f.verdict === 'confirmed')!.evidence[0]!.startLine, 2, 'the line number is corrected');
  assert.ok(calls.every((c) => c.request.folder === temp));
  assert.match(calls.find((c) => c.kind === 'verify')!.request.prompt, /quoted in number 3 did not match the file/);
  assert.match(calls.find((c) => c.kind === 'review')!.request.prompt, /A library\./);
});

test('a second review updates what it finds again instead of repeating it', async () => {
  const { store, project, review } = setup((kind, _r, n) => kind === 'verify' ? checks('confirmed') : {
    output: { findings: [draft({ title: n === 1 ? 'Average of an empty list is NaN' : 'Empty list makes the average NaN' })] },
  });
  await review();
  store.findings.setStatus(store.findings.list(project.id)[0]!.id, 'approved');
  const second = await review();
  const found = store.findings.list(project.id);
  assert.equal(found.length, 1);
  assert.deepEqual([found[0]!.status, found[0]!.lastRunId], ['approved', second.id]);
});

test('the second reviewer can recognise a repeat that shares no wording', async () => {
  const other = draft({ title: 'Totally other words', category: 'security', subcategory: 'resilience' });
  const { store, project, review, calls } = setup((kind, _r, n) => {
    if (kind === 'review') return { output: { findings: n === 1 ? [draft()] : [other, draft({ title: 'A new thing entirely', subcategory: 'logic' })] } };
    const check = (number: number, sameAs: number) => ({ number, verdict: 'confirmed', reason: 'r', priority: 'high', correction: '', sameAs });
    return { output: { checks: n === 1 ? [check(1, 0)] : [check(1, 1), check(2, 999)] } };
  });
  await review({ categories: ['defect', 'security'] });
  await review({ categories: ['defect', 'security'] });
  const found = store.findings.list(project.id);
  assert.deepEqual(found.map((f) => [f.id, f.title]), [[1, 'Totally other words'], [2, 'A new thing entirely']], 'an unknown id is ignored');
  const prompts = calls.filter((c) => c.kind === 'verify').map((c) => c.request.prompt);
  assert.doesNotMatch(prompts[0]!, /known_reports/);
  assert.match(prompts[1]!, /"id":1,"title":"Average of an empty list is NaN","where":\["src\/a\.js:2"\]/);
});

test('files a reviewer skipped go to a fresh one, once', async () => {
  const { calls, review } = setup((kind) => (kind === 'review' ? { output: { findings: [] }, filesRead: ['src/a.js'] } : {}));
  // The overview agent opens both files; that must not count as reviewing them.
  const run = await review();
  const reviews = calls.filter((c) => c.kind === 'review');
  assert.equal(reviews.length, 2);
  assert.match(reviews[1]!.request.prompt, /src\/b\.js/);
  assert.doesNotMatch(reviews[1]!.request.prompt, /src\/a\.js/);
  assert.deepEqual(run.coverage?.unread, ['src/b.js'], 'and what is still unread is reported');
});

test('deep reviews use one reviewer per category; whole-repository categories run once', async () => {
  const { store, calls, review } = setup(() => ({ output: { findings: [] } }));
  const run = await review({ depth: 'deep', categories: ['defect', 'security', 'build', 'feature'] });
  assert.equal(calls.filter((c) => c.kind === 'review').length, 4);
  assert.deepEqual(store.tasks.list(run.id).filter((t) => t.kind === 'review').map((t) => t.label).sort(),
    ['Build and toolchain', 'Feature ideas', 'src/: defects', 'src/: security and robustness']);
});

test('when the second check fails, the finding is kept and marked as unchecked', async () => {
  const { store, project, review } = setup((kind) => {
    if (kind === 'verify') throw new AgentError('failed', 'boom', 0.2);
    return { output: { findings: [draft()] } };
  });
  const run = await review();
  assert.equal(run.status, 'done');
  assert.match(run.message!, /1 step did not finish/);
  assert.equal(run.costUsd.toFixed(2), '0.60', 'both failed tries are counted');
  assert.equal(store.findings.list(project.id)[0]!.verdict, 'unchecked');
});

test('a later review that could not check a finding leaves the checked one as it was', async () => {
  let later = false;
  const { store, project, review } = setup((kind) => {
    if (later && kind === 'verify') throw new AgentError('failed', 'boom');
    return { output: kind === 'verify' ? { checks: [{ number: 1, verdict: 'confirmed', reason: 'Seen it.' }] } : { findings: [draft()] } };
  });
  await review();
  const before = store.findings.list(project.id);
  assert.deepEqual(before.map((f) => f.verdict), ['confirmed']);
  later = true;
  await review();
  assert.deepEqual(store.findings.list(project.id), before);
});

test('a usage limit stops the review and keeps what it has', async () => {
  const { store, project, review } = setup((kind) => {
    if (kind === 'verify') throw new AgentError('limit', 'Your Claude account has reached its usage limit.');
    return { output: { findings: [draft()] } };
  });
  const run = await review();
  assert.equal(run.status, 'stopped');
  assert.match(run.message!, /usage limit.*saved/);
  assert.equal(store.findings.list(project.id).length, 1);
});

test('the spending limit stops new work', async () => {
  const { store, review } = setup((_k, r) => ({ output: { findings: [draft()] }, costUsd: r.maxBudgetUsd }));
  const run = await review({ budgetUsd: 0.12 });
  assert.equal(run.status, 'stopped');
  assert.match(run.message!, /spending limit/);
  assert.ok(run.costUsd <= 0.2, String(run.costUsd));
  assert.ok(store.tasks.list(run.id).every((t) => t.status !== 'running' && t.status !== 'waiting'));
});

test('stopping by hand works while an agent is busy, and one review runs at a time', async () => {
  const { store, runner, project } = setup((_k, r) => new Promise((_, reject) => {
    r.signal.addEventListener('abort', () => reject(new AgentError('cancelled', 'Cancelled.')));
  }));
  const options: RunOptions = { scope: 'review', categories: ['defect'], issueIds: [], depth: 'standard', model: 'opus', budgetUsd: 5 };
  const run = runner.start(project, options);
  assert.throws(() => runner.start(project, options), /already being reviewed/);
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(runner.cancel(run.id));
  await runner.wait(run.id);
  assert.equal(store.runs.get(run.id)!.status, 'cancelled');
  assert.equal(runner.cancel(run.id), false);
});

test('tickets get a diagnosis, and a work order when there is something to do', async () => {
  const { store, project, review, calls } = setup((kind, r) => {
    if (kind === 'verify') return checks('confirmed');
    const actionable = r.prompt.includes('Average is broken');
    return { output: { status: actionable ? 'actionable' : 'needs_info', explanation: 'e', questions: actionable ? [] : ['Which version?'],
      suggestion: actionable ? draft({ category: 'issue', subcategory: 'bug' }) : null } };
  });
  const one = store.issues.addManual(project.id, 'Average is broken', 'b');
  const two = store.issues.addManual(project.id, 'It is slow', 'b');
  for (let i = 0; i < 2; i++) await review({ scope: 'issues', categories: [], issueIds: [one.id, two.id] });
  assert.equal(store.issues.get(two.id)!.triage?.questions[0], 'Which version?');
  const found = store.findings.list(project.id);
  assert.deepEqual(found.map((f) => [f.issueId, f.category, f.verdict]), [[one.id, 'issue', 'confirmed']]);
  assert.ok(!calls.some((c) => c.kind === 'overview'));
});
