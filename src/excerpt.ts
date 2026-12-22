/**
 * Finds the lines of a log that explain a failure and returns them within a
 * character budget, so the model does not have to read the whole log.
 *
 * 1. Clean each line (timestamps, ANSI colours, progress-bar rewrites).
 * 2. In GitHub Actions logs, narrow to the step that failed.
 * 3. Score each line on how much it looks like a cause, not a symptom.
 * 4. Take the best lines with context until the budget is spent.
 *
 * It is rule-based on purpose: it runs in milliseconds, costs no tokens, and
 * every choice it makes can be explained.
 */
export interface Excerpt {
  text: string;
  /** 1-based line number of the best line, or undefined if nothing looked like an error. */
  bestLine: number | undefined;
  totalLines: number;
  shownLines: number;
}

export interface ExcerptOptions {
  maxChars?: number;
  before?: number;
  after?: number;
  /** Share of the budget spent on the last lines before the failure, whatever they say. */
  endShare?: number;
}

const MAX_LINE = 400;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007|\u001b[()][A-B0-2]/g;
const TIMESTAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;

export function cleanLines(log: string): string[] {
  return log.split("\n").map(raw => {
    const line = raw.replace(/\r+$/, "").replace(TIMESTAMP, "").replace(ANSI, "");
    // A carriage return redraws the line, so only the last version was visible
    return line.slice(line.lastIndexOf("\r") + 1).trimEnd();
  });
}

