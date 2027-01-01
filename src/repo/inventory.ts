import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { SkippedFile } from '../types.ts';
import { git } from './git.ts';

export interface SourceFile {
  /** Relative to the repository, with forward slashes. */
  path: string;
  lines: number;
}

export interface Inventory {
  files: SourceFile[];
  skipped: SkippedFile[];
}

const SKIP_FOLDERS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'bower_components', 'vendor', 'third_party', 'dist', 'out', 'target',
  '.next', '.nuxt', '.svelte-kit', '.output', '.turbo', '.gradle', '.idea', '.vs', '__pycache__', '.venv', 'venv',
  '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache', 'coverage', '.terraform', 'Pods', 'DerivedData',
]);

const BINARY = new Set(
  ('png jpg jpeg gif webp avif bmp ico icns tif tiff psd ai eps pdf doc docx xls xlsx ppt pptx zip gz tgz bz2 xz 7z rar ' +
    'jar war class dll exe so dylib a lib o obj pdb wasm bin dat db sqlite sqlite3 mp3 mp4 mov avi webm wav ogg flac ' +
    'ttf otf woff woff2 eot glb gltf fbx blend stl onnx pt pth safetensors gguf npy npz parquet pyc nupkg keystore jks')
    .split(' '),
);

const GENERATED =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|Gemfile\.lock|composer\.lock|go\.sum|packages\.lock\.json)$|\.min\.(js|css)$|\.(map|snap|svg)$/i;

/**
 * Files that usually hold secrets. Agents are also blocked from opening these (see engine/claude.ts).
 */
const SECRET = /(^|\/)(\.env(\..+)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)|[^/]+\.(pem|key|p12|pfx|ppk|tfstate|tfvars))$/i;
const SECRET_OK = /\.(example|sample|template|dist)$/i;

const MAX_BYTES = 400_000;

export function isSecretFile(file: string): boolean {
  return SECRET.test(file) && !SECRET_OK.test(file);
}

function skipByName(file: string): string | null {
  const parts = file.split('/');
  const folder = parts.slice(0, -1).find((p) => SKIP_FOLDERS.has(p));
  if (folder) return `in ${folder}/`;
  if (isSecretFile(file)) return 'may hold secrets';
  if (GENERATED.test(file)) return 'generated';
  if (BINARY.has(path.posix.extname(file).slice(1).toLowerCase())) return 'not text';
  return null;
}

async function walk(root: string, skip: ReadonlySet<string> = SKIP_FOLDERS): Promise<string[]> {
  const found: string[] = [];
  const queue = [''];
  while (queue.length) {
    const folder = queue.pop()!;
    const entries = await readdir(path.join(root, folder), { withFileTypes: true }).catch((error) => {
      if (folder) return []; // No access, so nobody else reads it either.
      throw error;
    });
    for (const entry of entries) {
      const rel = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) queue.push(rel);
      } else if (entry.isFile()) {
        found.push(rel);
      }
    }
  }
  return found;
}

/** Names of files that usually hold secrets, wherever they are in the folder, ignored by git or not. */
export async function findSecretNames(root: string): Promise<string[]> {
  const files = await walk(root, new Set(['.git', 'node_modules']));
  return [...new Set(files.filter(isSecretFile).map((f) => path.posix.basename(f)))];
}

/** Git knows which files are ignored, so ask it first. */
async function listPaths(root: string): Promise<string[]> {
  try {
    const out = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    const paths = [...new Set(out.split('\0').filter(Boolean))];
    if (paths.length) return paths;
  } catch {
    // Not a git repository.
  }
  return walk(root);
}

/** Lists every file in the repository as either reviewable or skipped with a reason. */
export async function takeInventory(root: string): Promise<Inventory> {
  const files: SourceFile[] = [];
  const skipped: SkippedFile[] = [];
  for (const file of (await listPaths(root)).sort()) {
    const byName = skipByName(file);
    if (byName) {
      skipped.push({ path: file, reason: byName });
      continue;
    }
    // lstat, so a link pointing outside the repository is never followed.
    const info = await lstat(path.join(root, file)).catch(() => null);
    if (!info) continue; // Deleted but not yet committed.
    if (!info.isFile()) {
      skipped.push({ path: file, reason: info.isSymbolicLink() ? 'a link' : 'a submodule' });
      continue;
    }
    if (info.size > MAX_BYTES) {
      skipped.push({ path: file, reason: 'too large' });
      continue;
    }
    const content = await readFile(path.join(root, file));
    if (content.subarray(0, 8000).includes(0)) skipped.push({ path: file, reason: 'not text' });
    else if (content.length === 0) skipped.push({ path: file, reason: 'empty' });
    else files.push({ path: file, lines: countLines(content) });
  }
  return { files, skipped };
}

function countLines(content: Buffer): number {
  let lines = content.at(-1) === 10 ? 0 : 1;
  for (const byte of content) if (byte === 10) lines++;
  return lines;
}
