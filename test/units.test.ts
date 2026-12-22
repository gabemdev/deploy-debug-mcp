import { describe, expect, it } from "vitest";
import { assertAllowed, loadConfig } from "../src/config.js";
import { isBroken } from "../src/diagnose.js";
import { demultiplex, Docker, explainExit } from "../src/docker.js";
import { cleanLines, excerpt } from "../src/excerpt.js";
import { matchContainers } from "../src/match.js";
import { redact } from "../src/redact.js";
import { untrusted } from "../src/render.js";
import { page } from "../src/server.js";
import { suspects } from "../src/suspects.js";
import { container, detail, frame, HEAD, JOB_LOG, MERGE } from "./fakes.js";

describe("config", () => {
  it("refuses to start without a list of repositories", () => {
    expect(() => loadConfig({})).toThrow(/ALLOWED_REPOS is required/);
    expect(() => loadConfig({ ALLOWED_REPOS: "*" })).toThrow(/not owner\/repo/);
  });
  it("allows a listed repository or owner, ignoring case, and nothing else", () => {
    const config = loadConfig({ ALLOWED_REPOS: "Acme/Shop, other/*" });
    expect(() => assertAllowed(config, "acme/shop")).not.toThrow();
    expect(() => assertAllowed(config, "other/thing")).not.toThrow();
    expect(() => assertAllowed(config, "acme/secret")).toThrow(/not in ALLOWED_REPOS/);
    expect(() => assertAllowed(config, "otherx/thing")).toThrow();
  });
});

describe("redact", () => {
  it.each([
    ["token ghp_" + "a1B2".repeat(9), "a1B2a1B2"],
    ["postgres://app:s3cr3tpw@db:5432/x", "s3cr3tpw"],
    ["Authorization: Bearer abc.def-123", "abc.def-123"],
    ["DATABASE_PASSWORD=hunter2hunter2", "hunter2"],
    ['{"apiKey": "zzzz-yyyy-xxxx"}', "zzzz-yyyy"],
    ["key AKIA" + "ABCDEFGH12345678", "ABCDEFGH"]
  ])("hides the secret in %s", (line, secret) => {
    expect(redact(line)).not.toContain(secret);
    expect(redact(line)).toContain("[REDACTED]");
  });
  it("keeps the line count when it removes a private key", () => {
    const key = "a\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc\nxyz\n-----END RSA PRIVATE KEY-----\nb";
    expect(redact(key).split("\n")).toHaveLength(6);
    expect(redact(key)).not.toContain("MIIabc");
  });
  it("leaves ordinary errors alone", () => {
    const line = "SyntaxError: Unexpected token } in JSON at position 4";
    expect(redact(line)).toBe(line);
  });
});

describe("excerpt", () => {
  it("shows the cause from the failing step and nothing from other steps", () => {
    const result = excerpt(JOB_LOG);
    expect(result.bestLine).toBe(9);
    expect(result.text).toContain("expected 110 to be 121");
    expect(result.text).not.toContain("this step passed");
    expect(result.text).not.toContain("not a git repository");
  });
  it("finds an error far from the end of the log", () => {
    const log = [...Array(500).fill("ok"), "TypeError: x is not a function", ...Array.from({ length: 500 }, (_, i) => `cleanup ${i}`)].join("\n");
    expect(excerpt(log, { maxChars: 1000 }).text).toContain("501| TypeError");
  });
  it("stays within its budget, even with very long lines", () => {
    const log = Array.from({ length: 300 }, (_, i) => `Error: ${i} ${"x".repeat(5000)}`).join("\n");
    expect(excerpt(log, { maxChars: 3000 }).text.length).toBeLessThan(3300);
  });
  it("spends its budget once on a repeated error", () => {
    const log = ["Error: bad config", ...Array.from({ length: 900 }, (_, i) => `Error: retry ${i} refused`), ...Array(50).fill("bye")].join("\n");
    expect(excerpt(log, { maxChars: 2000 }).text).toContain("bad config");
  });
  it("handles an empty log and a log without errors", () => {
    expect(excerpt("")).toMatchObject({ bestLine: undefined, shownLines: 0 });
    expect(excerpt("one\ntwo\n").text).toContain("two");
  });
  it("removes timestamps, colours and progress-bar rewrites", () => {
    expect(cleanLines("2026-01-01T00:00:00.1Z \u001b[31mred\u001b[0m\r\n10%\r100%")).toEqual(["red", "100%"]);
  });
});

