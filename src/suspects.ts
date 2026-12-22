/** Changed files that the failure text mentions, most mentions first. */
export function suspects(files: string[], text: string): string[] {
  const found: { file: string; mentions: number }[] = [];
  for (const file of files) {
    const parts = file.split("/");
    // index.ts or __init__.py alone would match unrelated files, so try the longest path first and stop at two parts
    const names = parts.length === 1 ? [file] : parts.slice(0, -1).map((_, i) => parts.slice(i).join("/"));
    const pattern = names.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    const mentions = text.match(new RegExp(`(?<![\\w-])(?:${pattern})(?![\\w-])`, "g"))?.length ?? 0;
    if (mentions > 0) found.push({ file, mentions });
  }
  return found.sort((a, b) => b.mentions - a.mentions).map(f => f.file);
}
