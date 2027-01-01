import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  Finding, FindingContent, FindingStatus, Issue, IssueTriage, Project, Run, RunOptions, RunTask, TaskStatus, Verdict,
} from './types.ts';

type Row = Record<string, string | number | null>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL,
  location TEXT NOT NULL,
  branch TEXT,
  remote TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  number INTEGER,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  url TEXT,
  labels TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  triage TEXT,
  UNIQUE (project_id, source, number)
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  options TEXT NOT NULL,
  commit_id TEXT,
  branch TEXT,
  dirty INTEGER NOT NULL DEFAULT 0,
  overview TEXT,
  coverage TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  message TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT,
  cost_usd REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  first_run_id INTEGER NOT NULL,
  last_run_id INTEGER NOT NULL,
  issue_id INTEGER REFERENCES issues(id) ON DELETE SET NULL,
  content TEXT NOT NULL,
  verdict TEXT NOT NULL,
  verdict_reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS findings_project ON findings(project_id);
CREATE INDEX IF NOT EXISTS tasks_run ON tasks(run_id);
`;

const now = () => new Date().toISOString();
const json = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v));
const parse = <T>(v: unknown): T | null => (typeof v === 'string' ? (JSON.parse(v) as T) : null);

export type Store = ReturnType<typeof openStore>;

export function openStore(file: string) {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); // It holds other people's code.
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);

  const all = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as Row[];
  const get = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as Row | undefined;
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  const insert = (sql: string, ...args: (string | number | null)[]) => Number(run(sql, ...args).lastInsertRowid);

  const toProject = (r: Row): Project => ({
    id: Number(r.id), name: String(r.name), sourceType: r.source_type as Project['sourceType'],
    location: String(r.location), branch: r.branch as string | null, remote: parse(r.remote), createdAt: String(r.created_at),
  });
  const toIssue = (r: Row): Issue => ({
    id: Number(r.id), projectId: Number(r.project_id), source: r.source as Issue['source'],
    number: r.number as number | null, title: String(r.title), body: String(r.body), url: r.url as string | null,
    labels: parse<string[]>(r.labels) ?? [], updatedAt: String(r.updated_at), triage: parse<IssueTriage>(r.triage),
  });
  const toRun = (r: Row): Run => ({
    id: Number(r.id), projectId: Number(r.project_id), status: r.status as Run['status'],
    options: parse<RunOptions>(r.options)!, commit: r.commit_id as string | null, branch: r.branch as string | null,
    dirty: Boolean(r.dirty), overview: parse(r.overview), coverage: parse(r.coverage), costUsd: Number(r.cost_usd),
    message: r.message as string | null, startedAt: String(r.started_at), finishedAt: r.finished_at as string | null,
  });
  const toTask = (r: Row): RunTask => ({
    id: Number(r.id), runId: Number(r.run_id), kind: r.kind as RunTask['kind'], label: String(r.label),
    status: r.status as TaskStatus, detail: r.detail as string | null, costUsd: Number(r.cost_usd),
  });
  const toFinding = (r: Row): Finding => ({
    ...parse<FindingContent>(r.content)!,
    id: Number(r.id), projectId: Number(r.project_id), firstRunId: Number(r.first_run_id), lastRunId: Number(r.last_run_id),
    issueId: r.issue_id as number | null, verdict: r.verdict as Verdict, verdictReason: String(r.verdict_reason),
    status: r.status as FindingStatus, createdAt: String(r.created_at), updatedAt: String(r.updated_at),
  });

  return {
    close: () => db.close(),

    /** Ends what a closed app left open. Only for the one copy that is serving: anything still marked as running is then nobody's. */
    endUnfinished() {
      db.prepare(`UPDATE runs SET status = 'failed', message = 'The app was closed during this review.', finished_at = ?
                  WHERE status = 'running'`).run(now());
      db.exec(`UPDATE tasks SET status = 'skipped', detail = 'The app was closed.' WHERE status IN ('running', 'waiting')`);
    },

    projects: {
      list: () => all('SELECT * FROM projects ORDER BY id DESC').map(toProject),
      get: (id: number) => { const r = get('SELECT * FROM projects WHERE id = ?', id); return r && toProject(r); },
      create(p: Omit<Project, 'id' | 'createdAt'>): Project {
        const id = insert(
          'INSERT INTO projects (name, source_type, location, branch, remote, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          p.name, p.sourceType, p.location, p.branch, json(p.remote), now());
        return this.get(id)!;
      },
      setRemote: (id: number, remote: Project['remote']) => run('UPDATE projects SET remote = ? WHERE id = ?', json(remote), id),
      delete: (id: number) => run('DELETE FROM projects WHERE id = ?', id),
    },

    issues: {
      list: (projectId: number) =>
        all('SELECT * FROM issues WHERE project_id = ? ORDER BY updated_at DESC, id DESC', projectId).map(toIssue),
      get: (id: number) => { const r = get('SELECT * FROM issues WHERE id = ?', id); return r && toIssue(r); },
      addManual(projectId: number, title: string, body: string): Issue {
        const id = insert(
          `INSERT INTO issues (project_id, source, title, body, labels, updated_at) VALUES (?, 'manual', ?, ?, '[]', ?)`,
          projectId, title, body, now());
        return this.get(id)!;
      },
      /** Updates the imported list. When it is complete, tickets missing from it were closed, so they go. Answers are kept. */
      updateTracker(projectId: number, issues: Pick<Issue, 'number' | 'title' | 'body' | 'url' | 'labels' | 'updatedAt'>[], complete: boolean) {
        db.exec('BEGIN');
        try {
          for (const i of issues) {
            run(`INSERT INTO issues (project_id, source, number, title, body, url, labels, updated_at)
                 VALUES (?, 'tracker', ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (project_id, source, number) DO UPDATE SET
                   title = excluded.title, body = excluded.body, url = excluded.url,
                   labels = excluded.labels, updated_at = excluded.updated_at`,
              projectId, i.number, i.title, i.body, i.url, json(i.labels), i.updatedAt);
          }
          const open = JSON.stringify(issues.map((i) => i.number));
          if (complete) run(`DELETE FROM issues WHERE project_id = ? AND source = 'tracker'
               AND number NOT IN (SELECT value FROM json_each(?))`, projectId, open);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      setTriage: (id: number, triage: IssueTriage) => run('UPDATE issues SET triage = ? WHERE id = ?', json(triage), id),
      delete: (id: number) => run('DELETE FROM issues WHERE id = ?', id),
    },

    runs: {
      list: (projectId: number) => all('SELECT * FROM runs WHERE project_id = ? ORDER BY id DESC', projectId).map(toRun),
      get: (id: number) => { const r = get('SELECT * FROM runs WHERE id = ?', id); return r && toRun(r); },
      create(projectId: number, options: RunOptions): Run {
        const id = insert(`INSERT INTO runs (project_id, status, options, started_at) VALUES (?, 'running', ?, ?)`,
          projectId, json(options), now());
        return this.get(id)!;
      },
      update(id: number, patch: Partial<Pick<Run, 'status' | 'commit' | 'branch' | 'dirty' | 'overview' | 'coverage' | 'costUsd' | 'message'>>) {
        const r = { ...this.get(id)!, ...patch };
        run(`UPDATE runs SET status = ?, commit_id = ?, branch = ?, dirty = ?, overview = ?, coverage = ?, cost_usd = ?,
             message = ?, finished_at = ? WHERE id = ?`,
          r.status, r.commit, r.branch, r.dirty ? 1 : 0, json(r.overview), json(r.coverage), r.costUsd, r.message,
          r.status === 'running' ? null : (r.finishedAt ?? now()), id);
      },
    },

    tasks: {
      list: (runId: number) => all('SELECT * FROM tasks WHERE run_id = ? ORDER BY id', runId).map(toTask),
      create: (runId: number, kind: RunTask['kind'], label: string) =>
        insert(`INSERT INTO tasks (run_id, kind, label, status) VALUES (?, ?, ?, 'waiting')`, runId, kind, label),
      update: (id: number, status: TaskStatus, detail: string | null = null) =>
        run('UPDATE tasks SET status = ?, detail = ? WHERE id = ?', status, detail, id),
      addCost: (id: number, usd: number) => run('UPDATE tasks SET cost_usd = cost_usd + ? WHERE id = ?', usd, id),
      skipUnfinished: (runId: number, why: string) =>
        run(`UPDATE tasks SET status = 'skipped', detail = ? WHERE run_id = ? AND status IN ('waiting', 'running')`, why, runId),
    },

    findings: {
      list: (projectId: number) => all('SELECT * FROM findings WHERE project_id = ? ORDER BY id', projectId).map(toFinding),
      get: (id: number) => { const r = get('SELECT * FROM findings WHERE id = ?', id); return r && toFinding(r); },
      create(projectId: number, runId: number, issueId: number | null, content: FindingContent, verdict: Verdict, reason: string): number {
        return insert(
          `INSERT INTO findings (project_id, first_run_id, last_run_id, issue_id, content, verdict, verdict_reason, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          projectId, runId, runId, issueId, json(content), verdict, reason, now(), now());
      },
      /** The same problem was found again: refresh what we know, keep the person's decision about it. */
      refresh(id: number, runId: number, content: FindingContent, verdict: Verdict, reason: string) {
        run(`UPDATE findings SET last_run_id = ?, content = ?, verdict = ?, verdict_reason = ?, updated_at = ?,
             status = CASE WHEN status = 'done' THEN 'open' ELSE status END WHERE id = ?`,
          runId, json(content), verdict, reason, now(), id);
      },
      setStatus: (id: number, status: FindingStatus) =>
        run('UPDATE findings SET status = ?, updated_at = ? WHERE id = ?', status, now(), id),
    },
  };
}
