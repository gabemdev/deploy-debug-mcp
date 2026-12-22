export interface Config {
  githubToken: string | undefined;
  githubApi: string;
  allowedRepos: string[];
  dockerHost: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const allowedRepos = (env.ALLOWED_REPOS ?? "").split(",").map(r => r.trim().toLowerCase()).filter(Boolean);
  if (allowedRepos.length === 0) {
    throw new Error(
      "ALLOWED_REPOS is required, for example ALLOWED_REPOS=octocat/hello-world or ALLOWED_REPOS=octocat/*. " +
        "The server only reads repositories on this list, even if the token can reach more."
    );
  }
  const bad = allowedRepos.find(r => !/^[\w.-]+\/(?:[\w.-]+|\*)$/.test(r));
  if (bad) throw new Error(`ALLOWED_REPOS has an entry that is not owner/repo or owner/*: ${bad}`);
  return {
    githubToken: env.GITHUB_TOKEN || undefined,
    githubApi: (env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, ""),
    allowedRepos,
    dockerHost: env.DOCKER_HOST || "unix:///var/run/docker.sock"
  };
}

export function assertAllowed(config: Config, repo: string): void {
  const name = repo.toLowerCase();
  const owner = name.split("/")[0];
  if (!config.allowedRepos.some(r => r === name || r === `${owner}/*`)) {
    throw new Error(`${repo} is not in ALLOWED_REPOS. Ask the user to add it to the server's configuration.`);
  }
}
