import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { findSecretNames } from '../repo/inventory.ts';
import '../safe-path.ts';
import type { ModelAlias } from '../types.ts';

export interface AgentRequest {
  /** The agent can read this folder and nothing else. */
  folder: string;
  system: string;
  prompt: string;
  schema: object;
  model: ModelAlias;
  effort: 'low' | 'medium' | 'high';
  maxBudgetUsd: number;
  signal: AbortSignal;
  onActivity?: (text: string) => void;
}

export interface AgentResult {
  output: unknown;
  costUsd: number;
  /** Files the agent actually opened, relative to the folder. Seen from its tool calls, not its claims. */
  filesRead: string[];
}

export type FailureKind = 'budget' | 'limit' | 'auth' | 'missing' | 'timeout' | 'cancelled' | 'failed';

export class AgentError extends Error {
  readonly kind: FailureKind;
  readonly costUsd: number;
  readonly filesRead: string[];
  constructor(kind: FailureKind, message: string, costUsd = 0, filesRead: string[] = []) {
    super(message);
    this.name = 'AgentError';
    this.kind = kind;
    this.costUsd = costUsd;
    this.filesRead = filesRead;
  }
}

export interface Engine {
  run(request: AgentRequest): Promise<AgentResult>;
}

const TIMEOUT_MS = 30 * 60_000;

/** Always blocked. Other secret files in the folder are added by name. Example files such as .env.example stay readable. */
const SECRET_FILES = [
  '.env', '.env.local', '.env.*.local', '.env.development', '.env.production', '.env.staging', '.env.test',
  '.npmrc', '.pypirc', '.netrc', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '*.pem', '*.key', '*.p12', '*.pfx',
  '.git-credentials', '.htpasswd', '*.ppk', '*.tfstate', '*.tfvars',
];

/** Unusual characters could mean something in a rule, so they become "any one character". */
const asPattern = (name: string) => name.replace(/[^\w.-]/g, '?');

/**
 * The repository under review is untrusted. These flags leave the agent with
 * three read-only tools, confined to the folder, and ignore every setting, hook,
 * plugin, MCP server, and CLAUDE.md the repository ships.
 */
export function buildArgs(request: Omit<AgentRequest, 'folder' | 'prompt' | 'signal' | 'onActivity'>, secretNames: string[] = []): string[] {
  // A remote's address in .git/config can have a token in it.
  const deny = [...SECRET_FILES, ...secretNames.map(asPattern), '.git/**'].map((name) => `Read(**/${name})`);
  return [
    '--print',
    '--restricted',
    '--safe-mode',
    '--strict-mcp-config',
    '--tools', 'Read,Grep,Glob',
    '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none',
    '--settings', JSON.stringify({ permissions: { deny } }),
    '--no-session-persistence',
    '--output-format', 'stream-json',
    '--verbose',
    '--model', request.model,
    '--effort', request.effort,
    '--max-budget-usd', request.maxBudgetUsd.toFixed(2),
    '--system-prompt', request.system,
    '--json-schema', JSON.stringify(request.schema),
  ];
}

interface StreamEvent {
  type?: string;
  subtype?: string;
  message?: { content?: { type?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; is_error?: boolean }[] };
  rate_limit_info?: { status?: string; resetsAt?: number };
  result?: string;
  structured_output?: unknown;
  is_error?: boolean;
  api_error_status?: number | null;
  total_cost_usd?: number;
  errors?: string[];
}

/** Follows the agent's event stream. Separate from the process so it can be tested on its own. */
export function createStreamReader(folder: string, onActivity: (text: string) => void = () => {}) {
  const pending = new Map<string, string>();
  const filesRead = new Set<string>();
  let limit: { resetsAt?: number } | null = null;
  let result: StreamEvent | null = null;

  const relative = (file: unknown) => path.relative(folder, path.resolve(folder, String(file))).split(path.sep).join('/');

  return {
    line(text: string) {
      let event: StreamEvent;
      try {
        event = JSON.parse(text) as StreamEvent;
      } catch {
        return;
      }
      if (event.type === 'result') result = event;
      if (event.type === 'rate_limit_event' && event.rate_limit_info?.status === 'rejected') limit = event.rate_limit_info;
      const content = event.message?.content;
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (block.type === 'tool_use' && block.id) {
          if (block.name === 'Read') {
            const file = relative(block.input?.file_path);
            pending.set(block.id, file);
            onActivity(`Reading ${file}`);
          } else if (block.name === 'Grep') onActivity(`Searching for ${String(block.input?.pattern).slice(0, 80)}`);
          else if (block.name === 'Glob') onActivity(`Looking for ${String(block.input?.pattern).slice(0, 80)}`);
          else if (block.name === 'StructuredOutput') onActivity('Writing up the results');
        } else if (block.type === 'tool_result' && block.tool_use_id) {
          const file = pending.get(block.tool_use_id);
          if (file && !block.is_error) filesRead.add(file);
        }
      }
    },

    finish(exit: { code: number | null; stderr: string }): AgentResult {
      const read = [...filesRead];
      const cost = result?.total_cost_usd ?? 0;
      const text = [result?.result, ...(result?.errors ?? []), result ? '' : exit.stderr].filter(Boolean).join(' ').trim();

      if (result?.subtype === 'success' && !result.is_error) {
        let output = result.structured_output;
        if (output === undefined) {
          try {
            output = JSON.parse(result.result ?? '');
          } catch {
            throw new AgentError('failed', 'The agent did not return its results in the expected form.', cost, read);
          }
        }
        return { output, costUsd: cost, filesRead: read };
      }
      if (result?.subtype === 'error_max_budget_usd') {
        throw new AgentError('budget', 'Stopped at its share of the spending limit.', cost, read);
      }
      if (limit || result?.api_error_status === 429 || /usage limit|limit reached|hit your .*limit|out of credits|credit balance/i.test(text)) {
        const until = limit?.resetsAt ? ` It resets at ${new Date(limit.resetsAt * 1000).toLocaleString()}.` : '';
        throw new AgentError('limit', `Your Claude account has reached its usage limit.${until}`, cost, read);
      }
      if (result?.api_error_status === 401 || /not logged in|\/login|invalid api key|authentication/i.test(text)) {
        throw new AgentError('auth', 'Claude Code is not signed in. Run "claude" in a terminal, sign in, then start again.', cost, read);
      }
      throw new AgentError('failed', text.slice(0, 400) || `Claude Code stopped without a result (exit code ${exit.code}).`, cost, read);
    },
  };
}

