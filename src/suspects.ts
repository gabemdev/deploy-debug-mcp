export interface Suspect {
  file: string;
  /** False if only the file name matches. A Dockerfile's COPY often moves files, so demo/app.js can crash as /app/app.js. */
  samePath: boolean;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Changed files that the failure text names: matching paths first, then most mentions first. */
export function suspects(files: string[], text: string): Suspect[] {
  // Files inside dependencies share names like index.js with the project's own
  const own = text.split("\n").filter(l => !/node_modules|site-packages|\bnode:/.test(l)).join("\n");
  const count = (pattern: string) => own.match(new RegExp(pattern, "g"))?.length ?? 0;
  const found: (Suspect & { mentions: number })[] = [];
  for (const file of files) {
    const parts = file.split("/");
    const paths = parts.length === 1 ? [file] : parts.slice(0, -1).map((_, i) => parts.slice(i).join("/"));
    const exact = count(`(?<![\\w-])(?:${paths.map(escape).join("|")})(?![\\w-])`);
    // A file name alone is weak evidence, so it only counts with a line number, as in a stack trace
    const byName = exact > 0 ? 0 : count(`(?<![\\w.-])${escape(parts.at(-1)!)}(?::\\d+|\\(\\d+|", line \\d+)`);
    if (exact + byName > 0) found.push({ file, samePath: exact > 0, mentions: exact + byName });
  }
  return found
    .sort((a, b) => Number(b.samePath) - Number(a.samePath) || b.mentions - a.mentions)
    .map(({ file, samePath }) => ({ file, samePath }));
}