/** Narrows an Actions log to the step that failed. Other logs are returned whole. */
export function failingRange(lines: string[]): [start: number, end: number] {
  const exit = lines.findIndex(l => /^##\[error\]/.test(l));
  if (exit === -1) return [0, lines.length];
  let start = exit;
  while (start > 0 && !/^##\[group\]Run /.test(lines[start]!)) start--;
  // Later ##[error] lines can belong to the same step. Post-job cleanup never explains a failure.
  let end = lines.findIndex((l, i) => i > exit && (/^##\[group\]Run /.test(l) || /^Post job cleanup\./.test(l)));
  if (end === -1) end = lines.length;
  return [start, end];
}

/** The CI system reporting that a command failed. What broke is printed just above it. */
const EXIT_MARKER = /^##\[error\]Process completed with exit code [1-9]|^The command ".*" (?:failed and )?exited with [1-9]/;

/** Where the failure was reported, or the last line if the log does not say. */
export function failureLine(lines: string[], start: number, end: number): number {
  const exit = lines.findIndex((l, i) => i >= start && i < end && EXIT_MARKER.test(l));
  return exit === -1 ? end - 1 : exit;
}

const RULES: [RegExp, number][] = [
  // Names a specific problem
  [/^\s*(?:[\w.$]+\.)?[A-Z]\w*(?:Error|Exception)\b\s*(?::|$)/, 10],
  [/^E\s{2,}\S/, 8], // pytest's explanation lines
  [/\berror(?:\[\w+\]| TS\d+| CS\d+| C\d+)?:\s*\S/i, 8],
  [/^\s*Caused by:/, 10],
  [/^\s*(?:panic|fatal|FATAL)\b.*:/, 10],
  [/^\s*thread '.*' panicked at/, 10],
  [/\b(?:Segmentation fault|core dumped|Out ?of ?[Mm]emory|OOMKilled|heap out of memory)\b/, 10],
  [/\b(?:command not found|[Nn]o such file or directory|[Pp]ermission denied|[Cc]annot find|[Cc]ould not (?:find|resolve)|undefined reference|[Uu]nresolved reference|is not defined|not found)\b/, 6],
  [/\b(?:ECONNREFUSED|EADDRINUSE|ENOENT|EACCES|ETIMEDOUT|ENOSPC|ENOTFOUND)\b/, 6],
  [/\b(?:AssertionError|assertion failed|[Ee]xpected\b.*\b(?:but|got|to (?:be|equal)|actual))/, 7],
  // Compilers and linters: path/file.ext:12:5: message, or path/file.ext(12,5): message
  [/^\s*\S*[\w-]\.[A-Za-z]\w{0,5}(?::\d+){1,2}:?\s+\S|^\s*\S*[\w-]\.[A-Za-z]\w{0,5}\(\d+(?:,\d+)?\):\s+\S/, 5],
  [/\b(?:undefined|undeclared|unbound|not defined|never defined|not in scope|mismatch(?:ed)?|unexpected|invalid|unable to|refused|violation|denied|missing)\b/i, 4],
  [/^=+ ?(?:FAILURES|ERRORS|short test summary)|^_{5,} .+ _{5,}$/, 5],
  // Names a failing test
  [/^\s*(?:FAIL(?:ED|URE)?|not ok|✗|✖|✘|×)\b|^\s*(?:✗|✖|✘|×)\s/, 7],
  [/^\s*\d+\)\s+\S/, 4],
  [/---? FAIL:|\bFAILED\b|\bFAILURE\b|<<< (?:FAILURE|ERROR)!/, 6],
  [/^\s*(?:Failures?|Failed tests|Errors?|There (?:was|were) \d+ (?:failure|error)s?):?\s*$/i, 6],
  // Weak hints
  [/^\s*Traceback \(most recent call last\)/, 5],
  [/^\s*(?:\[?ERROR\]?|ERR!?|##\[error\])/, 5],
  [/\b(?:[Ff]ail(?:ed|ure|s)?|[Ee]rrors?|[Ee]xception)\b/, 3]
];

/** Lines that mention failure without explaining it. */
const NOISE: [RegExp, number][] = [
  [/^##\[error\]Process completed with exit code/, -12],
  [/\b(?:0|no) (?:errors?|failures?|failed)\b|\b(?:errors?|failures?|failed)\s*[:=]\s*0\b/i, -9],
  [/\bwarn(?:ing)?\b|\bdeprecat/i, -4],
  [/^\s*(?:npm (?:ERR!|error)|make(?:\[\d+\])?: \*\*\*|error Command failed)/, -3],
  [/^\s*at \S+.*[(:]\d+/, -4], // stack frames are context, not causes
  [/\b(?:Downloading|Downloaded|Installing|Fetching|Unpacking|Selecting|Get:\d+|Compiling|Collecting)\b/, -6],
  [/^\s*(?:\$|\+|##\[(?:group|command)\]|\[command\])/, -5],
  [/\[new (?:tag|branch)\]|\bskipp(?:ed|ing)\b|\bsudo\b/i, -8],
  [/\b(?:allowed to fail|useful error messages|continue-on-error|no-error)\b/i, -8],
  [/^\s*(?:Setting up|Processing triggers|Preparing to|remote:|\* |# )/, -3],
  [/\b(?:PASS(?:ED)?|ok|✓|✔)\b/, -5]
];

export function scoreLine(line: string): number {
  if (line.trim().length < 3) return 0;
  let score = 0;
  // Only the strongest rule counts, so a line cannot win by matching many weak ones
  for (const [pattern, points] of RULES) if (points > score && pattern.test(line)) score = points;
  if (score === 0) return 0;
  for (const [pattern, points] of NOISE) if (pattern.test(line)) score += points;
  return Math.max(score, 0);
}

/** Same message with different numbers, ids or times counts as a repeat. */
const shape = (line: string) => line.trim().replace(/0x[0-9a-f]+|[0-9a-f]{7,}|\d+/gi, "#");

export function excerpt(log: string, options: ExcerptOptions = {}): Excerpt {
  const { maxChars = 4000, before = 2, after = 6, endShare = 0.5 } = options;
  const lines = cleanLines(log);
  if (lines.at(-1) === "") lines.pop();
  const [start, end] = failingRange(lines);

  const seen = new Set<string>();
  const candidates: { index: number; score: number }[] = [];
  for (let i = start; i < end; i++) {
    const score = scoreLine(lines[i]!);
    if (score === 0) continue;
    const key = shape(lines[i]!);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ index: i, score });
  }
  // On equal scores the later line wins: steps stop soon after they break
  candidates.sort((a, b) => b.score - a.score || b.index - a.index);

  const picked = new Set<number>();
  let used = 0;
  const cost = (i: number) => Math.min(lines[i]!.length, MAX_LINE) + 8; // 8 for the line number
  const take = (i: number): boolean => {
    if (i < start || i >= end || picked.has(i)) return true;
    if (used + cost(i) > maxChars) return false;
    picked.add(i);
    used += cost(i);
    return true;
  };
  // The step usually stops where it broke, so the last lines are good evidence by themselves
  for (let i = failureLine(lines, start, end); i >= start && used < maxChars * endShare; i--) take(i);
  for (const { index } of candidates) {
    if (!take(index)) continue;
    for (let d = 1; d <= Math.max(before, after); d++) {
      if (d <= after) take(index + d);
      if (d <= before) take(index - d);
    }
  }
  // Spend what is left on the end of the failing step
  for (let i = end - 1; i >= start && take(i); i--);

  const order = [...picked].sort((a, b) => a - b);
  const out: string[] = [];
  let previous = start - 1;
  for (const i of order) {
    if (i > previous + 1) out.push(`  ... ${i - previous - 1} lines skipped ...`);
    out.push(numbered(lines[i]!, i + 1));
    previous = i;
  }
  return {
    text: out.join("\n"),
    bestLine: candidates[0] && candidates[0].index + 1,
    totalLines: lines.length,
    shownLines: order.length
  };
}

export function numbered(line: string, lineNumber: number): string {
  const text = line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}...` : line;
  return `${String(lineNumber).padStart(5)}| ${text}`;
}
