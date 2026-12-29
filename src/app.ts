import { readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import path from 'node:path';
import { CATEGORIES, isCategoryId } from './categories.ts';
import type { Config } from './config.ts';
import { UserError } from './config.ts';
import type { Store } from './db.ts';
import { checkClaude } from './engine/claude.ts';
import { ISSUE_KINDS } from './engine/schemas.ts';
import type { FixPackage } from './package.ts';
import { buildPackage, exportAs, selectForHandoff } from './package.ts';
import { readGitState } from './repo/git.ts';
import { checkBranchName, checkLocalFolder, looksLikeFolder, parseRemote } from './repo/source.ts';
import type { Runner } from './review/run.ts';
import { fetchIssues } from './tracker.ts';
import type { Finding, FindingStatus, ModelAlias, Project, RunOptions } from './types.ts';

interface Deps {
  store: Store;
  runner: Runner;
  config: Config;
}

interface Request {
  params: number[];
  query: URLSearchParams;
  body: Record<string, unknown>;
}

/** Sent as it is instead of as JSON. */
class Raw {
  readonly type: string;
  readonly body: string | Buffer;
  readonly fileName: string | null;
  constructor(type: string, body: string | Buffer, fileName: string | null = null) {
    this.type = type;
    this.body = body;
    this.fileName = fileName;
  }
}

const PUBLIC = path.join(import.meta.dirname, '..', 'public');
const FILES: Record<string, string> = {
  '/': 'index.html', '/style.css': 'style.css', '/icon.svg': 'icon.svg',
  '/app.js': 'app.js', '/ui.js': 'ui.js', '/overview.js': 'overview.js', '/findings.js': 'findings.js',
};
const TYPES: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
};
const MAX_BODY = 1_000_000;
const STATUSES: FindingStatus[] = ['open', 'approved', 'dismissed', 'done'];
const MODELS: ModelAlias[] = ['opus', 'sonnet', 'haiku'];

