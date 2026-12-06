// Personal words that must never end up in imported, public content (names, handles, file names).
// They live in private/privacy-terms.txt (gitignored), one per line, so the list itself is never
// published. Lines starting with # are comments. Matching is case-insensitive.
import { existsSync, readFileSync } from 'node:fs';

const ALWAYS = ['@gmail.com', '@icloud.com', '@outlook.com', '@yahoo.com'];
export const TERMS_FILE = new URL('../private/privacy-terms.txt', import.meta.url);

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function privacyTerms(file = TERMS_FILE) {
  const own = existsSync(file)
    ? readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    : [];
  return { terms: [...ALWAYS, ...own], hasOwn: own.length > 0 };
}

// Whole numbers (e.g. "1234") match as whole words; everything else as a substring.
export function privacyRegex(terms) {
  return new RegExp(terms.map((t) => (/^\d+$/.test(t) ? `\\b${t}\\b` : escape(t))).join('|'), 'i');
}
