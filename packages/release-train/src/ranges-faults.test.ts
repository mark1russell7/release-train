// The faults, the limits and the telemetry of the command `ranges`. All names are made up. No test uses the network.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAccounts } from "./accounts.ts";
import { requestLimit, RequestStop } from "./budget.ts";
import { parseArgs, runRanges } from "./cli.ts";
import type { FetchFn } from "./collect.ts";
import { captureSignals } from "./fixtures/telemetry.ts";
import type { Capture } from "./fixtures/telemetry.ts";
import { callRanges } from "./ranges-procedure.ts";
import { openRangeReads } from "./ranges-reads.ts";
import { answers, npm, NOW, repo } from "./ranges.fixture.ts";
import type { Answers } from "./ranges.fixture.ts";
import { rangesOver, rangesSummary } from "./ranges.ts";
import type { RangeReport } from "./ranges.ts";
import type { NpmInfo, RepoSnapshot } from "./types.ts";

const KIT = repo("kit-repo", { "": { name: "@ex/kit", version: "0.75.1" } });
const app = (range: string, name = "app-repo", dep = "@ex/kit"): RepoSnapshot => repo(name, { "": { name, private: true, dependencies: { [dep]: range } } });
const kit = (age: number): NpmInfo => npm({ "0.74.1": 60, "0.75.0": 20, "0.75.1": age });
const LOG = (kind75: string): string => `# @ex/kit\n\n## 0.75.1\n\n### Patch Changes\n\n- abc1234: The kit draws the border again.\n\n## 0.75.0\n\n### ${kind75} Changes\n\n- abc1235: The theme has a new form.\n`;
const base: Answers = { repos: [KIT, app("^0.74.1")], npm: { "@ex/kit": kit(4) }, files: { "kit-repo/CHANGELOG.md": LOG("Minor") } };
const EVERY = [{ repo: "*" }];
/** A failed read of GitHub gets one try in these tests, so no test waits. */
const call = (a: Answers, fetch: FetchFn = answers(a)): Promise<RangeReport> =>
  callRanges({ owner: "example-owner", publicOnly: true, now: NOW.toISOString(), apps: EVERY, holds: { holds: [], faults: [] } }, { accounts: runAccounts("example-owner", "example-token"), fetch, retry: { attempts: 1 } });

describe("what a range misses", () => {
  it.each([
    ["a break", { "kit-repo/CHANGELOG.md": LOG("Minor") }, "break", "0.75.1"],
    ["only repairs, and then the version 0.75.0 is the oldest one", { "kit-repo/CHANGELOG.md": LOG("Patch") }, "repair", "0.75.0"],
    ["unknown, when the package has no change notes", {}, "unknown", "0.75.1"],
  ])("is %s", async (_, files, missing, version) => {
    const r = await call({ ...base, files });
    expect(r.rows).toMatchObject([{ dep: "@ex/kit", missing, repair: { version } }]);
    expect(r.unread).toEqual([]);
    expect(rangesSummary(r)).toContain(`| minor | ${{ break: "a break", repair: "only repairs", unknown: "unknown" }[missing]} | ${version}, `);
  });

  it("fails for a repair of four days ago in the version 0.75.0, and passes when that version is a break", async () => {
    const a = { ...base, npm: { "@ex/kit": npm({ "0.74.1": 60, "0.75.0": 4 }) } };
    expect(rangesOver(await call({ ...a, files: { "kit-repo/CHANGELOG.md": LOG("Patch") } }))).toBe(true);
    expect(rangesOver(await call({ ...a, files: { "kit-repo/CHANGELOG.md": LOG("Minor") } }))).toBe(false);
  });

  it("reads the change notes only of a package with a row", async () => {
    const calls: string[] = [];
    await call(base, answers({ ...base, repos: [KIT, app("^0.75.0")] }, calls));
    expect(calls.filter((url) => url.includes("CHANGELOG"))).toEqual([]);
  });

  it("gives the oldest repair first, and a row with no repair last", async () => {
    const more = { "@ex/new": npm({ "0.1.0": 30, "0.2.0": 9 }), "@ex/old": npm({ "0.1.0": 90, "0.2.1": 50 }) };
    const homes = Object.keys(more).map((name) => repo(name.slice(4), { "": { name, version: "0.2.0" } }));
    const r = await call({ ...base, repos: [KIT, ...homes, app("^0.1.0", "a-repo", "@ex/new"), app("^0.74.1", "b-repo"), app("^0.1.0", "c-repo", "@ex/old")], npm: { ...base.npm, ...more } });
    expect(r.rows.map((x) => [x.repo, x.repair?.ageDays ?? null])).toEqual([["c-repo", 50], ["b-repo", 4], ["a-repo", null]]);
  });
});

