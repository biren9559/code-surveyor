import type { Category } from '../categories.ts';
import type { Draft, IssueTriage, Overview, Priority } from '../types.ts';

const text = { type: 'string' };
const list = { type: 'array', items: text };
const object = (properties: Record<string, object>) => ({
  type: 'object', additionalProperties: false, properties, required: Object.keys(properties),
});
const PRIORITIES: Priority[] = ['critical', 'high', 'medium', 'low'];
const EFFORTS = ['small', 'medium', 'large'] as const;
const VERDICTS = ['confirmed', 'rejected', 'uncertain'] as const;
const TRIAGE = ['actionable', 'needs_info', 'already_fixed', 'not_actionable'] as const;

function draftSchema(categories: Pick<Category, 'id' | 'subcategories'>[]) {
  return object({
    category: { enum: categories.map((c) => c.id) },
    subcategory: { enum: [...new Set(categories.flatMap((c) => c.subcategories.map((s) => s.id)))] },
    title: { ...text, description: 'What is wrong or what to add, in one line of plain words' },
    priority: { enum: PRIORITIES },
    effort: { enum: EFFORTS },
    problem: { ...text, description: 'What happens, when, and why' },
    impact: { ...text, description: 'What it costs, and whom' },
    evidence: {
      type: 'array',
      items: object({ file: text, startLine: { type: 'integer' }, endLine: { type: 'integer' }, quote: text }),
    },
    solution: { ...text, description: 'The fix in a few sentences' },
    steps: list,
    filesToChange: { type: 'array', items: object({ path: text, change: text }) },
    acceptanceCriteria: list,
    tests: list,
    risks: list,
  });
}

export const reviewSchema = (categories: Category[]) => object({ findings: { type: 'array', items: draftSchema(categories) } });

/** Suggestions for tickets use one fixed category; the kind of ticket is the subcategory. */
export const ISSUE_KINDS: Pick<Category, 'id' | 'subcategories'> = {
  id: 'issue',
  subcategories: [{ id: 'bug', label: 'Bugs' }, { id: 'request', label: 'Requests' }, { id: 'task', label: 'Tasks' }],
};

export const issueSchema = object({
  status: { enum: TRIAGE },
  explanation: text,
  questions: list,
  suggestion: { anyOf: [draftSchema([ISSUE_KINDS]), { type: 'null' }] },
});

export const verifySchema = object({
  checks: {
    type: 'array',
    items: object({
      number: { type: 'integer' }, verdict: { enum: VERDICTS }, reason: text, priority: { enum: PRIORITIES }, correction: text,
      sameAs: { type: 'integer', description: 'The id of the known report that describes the same problem, or 0' },
    }),
  },
});

export const overviewSchema = object({
  summary: { ...text, description: 'What it is and who uses it, in two or three sentences' },
  stack: list,
  architecture: { ...text, description: 'The main parts and how they work together, in one short paragraph' },
  conventions: { ...list, description: 'Habits a change should follow, such as error handling or test layout' },
  buildCommand: text,
  testCommand: text,
});

// Claude Code checks its output against the schema. These readers are the second lock:
// they accept only what the rest of the app relies on, and drop anything else.

type Loose = Record<string, unknown>;
const isObject = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const strings = (v: unknown) => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);
const items = (v: unknown) => (Array.isArray(v) ? v.filter(isObject) : []);
const pick = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  (allowed as readonly unknown[]).includes(v) ? (v as T) : fallback;

/** A work order only ever names files of the repository, whatever the agent was talked into. */
const isInside = (file: string) => file !== '' && !/^([/~]|[a-z]:)/i.test(file) && !file.split('/').includes('..');

function readDraft(v: Loose, categories: Pick<Category, 'id' | 'subcategories'>[]): Draft | null {
  const category = categories.find((c) => c.id === v.category);
  const title = str(v.title);
  if (!category || !title || !str(v.problem) || !str(v.solution)) return null;
  const subs = category.subcategories.map((s) => s.id);
  return {
    category: category.id,
    subcategory: pick(v.subcategory, subs, subs[0]!),
    title: title.slice(0, 200),
    priority: pick(v.priority, PRIORITIES, 'medium'),
    effort: pick(v.effort, EFFORTS, 'medium'),
    problem: str(v.problem),
    impact: str(v.impact),
    evidence: items(v.evidence).map((e) => ({
      file: str(e.file), startLine: Number(e.startLine) || 1, endLine: Number(e.endLine) || 1, quote: typeof e.quote === 'string' ? e.quote : '',
    })),
    solution: str(v.solution),
    steps: strings(v.steps),
    filesToChange: items(v.filesToChange).map((f) => ({ path: str(f.path).replaceAll('\\', '/'), change: str(f.change) })).filter((f) => isInside(f.path)),
    acceptanceCriteria: strings(v.acceptanceCriteria),
    tests: strings(v.tests),
    risks: strings(v.risks),
  };
}

export function readFindings(output: unknown, categories: Pick<Category, 'id' | 'subcategories'>[]): Draft[] {
  if (!isObject(output)) return [];
  return items(output.findings).map((v) => readDraft(v, categories)).filter((d) => d !== null);
}

export function readIssueAnswer(output: unknown): { triage: IssueTriage; suggestion: Draft | null } {
  const o = isObject(output) ? output : {};
  const suggestion = isObject(o.suggestion) ? readDraft({ ...o.suggestion, category: 'issue' }, [ISSUE_KINDS]) : null;
  let status = pick(o.status, TRIAGE, 'needs_info');
  if (status === 'actionable' && !suggestion) status = 'needs_info';
  return {
    triage: { status, explanation: str(o.explanation), questions: strings(o.questions) },
    suggestion: status === 'actionable' ? suggestion : null,
  };
}

export interface Check {
  verdict: (typeof VERDICTS)[number];
  reason: string;
  priority: Priority | null;
  correction: string | null;
  /** The known finding this repeats. */
  sameAs: number | null;
}

/** Answers by work order number, starting at 1. */
export function readChecks(output: unknown): Map<number, Check> {
  const checks = new Map<number, Check>();
  if (!isObject(output)) return checks;
  for (const c of items(output.checks)) {
    checks.set(Number(c.number), {
      verdict: pick(c.verdict, VERDICTS, 'uncertain'),
      reason: str(c.reason),
      priority: (PRIORITIES as unknown[]).includes(c.priority) ? (c.priority as Priority) : null,
      correction: str(c.correction) || null,
      sameAs: Number(c.sameAs) || null,
    });
  }
  return checks;
}

export function readOverview(output: unknown): Overview {
  const o = isObject(output) ? output : {};
  return {
    summary: str(o.summary), stack: strings(o.stack), architecture: str(o.architecture), conventions: strings(o.conventions),
    buildCommand: str(o.buildCommand), testCommand: str(o.testCommand),
  };
}
