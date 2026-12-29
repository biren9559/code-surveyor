import path from 'node:path';
import { CATEGORIES } from '../categories.ts';
import type { Category } from '../categories.ts';
import type { Config } from '../config.ts';
import { UserError } from '../config.ts';
import type { Store } from '../db.ts';
import type { AgentRequest, AgentResult, Engine } from '../engine/claude.ts';
import { AgentError } from '../engine/claude.ts';
import {
  ISSUE_SYSTEM, OVERVIEW_SYSTEM, REVIEW_SYSTEM, VERIFY_SYSTEM, areaPrompt, issuePrompt, overviewPrompt, repoPrompt, verifyPrompt,
} from '../engine/prompts.ts';
import type { Check } from '../engine/schemas.ts';
import {
  issueSchema, overviewSchema, readChecks, readFindings, readIssueAnswer, readOverview, reviewSchema, verifySchema,
} from '../engine/schemas.ts';
import type { AreaLimits } from '../repo/areas.ts';
import { DEFAULT_LIMITS, splitIntoAreas } from '../repo/areas.ts';
import { cloneRepo, readGitState } from '../repo/git.ts';
import type { Inventory } from '../repo/inventory.ts';
import { takeInventory } from '../repo/inventory.ts';
import { drawMap } from '../repo/map.ts';
import { checkLocalFolder } from '../repo/source.ts';
import { fetchComments } from '../tracker.ts';
import type { Draft, FindingContent, Issue, Overview, Project, Run, RunOptions, Verdict } from '../types.ts';
import { Budget } from './budget.ts';
import { groundEvidence, maskKeys } from './evidence.ts';
import { pairUp, possibleRepeats } from './match.ts';

const PARALLEL = 3;
const CHECK_BATCH = 10;
const NOT_THERE = 'It points at code that is not in the repository.';

/** Ends the whole review, not just one agent. */
class StopRun extends Error {
  readonly status: Run['status'];
  constructor(status: Run['status'], message: string) {
    super(message);
    this.status = status;
  }
}

export interface RunnerDeps {
  store: Store;
  engine: Engine;
  config: Config;
  limits?: AreaLimits;
}

export type Runner = ReturnType<typeof createRunner>;

