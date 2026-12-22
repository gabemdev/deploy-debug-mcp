import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { Docker } from "../src/docker.js";
import { GitHub } from "../src/github.js";
import { createServer } from "../src/server.js";
import { container, detail, type Fake, fakeHttp, frame, githubRoutes, HEAD, JOB_LOG, MERGE, run } from "./fakes.js";

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const o of open.splice(0).reverse()) await o.close();
});

async function connect(github: Record<string, unknown>, docker: Record<string, unknown> | undefined) {
  const gh = await fakeHttp(github);
  const engine: Fake | undefined = docker && (await fakeHttp(docker, true));
  const config = loadConfig({ ALLOWED_REPOS: "acme/shop", GITHUB_API_URL: gh.url, DOCKER_HOST: engine?.url ?? "unix:///nonexistent.sock" });
  const server = createServer(new GitHub(config), new Docker(config.dockerHost));
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  open.push(gh, ...(engine ? [engine] : []), client);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return { error: result.isError === true, text: (result.content as { text: string }[])[0]!.text };
  };
  return { client, call, gh, engine };
}

const labelled = (sha: string) => container({ labels: { "org.opencontainers.image.revision": sha, "org.opencontainers.image.source": "https://github.com/acme/shop" } });
const engine = (sha: string) => ({
  "/containers/json": [labelled(sha)],
  [`/containers/${"c".repeat(64)}/json`]: detail,
  "/containers/shop-web/json": detail,
  "/containers/shop-web/logs": frame("Error: DATABASE_URL is not set\n    at /app/src/price.ts:3:9\n", 2),
  [`/containers/${"c".repeat(64)}/logs`]: frame("Error: DATABASE_URL is not set\n    at /app/src/price.ts:3:9\n", 2)
});
const passing = { "/repos/acme/shop/actions/runs": { workflow_runs: [run(100, "success")] } };

describe("trace_pull_request", () => {
  it("explains a CI failure and names the changed file behind it", async () => {
    const { call } = await connect(githubRoutes(), { "/containers/json": [] });
    const { text } = await call("trace_pull_request", { repo: "acme/shop", pr: 7 });
    expect(text).toContain('CI failed: "CI"');
    expect(text).toContain("expected 110 to be 121");
    expect(text).toContain('in step 2 "Run npm test"');
    expect(text).not.toContain('"lint"'); // cancelled as a side effect
    const named = /Look here first:\n<untrusted.*\n([\s\S]*?)\n<\/untrusted/.exec(text)?.[1];
    expect(named).toBe("src/price.ts");
  });

  it("follows a passing PR to the container it broke, by merge commit", async () => {
    const { call, engine: docker } = await connect(githubRoutes(passing), engine(MERGE));
    const { text } = await call("trace_pull_request", { repo: "acme/shop", pr: 7 });
    expect(text).toContain("GitHub Actions passed.");
    expect(text).toContain("A container built from this PR is broken: shop-web");
    expect(text).toContain("DATABASE_URL is not set");
    expect(text).toContain("Look here first");
    // Only the latest start is read, with full nanosecond precision
    expect(docker!.requests.some(r => r.includes("since=1767225605.123456789"))).toBe(true);
  });

  it("says when this repository's container runs a different commit", async () => {
    const { call } = await connect(githubRoutes(passing), engine("9".repeat(40)));
    const { text } = await call("trace_pull_request", { repo: "acme/shop", pr: 7 });
    expect(text).toContain("the change was not deployed here: shop-web (restarting, built from 9999999999)");
  });

  it("still reports CI when Docker is unreachable", async () => {
    const { call } = await connect(githubRoutes(), undefined);
    const { text, error } = await call("trace_pull_request", { repo: "acme/shop", pr: 7 });
    expect(error).toBe(false);
    expect(text).toContain("Containers were not checked: Cannot reach Docker");
    expect(text).toContain("expected 110 to be 121");
  });

  it("uses the newest run of a workflow, so a fixed run is not reported as broken", async () => {
    const { call } = await connect(githubRoutes({ "/repos/acme/shop/actions/runs": { workflow_runs: [run(101, "success"), run(100, "failure")] } }), { "/containers/json": [] });
    expect((await call("trace_pull_request", { repo: "acme/shop", pr: 7 })).text).toContain("GitHub Actions passed.");
  });

  it("reports failures from other CI systems", async () => {
    const { call } = await connect(githubRoutes({
      ...passing, [`/repos/acme/shop/commits/${HEAD}/status`]: { statuses: [{ context: "Vercel", state: "failure", target_url: "https://vercel.com/x" }] }
    }), { "/containers/json": [] });
    expect((await call("trace_pull_request", { repo: "acme/shop", pr: 7 })).text).toContain('Checks outside GitHub Actions failed: "Vercel"');
  });
});

describe("safety", () => {
  it("marks every tool read-only and only ever sends GET", async () => {
    const { client, call, gh, engine: docker } = await connect(githubRoutes(), engine(HEAD));
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(7);
    expect(tools.every(t => t.annotations?.readOnlyHint)).toBe(true);
    await call("trace_pull_request", { repo: "acme/shop", pr: 7 });
    await call("get_container_logs", { container: "shop-web" });
    expect([...gh.requests, ...docker!.requests].every(r => r.startsWith("GET "))).toBe(true);
  });
  it("refuses a repository that is not on the list, before any request", async () => {
    const { call, gh } = await connect(githubRoutes(), {});
    const { error, text } = await call("diagnose_run", { repo: "acme/secret", run_id: 1 });
    expect(error).toBe(true);
    expect(text).toContain("ALLOWED_REPOS");
    expect((await call("diagnose_run", { repo: "acme/..", run_id: 1 })).error).toBe(true);
    expect(gh.requests).toHaveLength(0);
  });
  it("never returns the value of an environment variable", async () => {
    const { call } = await connect({}, engine(HEAD));
    const { text } = await call("diagnose_container", { container: "shop-web" });
    expect(text).toContain("DATABASE_PASSWORD");
    expect(text).not.toContain("hunter2");
  });
});

describe("log tools", () => {
  it("searches a job log", async () => {
    const { call } = await connect(githubRoutes(), {});
    const { text } = await call("get_job_log", { repo: "acme/shop", job_id: 500, search: "assertion" });
    expect(text).toContain(`1 of 1 matching lines, from a log of ${JOB_LOG.split("\n").length} lines`);
  });
  it("explains a missing log", async () => {
    const { call } = await connect({}, {});
    expect(await call("get_job_log", { repo: "acme/shop", job_id: 1 })).toMatchObject({ error: true, text: expect.stringContaining("no log") });
  });
});
