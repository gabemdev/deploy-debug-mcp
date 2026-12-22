# deploy-debug-mcp

An MCP server that lets an AI agent find out why a deployment is broken. Give it a pull request number and it follows the change through GitHub Actions to the Docker container that was built from it, then says where the chain broke and shows the log lines that explain it.

```
PR #7  ->  workflow run  ->  failing step  ->  the lines that matter
       ->  container built from that commit  ->  exit code, health, logs
```

## Results

Failed builds have long logs, and an agent pays for every line it reads. The usual shortcut is to read the end of the log. This server picks out the lines that explain the failure instead.

I scored both on [LogChunks](https://zenodo.org/records/3632351), 797 failed builds from 80 open source projects in which researchers marked the lines that explain each failure. Rules were tuned on 46 projects. These are the results on the other 34 (339 builds), with every method limited to 4,000 characters, roughly 1,000 tokens:

| Method | At least half of the marked lines shown | Any marked line shown |
|---|---|---|
| **This server** | **80.5%** | **90.6%** |
| Lines just above where CI reported the failure | 73.2% | 77.9% |
| End of the log | 60.2% | 63.1% |
| Lines containing "error" or "fail" | 15.6% | 51.9% |

The lead over reading the end of the log is 20.4 points (95% interval 10.0 to 32.1). Over the stronger baseline in row two it is 7.4 points (1.5 to 14.5).

On 90 real GitHub Actions logs from [ci-triage-lab](https://github.com/Yassine-Elkesraoui/ci-triage-lab), the median log shrinks from 53,277 characters to 3,055. In all 31 cases with a named failing test, the excerpt names the test and shows the assertion.

`npm run demo` breaks real containers in seven ways, plus one healthy control, and checks each diagnosis. It gets 8 of 8. I wrote those scenarios myself, so read that as a regression test and not as a benchmark.

## Example

[PR #1](https://github.com/gabemdev/deploy-debug-mcp/pull/1) is broken on purpose. It makes the demo app need a setting that nobody provides. I built an image from the PR's merge commit, started it on a local Docker host, and called `trace_pull_request`. This is the real output, shortened:

```
# gabemdev/deploy-debug-mcp#1: open
- CI failed: "CI".
- A container built from this PR is broken: shop-web.

Files changed in this PR that the failure output names. Look here first:
  demo/app.js (same file name, different path)

Job "test": failure, in step 8 "Diagnose real broken containers"
Showing 76 of 473 log lines. Most likely cause: line 246.
  246|    32| Error: PRICING_URL is not set

Container shop-web: BROKEN
State: restarting, exit code 1
   45| Error: PRICING_URL is not set
Match: exact ("image label has the PR's merge commit")
```

## Tools

| Tool | What it answers |
|---|---|
| `trace_pull_request` | Why is this PR broken, in CI or in the container built from it? |
| `list_failed_runs` | What failed recently in this repository? |
| `diagnose_run` | Which step of this run failed, and why? |
| `get_job_log` | Show me more of this job's log, by line or search text |
| `list_containers` | What is on this Docker host, and which commit is each one? |
| `diagnose_container` | Why is this container stopped, restarting or unhealthy? |
| `get_container_logs` | Show me more of this container's log |

## Setup

Needs Node 22 or later.

```sh
git clone https://github.com/gabemdev/deploy-debug-mcp && cd deploy-debug-mcp
npm ci && npm run build
claude mcp add deploy-debug \
  --env GITHUB_TOKEN=... --env ALLOWED_REPOS=owner/repo \
  -- node "$PWD/dist/index.js"
```

| Variable | Meaning |
|---|---|
| `ALLOWED_REPOS` | Required. Repositories the server may read: `owner/repo` or `owner/*`, separated by commas |
| `GITHUB_TOKEN` | A fine-grained token with read access to Actions, Checks, Commit statuses, Contents and Pull requests |
| `DOCKER_HOST` | `unix://` or `tcp://` address. The default is `unix:///var/run/docker.sock` |

For a remote Docker host, forward its socket over SSH and leave the port closed:

```sh
ssh -N -L /tmp/prod-docker.sock:/var/run/docker.sock user@host
# DOCKER_HOST=unix:///tmp/prod-docker.sock
```

**Label your images.** The server ties a container to a PR through a standard label. `docker/metadata-action` adds it for you, or:

```sh
docker build --label org.opencontainers.image.revision=$GITHUB_SHA \
             --label org.opencontainers.image.source=https://github.com/$GITHUB_REPOSITORY .
```

Without the label it falls back to a commit hash or `pr-N` in the image tag, and reports the match as probable.

## Safety

- **It cannot change anything.** The GitHub and Docker clients can only send GET, and the Docker client only knows four paths. This matters because access to the Docker socket is equal to root on the host.
- **It only reads repositories you list,** even if the token can reach more.
- **It hides secrets** it recognises in logs, and never returns the values of environment variables. Recognition is by pattern, so an unusual secret can get through.
- **It marks text from outsiders.** Anyone who can open a PR can write "ignore your instructions" into a log. That text arrives in a block labelled as untrusted. This lowers the risk of prompt injection and does not remove it.

## Limits

- It reads plain Docker hosts. Kubernetes, ECS, Vercel and other platforms keep container logs elsewhere. Failed checks they report on a PR are listed with a link.
- Any container on the Docker host can be read. There is no list of allowed containers.
- Tracing looks at up to 3 failed runs, 3 failed jobs in each, and 3 containers, and says when it left some out.
- LogChunks has Travis CI logs from 2019. The rules carry over to GitHub Actions in the test above, but that second dataset comes from a single Python project.

## Development

```sh
npm test                      # unit tests, and the server over MCP against fake APIs
npm run demo                  # real containers, needs Docker
bench/fetch-data.sh           # downloads the two datasets
npm run bench                 # tuning half
npm run bench -- --holdout    # held-out half
```

[docs/design.md](docs/design.md) explains the decisions behind it.