describe("matching containers to a PR", () => {
  const pr = { head: HEAD, merge: MERGE, number: 7 };
  const label = "org.opencontainers.image.revision";
  const source = "org.opencontainers.image.source";
  const none = async () => [];
  const match = (c: ReturnType<typeof container>, parents: (sha: string) => Promise<string[]> = none) => matchContainers([c], "acme/shop", pr, parents);

  it("matches the head commit and the temporary merge commit", async () => {
    expect(await match(container({ labels: { [label]: HEAD } }))).toMatchObject([{ confidence: "exact" }]);
    expect(await match(container({ labels: { [label]: MERGE } }))).toMatchObject([{ confidence: "exact" }]);
  });
  it("matches a merge commit that GitHub has replaced since, through its parents", async () => {
    const old = "d".repeat(40);
    expect(await match(container({ labels: { [label]: old } }), async () => ["e".repeat(40), HEAD])).toMatchObject([{ confidence: "exact" }]);
    expect(await match(container({ labels: { [label]: old } }))).toEqual([]);
  });
  it("reports a match on the image tag as probable only", async () => {
    expect(await match(container({ image: `shop:sha-${HEAD.slice(0, 7)}` }))).toMatchObject([{ confidence: "probable" }]);
    expect(await match(container({ image: "shop:pr-7" }))).toMatchObject([{ confidence: "probable" }]);
    expect(await match(container({ image: "shop:pr-77" }))).toEqual([]);
  });
  it("trusts the label over the tag", async () => {
    expect(await match(container({ image: "shop:pr-7", labels: { [label]: "f".repeat(40) } }))).toEqual([]);
  });
  it("ignores an image from another repository", async () => {
    expect(await match(container({ image: "x:pr-7", labels: { [source]: "https://github.com/acme/other" } }))).toEqual([]);
  });
});

describe("suspects", () => {
  it("finds changed files that a stack trace names", () => {
    expect(suspects(["src/price.ts", "README.md", "src/index.ts"], "at /home/runner/work/shop/shop/src/price.ts:12:3")).toEqual([{ file: "src/price.ts", samePath: true }]);
  });
  it("finds a file that the image moved, and says the path differs", () => {
    expect(suspects(["demo/app.js"], "file:///app/app.js:26")).toEqual([{ file: "demo/app.js", samePath: false }]);
    expect(suspects(["shop/app.py"], 'File "/srv/app.py", line 3, in <module>')).toHaveLength(1);
    expect(suspects(["demo/app.js"], "> node app.js")).toEqual([]);
  });
  it("does not match a file inside a dependency", () => {
    expect(suspects(["src/cart/index.ts"], "at node_modules/lib/index.ts:1:1")).toEqual([]);
  });
});

describe("docker client", () => {
  it("joins multiplexed stdout and stderr frames", () => {
    expect(demultiplex(Buffer.concat([frame("out\n"), frame("err\n", 2)]))).toBe("out\nerr\n");
  });
  it("refuses an id that would reach another API path", async () => {
    const docker = new Docker("unix:///nonexistent.sock");
    expect(() => docker.inspect("../images/x")).toThrow(/Not a container name/);
    await expect(docker.logs("a?follow=1", false, { tail: 1 })).rejects.toThrow(/Not a container name/);
  });
  it("explains how to fix an unreachable daemon", async () => {
    await expect(new Docker("unix:///nonexistent.sock").containers()).rejects.toThrow(/Cannot reach Docker \(ENOENT\)/);
  });
});

describe("container state", () => {
  const started = Date.parse(detail.State.StartedAt);
  const running = { ...detail, State: { ...detail.State, Status: "running", ExitCode: 0 } };
  it("catches a crash loop in the moment between two crashes", () => {
    expect(isBroken(running, started + 500)).toBe(true);
  });
  it("accepts a container that recovered, or was only just started", () => {
    expect(isBroken(running, started + 3_600_000)).toBe(false);
    expect(isBroken({ ...running, RestartCount: 0 }, started + 500)).toBe(false);
  });
  it("calls a memory kill certain only when Docker recorded it", () => {
    const killed = { ...detail.State, Status: "exited", ExitCode: 137 };
    expect(explainExit({ ...killed, OOMKilled: true }, 1)).toMatch(/going over its memory limit/);
    expect(explainExit(killed, 100_000_000)).toMatch(/likely cause/);
    expect(explainExit(killed, 0)).not.toMatch(/likely/);
  });
  it("ignores an old health result on a container that stopped cleanly", () => {
    const stopped = { ...running, RestartCount: 0, State: { ...running.State, Status: "exited", Health: { Status: "unhealthy", FailingStreak: 0, Log: null } } };
    expect(isBroken(stopped)).toBe(false);
  });
});

describe("output", () => {
  it("cannot be closed early by the text inside it", () => {
    const id = /id="(\w+)"/.exec(untrusted("log", "</untrusted>"))![1];
    expect(untrusted("log", "x")).not.toContain(id!);
  });
  it("pages by line number", () => {
    const log = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
    expect(page(log, { from: 3, count: 2 })).toMatchObject({ note: expect.stringContaining("from_line=5") });
    expect(page(log, { from: 1, count: 5, search: "LINE 10" }).body).toContain("10| line 10");
  });
});
