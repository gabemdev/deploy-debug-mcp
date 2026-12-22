#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig } from "./config.js";
import { Docker } from "./docker.js";
import { GitHub } from "./github.js";
import { createServer } from "./server.js";

try {
  const config = loadConfig();
  const github = new GitHub(config);
  const docker = new Docker(config.dockerHost);
  serveStdio(() => createServer(github, docker));
  // stdout carries the protocol, so messages for people go to stderr
  console.error(`deploy-debug-mcp is running. Repositories: ${config.allowedRepos.join(", ")}. Docker: ${config.dockerHost}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
