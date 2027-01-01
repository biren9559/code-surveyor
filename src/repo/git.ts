import { execFile } from 'node:child_process';
import { rm, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { UserError } from '../config.ts';
import '../safe-path.ts';
import type { RemoteRepo } from '../types.ts';

const exec = promisify(execFile);

/** Settings that keep a hostile repository from running anything or writing outside its folder. */
const SAFE = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
  '-c', 'core.longpaths=true',
  '-c', 'protocol.allow=never',
  '-c', 'protocol.https.allow=always',
];

/**
 * `protocols` is for git's own allow list. Unlike the protocol.* settings above, a repository's
 * settings can't override it. Only a download needs one; reading a folder never goes online,
 * not even when a partial clone has files missing.
 */
function gitEnv(extraConfig: [string, string][] = [], protocols: 'https' | 'none' = 'none'): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_ALLOW_PROTOCOL: protocols,
    ...(protocols === 'none' ? { GIT_NO_LAZY_FETCH: '1' } : {}),
    GIT_CONFIG_COUNT: String(extraConfig.length),
  };
  // Passed by environment, not arguments, so a token never shows in a process list.
  extraConfig.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

export async function git(cwd: string, args: string[], signal?: AbortSignal, settings?: [string, string][]): Promise<string> {
  const { stdout } = await exec('git', [...SAFE, ...args], {
    cwd,
    env: gitEnv(settings),
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
    signal,
  });
  return stdout;
}

/** Downloads a fresh copy of the newest commit into `folder`, replacing what was there. */
export async function cloneRepo(options: {
  remote: RemoteRepo;
  branch: string | null;
  folder: string;
  token: string | undefined;
  signal?: AbortSignal;
}): Promise<void> {
  const { remote, branch, folder, token, signal } = options;
  await rm(folder, { recursive: true, force: true, maxRetries: 5 });
  await mkdir(path.dirname(folder), { recursive: true });

  const user = remote.provider === 'gitlab' ? 'oauth2' : 'x-access-token';
  const auth: [string, string][] = token
    ? [[
        `http.https://${remote.host}/.extraHeader`,
        `Authorization: Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`,
      ]]
    : [];

  try {
    await exec(
      'git',
      [
        ...SAFE, 'clone', '--quiet', '--depth', '1', '--single-branch', '--no-tags',
        ...(branch ? ['--branch', branch] : []),
        '--', remote.cloneUrl, folder,
      ],
      { env: gitEnv(auth, 'https'), windowsHide: true, signal, timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024 },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new UserError(explainCloneError(error, remote, branch, Boolean(token)));
  }
}

function explainCloneError(error: unknown, remote: RemoteRepo, branch: string | null, hasToken: boolean): string {
  const stderr = String((error as { stderr?: string }).stderr ?? (error as Error).message);
  if (/Remote branch .* not found/i.test(stderr)) return `${remote.path} has no branch called "${branch}".`;
  if (/could not resolve host|failed to connect|timed out/i.test(stderr)) return `Could not reach ${remote.host}.`;
  if (/authentication failed|could not read username|not found|403|401|access denied/i.test(stderr)) {
    return hasToken
      ? `${remote.host} did not give access to ${remote.path}. Check the link, and that the token can read it.`
      : `${remote.path} was not found on ${remote.host}, or it is private. For a private repository, add a token to the .env file and restart.`;
  }
  const detail = stderr.trim().split('\n').filter((l) => /fatal|error/i.test(l)).at(-1) ?? 'git gave no reason';
  return `Could not download ${remote.path}: ${detail}`;
}

/**
 * Git runs a repository's filters even to tell whether a file changed. This turns off the ones
 * set up inside the folder; the person's own, such as Git LFS, are set up outside it and stay.
 * Null when they can't be listed, as with a git from before 2020.
 */
async function withoutFilters(folder: string): Promise<[string, string][] | null> {
  const out = await git(folder, ['config', '--show-scope', '--name-only', '-z', '--get-regexp', '^filter\\.'])
    .catch((error: { code?: unknown }) => (error.code === 1 ? '' : null)); // 1 means there are none.
  if (out === null) return null;
  const parts = out.split('\0');
  const names = new Set<string>();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] !== 'system' && parts[i] !== 'global') names.add(parts[i + 1]!.replace(/\.[^.]*$/, ''));
  }
  return [...names].flatMap((name): [string, string][] => [[`${name}.clean`, ''], [`${name}.smudge`, ''], [`${name}.process`, ''], [`${name}.required`, 'false']]);
}

export interface GitState {
  commit: string | null;
  branch: string | null;
  dirty: boolean;
  originUrl: string | null;
}

/** Describes a folder's git state. Every field is empty for a folder that is not a repository. */
export async function readGitState(folder: string): Promise<GitState> {
  const ask = (args: string[]) => git(folder, args).then((s) => s.trim() || null, () => null);
  const noFilters = await withoutFilters(folder);
  const [commit, branch, changes, originUrl] = await Promise.all([
    ask(['rev-parse', 'HEAD']),
    ask(['rev-parse', '--abbrev-ref', 'HEAD']),
    // Submodules have settings of their own, so git must not look for changes inside them.
    noFilters === null ? 'unknown'
      : git(folder, ['status', '--porcelain', '--ignore-submodules=dirty', '--', '.'], undefined, noFilters).then((s) => s.trim() || null, () => null),
    ask(['config', '--get', 'remote.origin.url']),
  ]);
  return { commit, branch: branch === 'HEAD' ? null : branch, dirty: changes !== null, originUrl };
}
