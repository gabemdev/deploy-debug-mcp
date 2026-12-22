/**
 * Scores the log excerpt against simple baselines.
 *   npm run bench                 tuning half (use this while changing rules)
 *   npm run bench -- --holdout    held-out half (report this, do not tune on it)
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { cleanLines, excerpt } from "../src/excerpt.js";
import { isHoldout, loadLogChunks } from "./logchunks.js";
import { differenceInterval, methods, score } from "./metrics.js";

const data = new URL("./data/", import.meta.url).pathname;
const logchunks = join(data, "logchunks");
const triage = join(data, "ci-triage-lab");
if (!existsSync(logchunks) || !existsSync(triage)) {
  console.error("Benchmark data is missing. Run bench/fetch-data.sh first.");
  process.exit(1);
}
const holdout = process.argv.includes("--holdout");
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

const cases = loadLogChunks(logchunks).cases.filter(c => isHoldout(c.repo) === holdout);
console.log(`## LogChunks, ${holdout ? "held-out" : "tuning"} half`);
console.log(`${cases.length} failed builds from ${new Set(cases.map(c => c.repo)).size} repositories\n`);
console.log("| Budget (characters) | Method | At least half of the labelled lines shown | Any labelled line shown |");
console.log("|---|---|---|---|");
for (const budget of [2000, 4000, 8000]) {
  const results = Object.entries(methods).map(([name, method]) => ({ name, ...score(cases, method, budget) }));
  for (const r of results) console.log(`| ${budget} | ${r.name} | ${pct(r.half)} | ${pct(r.any)} |`);
  if (budget === 4000) {
    const ours = results.find(r => r.name === "excerpt")!;
    for (const baseline of ["tail", "stepTail"]) {
      const other = results.find(r => r.name === baseline)!;
      const [low, high] = differenceInterval(cases, ours.hits, other.hits);
      console.error(`excerpt minus ${baseline} at ${budget}: ${pct(ours.half - other.half)} (95% CI ${pct(low)} to ${pct(high)})`);
    }
  }
}

// Real GitHub Actions logs that no rule was tuned on. A hit names every failing test and shows an assertion.
let hits = 0;
let total = 0;
const shown: number[] = [];
const full: number[] = [];
const times: number[] = [];
for (const file of readdirSync(join(triage, "injections")).filter(f => /^inj-\d+\.json$/.test(f))) {
  const record = JSON.parse(readFileSync(join(triage, "injections", file), "utf8")) as {
    log_file?: string;
    expected_failing_tests?: string[];
  };
  if (!record.log_file) continue;
  const log = readFileSync(join(triage, record.log_file), "utf8");
  const started = performance.now();
  const { text } = excerpt(log);
  times.push(performance.now() - started);
  shown.push(text.length);
  full.push(cleanLines(log).join("\n").length);
  const tests = (record.expected_failing_tests ?? []).map(t => t.split("::").at(-1)!);
  if (tests.length === 0) continue;
  total++;
  if (tests.every(t => text.includes(t)) && /\| E {2,}\S/.test(text)) hits++;
}
const median = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1]!;
console.log(`\n## ci-triage-lab (GitHub Actions)`);
console.log(`${hits} of ${total} test failures: excerpt names every failing test and shows the assertion`);
console.log(`${shown.length} logs: median ${median(full)} characters in, ${median(shown)} out, ${median(times).toFixed(1)} ms`);