describe("a read that fails", () => {
  it.each<[string, Partial<Answers>, string]>([
    ["a manifest that does not parse", { files: { "app-repo/package.json": "{ \"name\": " } }, "app-repo: The package.json is not valid JSON."],
    ["a manifest of the workspace that does not parse", { files: { "app-repo/packages/web/package.json": "<<<<<<< main" } }, "app-repo/packages/web: The package.json is not valid JSON."],
    ["a git tree that is too large", { truncated: ["app-repo"] }, "app-repo: The git tree is too large"],
    ["a package that is gone from npm", { npm: {} }, "@ex/kit: npm has no package of this name."],
    ["a package with no answer from npm", { npm: { "@ex/kit": 503 } }, "@ex/kit: npm gave no latest version."],
    ["change notes with no answer", { files: { "kit-repo/CHANGELOG.md": 503 } }, "@ex/kit: The read of its CHANGELOG.md failed."],
  ])("fails the gate and says so: %s", async (_, more, line) => {
    // The repair is new, so only the lost read can fail the gate.
    const a: Answers = { ...base, npm: { "@ex/kit": kit(1) }, ...more };
    const r = await call(a);
    expect(rangesSummary(r)).toContain(`- ${line}`);
    expect(rangesSummary(r)).toContain("The gate fails: ");
    expect(rangesOver(r)).toBe(true);
    expect(rangesOver(await call({ ...base, npm: { "@ex/kit": kit(1) } }))).toBe(false);
  });

  it("gives no row for a workspace range, and reads the range of an alias", async () => {
    const mono = repo("mono", { "": { name: "mono", private: true }, "packages/kit": { name: "@ex/kit", version: "0.75.1" }, "packages/web": { name: "web", private: true, dependencies: { "@ex/kit": "workspace:^" } } });
    const linked = await call({ ...base, repos: [mono, app("^0.75.0")], files: {} });
    expect(linked).toMatchObject({ rows: [], unread: [], noRange: [], ranges: 1 });
    const alias = await call({ ...base, repos: [KIT, app("npm:@ex/kit@^0.74.1", "app-repo", "kit-old")] });
    expect(alias.rows).toMatchObject([{ dep: "@ex/kit", range: "^0.74.1", over: true }]);
  });
});