export function createRunner({ store, engine, config, limits = DEFAULT_LIMITS }: RunnerDeps) {
  const active = new Map<number, { projectId: number; controller: AbortController; finished: Promise<void> }>();

  function start(project: Project, options: RunOptions): Run {
    if ([...active.values()].some((a) => a.projectId === project.id)) {
      throw new UserError('This project is already being reviewed. Wait for it to finish, or stop it first.', 409);
    }
    const run = store.runs.create(project.id, options);
    const controller = new AbortController();
    const finished = execute(project, run, controller).finally(() => active.delete(run.id));
    active.set(run.id, { projectId: project.id, controller, finished });
    return run;
  }

  async function execute(project: Project, run: Run, controller: AbortController): Promise<void> {
    const job = createJob(project, run, controller);
    try {
      await job.go();
      const failed = store.tasks.list(run.id).filter((t) => t.status === 'failed').length;
      store.runs.update(run.id, job.outOfMoney
        ? { status: 'stopped', message: `Stopped at the $${run.options.budgetUsd} spending limit. What was found so far is saved.` }
        : { status: 'done', message: failed ? `${failed} ${failed === 1 ? 'step' : 'steps'} did not finish, so some code was not fully reviewed.` : null });
    } catch (error) {
      const stop = controller.signal.reason instanceof StopRun ? controller.signal.reason : error;
      if (stop instanceof StopRun) store.runs.update(run.id, { status: stop.status, message: stop.message });
      else if (stop instanceof UserError) store.runs.update(run.id, { status: 'failed', message: stop.message });
      else {
        console.error(error);
        store.runs.update(run.id, { status: 'failed', message: `Something went wrong: ${(error as Error).message}` });
      }
    }
    store.tasks.skipUnfinished(run.id, 'Not started.');
  }

  function createJob(project: Project, run: Run, controller: AbortController) {
    const { options } = run;
    const { signal } = controller;
    const budget = new Budget(options.budgetUsd, PARALLEL);
    const slot = limiter(PARALLEL);
    const commentSlot = limiter(4);
    /** Files opened by someone reviewing them. Files opened only for orientation or double-checking don't count. */
    const opened = new Set<string>();
    const hasAreaReviews = CATEGORIES.some((c) => c.scope === 'area' && options.categories.includes(c.id));
    let outOfMoney = false;
    let folder = '';
    let inventory: Inventory = { files: [], skipped: [] };
    let overview: Overview | null = null;

    const saveProgress = () => {
      const patch: Partial<Run> = { costUsd: budget.spent };
      if (options.scope === 'review') {
        const read = inventory.files.filter((f) => opened.has(f.path));
        patch.coverage = {
          files: inventory.files.length,
          lines: inventory.files.reduce((n, f) => n + f.lines, 0),
          filesRead: read.length,
          map: drawMap(inventory.files, opened),
          unread: inventory.files.filter((f) => !opened.has(f.path)).map((f) => f.path),
          skipped: inventory.skipped,
        };
      }
      store.runs.update(run.id, patch);
    };

    /** Runs one agent as a visible step. Returns null when it could not finish; the review goes on without it. */
    async function step(
      taskId: number,
      ask: Pick<AgentRequest, 'system' | 'prompt' | 'schema' | 'effort'> & { countsAsReview?: boolean },
      attempt = 1,
    ): Promise<AgentResult | null> {
      const { countsAsReview = false, ...request } = ask;
      const noteFiles = (files: string[]) => { if (countsAsReview) files.forEach((f) => opened.add(f)); };
      const outcome = await slot(async () => {
        signal.throwIfAborted();
        const cap = await budget.take();
        if (cap === null) {
          outOfMoney = true;
          store.tasks.update(taskId, 'skipped', 'The spending limit was reached.');
          return null;
        }
        store.tasks.update(taskId, 'running', 'Starting');
        let cost = 0;
        try {
          const result = await engine.run({
            ...request, folder, model: options.model, maxBudgetUsd: cap, signal,
            onActivity: (text) => store.tasks.update(taskId, 'running', text),
          });
          cost = result.costUsd;
          noteFiles(result.filesRead);
          return { result, error: null };
        } catch (error) {
          if (!(error instanceof AgentError)) throw error;
          cost = error.costUsd;
          noteFiles(error.filesRead);
          return { result: null, error };
        } finally {
          budget.giveBack(cap, cost);
          store.tasks.addCost(taskId, cost);
          saveProgress();
        }
      });
      if (!outcome) return null;
      if (outcome.result) return outcome.result;

      const { error } = outcome;
      if (error.kind === 'cancelled') throw signal.reason;
      if (error.kind === 'limit') controller.abort(new StopRun('stopped', `${error.message} What was found so far is saved.`));
      if (error.kind === 'auth' || error.kind === 'missing') controller.abort(new StopRun('failed', error.message));
      if (signal.aborted) {
        store.tasks.update(taskId, 'failed', error.message);
        throw signal.reason;
      }
      if (error.kind === 'budget') outOfMoney = true;
      if (error.kind === 'failed' && attempt === 1) {
        store.tasks.update(taskId, 'waiting', 'Trying again after an error.');
        return step(taskId, ask, 2);
      }
      store.tasks.update(taskId, 'failed', error.message);
      return null;
    }

    async function prepare(): Promise<void> {
      const task = store.tasks.create(run.id, 'prepare', project.sourceType === 'git' ? 'Download the code' : 'Look through the folder');
      store.tasks.update(task, 'running', project.location);
      try {
        if (project.sourceType === 'git') {
          folder = path.join(config.dataDir, 'repos', String(project.id));
          await cloneRepo({
            remote: project.remote!, branch: project.branch, folder, token: config.tokens.get(project.remote!.host), signal,
          });
        } else {
          folder = await checkLocalFolder(project.location);
        }
        const state = await readGitState(folder);
        store.runs.update(run.id, { commit: state.commit, branch: state.branch, dirty: state.dirty });
        inventory = await takeInventory(folder);
        if (!inventory.files.length) throw new UserError('There is no source code to review here.');
        const lines = inventory.files.reduce((n, f) => n + f.lines, 0);
        store.tasks.update(task, 'done', `${count(inventory.files.length, 'file')}, ${count(lines, 'line')}`);
        saveProgress();
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        store.tasks.update(task, 'failed', error instanceof UserError ? error.message : 'Could not read the code.');
        throw error;
      }
    }

    async function getOverview(): Promise<void> {
      const task = store.tasks.create(run.id, 'overview', 'Get to know the codebase');
      const answer = await step(task, {
        system: OVERVIEW_SYSTEM, prompt: overviewPrompt(inventory), schema: overviewSchema, effort: 'medium',
      });
      if (!answer) return;
      overview = readOverview(answer.output);
      store.runs.update(run.id, { overview });
      store.tasks.update(task, 'done', overview.summary);
    }

    async function reviewFiles(name: string, files: { path: string; lines: number }[], categories: Category[], isRetry = false): Promise<void> {
      const label = categories.length === 1 ? `${name}: ${categories[0]!.label.toLowerCase()}` : name;
      const task = store.tasks.create(run.id, 'review', label);
      const answer = await step(task, {
        system: REVIEW_SYSTEM, prompt: areaPrompt({ name, files }, categories, overview), schema: reviewSchema(categories),
        countsAsReview: true, effort: options.depth === 'deep' ? 'high' : 'medium',
      });
      if (!answer) return;
      const read = new Set(answer.filesRead);
      const missed = files.filter((f) => !read.has(f.path));
      const drafts = readFindings(answer.output, categories);
      const note = missed.length ? `, ${count(missed.length, 'file')} not opened` : '';
      store.tasks.update(task, 'done', `${count(drafts.length, 'possible finding')}${note}`);
      await Promise.all([
        checkAndSave(label, drafts, null),
        // A reviewer sometimes skips files. Give those to a fresh one, once.
        missed.length && !isRetry ? reviewFiles(`${name}, missed files`, missed, categories, true) : null,
      ]);
    }

    async function reviewWhole(category: Category): Promise<void> {
      const task = store.tasks.create(run.id, 'review', category.label);
      const answer = await step(task, {
        system: REVIEW_SYSTEM, prompt: repoPrompt(category, inventory, overview), schema: reviewSchema([category]),
        countsAsReview: !hasAreaReviews, effort: options.depth === 'deep' ? 'high' : 'medium',
      });
      if (!answer) return;
      const drafts = readFindings(answer.output, [category]);
      store.tasks.update(task, 'done', count(drafts.length, category.id === 'feature' ? 'idea' : 'possible finding'));
      await checkAndSave(category.label, drafts, null);
    }

    async function investigate(issue: Issue): Promise<void> {
      const label = issue.number ? `#${issue.number} ${issue.title}` : issue.title;
      const task = store.tasks.create(run.id, 'issue', label);
      const comments = issue.number && project.remote 
        ? await commentSlot(() => fetchComments(project.remote!, issue.number!, config, signal))
        : [];
      const answer = await step(task, {
        system: ISSUE_SYSTEM, prompt: issuePrompt(issue, comments, overview), schema: issueSchema, effort: 'high',
      });
      if (!answer) return;
      const { triage, suggestion } = readIssueAnswer(answer.output);
      store.issues.setTriage(issue.id, triage);
      store.tasks.update(task, 'done', triage.explanation);
      if (suggestion) await checkAndSave(label, [suggestion], issue.id);
    }

    /** Two locks on every report: the code it points at must exist, and a second agent must fail to refute it. */
    async function checkAndSave(label: string, drafts: Draft[], issueId: number | null): Promise<void> {
      const grounded: FindingContent[] = [];
      const doubtful = new Set<FindingContent>();
      // What this reviewer reported. Its own reports are never merged with each other:
      // it had them side by side and listed them as separate problems.
      const mine = new Set<number>();
      for (const draft of drafts) {
        const { evidence, quoteMismatch } = await groundEvidence(folder, draft.evidence);
        const content = clean({ ...draft, evidence, correction: null });
        if (quoteMismatch) doubtful.add(content);
        // "There is no CI" and new ideas can be true without a line to point at.
        const mayLackEvidence = ['build', 'feature'].includes(draft.category) && !draft.evidence.length;
        if (content.evidence.length || mayLackEvidence) grounded.push(content);
        else save(content, 'rejected', NOT_THERE, issueId, mine);
      }
      const batches = Array.from({ length: Math.ceil(grounded.length / CHECK_BATCH) }, (_, i) =>
        grounded.slice(i * CHECK_BATCH, (i + 1) * CHECK_BATCH));
      await Promise.all(batches.map(async (batch) => {
        const task = store.tasks.create(run.id, 'verify', `Double-check ${label}`);
        const known = issueId ? [] : possibleRepeats(batch, store.findings.list(project.id).filter((f) => !f.issueId && !mine.has(f.id)));
        const unchecked = 'The second check did not finish, so nobody has confirmed this yet.';
        let checks = new Map<number, Check>();
        try {
          const answer = await step(task, {
            system: VERIFY_SYSTEM, prompt: verifyPrompt(batch, overview, doubtful, known), schema: verifySchema, effort: 'high',
          });
          if (answer) {
            checks = readChecks(answer.output);
            const kept = batch.filter((_, i) => checks.get(i + 1)?.verdict === 'confirmed').length;
            store.tasks.update(task, 'done', `${kept} of ${batch.length} confirmed`);
          }
        } finally {
          // Even when the review is stopped here, keep what the first reviewer found.
          batch.forEach((content, i) => {
            const check = checks.get(i + 1);
            if (!check) return save(content, 'unchecked', unchecked, issueId, mine);
            const priority = check.priority ?? content.priority;
            save(clean({ ...content, priority, correction: check.correction }), check.verdict, maskKeys(check.reason), issueId, mine, check.sameAs);
          });
        }
      }));
    }

    function save(
      content: FindingContent, verdict: Verdict, reason: string, issueId: number | null, mine: Set<number>, sameAs: number | null = null,
    ): void {
      const known = store.findings.list(project.id)
        .filter((f) => !mine.has(f.id) && (issueId ? f.issueId === issueId : !f.issueId));
      // The second reviewer's word comes first. Wording is the fallback, for when it did not finish,
      // or when another reviewer reported the same thing only a moment ago.
      const match = issueId ? known[0] : (known.find((f) => f.id === sameAs) ?? pairUp([content], known).get(content));
      if (!match) {
        mine.add(store.findings.create(project.id, run.id, issueId, content, verdict, reason));
        return;
      }
      mine.add(match.id);
      // A result nobody could check must not replace one from an earlier review that was checked.
      const settles = reason !== NOT_THERE && (verdict !== 'unchecked' || match.verdict === 'unchecked');
      // When two reviewers in this review report the same problem, the better-supported version stays.
      if (match.lastRunId !== run.id ? settles : rank(verdict) > rank(match.verdict)) {
        store.findings.refresh(match.id, run.id, content, verdict, reason);
      }
    }

    return {
      get outOfMoney() { return outOfMoney; },

      async go(): Promise<void> {
        await prepare();
        if (options.scope === 'issues') {
          overview = store.runs.list(project.id).find((r) => r.overview)?.overview ?? null;
          const issues = options.issueIds.map((id) => store.issues.get(id)).filter((i) => i?.projectId === project.id) as Issue[];
          await settle(issues.map(investigate));
          return;
        }
        await getOverview();
        const chosen: Category[] = CATEGORIES.filter((c) => options.categories.includes(c.id));
        const perArea = chosen.filter((c) => c.scope === 'area');
        const groups = options.depth === 'deep' ? perArea.map((c) => [c]) : perArea.length ? [perArea] : [];
        await settle([
          ...splitIntoAreas(inventory.files, limits).flatMap((area) => groups.map((g) => reviewFiles(area.name, area.files, g))),
          ...chosen.filter((c) => c.scope === 'repo').map(reviewWhole),
        ]);
      },
    };
  }

  return {
    start,
    isActive: (runId: number) => active.has(runId),
    cancel(runId: number): boolean {
      const job = active.get(runId);
      job?.controller.abort(new StopRun('cancelled', 'You stopped this review. What was found so far is saved.'));
      return Boolean(job);
    },
    wait: (runId: number) => active.get(runId)?.finished ?? Promise.resolve(),
    async stopAll(): Promise<void> {
      for (const job of active.values()) job.controller.abort(new StopRun('cancelled', 'The app was closed during this review.'));
      await Promise.all([...active.values()].map((job) => job.finished));
    },
  };
}

/** Waits for every step to come to rest before reporting the first failure, so nothing keeps running behind it. */
async function settle(work: Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(work)).find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

function limiter(size: number) {
  let running = 0;
  const queue: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running >= size) await new Promise<void>((resolve) => queue.push(resolve));
    else running++;
    try {
      return await work();
    } finally {
      // Hand the place straight to the next in line, so newcomers can't jump the queue.
      const next = queue.shift();
      if (next) next();
      else running--;
    }
  };
}

function rank(verdict: Verdict): number {
  return ['rejected', 'unchecked', 'uncertain', 'confirmed'].indexOf(verdict);
}

function count(n: number, noun: string): string {
  return `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`;
}

/** Removes key-shaped values from everything the agent wrote. */
function clean(content: FindingContent): FindingContent {
  return JSON.parse(JSON.stringify(content), (_, value) => (typeof value === 'string' ? maskKeys(value) : value)) as FindingContent;
}