export function createApp({ store, runner, config }: Deps) {
  const project = (id: number): Project => store.projects.get(id) ?? missing('project');
  const finding = (id: number): Finding => store.findings.get(id) ?? missing('finding');

  const toPackages = (owner: Project, findings: Finding[]): FixPackage[] => {
    const runs = new Map(store.runs.list(owner.id).map((r) => [r.id, r]));
    const issues = new Map(store.issues.list(owner.id).map((i) => [i.id, i]));
    const latest = [...runs.values()].find((r) => r.overview)?.overview ?? null;
    return findings.map((f) => {
      const run = runs.get(f.lastRunId);
      return buildPackage(f, { project: owner, run, issue: issues.get(f.issueId ?? -1), overview: run?.overview ?? latest });
    });
  };

  const isBusy = (projectId: number) => store.runs.list(projectId).some((r) => runner.isActive(r.id));

  const routes: [string, RegExp, (r: Request) => unknown][] = [
    ['GET', /^\/api\/status$/, async () => ({ claude: await checkClaude(config.claude) })],

    ['GET', /^\/api\/categories$/, () => [
      ...CATEGORIES.map(({ id, label, scope, subcategories }) => ({ id, label, scope, subcategories })),
      { id: 'issue', label: 'From the issue list', scope: 'issue', subcategories: ISSUE_KINDS.subcategories },
    ]],

    ['GET', /^\/api\/projects$/, () => store.projects.list().map((p) => {
      const runs = store.runs.list(p.id);
      const last = runs[0] ?? null;
      const coverage = runs.find((r) => r.coverage)?.coverage ?? null;
      const ready = { critical: 0, high: 0, medium: 0, low: 0 };
      for (const f of selectForHandoff(store.findings.list(p.id), 'ready', null)) ready[f.priority]++;
      return {
        ...p,
        ready,
        lastRun: last && { id: last.id, status: last.status, startedAt: last.startedAt },
        coverage: coverage && { files: coverage.files, filesRead: coverage.filesRead },
      };
    })],

    ['POST', /^\/api\/projects$/, async ({ body }) => {
      const location = text(body.location, 'Enter a repository link or a folder path.', 2000);
      const branch = optional(body.branch, 250);
      if (looksLikeFolder(location)) {
        const folder = await checkLocalFolder(location);
        if (branch) throw new UserError('A local folder is reviewed as it is now. Leave the branch empty, or switch branches in the folder.');
        const { originUrl } = await readGitState(folder);
        let remote = null;
        try {
          remote = originUrl ? parseRemote(originUrl.replace(/^(https:\/\/)[^/@]*@/, '$1'), config).remote : null;
        } catch {
          // An unusual remote only means that issues can't be imported.
        }
        return store.projects.create({
          name: optional(body.name, 100) ?? path.basename(folder), sourceType: 'local', location: folder, branch: null, remote,
        });
      }
      const parsed = parseRemote(location, config);
      const chosen = branch ?? parsed.branch;
      return store.projects.create({
        name: optional(body.name, 100) ?? parsed.remote.path.split('/').at(-1)!,
        sourceType: 'git', location: parsed.remote.webUrl, branch: chosen && checkBranchName(chosen), remote: parsed.remote,
      });
    }],

    ['GET', /^\/api\/projects\/(\d+)$/, ({ params: [id] }) => {
      const owner = project(id!);
      const runs = store.runs.list(owner.id);
      return {
        project: owner,
        runs: runs.map((r) => ({ ...r, active: runner.isActive(r.id), tasks: store.tasks.list(r.id) })),
        findings: store.findings.list(owner.id),
        issues: store.issues.list(owner.id),
      };
    }],

    ['DELETE', /^\/api\/projects\/(\d+)$/, async ({ params: [id] }) => {
      const owner = project(id!);
      if (isBusy(owner.id)) throw new UserError('Stop the running review before you delete this project.', 409);
      store.projects.delete(owner.id);
      // Only ever our own downloaded copy. A local project's folder is not ours to touch.
      if (owner.sourceType === 'git') {
        await rm(path.join(config.dataDir, 'repos', String(owner.id)), { recursive: true, force: true, maxRetries: 5 });
      }
      return { deleted: true };
    }],

    ['POST', /^\/api\/projects\/(\d+)\/runs$/, ({ params: [id], body }) => {
      const owner = project(id!);
      const options = readRunOptions(body);
      if (options.scope === 'issues') {
        const own = new Set(store.issues.list(owner.id).map((i) => i.id));
        if (!options.issueIds.every((i) => own.has(i))) throw new UserError('Some of these issues are not in this project any more. Refresh the page.');
      }
      return runner.start(owner, options);
    }],

    ['POST', /^\/api\/runs\/(\d+)\/cancel$/, ({ params: [id] }) => {
      if (!runner.cancel(id!)) throw new UserError('This review is not running.', 409);
      return { stopping: true };
    }],

    ['POST', /^\/api\/projects\/(\d+)\/issues\/import$/, async ({ params: [id] }) => {
      const owner = project(id!);
      if (!owner.remote) throw new UserError('This folder has no GitHub or GitLab address to import from. You can add issues by hand.');
      if (isBusy(owner.id)) throw new UserError('Wait for the running review to finish before you import issues.', 409);
      const { issues, complete } = await fetchIssues(owner.remote, config);
      store.issues.updateTracker(owner.id, issues, complete);
      return { imported: issues.length, complete };
    }],

    ['POST', /^\/api\/projects\/(\d+)\/issues$/, ({ params: [id], body }) =>
      store.issues.addManual(project(id!).id, text(body.title, 'Give the issue a title.', 300), optional(body.body, 50_000) ?? '')],

    ['DELETE', /^\/api\/issues\/(\d+)$/, ({ params: [id] }) => {
      const issue = store.issues.get(id!) ?? missing('issue');
      if (isBusy(issue.projectId)) throw new UserError('Wait for the running review to finish before you delete an issue.', 409);
      store.issues.delete(issue.id);
      return { deleted: true };
    }],

    ['PATCH', /^\/api\/findings\/(\d+)$/, ({ params: [id], body }) => {
      const { id: found } = finding(id!);
      store.findings.setStatus(found, oneOf(body.status, STATUSES, 'status'));
      return store.findings.get(found);
    }],

    ['GET', /^\/api\/findings\/(\d+)\/package$/, ({ params: [id], query }) => {
      const found = finding(id!);
      const [pack] = toPackages(project(found.projectId), [found]);
      return query.get('format') === 'md' ? new Raw('text/markdown', pack!.prompt) : pack;
    }],

    ['GET', /^\/api\/projects\/(\d+)\/packages$/, ({ params: [id], query }) => {
      const owner = project(id!);
      const which = oneOf(query.get('which') ?? 'ready', ['ready', 'approved'] as const, 'which');
      const format = oneOf(query.get('format') ?? 'json', ['json', 'jsonl', 'md'] as const, 'format');
      const categories = query.get('category')?.split(',').filter(Boolean) ?? null;
      const chosen = selectForHandoff(store.findings.list(owner.id), which, categories);
      const { type, body } = exportAs(format, owner, toPackages(owner, chosen));
      const name = `${owner.name.replace(/[^\w.-]+/g, '-')}-work-orders.${format}`;
      return new Raw(type, body, query.has('download') ? name : null);
    }],
  ];

  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      checkCaller(request);
      const file = request.method === 'GET' && FILES[url.pathname];
      if (file) {
        const type = TYPES[path.extname(file)]!;
        return send(response, 200, new Raw(type, await readFile(path.join(PUBLIC, file))));
      }
      for (const [method, pattern, handle] of routes) {
        const match = request.method === method && pattern.exec(url.pathname);
        if (!match) continue;
        const body = method === 'POST' || method === 'PATCH' ? await readBody(request) : {};
        return send(response, 200, await handle({ params: match.slice(1).map(Number), query: url.searchParams, body }));
      }
      throw new UserError('There is nothing at this address.', 404);
    } catch (error) {
      if (!(error instanceof UserError)) console.error(error);
      const known = error instanceof UserError;
      send(response, known ? error.status : 500, { error: known ? error.message : 'Something went wrong. The terminal shows the details.' });
    }
  });
}

