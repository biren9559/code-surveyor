import type { CategoryId } from './categories.ts';

export type Provider = 'github' | 'gitlab';
export type Priority = 'critical' | 'high' | 'medium' | 'low';
export type Verdict = 'confirmed' | 'uncertain' | 'rejected' | 'unchecked';
export type FindingStatus = 'open' | 'approved' | 'dismissed' | 'done';
export type RunStatus = 'running' | 'done' | 'stopped' | 'failed' | 'cancelled';
export type TaskStatus = 'waiting' | 'running' | 'done' | 'failed' | 'skipped';
export type ModelAlias = 'opus' | 'sonnet' | 'haiku';

export interface RemoteRepo {
  provider: Provider | null;
  host: string;
  /** owner/name, or group/subgroup/name on GitLab. */
  path: string;
  cloneUrl: string;
  webUrl: string;
}

export interface Project {
  id: number;
  name: string;
  sourceType: 'git' | 'local';
  /** An https clone URL, or an absolute folder path. */
  location: string;
  branch: string | null;
  /** Where issues come from. A local folder gets this from its git remote. */
  remote: RemoteRepo | null;
  createdAt: string;
}

export interface Issue {
  id: number;
  projectId: number;
  source: 'tracker' | 'manual';
  /** Issue number on the tracker; null for ones typed in by hand. */
  number: number | null;
  title: string;
  body: string;
  url: string | null;
  labels: string[];
  updatedAt: string;
  triage: IssueTriage | null;
}

export interface IssueTriage {
  status: 'actionable' | 'needs_info' | 'already_fixed' | 'not_actionable';
  explanation: string;
  questions: string[];
}

export interface RunOptions {
  scope: 'review' | 'issues';
  categories: CategoryId[];
  issueIds: number[];
  /** 'standard': one reviewer per area. 'deep': one per area and category. */
  depth: 'standard' | 'deep';
  model: ModelAlias;
  budgetUsd: number;
}

export interface SkippedFile {
  path: string;
  reason: string;
}

/** One folder on the code map, without the subfolders that have a tile of their own. */
export interface MapTile {
  /** Ends with a slash; empty for the top of the repository. */
  path: string;
  files: number;
  lines: number;
  /** Files a reviewer opened. */
  read: number;
}

export interface Coverage {
  files: number;
  lines: number;
  filesRead: number;
  map: MapTile[];
  unread: string[];
  skipped: SkippedFile[];
}

export interface Overview {
  summary: string;
  stack: string[];
  architecture: string;
  conventions: string[];
  buildCommand: string;
  testCommand: string;
}

export interface Run {
  id: number;
  projectId: number;
  status: RunStatus;
  options: RunOptions;
  commit: string | null;
  branch: string | null;
  /** True when a local folder had uncommitted changes during the review. */
  dirty: boolean;
  overview: Overview | null;
  coverage: Coverage | null;
  costUsd: number;
  message: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface RunTask {
  id: number;
  runId: number;
  kind: 'prepare' | 'overview' | 'review' | 'verify' | 'issue';
  label: string;
  status: TaskStatus;
  /** What the agent is doing now, or why the task ended the way it did. */
  detail: string | null;
  costUsd: number;
}

export interface Evidence {
  file: string;
  startLine: number;
  endLine: number;
  /** The real lines from the file, with anything that looks like a secret masked. */
  code: string;
}

/** What a reviewer agent proposes, before checking. */
export interface Draft {
  category: string;
  subcategory: string;
  title: string;
  priority: Priority;
  effort: 'small' | 'medium' | 'large';
  problem: string;
  impact: string;
  evidence: { file: string; startLine: number; endLine: number; quote: string }[];
  solution: string;
  steps: string[];
  filesToChange: { path: string; change: string }[];
  acceptanceCriteria: string[];
  tests: string[];
  risks: string[];
}

export interface FindingContent extends Omit<Draft, 'evidence'> {
  evidence: Evidence[];
  /** Set when the second reviewer agreed with the problem but corrected the fix. */
  correction: string | null;
}

export interface Finding extends FindingContent {
  id: number;
  projectId: number;
  firstRunId: number;
  lastRunId: number;
  issueId: number | null;
  verdict: Verdict;
  verdictReason: string;
  status: FindingStatus;
  createdAt: string;
  updatedAt: string;
}
