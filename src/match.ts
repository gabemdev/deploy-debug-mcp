import type { ContainerSummary } from "./docker.js";

export type Confidence = "exact" | "probable";
export interface Match { container: ContainerSummary; confidence: Confidence; reason: string }

const REVISION = "org.opencontainers.image.revision";
const SOURCE = "org.opencontainers.image.source";

export const revisionOf = (c: ContainerSummary) => c.Labels[REVISION]?.toLowerCase();

export function sourceIs(c: ContainerSummary, repo: string): boolean {
  const source = c.Labels[SOURCE]?.toLowerCase().replace(/\.git$/, "").replace(/\/$/, "");
  return source !== undefined && source.endsWith(`/${repo.toLowerCase()}`);
}

/**
 * Finds containers built from a pull request.
 *
 * Comparing with the PR's head commit is not enough. On pull_request events
 * GitHub checks out a temporary merge of head and base, and github.sha is that
 * merge commit, so an image labelled with it matches nothing on the PR page.
 * If the merge commit was replaced since, its parents still lead to the head.
 *
 * @param parentsOf looks up a commit's parents, or returns [] if it is unknown
 */
export async function matchContainers(
  containers: ContainerSummary[],
  repo: string,
  pr: { head: string; merge: string | null; number: number },
  parentsOf: (sha: string) => Promise<string[]>
): Promise<Match[]> {
  const matches: Match[] = [];
  const parents = new Map<string, string[]>();
  for (const container of containers) {
    // A label that names another repository rules the container out
    if (container.Labels[SOURCE] && !sourceIs(container, repo)) continue;
    const revision = revisionOf(container);
    if (revision) {
      if (revision === pr.head) matches.push({ container, confidence: "exact", reason: "image label has the PR's head commit" });
      else if (revision === pr.merge) matches.push({ container, confidence: "exact", reason: "image label has the PR's merge commit" });
      else if (/^[0-9a-f]{40}$/.test(revision)) {
        if (!parents.has(revision) && parents.size < 10) parents.set(revision, await parentsOf(revision));
        if (parents.get(revision)?.includes(pr.head)) {
          matches.push({ container, confidence: "exact", reason: "image label has a merge commit whose parent is the PR's head" });
        }
      }
      continue; // the label is more reliable than the tag, so do not fall back to the tag
    }
    const tag = /:([\w.-]+)$/.exec(container.Image)?.[1]?.toLowerCase() ?? "";
    const parts = tag.split(/[^a-z0-9]+/);
    const sha = [pr.head, pr.merge].find(s => s && parts.some(p => /^[0-9a-f]{7,40}$/.test(p) && s.startsWith(p)));
    if (sha) matches.push({ container, confidence: "probable", reason: `image tag "${tag}" contains the commit, but the image has no revision label` });
    else if (tag === `pr-${pr.number}`) matches.push({ container, confidence: "probable", reason: `image tag is "${tag}", which does not say which commit it was built from` });
  }
  return matches;
}