/** Tokens for GitHub and GitLab are this app's business, not the agent's. */
function agentEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of ['GITHUB_TOKEN', 'GITLAB_TOKEN', 'GH_TOKEN']) delete env[name];
  return env;
}

export function createClaudeEngine(command: string[]): Engine {
  const [program, ...leading] = command as [string, ...string[]];
  return {
    async run(request) {
      const secretNames = await findSecretNames(request.folder);
      return new Promise((resolve, reject) => {
        if (request.signal.aborted) return reject(new AgentError('cancelled', 'Cancelled.'));
        const reader = createStreamReader(request.folder, request.onActivity);
        const child = spawn(program, [...leading, ...buildArgs(request, secretNames)], {
          cwd: request.folder,
          env: agentEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let stopped: AgentError | null = null;
        let stderr = '';
        let rest = '';
        const stop = (reason: AgentError) => {
          stopped ??= reason;
          child.kill('SIGKILL');
        };
        const cancel = () => stop(new AgentError('cancelled', 'Cancelled.'));
        const timer = setTimeout(() => stop(new AgentError('timeout', 'Took longer than 30 minutes.')), TIMEOUT_MS);
        request.signal.addEventListener('abort', cancel, { once: true });

        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
          const lines = (rest + chunk).split('\n');
          rest = lines.pop()!;
          lines.forEach(reader.line);
        });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
        child.stdin.on('error', () => {}); // The process may exit before reading everything.
        child.stdin.end(request.prompt);

        const cleanUp = () => {
          clearTimeout(timer);
          request.signal.removeEventListener('abort', cancel);
        };
        child.on('error', (error: NodeJS.ErrnoException) => {
          cleanUp();
          reject(error.code === 'ENOENT'
            ? new AgentError('missing', 'Claude Code was not found. Install it, or set CLAUDE_PATH in the .env file.')
            : new AgentError('failed', `Could not start Claude Code: ${error.message}`));
        });
        child.on('close', (code) => {
          cleanUp();
          if (stopped) return reject(stopped);
          if (rest) reader.line(rest);
          try {
            resolve(reader.finish({ code, stderr }));
          } catch (error) {
            reject(error);
          }
        });
      });
    },
  };
}

export interface EngineStatus {
  ready: boolean;
  version: string | null;
  /** 'plan' uses the person's Claude subscription; 'api' is billed per use. */
  billing: 'plan' | 'api' | null;
  problem: string | null;
}

export async function checkClaude(command: string[]): Promise<EngineStatus> {
  const exec = promisify(execFile);
  const [program, ...leading] = command as [string, ...string[]];
  const ask = (args: string[]) => exec(program, [...leading, ...args], { windowsHide: true, timeout: 20_000, env: agentEnv() });
  let version: string;
  try {
    version = (await ask(['--version'])).stdout.trim().split(' ')[0] ?? '';
  } catch {
    return { ready: false, version: null, billing: null, problem: 'Claude Code was not found. Install it, or set CLAUDE_PATH in the .env file.' };
  }
  const signedOut = { ready: false, version, billing: null, problem: 'Claude Code is not signed in. Run "claude" in a terminal and sign in.' };
  try {
    const auth = JSON.parse((await ask(['auth', 'status'])).stdout) as { loggedIn?: boolean; authMethod?: string };
    if (!auth.loggedIn) return signedOut;
    return { ready: true, version, billing: auth.authMethod === 'claude.ai' ? 'plan' : 'api', problem: null };
  } catch {
    return signedOut;
  }
}
