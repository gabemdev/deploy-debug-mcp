/**
 * Removes credentials from text before it reaches the model.
 *
 * GitHub masks registered secrets in Actions logs, but not values that were
 * derived, encoded or printed by a program. Docker masks nothing.
 * Pattern matching is a safety net, not a guarantee.
 */
const MASK = "[REDACTED]";

const PATTERNS: [RegExp, string][] = [
  // Credentials with a recognisable shape
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, MASK],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, MASK],
  [/\bxox[abeprs]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\b[sr]k[-_](?:live|test|ant|proj)[-_][A-Za-z0-9_-]{16,}/g, MASK],
  [/\bAIza[A-Za-z0-9_-]{35}\b/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, MASK],
  // user:password@ inside a URL. The username is kept because it helps debugging.
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s@/]+(@)/gi, `$1${MASK}$2`],
  [/(\bauthorization["']?\s*[:=]\s*["']?(?:bearer|basic|token)\s+)[^\s"']+/gi, `$1${MASK}`],
  // KEY=value and "key": "value" where the key name says it is a secret
  [
    /(\b[\w-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[\w-]*["']?\s*[=:]\s*)("[^"\n]{4,}"|'[^'\n]{4,}'|[^\s"',;]{6,})/gi,
    `$1${MASK}`
  ]
];

const KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;

/** Keeps the number of lines unchanged, so line numbers still match the original log. */
export function redact(text: string): string {
  let out = text.replace(KEY_BLOCK, block => block.split("\n").map(() => MASK).join("\n"));
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}
