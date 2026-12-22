import { request, type RequestOptions } from "node:http";

export interface ContainerSummary {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Status: string;
  Created: number;
  Labels: Record<string, string>;
}
export interface ContainerDetail {
  Id: string;
  Name: string;
  RestartCount: number;
  Created: string;
  State: {
    Status: string;
    ExitCode: number;
    OOMKilled: boolean;
    Error: string;
    StartedAt: string;
    FinishedAt: string;
    Health?: { Status: string; FailingStreak: number; Log: { ExitCode: number; Output: string }[] | null };
  };
  Config: { Image: string; Tty: boolean; Env: string[] | null; Cmd: string[] | null; Entrypoint: string[] | null; Labels: Record<string, string> | null };
  HostConfig: { Memory: number; RestartPolicy: { Name: string } };
}

const MAX_BYTES = 10 * 1024 * 1024;

/**
 * Read-only Docker Engine client. Access to the Docker socket is equal to root
 * on the host, so this class can only send GET, and only to four paths.
 */
export class Docker {
  private readonly target: RequestOptions;

  constructor(host: string) {
    const url = new URL(host);
    if (url.protocol === "unix:") this.target = { socketPath: url.pathname };
    else if (url.protocol === "tcp:" || url.protocol === "http:") this.target = { host: url.hostname, port: url.port || 2375 };
    else throw new Error(`DOCKER_HOST must start with unix:// or tcp://, not ${url.protocol}//. For a remote host, forward its socket over SSH (see the README).`);
  }

  containers(signal?: AbortSignal): Promise<ContainerSummary[]> {
    return this.json("/containers/json?all=true", signal);
  }

  inspect(id: string, signal?: AbortSignal): Promise<ContainerDetail> {
    return this.json(`/containers/${safeId(id)}/json`, signal);
  }

  /** `since` is a Docker timestamp. Use it to read only the latest start of a container that keeps restarting. */
  async logs(id: string, tty: boolean, options: { tail: number; since?: string }, signal?: AbortSignal): Promise<string> {
    const since = options.since ? `&since=${toUnix(options.since)}` : "";
    const raw = await this.get(`/containers/${safeId(id)}/logs?stdout=true&stderr=true&timestamps=true&tail=${options.tail}${since}`, signal);
    return tty ? raw.toString("utf8") : demultiplex(raw);
  }

  private async json<T>(path: string, signal?: AbortSignal): Promise<T> {
    return JSON.parse((await this.get(path, signal)).toString("utf8")) as T;
  }

  private get(path: string, signal?: AbortSignal): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const req = request({ ...this.target, method: "GET", path, signal, timeout: 15_000 }, res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) req.destroy(new Error("Docker returned more than 10 MB. Ask for fewer log lines with tail."));
          else chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          if (res.statusCode === 200) resolve(body);
          else if (res.statusCode === 404) reject(new Error("No such container. Use list_containers to see names and ids."));
          else reject(new Error(`Docker answered HTTP ${res.statusCode}: ${body.toString("utf8").slice(0, 300)}`));
        });
      });
      req.on("timeout", () => req.destroy(new Error("Docker did not answer within 15 seconds.")));
      req.on("error", (error: NodeJS.ErrnoException) => {
        const code = error.code ?? "";
        reject(["ENOENT", "ECONNREFUSED", "EACCES"].includes(code)
          ? new Error(`Cannot reach Docker (${code}). Check that it is running, that DOCKER_HOST is right, and that this user may open the socket.`)
          : error);
      });
      req.end();
    });
  }
}

/** Container names and ids only, so an argument cannot reach another API path. */
function safeId(id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) throw new Error(`Not a container name or id: ${id}`);
  return id;
}

/** Docker accepts seconds with nanoseconds. Going through Date would lose the last six digits. */
function toUnix(timestamp: string): string {
  const fraction = /\.(\d+)/.exec(timestamp)?.[1] ?? "0";
  return `${Math.floor(Date.parse(timestamp) / 1000)}.${fraction.padEnd(9, "0")}`;
}

/** Without a TTY, Docker prefixes each chunk with 8 bytes: stream type, three zeros, then the length. */
export function demultiplex(raw: Buffer): string {
  const parts: Buffer[] = [];
  let at = 0;
  while (at + 8 <= raw.length) {
    const length = raw.readUInt32BE(at + 4);
    parts.push(raw.subarray(at + 8, at + 8 + length));
    at += 8 + length;
  }
  return Buffer.concat(parts).toString("utf8");
}

export function explainExit(state: ContainerDetail["State"], memoryLimit = 0): string | undefined {
  if (state.OOMKilled) return "The kernel killed it for going over its memory limit.";
  if (state.Error) return `Docker could not start it: ${state.Error}`;
  switch (state.ExitCode) {
    case 0: return undefined;
    case 125: return "Docker itself failed to run the container.";
    case 126: return "The command was found but could not be executed. Check file permissions and the CPU architecture of the image.";
    case 127: return "The command was not found in the image. Check CMD, ENTRYPOINT and PATH.";
    case 137: return memoryLimit > 0
      ? "It was killed with SIGKILL. The container has a memory limit, so going over it is a likely cause, but Docker did not record that. A docker kill or a stop that timed out look the same."
      : "It was killed with SIGKILL. It has no memory limit of its own, so look for a docker kill, a stop that timed out, or a host that ran out of memory.";
    case 139: return "It crashed with a segmentation fault.";
    case 143: return "It was stopped with SIGTERM, which is what docker stop and most deploys send.";
    default: return "The application exited by itself. Its own log should say why.";
  }
}
