import type { Config } from './config.ts';
import { UserError } from './config.ts';
import type { Issue, RemoteRepo } from './types.ts';

export type TrackerIssue = Pick<Issue, 'number' | 'title' | 'body' | 'url' | 'labels' | 'updatedAt'>;

export interface Comment {
  author: string;
  body: string;
}

const PAGE = 100;
const MAX_PAGES = 5;

function apiBase(remote: RemoteRepo): string {
  if (remote.provider === 'gitlab') {
    return `https://${remote.host}/api/v4/projects/${encodeURIComponent(remote.path)}`;
  }
  const root = remote.host === 'github.com' ? 'https://api.github.com' : `https://${remote.host}/api/v3`;
  return `${root}/repos/${remote.path}`;
}

function headers(remote: RemoteRepo, config: Config): Record<string, string> {
  const token = config.tokens.get(remote.host);
  const base = { 'User-Agent': 'code-surveyor' };
  if (remote.provider === 'gitlab') return token ? { ...base, 'PRIVATE-TOKEN': token } : base;
  return {
    ...base,
    Accept: 'application/vnd.github+json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

async function getJson(url: string, remote: RemoteRepo, config: Config, signal?: AbortSignal): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: headers(remote, config),
      // A redirect could carry the token to another host.
      redirect: config.tokens.has(remote.host) ? 'error' : 'follow',
      signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new UserError(`Could not reach ${remote.host} to read its issues.`, 502);
  }
  if (response.ok) return response.json();
  if (response.headers.get('x-ratelimit-remaining') === '0' || response.status === 429) {
    throw new UserError(
      config.tokens.has(remote.host)
        ? `${remote.host} is limiting requests. Try again later.`
        : `${remote.host} limits requests made without a token. Add one to the .env file and restart, or try again in an hour.`,
      429,
    );
  }
  if (response.status === 410) throw new UserError(`Issues are switched off for ${remote.path}.`);
  if ([401, 403, 404].includes(response.status)) {
    throw new UserError(
      `${remote.host} did not give access to the issues of ${remote.path}. If it is private, the .env file needs a token that can read issues.`,
    );
  }
  throw new UserError(`${remote.host} answered with an error (${response.status}).`, 502);
}

interface RawIssue {
  number?: number; iid?: number; title: string; body?: string | null; description?: string | null;
  html_url?: string; web_url?: string; labels?: (string | { name?: string })[]; updated_at: string; pull_request?: unknown;
}

/** Reads open tickets, newest first. `complete` is false when there were more than the limit. */
export async function fetchIssues(remote: RemoteRepo, config: Config): Promise<{ issues: TrackerIssue[]; complete: boolean }> {
  if (!remote.provider) {
    throw new UserError(`Issues can be imported from GitHub and GitLab, not from ${remote.host}. You can add them by hand.`);
  }
  const query = remote.provider === 'gitlab' ? 'state=opened&order_by=updated_at' : 'state=open&sort=updated';
  const issues: TrackerIssue[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = (await getJson(`${apiBase(remote)}/issues?${query}&per_page=${PAGE}&page=${page}`, remote, config)) as RawIssue[];
    for (const raw of batch) {
      if (raw.pull_request) continue; // GitHub lists pull requests as issues.
      issues.push({
        number: raw.number ?? raw.iid ?? null,
        title: raw.title,
        body: raw.body ?? raw.description ?? '',
        url: raw.html_url ?? raw.web_url ?? null,
        labels: (raw.labels ?? []).map((l) => (typeof l === 'string' ? l : (l.name ?? ''))).filter(Boolean),
        updatedAt: raw.updated_at,
      });
    }
    if (batch.length < PAGE) return { issues, complete: true };
  }
  return { issues, complete: false };
}

/** The discussion often holds the real diagnosis, so it is read too. Missing comments never block a fix. */
export async function fetchComments(remote: RemoteRepo, number: number, config: Config, signal?: AbortSignal): Promise<Comment[]> {
  const url = remote.provider === 'gitlab'
    ? `${apiBase(remote)}/issues/${number}/notes?sort=asc&per_page=30`
    : `${apiBase(remote)}/issues/${number}/comments?per_page=30`;
  try {
    const raw = (await getJson(url, remote, config, signal)) as {
      body?: string; system?: boolean; user?: { login?: string }; author?: { username?: string };
    }[];
    return raw
      .filter((c) => !c.system && c.body)
      .map((c) => ({ author: c.user?.login ?? c.author?.username ?? 'someone', body: c.body!.slice(0, 4000) }));
  } catch (error) {
    if (signal?.aborted) throw error;
    return [];
  }
}
