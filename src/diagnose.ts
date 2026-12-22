import { explainExit, type ContainerDetail, type ContainerSummary, type Docker } from "./docker.js";
import { excerpt } from "./excerpt.js";
import { isFailure, type ChangedFile, type GitHub, type Job, type PullRequest, type Run } from "./github.js";
import { matchContainers, revisionOf, sourceIs } from "./match.js";
import { redact } from "./redact.js";
import { inline, untrusted } from "./render.js";
import { suspects } from "./suspects.js";

const MAX_JOBS = 3;
const MAX_CONTAINERS = 3;
const short = (sha: string) => sha.slice(0, 10);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Real failures first. A cancelled job is usually a side effect of another one failing. */
export function failedJobs(jobs: Job[]): Job[] {
  const failed = jobs.filter(j => isFailure(j.conclusion));
  const causes = failed.filter(j => j.conclusion !== "cancelled");
  return causes.length > 0 ? causes : failed;
}

/** One run per workflow and event: the newest. Older ones were superseded. */
export function latestRuns(runs: Run[]): Run[] {
  const latest = new Map<string, Run>();
  for (const run of runs) {
    const key = `${run.name}\0${run.event}`;
    const other = latest.get(key);
    if (!other || run.id > other.id) latest.set(key, run);
  }
  return [...latest.values()];
}

const failedStep = (job: Job) =>
  job.steps?.find(s => s.conclusion === "failure") ?? job.steps?.find(s => s.conclusion === "cancelled" || s.conclusion === "timed_out");

export interface RunDiagnosis { text: string; evidence: string }

export async function diagnoseRun(github: GitHub, repo: string, run: Run, maxChars: number, signal?: AbortSignal): Promise<RunDiagnosis> {
  const jobs = failedJobs(await github.jobs(repo, run.id, signal));
  const lines = [`### Workflow ${inline(run.name)}, run ${run.id}, attempt ${run.run_attempt}: ${run.conclusion ?? run.status}`, run.html_url];
  if (jobs.length === 0) {
    lines.push(run.conclusion === "startup_failure"
      ? "The run never started. This nearly always means the workflow file is invalid."
      : run.conclusion === null ? "The run has not finished, and no job has failed so far." : "No job in the latest attempt failed.");
    return { text: lines.join("\n"), evidence: "" };
  }
  let evidence = "";
  for (const job of jobs.slice(0, MAX_JOBS)) {
    const step = failedStep(job);
    lines.push("", `Job ${inline(job.name)} (job_id ${job.id}): ${job.conclusion}${step ? `, in step ${step.number} ${inline(step.name)}` : ""}`);
    try {
      const log = redact(await github.jobLog(repo, job.id, signal));
      const part = excerpt(log, { maxChars: Math.floor(maxChars / Math.min(jobs.length, MAX_JOBS)) });
      evidence += `${part.text}\n`;
      lines.push(
        `Showing ${part.shownLines} of ${part.totalLines} log lines.${part.bestLine ? ` Most likely cause: line ${part.bestLine}.` : ""} For more, call get_job_log with this job_id.`,
        untrusted(`job log ${job.id}`, part.text)
      );
    } catch (error) {
      lines.push(`Log unavailable: ${message(error)}`);
    }
  }
  if (jobs.length > MAX_JOBS) {
    lines.push("", `${jobs.length - MAX_JOBS} more failed jobs not shown: ${jobs.slice(MAX_JOBS).map(j => `${inline(j.name)} (${j.id})`).join(", ")}`);
  }
  return { text: lines.join("\n"), evidence };
}

/**
 * A container in a crash loop is "running" for a moment on each try, so one
 * look at its state can catch it between two crashes. One that Docker has
 * restarted, and that has been up for under a minute, counts as looping.
 */
export function isLooping({ State: state, RestartCount: restarts }: ContainerDetail, now = Date.now()): boolean {
  return state.Status === "restarting" || (state.Status === "running" && restarts > 0 && now - Date.parse(state.StartedAt) < 60_000);
}

export function isBroken(detail: ContainerDetail, now = Date.now()): boolean {
  const { State: state } = detail;
  return isLooping(detail, now) || state.Status === "dead" || state.OOMKilled || state.Error !== "" ||
    (state.Status === "exited" && state.ExitCode !== 0) ||
    (state.Status === "running" && state.Health?.Status === "unhealthy");
}

