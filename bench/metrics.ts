import { cleanLines, excerpt, failingRange, failureLine, numbered } from "../src/excerpt.js";
import type { Case } from "./logchunks.js";

/** Labels were copied out of rendered logs, so compare without colour codes or spacing. */
const normal = (line: string) => line.replace(/\u001b?\[[0-9;]*[mKG]/g, "").replace(/\s+/g, " ").trim().slice(0, 300);

/** Share of the labelled lines that are visible in the text the model would get. */
export function recall(shown: string, chunk: string[]): number {
  const text = shown.split("\n").map(normal).join("\n");
  const wanted = chunk.map(normal).filter(l => l.length > 2);
  return wanted.length === 0 ? 0 : wanted.filter(l => text.includes(l)).length / wanted.length;
}

export type Method = (log: string, maxChars: number) => string;

const fill = (lines: string[], maxChars: number) => {
  const out: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = numbered(lines[i]!, i + 1);
    if (used + line.length + 1 > maxChars) break;
    out.unshift(line);
    used += line.length + 1;
  }
  return out.join("\n");
};

export const methods: Record<string, Method> = {
  excerpt: (log, maxChars) => excerpt(log, { maxChars }).text,
  /** The usual approach: the end of the log, given the same budget. */
  tail: (log, maxChars) => fill(cleanLines(log.trimEnd()), maxChars),
  /** A stronger baseline: the lines just above the point where CI reported the failure. */
  stepTail: (log, maxChars) => {
    const lines = cleanLines(log.trimEnd());
    return fill(lines.slice(0, failureLine(lines, ...failingRange(lines)) + 1), maxChars);
  },
  /** Lines matching "error|fail", latest first, with the same budget. */
  grep: (log, maxChars) => fill(cleanLines(log).filter(l => /error|fail/i.test(l)), maxChars)
};

export interface Score {
  half: number;
  any: number;
  meanRecall: number;
  medianChars: number;
  hits: boolean[];
}

export function score(cases: Case[], method: Method, maxChars: number): Score {
  const recalls: number[] = [];
  const sizes: number[] = [];
  for (const c of cases) {
    const shown = method(c.log, maxChars);
    recalls.push(recall(shown, c.chunk));
    sizes.push(shown.length);
  }
  const share = (test: (r: number) => boolean) => recalls.filter(test).length / recalls.length;
  return {
    half: share(r => r >= 0.5),
    any: share(r => r > 0),
    meanRecall: recalls.reduce((a, b) => a + b, 0) / recalls.length,
    medianChars: sizes.sort((a, b) => a - b)[sizes.length >> 1]!,
    hits: recalls.map(r => r >= 0.5)
  };
}

/**
 * 95% confidence interval for the difference in hit rate, resampling whole
 * repositories. Logs from one project resemble each other, so treating each
 * log as independent would make the interval look narrower than it is.
 */
export function differenceInterval(cases: Case[], a: boolean[], b: boolean[], rounds = 5000): [low: number, high: number] {
  const byRepo = new Map<string, { diff: number; n: number }>();
  cases.forEach((c, i) => {
    const entry = byRepo.get(c.repo) ?? { diff: 0, n: 0 };
    entry.diff += Number(a[i]) - Number(b[i]);
    entry.n++;
    byRepo.set(c.repo, entry);
  });
  const repos = [...byRepo.values()];
  let seed = 1; // fixed seed so the report is reproducible
  const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  const samples = Array.from({ length: rounds }, () => {
    let diff = 0;
    let n = 0;
    for (let i = 0; i < repos.length; i++) {
      const pick = repos[Math.floor(random() * repos.length)]!;
      diff += pick.diff;
      n += pick.n;
    }
    return diff / n;
  }).sort((x, y) => x - y);
  return [samples[Math.floor(rounds * 0.025)]!, samples[Math.floor(rounds * 0.975)]!];
}
