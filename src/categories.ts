/** The review categories. Everything else (prompts, schemas, UI filters) is built from this list. */

export interface Category {
  id: string;
  label: string;
  /** Told to the reviewer: what belongs here. */
  brief: string;
  subcategories: { id: string; label: string }[];
  /** 'area' runs on every part of the code; 'repo' runs once over the whole repository. */
  scope: 'area' | 'repo';
}

export const CATEGORIES = [
  {
    id: 'defect',
    label: 'Defects',
    scope: 'area',
    brief:
      'Code that produces a wrong result, crashes, or loses data for some reachable input or state. Name that input or state.',
    subcategories: [
      { id: 'logic', label: 'Wrong logic' },
      { id: 'edge-case', label: 'Edge cases' },
      { id: 'error-handling', label: 'Error handling' },
      { id: 'concurrency', label: 'Races and ordering' },
      { id: 'data-integrity', label: 'Data integrity' },
      { id: 'api-misuse', label: 'API misuse' },
    ],
  },
  {
    id: 'security',
    label: 'Security and robustness',
    scope: 'area',
    brief:
      'Weaknesses an attacker or a failing dependency could trigger. Say who controls the input and what they gain, or which failure is not survived.',
    subcategories: [
      { id: 'injection', label: 'Injection' },
      { id: 'access-control', label: 'Login and access control' },
      { id: 'secrets', label: 'Exposed secrets' },
      { id: 'input-validation', label: 'Input validation' },
      { id: 'unsafe-config', label: 'Unsafe configuration' },
      { id: 'resilience', label: 'Timeouts, retries, recovery' },
    ],
  },
  {
    id: 'performance',
    label: 'Performance and resources',
    scope: 'area',
    brief:
      'Work, memory, or connections that grow badly or are never released. Say what grows and with what.',
    subcategories: [
      { id: 'algorithm', label: 'Slow algorithms' },
      { id: 'io', label: 'Queries and I/O' },
      { id: 'memory', label: 'Memory and leaks' },
      { id: 'caching', label: 'Caching' },
      { id: 'payload', label: 'Payload and bundle size' },
    ],
  },
  {
    id: 'refactor',
    label: 'Refactoring and compatibility',
    scope: 'area',
    brief:
      'Structure that makes the next change risky, and use of deprecated, removed, or platform-specific behavior. Skip pure style preferences.',
    subcategories: [
      { id: 'duplication', label: 'Duplication' },
      { id: 'complexity', label: 'Complexity' },
      { id: 'coupling', label: 'Coupling' },
      { id: 'dead-code', label: 'Dead code' },
      { id: 'deprecated', label: 'Deprecated APIs' },
      { id: 'platform', label: 'Platform and versions' },
    ],
  },
  {
    id: 'build',
    label: 'Build and toolchain',
    scope: 'repo',
    brief:
      'Build scripts, dependencies, CI, tests, linting, packaging, and setup steps that are broken, missing, unsafe, or out of step with the code.',
    subcategories: [
      { id: 'build-config', label: 'Build configuration' },
      { id: 'dependencies', label: 'Dependencies' },
      { id: 'ci', label: 'CI and release' },
      { id: 'tests', label: 'Test setup' },
      { id: 'dev-setup', label: 'Developer setup' },
    ],
  },
  {
    id: 'feature',
    label: 'Feature ideas',
    scope: 'repo',
    brief:
      'Extensions the existing design already leans toward. Each must build on code that exists, name where it plugs in, and say who benefits.',
    subcategories: [
      { id: 'extend', label: 'Extend what exists' },
      { id: 'usability', label: 'Ease of use' },
      { id: 'integration', label: 'Integrations' },
      { id: 'automation', label: 'Automation' },
      { id: 'observability', label: 'Insight and monitoring' },
    ],
  },
] as const satisfies readonly Category[];

/** Fixes suggested for tickets from the issue list. Not a review category, but shown beside them. */
export const ISSUE_CATEGORY = 'issue';

export type CategoryId = (typeof CATEGORIES)[number]['id'];

const byId = new Map<string, Category>(CATEGORIES.map((c) => [c.id, c]));

export function getCategory(id: string): Category | undefined {
  return byId.get(id);
}

export function isCategoryId(id: unknown): id is CategoryId {
  return typeof id === 'string' && byId.has(id);
}
