import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config.ts';
import { UserError } from '../config.ts';
import type { Provider, RemoteRepo } from '../types.ts';

type Hosts = Pick<Config, 'githubHost' | 'gitlabHost'>;

function providerFor(host: string, hosts: Hosts): Provider | null {
  if (host === hosts.githubHost) return 'github';
  if (host === hosts.gitlabHost) return 'gitlab';
  if (host === 'github.com') return 'github';
  if (host === 'gitlab.com' || host.startsWith('gitlab.')) return 'gitlab';
  return null;
}

/**
 * Reads a repository link the way people paste them: https clone URLs, browser
 * links to a branch or file, and git@host:owner/name. Always returns https.
 */
export function parseRemote(input: string, hosts: Hosts): { remote: RemoteRepo; branch: string | null } {
  const text = input.trim();
  const ssh = /^(?:ssh:\/\/)?git@([^:/\s]+)[:/](?:\d+\/)?([^\s]+)$/.exec(text);
  let url: URL;
  try {
    url = new URL(ssh ? `https://${ssh[1]}/${ssh[2]}` : /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    throw new UserError(`"${text}" is not a repository link.`);
  }
  if (url.protocol !== 'https:') {
    throw new UserError('Use an https:// repository link. Other kinds are not supported.');
  }
  if (url.username || url.password) {
    throw new UserError('Remove the username or token from the link, and put tokens in the .env file instead.');
  }

  const host = url.host.toLowerCase();
  const provider = providerFor(host, hosts);
  let parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  let branch: string | null = null;

  // GitLab separates the project path from everything else with "/-/".
  const dash = parts.indexOf('-');
  const view = dash >= 0 ? parts.slice(dash + 1) : provider === 'github' ? parts.slice(2) : [];
  if (dash >= 0) parts = parts.slice(0, dash);
  else if (provider === 'github') parts = parts.slice(0, 2);
  // A branch name may contain slashes, which a link to a folder leaves ambiguous.
  // Take the whole rest for a "tree" link; the form shows it so it can be corrected.
  if (view[0] === 'tree' && view.length > 1) branch = view.slice(1).join('/');

  const last = parts.at(-1);
  if (last) parts[parts.length - 1] = last.replace(/\.git$/, '');
  if (parts.length < 2 || parts.some((p) => !/^[\w.~-]+$/.test(p) || p === '..' || p === '.')) {
    throw new UserError('The link should point at a repository, like https://github.com/owner/name.');
  }

  const repoPath = parts.join('/');
  const webUrl = `https://${host}/${repoPath}`;
  return { remote: { provider, host, path: repoPath, cloneUrl: `${webUrl}.git`, webUrl }, branch };
}

export function checkBranchName(name: string): string {
  // Follows git's own rules closely enough, and keeps "-x" from reading as an option.
  if (!/^[\w][\w./+@#-]*$/.test(name) || name.includes('..') || name.includes('@{') || name.endsWith('/')) {
    throw new UserError(`"${name}" is not a valid branch name.`);
  }
  return name;
}

export async function checkLocalFolder(input: string): Promise<string> {
  const text = input.trim().replace(/^"(.*)"$/, '$1');
  if (!path.isAbsolute(text)) throw new UserError('Give the full folder path, like C:\\Work\\my-app.');
  const folder = path.resolve(text);
  const info = await stat(folder).catch(() => null);
  if (!info) throw new UserError(`There is no folder at ${folder}.`);
  if (!info.isDirectory()) throw new UserError(`${folder} is a file, not a folder.`);
  if (path.dirname(folder) === folder) throw new UserError('Choose a project folder, not a whole drive.');
  return folder;
}

/** Decides whether the text in the "link or folder" box is a folder or a link. */
export function looksLikeFolder(input: string): boolean {
  const text = input.trim().replace(/^"/, '');
  return /^[a-z]:[\\/]/i.test(text) || text.startsWith('\\\\') || text.startsWith('/') || text.startsWith('~');
}
