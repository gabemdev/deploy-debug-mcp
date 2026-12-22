import { assertAllowed, type Config } from "./config.js";

export interface PullRequest {
  number: number;
  title: string;
  state: string;
  merged: boolean;
  draft: boolean;
  merge_commit_sha: string | null;
  user: { login: string } | null;
  head: { sha: string; ref: string };
  base: { ref: string };
}
export interface ChangedFile { filename: string; status: string; additions: number; deletions: number }
export interface Run {
  id: number;
  name: string | null;
  event: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
  head_branch: string | null;
  run_attempt: number;
  created_at: string;
  html_url: string;
}
export interface Job {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  steps?: { name: string; number: number; conclusion: string | null }[];
}
export interface ExternalCheck { name: string; conclusion: string; url: string | null }

export class GitHubError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const MAX_LOG_BYTES = 20 * 1024 * 1024;

export const isFailure = (conclusion: string | null) =>
  conclusion === "failure" || conclusion === "timed_out" || conclusion === "startup_failure" || conclusion === "cancelled";

/** Read-only GitHub client. It has no way to send anything but GET. */
export class GitHub {
  constructor(private readonly config: Config) {}

  private async get(repo: string, path: string, signal?: AbortSignal): Promise<Response> {
    assertAllowed(this.config, repo);
    const timeout = AbortSignal.timeout(30_000);
    const response = await fetch(`${this.config.githubApi}/repos/${repo}${path}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "deploy-debug-mcp",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(this.config.githubToken ? { Authorization: `Bearer ${this.config.githubToken}` } : {})
      },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new GitHubError(response.status, explain(response, repo, path));
    }
    return response;
  }

  private async json<T>(repo: string, path: string, signal?: AbortSignal): Promise<T> {
    return (await (await this.get(repo, path, signal)).json()) as T;
  }

  pullRequest(repo: string, number: number, signal?: AbortSignal) {
    return this.json<PullRequest>(repo, `/pulls/${number}`, signal);
  }

  /** The first 100 files. The caller says so when the list is full. */
  changedFiles(repo: string, number: number, signal?: AbortSignal) {
    return this.json<ChangedFile[]>(repo, `/pulls/${number}/files?per_page=100`, signal);
  }

  async runsForCommit(repo: string, sha: string, signal?: AbortSignal) {
    return (await this.json<{ workflow_runs: Run[] }>(repo, `/actions/runs?head_sha=${sha}&per_page=100`, signal)).workflow_runs;
  }

  async failedRuns(repo: string, branch: string | undefined, limit: number, signal?: AbortSignal) {
    const filter = branch ? `&branch=${encodeURIComponent(branch)}` : "";
    return (await this.json<{ workflow_runs: Run[] }>(repo, `/actions/runs?status=failure&per_page=${limit}${filter}`, signal)).workflow_runs;
  }

  run(repo: string, id: number, signal?: AbortSignal) {
    return this.json<Run>(repo, `/actions/runs/${id}`, signal);
  }

  /** Jobs of the latest attempt, so a re-run that passed is not reported as broken. */
  async jobs(repo: string, runId: number, signal?: AbortSignal) {
    return (await this.json<{ jobs: Job[] }>(repo, `/actions/runs/${runId}/jobs?filter=latest&per_page=100`, signal)).jobs;
  }

  /** Failures reported by anything other than Actions, such as Vercel or CircleCI. */
  async externalFailures(repo: string, sha: string, signal?: AbortSignal): Promise<ExternalCheck[]> {
    const [checks, statuses] = await Promise.all([
      this.json<{ check_runs: { name: string; conclusion: string | null; details_url: string | null; app: { slug: string } | null }[] }>(
        repo, `/commits/${sha}/check-runs?per_page=100`, signal),
      this.json<{ statuses: { context: string; state: string; target_url: string | null }[] }>(repo, `/commits/${sha}/status?per_page=100`, signal)
    ]);
    return [
      ...checks.check_runs
        .filter(c => c.app?.slug !== "github-actions" && isFailure(c.conclusion))
        .map(c => ({ name: c.name, conclusion: c.conclusion!, url: c.details_url })),
      ...statuses.statuses
        .filter(s => s.state === "failure" || s.state === "error")
        .map(s => ({ name: s.context, conclusion: s.state, url: s.target_url }))
    ];
  }

  async commitParents(repo: string, sha: string, signal?: AbortSignal): Promise<string[]> {
    return (await this.json<{ parents: { sha: string }[] }>(repo, `/commits/${sha}`, signal)).parents.map(p => p.sha);
  }

  /** Returns the end of the log if it is over 20 MB, since steps stop where they break. */
  async jobLog(repo: string, jobId: number, signal?: AbortSignal): Promise<string> {
    const response = await this.get(repo, `/actions/jobs/${jobId}/logs`, signal);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      chunks.push(Buffer.from(chunk));
      size += chunk.byteLength;
      while (size - chunks[0]!.length > MAX_LOG_BYTES) size -= chunks.shift()!.length;
    }
    return Buffer.concat(chunks).toString("utf8");
  }
}

function explain(response: Response, repo: string, path: string): string {
  const { status, headers } = response;
  if (status === 401) return "GitHub rejected the token. Ask the user to check GITHUB_TOKEN.";
  if (status === 429 || (status === 403 && headers.get("x-ratelimit-remaining") === "0")) {
    const reset = Number(headers.get("x-ratelimit-reset"));
    return `GitHub's rate limit is used up${reset ? ` until ${new Date(reset * 1000).toISOString()}` : ""}.`;
  }
  if (status === 403) return `The token may not read ${repo}${path.split("?")[0]}. It needs read access to Actions, Checks, Commit statuses, Contents and Pull requests.`;
  if ((status === 404 || status === 410) && path.endsWith("/logs")) {
    return "This job has no log. It may still be running, it may never have started, or GitHub has deleted the log after the retention period.";
  }
  if (status === 404) return `Not found: ${repo}${path.split("?")[0]}. Check the number. For a private repository, check that the token has access.`;
  return `GitHub answered HTTP ${status} for ${repo}${path.split("?")[0]}.`;
}
