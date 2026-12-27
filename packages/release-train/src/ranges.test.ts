// All repository and package names in these tests are made up. No test uses the network.
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { context, metrics, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import type { Context, ContextManager, MeterProvider, TracerProvider } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAccounts } from "./accounts.ts";
import { hashName } from "./apply.ts";
import { parseArgs, runRanges } from "./cli.ts";
import { buildGraph } from "./graph.ts";
import { callRanges } from "./ranges-procedure.ts";
import { answers, npm, NOW, repo } from "./ranges.fixture.ts";
import type { Answers } from "./ranges.fixture.ts";
import { publicRanges, rangeMisses, rangeReport, rangesOver, rangesSummary, rangeStep } from "./ranges.ts";
import type { RangeReport } from "./ranges.ts";
import type { DepType, Manifest, NpmInfo, RepoSnapshot } from "./types.ts";

const CORE = repo("core-repo", { "": { name: "@ex/core", version: "0.12.0" } });
const core = npm({ "0.11.1": 90, "0.12.0": 1 });
const user = npm({ "1.0.0": 30 });

/** This function gives a published package with one range on @ex/core. */
const withRange = (range: string, type: DepType = "peerDependencies", more: Manifest = {}): RepoSnapshot => repo("user-repo", { "": { name: "@ex/user", version: "1.0.0", [type]: { "@ex/core": range }, ...more } });

function report(repos: RepoSnapshot[], registry: Record<string, NpmInfo> = { "@ex/core": core, "@ex/user": user }): RangeReport {
  return rangeReport({ graph: buildGraph({ owner: "example-owner", repos, npm: registry, now: NOW }), now: NOW });
}

describe("the ranges of a package", () => {
  it("gives a row for a peer range that excludes the newest MINOR", () => {
    const r = report([CORE, withRange("^0.11.1")]);
    expect(r.rows).toEqual([
      { repo: "user-repo", private: false, path: "", name: "@ex/user", dep: "@ex/core", type: "peerDependencies", range: "^0.11.1", source: "main", latest: "0.12.0", step: "minor" },
    ]);
    expect(rangesSummary(r)).toContain("| @ex/user | user-repo | @ex/core | peerDependencies | ^0.11.1 | 0.12.0 | minor |");
  });

  it("gives no row for a peer range that also accepts the newest MINOR", () => {
    const r = report([CORE, withRange("^0.11.1 || ^0.12.0")]);
    expect(r.rows).toEqual([]);
    expect(r.ranges).toBe(1);
    expect(rangesOver(r)).toBe(false);
  });

  it("reads the dev ranges, and not the normal dependencies of a published package", () => {
    expect(report([CORE, withRange("^0.11.1", "devDependencies")]).rows.map((x) => x.type)).toEqual(["devDependencies"]);
    expect(report([CORE, withRange("^0.11.1", "dependencies")]).rows).toEqual([]);
  });

  it("reads the published peer range of a workspace specifier", () => {
    const mono = (latestDeps: NpmInfo["latestDeps"]): RangeReport => {
      const { latestDeps: _, ...bare } = user;
      return report([repo("mono", { "packages/core": { name: "@ex/core", version: "0.12.0" }, "packages/user": { name: "@ex/user", version: "1.0.0", peerDependencies: { "@ex/core": "workspace:^" } } })], {
        "@ex/core": core,
        "@ex/user": latestDeps === undefined ? bare : { ...bare, latestDeps },
      });
    };
    expect(mono({ peerDependencies: { "@ex/core": "^0.11.1" } }).rows).toMatchObject([{ range: "^0.11.1", source: "npm", path: "packages/user" }]);
    expect(mono({ peerDependencies: { "@ex/core": "^0.12.0" } }).rows).toEqual([]);
    const unread = mono(undefined);
    expect(unread.unread).toMatchObject([{ name: "@ex/user" }]);
    expect(rangesOver(unread)).toBe(true);
  });

  it("fails when the npm answer has no version", () => {
    const failed = report([CORE, withRange("^0.11.1")], { "@ex/core": { exists: true, latest: null }, "@ex/user": user });
    expect(failed.rows).toEqual([]);
    expect(failed.unread).toEqual([{ name: "@ex/core", private: false, detail: "npm gave no latest version." }]);
    expect(rangesOver(failed)).toBe(true);
    expect(rangesSummary(failed)).toContain("The gate fails: 2 parts have no read.");
    const absent = report([CORE, withRange("^0.11.1")], { "@ex/core": { exists: false, latest: null }, "@ex/user": user });
    expect(rangesOver(absent)).toBe(true);
  });

  it("fails when an account or a repository has no read, and when the run compared no range", () => {
    const good = report([CORE, withRange("^0.12.0")]);
    expect(rangesOver(good)).toBe(false);
    expect(rangesOver({ ...good, noRead: ["other-owner"] })).toBe(true);
    expect(rangesOver({ ...good, skipped: 1 })).toBe(true);
    expect(rangesOver({ ...good, ranges: 0 })).toBe(true);
  });

  it("lists a specifier with no range, and keeps a second copy and the tag latest out", () => {
    const r = report([
      CORE,
      repo("user-repo", {
        "": { name: "@ex/user", version: "1.0.0", devDependencies: { "@ex/core": "github:example-owner/core-repo#abc" } },
      }),
    ]);
    expect(r.noRange).toMatchObject([{ dep: "@ex/core", spec: "github:example-owner/core-repo#abc" }]);
    expect(report([CORE, withRange("latest", "devDependencies")])).toMatchObject({ rows: [], noRange: [] });
    const copy = { devDependencies: { "@ex/core": "^0.12.0", "core-base": "npm:@ex/core@0.11.1" } };
    expect(report([CORE, withRange("^0.12.0", "devDependencies", copy)]).rows).toEqual([]);
  });

  it("lists an exact range that its repository keeps on purpose apart from the rows", () => {
    const keep = { releaseTrain: { keep: { "": { "@ex/core": "The base arm of a bench." } } } };
    const r = report([CORE, withRange("0.11.1", "devDependencies", keep)]);
    expect(r.rows).toEqual([]);
    expect(r.kept).toMatchObject([{ range: "0.11.1", reason: "The base arm of a bench." }]);
  });
});