export async function diagnoseContainer(docker: Docker, id: string, maxChars: number, signal?: AbortSignal) {
  const detail = await docker.inspect(id, signal);
  const { State: state, Config: config } = detail;
  const broken = isBroken(detail);
  const lines = [
    `### Container ${detail.Name.replace(/^\//, "")} (${detail.Id.slice(0, 12)}): ${broken ? "BROKEN" : "no fault found"}`,
    `Image: ${config.Image}`,
    `State: ${state.Status}${state.Status === "running" ? "" : `, exit code ${state.ExitCode}`}, restarted ${detail.RestartCount} times (restart policy: ${detail.HostConfig.RestartPolicy.Name || "no"})`,
    `Last start: ${state.StartedAt.startsWith("0001-") ? "never" : state.StartedAt}`
  ];
  if (isLooping(detail)) lines.push("It is in a restart loop: Docker keeps starting it and it keeps stopping.");
  const reason = state.Status === "running" ? undefined : explainExit(state, detail.HostConfig.Memory);
  if (reason) lines.push(`Meaning: ${redact(reason)}`);
  if (detail.HostConfig.Memory > 0) lines.push(`Memory limit: ${Math.round(detail.HostConfig.Memory / 1024 / 1024)} MB`);
  // Names help to spot a missing variable. Values may be secrets, so they are never returned.
  const names = (config.Env ?? []).map(e => e.split("=")[0]!).sort();
  lines.push(`Environment variables set (names only): ${names.join(", ") || "none"}`);
  let evidence = "";
  // Docker keeps the last health result after a container stops, when it no longer means anything
  if (state.Health && state.Status === "running") {
    lines.push(`Health: ${state.Health.Status}, ${state.Health.FailingStreak} failed checks in a row`);
    const failed = state.Health.Log?.filter(l => l.ExitCode !== 0).at(-1);
    if (failed) {
      const output = failed.Output.trim().slice(0, 600);
      evidence += `${output}\n`;
      lines.push(untrusted("last failed health check", output || "(no output)"));
    }
  }
  // A container that keeps restarting repeats itself, so read its latest start only.
  // If that start has not failed yet, the reason is in the one before it.
  const latestOnly = detail.RestartCount > 0 && !(isLooping(detail) && state.Status === "running");
  let log = latestOnly ? await docker.logs(id, config.Tty, { tail: 5000, since: state.StartedAt }, signal) : "";
  if (!log.trim()) log = await docker.logs(id, config.Tty, { tail: detail.RestartCount > 0 ? 200 : 5000 }, signal);
  if (log.trim()) {
    const part = excerpt(redact(log), { maxChars });
    evidence += part.text;
    lines.push(
      `Showing ${part.shownLines} of ${part.totalLines} log lines.${part.bestLine && broken ? ` Most likely cause: line ${part.bestLine}.` : ""} For more, call get_container_logs.`,
      untrusted(`container log ${detail.Name}`, part.text)
    );
  } else lines.push("The container wrote no logs. If it keeps its logs in a file, or uses a logging driver Docker cannot read, look there.");
  return { text: lines.join("\n"), evidence, broken };
}

async function traceContainers(github: GitHub, docker: Docker, repo: string, pr: PullRequest, signal?: AbortSignal) {
  const containers = await docker.containers(signal);
  const matches = await matchContainers(
    containers, repo, { head: pr.head.sha, merge: pr.merge_commit_sha, number: pr.number },
    sha => github.commitParents(repo, sha, signal).catch(() => []) // the label may hold a commit GitHub no longer has
  );
  const others = containers.filter(c => sourceIs(c, repo) && !matches.some(m => m.container.Id === c.Id));
  const found = await Promise.all(matches.slice(0, MAX_CONTAINERS).map(async m => ({
    ...m, ...(await diagnoseContainer(docker, m.container.Id, 2500, signal))
  })));
  return { found, others, matches: matches.length };
}

const describeOther = (c: ContainerSummary) => `${c.Names[0]?.replace(/^\//, "")} (${c.State}, built from ${short(revisionOf(c) ?? "an unknown commit")})`;

