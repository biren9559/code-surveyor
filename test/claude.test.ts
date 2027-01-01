import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { AgentError } from '../src/engine/claude.ts';
import { checkClaude, createClaudeEngine } from '../src/engine/claude.ts';

const folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'surveyor-claude-')));
writeFileSync(path.join(folder, '.env.q&a'), 'x');
after(() => rmSync(folder, { recursive: true, force: true }));
const command = [process.execPath, path.join(import.meta.dirname, 'fake-claude.mjs')];
const engine = createClaudeEngine(command);
const ask = (prompt: string, signal = new AbortController().signal, onActivity?: (t: string) => void) => engine.run({
  folder, system: 'say "hi" & <bye> %PATH%', prompt, schema: { type: 'object' }, model: 'opus',
  effort: 'medium', maxBudgetUsd: 1.234, signal, ...(onActivity ? { onActivity } : {}),
});
const failure = (prompt: string) => ask(prompt).then(() => assert.fail('should have failed'), (e: AgentError) => e);

test('the agent is confined to reading, and its answer, cost, and files come back', async () => {
  process.env.GITHUB_TOKEN = 'must-not-leak';
  const seen: string[] = [];
  const { output, costUsd, filesRead } = await ask('hello', undefined, (t) => seen.push(t));
  const got = output as { args: string[]; token: string | null; prompt: string };
  const flag = (name: string) => got.args[got.args.indexOf(name) + 1];
  for (const f of ['--restricted', '--safe-mode', '--strict-mcp-config', '--no-session-persistence']) assert.ok(got.args.includes(f), f);
  assert.equal(flag('--tools'), 'Read,Grep,Glob');
  assert.equal(flag('--permission-mode'), 'dontAsk');
  assert.equal(flag('--max-budget-usd'), '1.23');
  assert.equal(flag('--system-prompt'), 'say "hi" & <bye> %PATH%', 'quoting survives');
  assert.ok(JSON.parse(flag('--settings')!).permissions.deny.includes('Read(**/.env)'));
  assert.ok(JSON.parse(flag('--settings')!).permissions.deny.includes('Read(**/.env.q?a)'), 'and so is every other secret file that is there');
  assert.ok(JSON.parse(flag('--settings')!).permissions.deny.includes('Read(**/.git/**)'), 'a remote address can hold a token');
  assert.equal(got.token, null);
  assert.equal(got.prompt, 'hello');
  assert.equal(costUsd, 0.25);
  assert.deepEqual(filesRead, ['src/a.js'], 'a refused read does not count');
  assert.deepEqual(seen, ['Reading src/a.js', 'Reading secret']);
});

test('failures are told apart, and their cost is kept', async () => {
  const limit = await failure('limit');
  assert.deepEqual([limit.kind, limit.costUsd], ['limit', 0.1]);
  assert.match(limit.message, /usage limit.*resets at/);
  assert.deepEqual([(await failure('budget')).kind, (await failure('login')).kind], ['budget', 'auth']);
  const crash = await failure('crash');
  assert.deepEqual([crash.kind, crash.message], ['failed', 'boom']);
  const missing = await createClaudeEngine(['no-such-program-here']).run({
    folder, system: '', prompt: '', schema: {}, model: 'opus', effort: 'low', maxBudgetUsd: 1, signal: new AbortController().signal,
  }).catch((e: AgentError) => e);
  assert.equal((missing as AgentError).kind, 'missing');
});

test('stopping ends the program at once', async () => {
  const controller = new AbortController();
  const run = ask('hang', controller.signal);
  setTimeout(() => controller.abort(), 200);
  await assert.rejects(run, { kind: 'cancelled' });
});

test('the start-up check reports version and billing', async () => {
  assert.deepEqual(await checkClaude(command), { ready: true, version: '9.9.9', billing: 'plan', problem: null });
  assert.equal((await checkClaude(['no-such-program-here'])).ready, false);
});