describe("the reads of the command", () => {
  const out: string[] = [];
  const err: string[] = [];
  let dir = "";
  beforeEach(() => {
    out.length = 0;
    err.length = 0;
    dir = mkdtempSync(join(tmpdir(), "ranges-"));
    writeFileSync(join(dir, "apps.json"), JSON.stringify({ apps: EVERY }));
    for (const name of ["GITHUB_ACTIONS", "GH_TOKENS", "GITHUB_STEP_SUMMARY"]) vi.stubEnv(name, "");
    vi.stubEnv("RELEASE_TRAIN_HASH_KEY", "example-key");
    vi.stubEnv("RELEASE_TRAIN_KEPT_KEY", "example-secret-of-the-seal-0123456789");
    vi.spyOn(process.stdout, "write").mockImplementation((text) => (out.push(String(text)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((text) => (err.push(String(text)), true));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const run = (a: Answers, more: string[] = [], calls: string[] = []): Promise<number> =>
    runRanges(parseArgs(["ranges", "--owner", "example-owner", "--also-owner", "", "--gate", "--apps", join(dir, "apps.json"), "--now", NOW.toISOString(), ...more]), { fetch: answers(a, calls), token: "example-token" });
  const good: Answers = { ...base, npm: { "@ex/kit": kit(1) }, tagged: true };

  it("stops with exit code 1 and no report when the run sent its most requests", async () => {
    const calls: string[] = [];
    expect(await run(good, ["--max-requests", "3"], calls)).toBe(1);
    expect(calls).toHaveLength(3);
    expect(out).toEqual([]);
    expect(err.join("")).toContain("The run sent its most requests, 3, so it stops with no result.");
    expect(await run(good, ["--max-requests", "100"])).toBe(0);
  });

  it("stops with exit code 1 and no report when the connection to npm breaks", async () => {
    const inner = answers(good);
    const broken: FetchFn = async (url, init) => (url.startsWith("https://registry.npmjs.org/") ? Promise.reject(new TypeError("fetch failed")) : inner(url, init));
    expect(await runRanges(parseArgs(["ranges", "--owner", "example-owner", "--also-owner", "", "--now", NOW.toISOString()]), { fetch: broken, token: "example-token" })).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("")).toContain("GET /@ex/kit: fetch failed");
  });

  it("refuses a limit that is not a whole number above 0", () => {
    for (const text of ["0", "1.5", "many"]) expect(() => parseArgs(["ranges", "--max-requests", text])).toThrow("--max-requests");
  });

  it("keeps the answers for the next run, which reads no file again and gives the same report", async () => {
    const kept = ["--kept", join(dir, "kept.sealed"), "--json"];
    const [first, second, third]: [string[], string[], string[]] = [[], [], []];
    expect(await run(good, kept, first)).toBe(0);
    expect(await run(good, kept, second)).toBe(0);
    expect(out[1]).toBe(out[0]);
    expect(first.some((url) => url.includes("/git/blobs/"))).toBe(true);
    expect(second.filter((url) => url.includes("/git/blobs/"))).toEqual([]);
    const line = err.filter((text) => text.startsWith("requests: ")).at(-1);
    expect(line).toContain(`${second.length} of at most`);
    // GitHub and npm each answer 304, except for the token and the lists that have no kept answer.
    expect(Number(/, (\d+) with no new content/.exec(line ?? "")?.[1])).toBeGreaterThanOrEqual(3);
    // A new version changes the answer of npm, and the kept answer does not hide it.
    expect(await run({ ...good, npm: { "@ex/kit": kit(4) } }, kept, third)).toBe(1);
  });

  it("keeps no answer with no secret, and the file has no name of a repository", async () => {
    const path = join(dir, "kept.sealed");
    await run(good, ["--kept", path]);
    expect(statSync(path).size).toBeGreaterThan(0);
    expect(readFileSync(path).includes("app-repo")).toBe(false);
    vi.stubEnv("RELEASE_TRAIN_KEPT_KEY", "");
    expect(await run(good, ["--kept", join(dir, "none.sealed")])).toBe(0);
    expect(err.join("")).toContain("kept answers: off, because the seal has no secret");
    expect(() => statSync(join(dir, "none.sealed"))).toThrow();
  });

  it("says so when the seal fails, and gives the result of the check", async () => {
    expect(await run(good, ["--kept", join(dir, "no-folder", "kept.sealed")])).toBe(0);
    expect(err.join("")).toContain("kept answers: the seal failed");
  });
});

describe("the limit of requests", () => {
  it("counts each request and each 304, and sends none over the limit", async () => {
    let sent = 0;
    const limit = requestLimit(async () => new Response(null, { status: ++sent === 2 ? 304 : 204 }), 2);
    await limit.fetch("https://example.test/a");
    await limit.fetch("https://example.test/b");
    await expect(limit.fetch("https://example.test/c")).rejects.toThrow(RequestStop);
    expect([sent, limit.sent(), limit.unchanged()]).toEqual([2, 2, 1]);
  });

  it("holds the requests to npm too", async () => {
    const reads = await openRangeReads({ fetch: async () => new Response("{}"), maxRequests: 1, need: 0, part: 1, maxWaitMs: 0, secret: "", log: () => {} });
    await reads.fetch("https://registry.npmjs.org/@ex%2fkit");
    await expect(reads.fetch("https://registry.npmjs.org/@ex%2fcore")).rejects.toThrow("most requests, 1,");
  });
});

describe("the telemetry of what the ranges miss", () => {
  let capture: Capture;
  beforeEach(() => {
    capture = captureSignals();
  });
  afterEach(() => capture.stop());
  const points = (metric: string): unknown[] => capture.points.filter((p) => p.metric === metric).map((p) => [p.attributes["kind"], p.value]);

  it("gives the count of the rows by kind and the highest age, and a warning in the span of the call", async () => {
    await call(base);
    expect(points("release_train.ranges.missed")).toEqual([["repair", 0], ["feature", 0], ["break", 1], ["unknown", 0]]);
    expect(points("release_train.ranges.oldest_repair")).toEqual([[undefined, 4]]);
    expect(capture.spans[0]).toMatchObject({ attributes: { "release_train.ranges.oldest_repair": 4, "release_train.ranges.pass": false } });
    expect(capture.records).toMatchObject([{ record: { body: "The check of the ranges fails." }, span: capture.spans[0]?.name }]);
    expect(JSON.stringify(capture.records)).not.toMatch(/app-repo|@ex\/kit/);
  });

  it("gives no age when no range misses a repair", async () => {
    await call({ ...base, repos: [KIT, app("^0.75.0")] });
    expect(points("release_train.ranges.oldest_repair")).toEqual([]);
    expect(capture.records).toMatchObject([{ record: { body: "The check of the ranges passes." } }]);
  });

  it("writes a stop as an error record with no text of the error", async () => {
    await expect(call(base, async () => new Response("{}", { status: 401 }))).rejects.toThrow("401");
    expect(capture.records).toMatchObject([{ record: { body: "The check of the ranges stopped.", attributes: { "error.type": "HttpError" } }, span: capture.spans[0]?.name }]);
    expect(JSON.stringify(capture.records)).not.toContain("401");
  });
});