/** Follows a pull request to its workflow runs, and then to the containers built from it. */
export async function tracePullRequest(github: GitHub, docker: Docker, repo: string, number: number, signal?: AbortSignal): Promise<string> {
  const pr = await github.pullRequest(repo, number, signal);
  // After a merge, deploy workflows run on the merge commit and not on the PR's head
  const commits = [pr.head.sha, ...(pr.merged && pr.merge_commit_sha && pr.merge_commit_sha !== pr.head.sha ? [pr.merge_commit_sha] : [])];
  const [files, runLists, external, containers] = await Promise.all([
    github.changedFiles(repo, number, signal),
    Promise.all(commits.map(sha => github.runsForCommit(repo, sha, signal))),
    Promise.all(commits.map(sha => github.externalFailures(repo, sha, signal))).then(r => r.flat(), message),
    // CI evidence is still useful when Docker cannot be reached
    traceContainers(github, docker, repo, pr, signal).catch(message)
  ]);
  const runs = latestRuns(runLists.flat());
  const failed = runs.filter(r => isFailure(r.conclusion));
  const pending = runs.filter(r => r.status !== "completed");
  const waiting = runs.filter(r => r.conclusion === "action_required");
  const diagnoses = await Promise.all(failed.slice(0, 3).map(r => diagnoseRun(github, repo, r, 4000, signal)));
  const broken = typeof containers === "string" ? [] : containers.found.filter(c => c.broken);

  const verdict: string[] = [];
  if (failed.length > 0) verdict.push(`CI failed: ${failed.map(r => inline(r.name)).join(", ")}.`);
  if (typeof external !== "string" && external.length > 0) verdict.push(`Checks outside GitHub Actions failed: ${external.map(c => inline(c.name)).join(", ")}.`);
  if (pending.length > 0) verdict.push(`${pending.length} workflow runs have not finished, so this can still change.`);
  if (waiting.length > 0) verdict.push(`${waiting.length} workflow runs are waiting for a maintainer's approval.`);
  if (runs.length === 0) verdict.push("No GitHub Actions run exists for this commit. Check the workflow's triggers and path filters.");
  else if (failed.length + pending.length + waiting.length === 0) verdict.push("GitHub Actions passed.");
  if (typeof containers === "string") verdict.push(`Containers were not checked: ${containers}`);
  else if (broken.length > 0) verdict.push(`A container built from this PR is broken: ${broken.map(c => c.container.Names[0]?.replace(/^\//, "")).join(", ")}.`);
  else if (containers.matches > 0) verdict.push("The containers built from this PR show no fault.");
  else if (containers.others.length > 0) verdict.push(`No container on this Docker host was built from this PR. This repository's containers here run other commits, so the change was not deployed here: ${containers.others.slice(0, 5).map(describeOther).join(", ")}.`);
  else verdict.push("No container on this Docker host could be tied to this PR. Images need the org.opencontainers.image.revision label for a reliable match.");

  const evidence = [...diagnoses.map(d => d.evidence), ...broken.map(c => c.evidence)].join("\n");
  const named = suspects(files.map(f => f.filename), evidence);

  const out = [
    `# ${repo}#${number}: ${pr.merged ? "merged" : pr.draft ? "draft" : pr.state}`,
    ...verdict.map(v => `- ${v}`),
    "",
    `Head commit ${short(pr.head.sha)}${pr.merged && pr.merge_commit_sha ? `, merged as ${short(pr.merge_commit_sha)}` : ""}`,
    untrusted("pull request", [`Title: ${pr.title}`, `Author: ${pr.user?.login ?? "unknown"}`, `Branch: ${pr.head.ref} into ${pr.base.ref}`, ...changed(files)].join("\n"))
  ];
  if (named.length > 0) out.push("", "Files changed in this PR that the failure output names. Look here first:", untrusted("file names", named.slice(0, 10).map(n => n.samePath ? n.file : `${n.file} (same file name, different path)`).join("\n")));
  if (diagnoses.length > 0) out.push("", "## Failed workflow runs", ...diagnoses.map(d => d.text));
  if (failed.length > 3) out.push(`${failed.length - 3} more failed runs not shown: ${failed.slice(3).map(r => r.id).join(", ")}. Use diagnose_run.`);
  if (typeof external === "string") out.push("", `Checks outside GitHub Actions could not be read: ${external}`);
  else if (external.length > 0) out.push("", "## Failed checks outside GitHub Actions", ...external.map(c => `- ${inline(c.name)}: ${c.conclusion} ${inline(c.url, 300)}`));
  if (typeof containers !== "string" && containers.found.length > 0) {
    out.push("", "## Containers built from this PR");
    for (const c of containers.found) out.push(c.text, `Match: ${c.confidence} (${inline(c.reason)})`);
    if (containers.matches > MAX_CONTAINERS) out.push(`${containers.matches - MAX_CONTAINERS} more matching containers not shown. Use list_containers.`);
  }
  return out.join("\n");
}

function changed(files: ChangedFile[]): string[] {
  const shown = files.slice(0, 30).map(f => `  ${f.status} ${f.filename} (+${f.additions} -${f.deletions})`);
  if (files.length > 30) shown.push(`  ... and ${files.length === 100 ? "70 or more" : files.length - 30} others`);
  return ["Files changed:", ...shown];
}
