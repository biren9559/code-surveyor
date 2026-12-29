import path from 'node:path';

export interface Config {
  port: number;
  dataDir: string;
  /** Program and leading arguments that start Claude Code. */
  claude: string[];
  /** Tokens by exact host name. A token is never sent anywhere else. */
  tokens: Map<string, string>;
  githubHost: string | null;
  gitlabHost: string | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const githubHost = env.GITHUB_HOST?.trim().toLowerCase() || null;
  const gitlabHost = env.GITLAB_HOST?.trim().toLowerCase() || null;
  const tokens = new Map<string, string>();
  // With a self-hosted server configured, the token belongs to that server.
  if (env.GITHUB_TOKEN) tokens.set(githubHost ?? 'github.com', env.GITHUB_TOKEN.trim());
  if (env.GITLAB_TOKEN) tokens.set(gitlabHost ?? 'gitlab.com', env.GITLAB_TOKEN.trim());

  const port = Number(env.PORT || 4700);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PORT must be a number between 0 and 65535, not "${env.PORT}".`);
  }
  return {
    port,
    dataDir: path.resolve(env.DATA_DIR || 'data'),
    claude: [env.CLAUDE_PATH || 'claude'],
    tokens,
    githubHost,
    gitlabHost,
  };
}

/** An error whose message is written for the person using the app. */
export class UserError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'UserError';
    this.status = status;
  }
}