describe("the exclusion rule", () => {
  it.each([
    ["^0.11.1", "0.12.0", true],
    ["^0.11.1 || ^0.12.0", "0.12.0", false],
    ["^0.11.1 || ^0.13.0", "0.12.0", true],
    ["^0.13.0", "0.12.0", false],
    ["*", "0.12.0", false],
    ["1.2.0", "1.2.1", true],
  ])("%s against %s gives %s", (range, version, misses) => {
    expect(rangeMisses(range, version)).toBe(misses);
  });

  it.each([
    ["^1.4.0", "2.0.0", "major"],
    ["^0.11.1", "0.12.0", "minor"],
    ["~1.4.0", "1.5.0", "minor"],
    ["1.4.0", "1.4.1", "patch"],
  ])("%s against %s is a %s step", (range, version, step) => {
    expect(rangeStep(range, version)).toBe(step);
  });
});

describe("the public report", () => {
  it("shows a private repository only as a hash, and has no name, range or version of it", () => {
    const secret = repo("secret-repo", { "": { name: "@ex/secret", version: "1.0.0", peerDependencies: { "@ex/core": "^0.11.1" } } }, true);
    const shown = publicRanges(report([CORE, secret], { "@ex/core": core, "@ex/secret": user }), "key");
    expect(shown.rows).toHaveLength(1);
    expect(shown.rows[0]?.repo).toBe(hashName("secret-repo", "key"));
    for (const text of [JSON.stringify(shown), rangesSummary(shown)]) {
      for (const word of ["secret", "^0.11.1", "@ex/core"]) expect(text).not.toContain(word);
    }
  });
});

