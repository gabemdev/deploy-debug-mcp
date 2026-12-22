/**
 * Breaks real containers in different ways and asks the MCP server, over stdio,
 * what is wrong with each. Needs Docker. Run with: npm run build && npm run demo
 */
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const PREFIX = "deploy-debug-demo-";
const IMAGE = "deploy-debug-demo";
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const scenarios: { name: string; args: string[]; command?: string[]; expect: RegExp[] }[] = [
  { name: "missing-setting", args: ["-e", "BREAK=config", "--restart=always"], expect: [/BROKEN/, /DATABASE_URL is not set/] },
  { name: "out-of-memory", args: ["-e", "BREAK=memory", "--memory=96m", "--memory-swap=96m"], expect: [/BROKEN/, /memory limit/] },
  { name: "database-down", args: ["-e", "BREAK=database"], expect: [/BROKEN/, /ECONNREFUSED 127\.0\.0\.1:5432/] },
  { name: "missing-module", args: ["-e", "BREAK=module"], expect: [/BROKEN/, /Cannot find module .*generated\/client\.js/] },
  { name: "wrong-port", args: ["-e", "BREAK=port"], expect: [/BROKEN/, /unhealthy/, /listening on 3000/] },
  { name: "wrong-command", args: [], command: ["start-server"], expect: [/BROKEN/, /start-server/] },
  { name: "not-executable", args: ["--entrypoint", "/app/app.js"], expect: [/BROKEN/, /permission denied/i] },
  { name: "healthy", args: [], expect: [/no fault found/] }
];

const cleanUp = () => {
  const ids = docker("ps", "-aq", "--filter", `name=^${PREFIX}`).split("\n").filter(Boolean);
  if (ids.length > 0) docker("rm", "-f", ...ids);
};

cleanUp();
docker("build", "-q", "-t", IMAGE, new URL(".", import.meta.url).pathname);
for (const s of scenarios) {
  try {
    docker("run", "-d", "--name", PREFIX + s.name, ...s.args, IMAGE, ...(s.command ?? []));
  } catch {
    // Expected for the scenarios where Docker cannot start the command
  }
}
await sleep(6000);

const client = new Client({ name: "demo", version: "1.0.0" });
await client.connect(new StdioClientTransport({
  command: "node",
  args: [new URL("../dist/index.js", import.meta.url).pathname],
  env: { ...getDefaultEnvironment(), ALLOWED_REPOS: "octocat/hello-world", ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}) },
  stderr: "ignore"
}));

let correct = 0;
for (const s of scenarios) {
  const result = await client.callTool({ name: "diagnose_container", arguments: { container: PREFIX + s.name } });
  const text = (result.content as { text: string }[])[0]!.text;
  const ok = s.expect.every(e => e.test(text));
  if (ok) correct++;
  console.log(`${ok ? "found " : "MISSED"} ${s.name}`);
  if (!ok || process.argv.includes("--verbose")) console.log(text, "\n");
}
console.log(`${correct} of ${scenarios.length} correct`);
await client.close();
cleanUp();
process.exit(correct === scenarios.length ? 0 : 1);
