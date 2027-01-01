import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isSecretFile } from '../repo/inventory.ts';
import type { Draft, Evidence } from '../types.ts';

const MAX_SNIPPET_LINES = 40;
const MAX_UNMATCHED_LINES = 12;

export interface Grounding {
  evidence: Evidence[];
  /** True when no quote matched, and the evidence is simply what is at the lines it named. */
  quoteMismatch: boolean;
}

// Lengths are capped where a pattern could otherwise scan the rest of a long line again from every
// position: one crafted line would then keep the app busy for minutes.
const KEY_FORMATS = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_\w{20,}\b/g,
  /\bglpat-[\w-]{16,}/g,
  /\bsk-[\w-]{20,}/g,
  /\b[rs]k_live_\w{16,}\b/g,
  /\bxox[abprs]-[\w-]{10,}/g,
  /\bAIza[\w-]{30,}/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\beyJ[\w-]{10,2000}\.[\w-]{10,8000}\.[\w-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];
const ASSIGNED_SECRET =
  /((?:password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key)\w{0,40}["']?\s{0,20}[:=]\s{0,20})(["'`])[^"'`\n]{6,}\2/gi;

/** The password in an address such as postgres://user:password@host. */
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@"'`]{0,100}:)[^\s/@"'`]{3,200}@/gi;

/** Work orders travel to other tools, so key-shaped values are removed from them. */
export function maskKeys(text: string): string {
  return KEY_FORMATS.reduce((t, format) => t.replace(format, '[hidden]'), text).replace(URL_PASSWORD, '$1[hidden]@');
}

export function maskCode(code: string): string {
  return maskKeys(code).replace(ASSIGNED_SECRET, '$1$2[hidden]$2');
}

const squash = (line: string) => line.replace(/\s+/g, ' ').trim();

/**
 * Finds where a quote really is. Models often give line numbers that are slightly
 * off, and sometimes quote code that does not exist; the text decides, not the number.
 */
export function locateQuote(source: string, quote: string, nearLine: number): { start: number; end: number } | null {
  const lines = source.split(/\r?\n/).map((text, i) => ({ text: squash(text), number: i + 1 })).filter((l) => l.text);
  const wanted: string[] = [];
  for (const raw of quote.split(/\r?\n/)) {
    const line = squash(raw.replace(/^\s*\d+\t/, '')); // Quotes copied with the reader's line numbers.
    if (/^(\/\/|#|\/\*)?\s*(\.\.\.|…)\s*(\*\/)?$/.test(line)) break; // "..." stands for code left out.
    if (line) wanted.push(line);
  }
  if (wanted.join('').length < 4) return null;

  let best: { start: number; end: number } | null = null;
  for (let i = 0; i + wanted.length <= lines.length; i++) {
    if (!wanted.every((w, j) => lines[i + j]!.text.includes(w))) continue;
    const hit = { start: lines[i]!.number, end: lines[i + wanted.length - 1]!.number };
    if (!best || Math.abs(hit.start - nearLine) < Math.abs(best.start - nearLine)) best = hit;
  }
  return best;
}

async function readInside(root: string, file: string): Promise<string | null> {
  const full = path.resolve(root, file);
  const inside = (base: string, target: string) => {
    const rel = path.relative(base, target);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  if (!inside(root, full) || isSecretFile(file)) return null;
  try {
    const info = await lstat(full);
    if (!info.isFile() || info.size > 5_000_000) return null;
    if (!inside(await realpath(root), await realpath(full))) return null;
    return await readFile(full, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Replaces each citation with the real lines from disk, so nothing invented is ever shown.
 * When no quote matches, it falls back to the lines that were named, and says so: reviewers
 * sometimes describe code instead of quoting it, and the claim can still be true.
 */
export async function groundEvidence(root: string, evidence: Draft['evidence']): Promise<Grounding> {
  const grounded: Evidence[] = [];
  const named: Evidence[] = [];
  for (const item of evidence) {
    const file = item.file.replaceAll('\\', '/').replace(/^\.\//, '');
    const source = await readInside(root, file);
    const place = source && locateQuote(source, item.quote, item.startLine);
    if (!source) continue;
    const lines = source.split(/\r?\n/);
    if (!place) {
      const last = Math.min(item.endLine, item.startLine + MAX_UNMATCHED_LINES - 1, lines.length);
      const code = lines.slice(item.startLine - 1, last).join('\n');
      if (item.startLine >= 1 && code.trim()) named.push({ file, startLine: item.startLine, endLine: last, code: maskCode(code) });
      continue;
    }
    if (grounded.some((g) => g.file === file && g.startLine === place.start)) continue;
    const end = Math.min(place.end, place.start + MAX_SNIPPET_LINES - 1);
    const code = lines.slice(place.start - 1, end).join('\n');
    grounded.push({ file, startLine: place.start, endLine: end, code: maskCode(code) });
  }
  return grounded.length ? { evidence: grounded, quoteMismatch: false } : { evidence: named, quoteMismatch: named.length > 0 };
}