describe("the command ranges", () => {
  const out: string[] = [];
  const err: string[] = [];
  beforeEach(() => {
    out.length = 0;
    err.length = 0;
    vi.stubEnv("GITHUB_ACTIONS", "");
    vi.stubEnv("GH_TOKENS", "");
    vi.stubEnv("GITHUB_STEP_SUMMARY", "");
    vi.stubEnv("RELEASE_TRAIN_HASH_KEY", "example-key");
    vi.spyOn(process.stdout, "write").mockImplementation((text) => (out.push(String(text)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((text) => (err.push(String(text)), true));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const args = ["ranges", "--owner", "example-owner", "--also-owner", "", "--gate", "--now", NOW.toISOString()];
  const run = (a: Answers, more: string[] = [], calls: string[] = []): Promise<number> => runRanges(parseArgs([...args, ...more]), { fetch: answers(a, calls), token: "example-token" });
  const good: Answers = { repos: [CORE, withRange("^0.11.1")], npm: { "@ex/core": core, "@ex/user": user } };

  it("prints each row, and reads no lockfile and no pull request", async () => {
    const calls: string[] = [];
    expect(await run(good, ["--json"], calls)).toBe(0);
    expect((JSON.parse(out.join("")) as RangeReport).rows).toMatchObject([{ dep: "@ex/core", range: "^0.11.1", latest: "0.12.0" }]);
    expect(calls.filter((url) => /pnpm-lock|\/pulls|\/check-runs/.test(url))).toEqual([]);
  });

  it("does not pass when npm gives no answer", async () => {
    expect(await run({ ...good, npm: { ...good.npm, "@ex/core": 410 } })).toBe(1);
    expect(out.join("")).toContain("@ex/core: npm gave no latest version.");
  });

  it("does not pass when GitHub gives no answer, also with no gate", async () => {
    const o = parseArgs(args.filter((x) => x !== "--gate"));
    expect(await runRanges(o, { fetch: async () => new Response("{}", { status: 401 }), token: "example-token" })).toBe(1);
    expect(err.join("")).toContain("401");
  });

  it("prints no name of a private repository, in the output and in the log", async () => {
    const secret = repo("secret-repo", { "": { name: "@ex/secret", version: "1.0.0", peerDependencies: { "@ex/core": "^0.11.1" } } }, true);
    const a: Answers = { repos: [CORE, secret], npm: { "@ex/core": core, "@ex/secret": 410 } };
    await run(a);
    await run(a, ["--json"]);
    expect([...out, ...err].join("")).not.toContain("secret");
  });

  it("masks each private name in GitHub Actions, but not on stdout, in the file or in the job summary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ranges-"));
    try {
      vi.stubEnv("GITHUB_ACTIONS", "true");
      vi.stubEnv("GITHUB_STEP_SUMMARY", join(dir, "summary.md"));
      const secret = repo("secret-repo", { "": { name: "@ex/secret", version: "1.0.0", peerDependencies: { "@ex/core": "^0.11.1" } } }, true);
      expect(await run({ repos: [CORE, secret], npm: { "@ex/core": core, "@ex/secret": user } }, ["--out", join(dir, "ranges.json")])).toBe(0);
      expect(err.join("")).toContain("::add-mask::secret-repo\n");
      const files = ["summary.md", "ranges.json"].map((file) => readFileSync(join(dir, file), "utf8"));
      expect(files[0]).toContain("1 range excludes the newest version");
      for (const text of [...files, out.join("")]) expect(text).not.toContain("secret");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("does not start in GitHub Actions with no hash key", async () => {
    vi.stubEnv("GITHUB_ACTIONS", "true");
    vi.stubEnv("RELEASE_TRAIN_HASH_KEY", "");
    expect(await run(good)).toBe(2);
  });
});

describe("the telemetry of the procedure", () => {
  const spans: { name: string; attributes: Record<string, unknown>; status?: unknown; ended: boolean }[] = [];
  const points: { metric: string; value: number; attributes: Record<string, unknown> }[] = [];

  beforeEach(() => {
    spans.length = 0;
    points.length = 0;
    const store = new AsyncLocalStorage<Context>();
    const manager: ContextManager = {
      active: () => store.getStore() ?? ROOT_CONTEXT,
      with: (ctx, fn, self, ...rest) => store.run(ctx, () => fn.call(self as ThisParameterType<typeof fn>, ...rest)),
      bind: (_ctx, target) => target,
      enable: () => manager,
      disable: () => manager,
    };
    const startSpan = (name: string): unknown => {
      const span = { name, attributes: {} as Record<string, unknown>, ended: false } as (typeof spans)[number];
      spans.push(span);
      const api = {
        spanContext: () => ({ traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: 1 }),
        setAttribute: (key: string, value: unknown) => ((span.attributes[key] = value), api),
        setAttributes: (more: Record<string, unknown>) => (Object.assign(span.attributes, more), api),
        setStatus: (status: unknown) => ((span.status = status), api),
        addEvent: () => api,
        recordException: () => undefined,
        updateName: () => api,
        isRecording: () => true,
        end: () => void (span.ended = true),
      };
      return api;
    };
    const record = (metric: string) => ({ record: (value: number, attributes: Record<string, unknown> = {}) => void points.push({ metric, value, attributes }) });
    context.setGlobalContextManager(manager);
    trace.setGlobalTracerProvider({ getTracer: () => ({ startSpan }) } as unknown as TracerProvider);
    metrics.setGlobalMeterProvider({ getMeter: () => ({ createGauge: record, createHistogram: record }) } as unknown as MeterProvider);
  });
  afterEach(() => {
    context.disable();
    trace.disable();
    metrics.disable();
  });
  const call = (fetch: ReturnType<typeof answers>): Promise<RangeReport> =>
    callRanges({ owner: "example-owner", publicOnly: true, now: NOW.toISOString() }, { accounts: runAccounts("example-owner", "example-token"), fetch });

  it("makes one span with the counts, a gauge for each state and a duration", async () => {
    await call(answers({ repos: [CORE, withRange("^0.11.1")], npm: { "@ex/core": core, "@ex/user": user } }));
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ ended: true, attributes: { "release_train.ranges.compared": 1, "release_train.ranges.missed": 1, "release_train.ranges.unread": 0, "release_train.ranges.pass": true } });
    expect(spans[0]?.name).toContain("train.ranges");
    expect(points.filter((p) => p.metric === "release_train.ranges").map((p) => [p.attributes["state"], p.value])).toEqual([["compared", 1], ["missed", 1], ["unread", 0]]);
    expect(points.filter((p) => p.metric === "release_train.procedure.duration")).toMatchObject([{ attributes: { "rpc.method": "train.ranges", outcome: "ok" } }]);
  });

  it("gives a failed call the outcome error", async () => {
    await expect(call(async () => new Response("{}", { status: 401 }))).rejects.toThrow("401");
    expect(spans[0]).toMatchObject({ ended: true, status: { code: 2 } });
    expect(points).toMatchObject([{ metric: "release_train.procedure.duration", attributes: { outcome: "error" } }]);
  });
});
