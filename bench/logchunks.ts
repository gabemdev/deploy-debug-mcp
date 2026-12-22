import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

export interface Case {
  repo: string;
  log: string;
  chunk: string[];
}

const decode = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d))).replace(/&amp;/g, "&");

/** Half the repositories are for tuning, half are held out. Splitting by repository, not by log, stops one project's log style leaking across. */
export const isHoldout = (repo: string) => createHash("sha256").update(repo).digest()[0]! % 2 === 1;

export function loadLogChunks(root: string): { cases: Case[]; skipped: number } {
  const sets = join(root, "tool/example-sets/BuildFailureReason");
  const cases: Case[] = [];
  let skipped = 0;
  for (const language of readdirSync(sets)) {
    for (const file of readdirSync(join(sets, language))) {
      if (!file.endsWith(".xml")) continue;
      const xml = readFileSync(join(sets, language, file), "utf8");
      for (const [example] of xml.matchAll(/<ExampleDataOfString>[\s\S]*?<\/ExampleDataOfString>/g)) {
        const path = /<InputPath>([\s\S]*?)<\/InputPath>/.exec(example)?.[1];
        const output = /<Output>([\s\S]*?)<\/Output>/.exec(example)?.[1];
        let log: string;
        try {
          log = readFileSync(join(root, "tool/samples", decode(path ?? "")), "utf8");
        } catch {
          skipped++;
          continue;
        }
        const chunk = decode(output ?? "").split("\n").map(l => l.trim()).filter(l => l.length > 2);
        if (chunk.length === 0) skipped++;
        else cases.push({ repo: `${language}/${file.replace(/\.xml$/, "")}`, log, chunk });
      }
    }
  }
  return { cases, skipped };
}