/**
 * The app has no login, so it must not answer to other websites open in the browser.
 * The Host check stops a site that points its own name at this computer; the Origin
 * check stops ordinary cross-site requests. Command-line tools send no Origin.
 */
function checkCaller(request: IncomingMessage): void {
  const isLocal = (host: string) => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  if (!isLocal(request.headers.host ?? '')) throw new UserError('Open this app at http://localhost.', 403);
  const { origin } = request.headers;
  if (origin && origin !== `http://${request.headers.host}`) throw new UserError('Requests from other sites are not allowed.', 403);
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new UserError('That is too much text.', 413);
    chunks.push(chunk);
  }
  if (!size) return {};
  // Browsers let any site send a plain form; JSON needs permission that this app never gives.
  if (!request.headers['content-type']?.startsWith('application/json')) throw new UserError('Send JSON.', 415);
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  throw new UserError('That is not valid JSON.');
}

function send(response: ServerResponse, status: number, result: unknown): void {
  const raw = result instanceof Raw ? result : new Raw('application/json', JSON.stringify(result ?? null));
  response.writeHead(status, {
    'Content-Type': `${raw.type}; charset=utf-8`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    ...(raw.fileName ? { 'Content-Disposition': `attachment; filename="${raw.fileName}"` } : {}),
  });
  response.end(raw.body);
}

function readRunOptions(body: Record<string, unknown>): RunOptions {
  const scope = oneOf(body.scope ?? 'review', ['review', 'issues'] as const, 'scope');
  const categories = Array.isArray(body.categories) ? body.categories.filter(isCategoryId) : [];
  const issueIds = Array.isArray(body.issueIds) ? [...new Set(body.issueIds.filter((n): n is number => Number.isInteger(n)))] : [];
  if (scope === 'review' && !categories.length) throw new UserError('Choose at least one thing to look for.');
  if (scope === 'issues' && !issueIds.length) throw new UserError('Choose at least one issue.');
  const budgetUsd = Number(body.budgetUsd ?? 10);
  if (!(budgetUsd >= 0.5 && budgetUsd <= 500)) throw new UserError('Set a spending limit between $0.50 and $500.');
  return {
    scope, categories, issueIds, budgetUsd,
    depth: oneOf(body.depth ?? 'standard', ['standard', 'deep'] as const, 'depth'),
    model: oneOf(body.model ?? 'opus', MODELS, 'model'),
  };
}

function missing(what: string): never {
  throw new UserError(`This ${what} does not exist any more.`, 404);
}

function text(value: unknown, problem: string, max: number): string {
  const result = typeof value === 'string' ? value.trim() : '';
  if (!result) throw new UserError(problem);
  if (result.length > max) throw new UserError(`Keep it under ${max} characters.`);
  return result;
}

function optional(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim() ? text(value, '', max) : null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], name: string): T {
  if (!(allowed as readonly unknown[]).includes(value)) throw new UserError(`"${name}" must be one of: ${allowed.join(', ')}.`);
  return value as T;
}
