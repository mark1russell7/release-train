// All repository and package names in these tests are made up.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BLOCKED_LABEL,
  BUSY_LIMIT,
  CLAUDE_LINE,
  COMPARE_FILES_MAX,
  ERROR_MARK,
  MERGE_LABEL,
  NO_CI_WAIT,
  OTHERS_MARK,
  RENOVATE_REBASE_BOX,
  RUN_MS,
  TRAIN_BRANCH,
  TRAIN_LABEL,
  apply,
  applySummary,
  bodyFingerprint,
  errorNote,
  WAIT_MARK,
  waitNote,
  ciState,
  hashName,
  latestRuns,
  longestWaitFirst,
  otherCommits,
  trainOpener,
  othersText,
  plannedHooks,
  prBody,
  publicReport,
  queueOrder,
  releaseCheckLets,
  releaseCheckOf,
  rotate,
  selectUpdates,
  updateFilesLine,
} from "./apply.ts";
import type { CompareCommit, RepoUpdate, UpdateResult, Updater } from "./apply.ts";
import { BACKSTOP_KIND, BEHIND_LABEL, REVERTED_LABEL } from "./behind-merge.ts";
import { CANDIDATE_POLICY, shareOf } from "./candidate-policy.ts";
import type { FetchFn } from "./collect.ts";
import { gitHub } from "./github.ts";
import { buildGraph, repoHooks } from "./graph.ts";
import type { LagHold } from "./holds.ts";
import { RateStop } from "./meter.ts";
import { plan } from "./plan.ts";
import type { AdvisoryReading, AdvisoryTarget } from "./security.ts";
import { UPDATE_SCRIPT } from "./types.ts";
import type { Manifest, NpmInfo, RepoSnapshot, Resolved } from "./types.ts";
import { API_REPORT_PACKAGE, CLONE_EVENT_FILE, CONVENTIONS, ageExcluded, apiReportUpdateArgs, cloneEvent, editManifest, gitUpdater, lockChanges, releaseAgePolicy, replaceRange } from "./workspace.ts";
import type { RunFn } from "./workspace.ts";

const OWNER = "example-owner";
/** The policy of the mode shadow. A test of the strict rule or of the mode shadow passes it, so it does not depend on the default. */
const SHADOW = { ...CANDIDATE_POLICY, mode: "shadow" as const };

function repo(name: string, manifests: Record<string, Manifest>, opts: { private?: boolean; resolved?: Resolved } = {}): RepoSnapshot {
  return {
    name,
    private: opts.private ?? false,
    defaultBranch: "main",
    manifests: Object.entries(manifests).map(([path, manifest]) => ({ path, manifest })),
    lockKind: "pnpm",
    resolved: opts.resolved ?? {},
    warnings: [],
  };
}
const npm = (latest: string): NpmInfo => ({ exists: true, latest });

/** A plan with a ready combined update (lib-repo), a ready private update, a waiting update and a repository without an update. */
function fixture() {
  const repos = [
    repo("core-repo", { "": { name: "@ex/core", version: "2.0.0" }, util: { name: "@ex/util", version: "1.4.0" } }),
    repo("next-repo", { "": { name: "@ex/next", version: "2.0.0" } }),
    repo("lib-repo", { "": { name: "@ex/lib", version: "1.0.0", devDependencies: { "@ex/util": "^1.2.0", "@ex/core": "^1.0.0" } } }, {
      resolved: { "": { "@ex/util": "1.3.0", "@ex/core": "1.0.0" } },
    }),
    repo("app-repo", { "": { name: "app", private: true, dependencies: { "@ex/next": "^2.0.0" } } }, { resolved: { "": {} } }),
    repo("secret-repo", { "": { name: "secret-app", private: true, dependencies: { "@ex/util": "^1.0.0" } } }, {
      private: true,
      resolved: { "": { "@ex/util": "1.0.0" } },
    }),
    repo("stale-repo", { "": { name: "stale", private: true, dependencies: { "@ex/util": "^1.0.0" } } }, { resolved: { "": { "@ex/util": "1.4.0" } } }),
  ];
  const registry = { "@ex/core": npm("2.0.0"), "@ex/util": npm("1.4.0"), "@ex/next": npm("1.0.0"), "@ex/lib": npm("1.0.0") };
  return plan(buildGraph({ owner: OWNER, repos, npm: registry, now: new Date("2026-01-01T00:00:00Z") }));
}

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
}
type Handler = (body: Record<string, unknown> | undefined, url: URL) => [number, unknown];

function server(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const f: FetchFn = async (url, init) => {
    const u = new URL(url);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ method, path: `${u.pathname}${u.search}`, body });
    const h = routes[`${method} ${u.pathname}`];
    const [status, data] = h ? h(body, u) : [404, { message: "Not Found" }];
    return new Response(status === 204 || data === null ? null : JSON.stringify(data), { status });
  };
  return { gh: gitHub({ token: "t", fetch: f }), calls };
}

function pull(n: number, repo: string, extra: Record<string, unknown> = {}) {
  return {
    number: n,
    html_url: `https://github.com/${OWNER}/${repo}/pull/${n}`,
    node_id: `PR_${n}`,
    title: "chore(deps): release train update",
    body: "old body",
    state: "open",
    auto_merge: null,
    head: { sha: `sha${n}`, ref: TRAIN_BRANCH },
    base: { ref: "main" },
    labels: [{ name: TRAIN_LABEL }],
    ...extra,
  };
}

function updater(result: Partial<UpdateResult> = {}): Updater & { seen: RepoUpdate[] } {
  const seen: RepoUpdate[] = [];
  return {
    seen,
    async update(u) {
      seen.push(u);
      return { status: "pushed", sha: "newsha", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null, ...result };
    },
  };
}

const base = `/repos/${OWNER}`;
const meta: Handler = () => [200, { default_branch: "main", allow_auto_merge: false }];
/** The clock of the tests of a branch that is behind. */
const BEHIND_NOW = new Date("2026-12-03T05:00:00Z");
/** The merge base base1 of a compare, with its commit time. The default time is 2 hours before BEHIND_NOW. Null: GitHub gave no time. */
const mergeBaseCommit = (at: string | null = "2026-12-03T03:00:00Z") => ({ sha: "base1", ...(at === null ? {} : { commit: { committer: { date: at } } }) });
const green: Record<string, Handler> = {
  [`GET ${base}/secret-repo/commits/sha7/check-runs`]: () => [200, { check_runs: [{ status: "completed", conclusion: "success" }] }],
  [`GET ${base}/secret-repo/commits/sha7/status`]: () => [200, { state: "pending", total_count: 0 }],
  [`GET ${base}/secret-repo/compare/main...sha7`]: () => [200, { behind_by: 0 }],
};

describe("selection", () => {
  it("combines the items of one repository and gates the later waves", () => {
    const s = selectUpdates(fixture());
    expect(s.ready.map((u) => u.repo).sort()).toEqual(["lib-repo", "secret-repo"]);
    const lib = s.ready.find((u) => u.repo === "lib-repo") as RepoUpdate;
    expect(lib.kind).toBe("adopt-breaking");
    expect(lib.items.map((i) => [i.dep, i.newRange])).toEqual([
      ["@ex/util", null],
      ["@ex/core", "^2.0.0"],
    ]);
    expect(s.waiting.map((w) => [w.repo, w.dependsOn])).toEqual([["app-repo", ["release:next-repo"]]]);
    expect(s.needed.has("stale-repo")).toBe(false);
  });

  it("limits the run to the repositories of --only", () => {
    const s = selectUpdates(fixture(), ["lib-repo"]);
    expect(s.ready.map((u) => u.repo)).toEqual(["lib-repo"]);
    expect(s.waiting).toEqual([]);
  });

  describe("with a hold on one repository", () => {
    const hold = (dep: string, target: string): LagHold => ({ package: dep, repo: target, reason: "The owner keeps this version.", ruling: "https://example.test/r", until: "2026-11-07" });

    it("does not send the held package, and sends the other packages of that repository", () => {
      const s = selectUpdates(fixture(), null, "all", new Set(), [hold("@ex/core", "lib-repo")]);
      const lib = s.ready.find((u) => u.repo === "lib-repo") as RepoUpdate;
      expect(lib.items.map((i) => i.dep)).toEqual(["@ex/util"]);
      expect(lib.held).toEqual({ items: 1, deps: ["@ex/core"] });
    });

    it("gives another fingerprint, so a new push replaces an open pull request that holds the raise", () => {
      const before = selectUpdates(fixture()).ready.find((u) => u.repo === "lib-repo") as RepoUpdate;
      const after = selectUpdates(fixture(), null, "all", new Set(), [hold("@ex/core", "lib-repo")]).ready.find((u) => u.repo === "lib-repo") as RepoUpdate;
      expect(after.fingerprint).not.toBe(before.fingerprint);
    });

    it("makes the update wait when each package is held, and keeps an open pull request from a merge", () => {
      const s = selectUpdates(fixture(), null, "all", new Set(), [hold("@ex/core", "lib-repo"), hold("@ex/util", "lib-repo")]);
      expect(s.ready.map((u) => u.repo)).toEqual(["secret-repo"]);
      expect(s.waiting.find((w) => w.repo === "lib-repo")).toMatchObject({ holdsOpen: true, dependsOn: expect.arrayContaining(["hold:@ex/core", "hold:@ex/util"]) });
      expect(s.needed.has("lib-repo")).toBe(true);
    });

    it("does not stop that package in another repository", () => {
      const s = selectUpdates(fixture(), null, "all", new Set(), [hold("@ex/util", "lib-repo")]);
      expect(s.ready.find((u) => u.repo === "secret-repo")?.items.map((i) => i.dep)).toEqual(["@ex/util"]);
      expect(s.ready.find((u) => u.repo === "lib-repo")?.items.map((i) => i.dep)).toEqual(["@ex/core"]);
    });

    it("changes nothing when it names a repository with no such update", () => {
      expect(selectUpdates(fixture(), null, "all", new Set(), [hold("@ex/util", "app-repo")])).toEqual(selectUpdates(fixture()));
    });
  });
});

describe("a release in flight", () => {
  /** A repository with 1.1.0 on main and 1.0.0 on npm, and a dependency with a new major version. */
  const pending = () =>
    plan(
      buildGraph({
        owner: OWNER,
        repos: [
          repo("base-repo", { "": { name: "@ex/base", version: "2.0.0" } }),
          repo("pub-repo", { "": { name: "@ex/pub", version: "1.1.0", dependencies: { "@ex/base": "^1.0.0" } } }, { resolved: { "": { "@ex/base": "1.0.0" } } }),
        ],
        npm: { "@ex/base": npm("2.0.0"), "@ex/pub": npm("1.0.0") },
        now: new Date("2026-01-01T00:00:00Z"),
      }),
    );
  const workflow = (text: string): Handler => () => [200, { content: Buffer.from(text).toString("base64") }];
  const routes = (text: string, last: { status: string; conclusion: string | null }): Record<string, Handler> => ({
    [`GET ${base}/pub-repo/pulls`]: () => [200, [pull(5, "pub-repo")]],
    [`GET ${base}/pub-repo`]: meta,
    [`GET ${base}/pub-repo/contents/.github/workflows/release.yml`]: workflow(text),
    [`GET ${base}/pub-repo/actions/workflows/release.yml/runs`]: () => [200, { workflow_runs: [last] }],
    [`GET ${base}/pub-repo/commits/sha5/check-runs`]: () => [200, { check_runs: [{ status: "completed", conclusion: "success" }] }],
    [`GET ${base}/pub-repo/commits/sha5/status`]: () => [200, { state: "pending", total_count: 0 }],
    [`GET ${base}/pub-repo/compare/main...sha5`]: () => [200, { behind_by: 0 }],
  });
  const ON_PUSH = "on:\n  push:\n    branches: [main]\n";
  const BY_HAND = "on:\n  workflow_dispatch:\n";

  it("holds a range of the package, and no other repository", () => {
    expect(selectUpdates(pending()).ready.map((u) => u.repo)).toEqual(["pub-repo"]);
    const s = selectUpdates(pending(), null, "all", new Set(["pub-repo"]));
    expect(s.ready).toEqual([]);
    expect(s.waiting).toEqual([expect.objectContaining({ repo: "pub-repo", holdsOpen: true, dependsOn: expect.arrayContaining(["release-in-flight:release:pub-repo"]) })]);
    expect(selectUpdates(pending(), null, "all", new Set(["other-repo"])).ready.map((u) => u.repo)).toEqual(["pub-repo"]);
  });

  it("does not merge an open green pull request while the release workflow runs", async () => {
    const { gh, calls } = server(routes(ON_PUSH, { status: "queued", conclusion: null }));
    const up = updater();
    const r = await apply({ owner: OWNER, plan: pending(), gh, updater: up, dryRun: false });
    expect(up.seen).toEqual([]);
    expect(calls.filter((c) => c.method === "PUT")).toEqual([]);
    expect(r.results.find((x) => x.repo === "pub-repo" && x.actionId === "update:pub-repo")).toMatchObject({ state: "waiting", pr: { number: 5 } });
  });

  it("does not hold a range when the last release failed or when the release starts by hand", async () => {
    for (const [text, last] of [
      [ON_PUSH, { status: "completed", conclusion: "failure" }],
      [BY_HAND, { status: "completed", conclusion: "success" }],
    ] as const) {
      const { gh } = server(routes(text, last));
      const r = await apply({ owner: OWNER, plan: pending(), gh, updater: updater(), dryRun: true });
      expect(r.results.find((x) => x.repo === "pub-repo" && x.actionId === "update:pub-repo"), text).toMatchObject({ state: "planned" });
    }
  });
});

describe("the scripts of a repository that the updater starts", () => {
  /** A plan where lib-repo adopts a new major version of a runtime dependency, so @ex/lib releases with the update. */
  const hooked = (scripts: Record<string, unknown>, tools: Record<string, unknown> = {}) =>
    plan(
      buildGraph({
        owner: OWNER,
        repos: [
          repo("core-repo", { "": { name: "@ex/core", version: "2.0.0" } }),
          repo("lib-repo", { "": { name: "@ex/lib", version: "1.0.0", scripts, dependencies: { "@ex/core": "^1.0.0" } }, tools: { name: "tools", private: true, scripts: tools } }, {
            resolved: { "": { "@ex/core": "1.0.0" } },
          }),
        ],
        npm: { "@ex/core": npm("2.0.0"), "@ex/lib": npm("1.0.0") },
        now: new Date("2026-01-01T00:00:00Z"),
      }),
    );

  it("keeps in the graph only the scripts that the updater starts", () => {
    const p = hooked({ version: "node v.ts", [UPDATE_SCRIPT]: "node u.ts", test: "vitest" }, { version: "node v.ts" });
    expect(p.repos.find((r) => r.name === "lib-repo")?.hooks).toEqual({ update: true, version: ["", "tools"] });
    expect(p.repos.find((r) => r.name === "core-repo")).not.toHaveProperty("hooks");
    // Only the root package.json can have the update script, and a script must be a string.
    expect(repoHooks([{ path: "tools", manifest: { scripts: { [UPDATE_SCRIPT]: "node u.ts" } } }])).toEqual({});
    expect(repoHooks([{ path: "", manifest: { scripts: { version: 1, [UPDATE_SCRIPT]: null } } }])).toEqual({});
  });

  it("gives the version script of each package that releases, then the update script", () => {
    const releases = [{ name: "@ex/a", path: "a", from: "1.0.0", changes: [] }, { name: "@ex/b", path: "b", from: "1.0.0", changes: [] }];
    expect(plannedHooks({ update: true, version: ["", "a"] }, { releases })).toEqual(["the version script of a/package.json", `the script ${UPDATE_SCRIPT} of package.json`]);
    expect(plannedHooks(undefined, { releases })).toEqual([]);
    expect(plannedHooks({ version: [""] }, {})).toEqual([]);
  });

  it("names the scripts of the update in the dry-run plan", async () => {
    const { gh } = server({ [`GET ${base}/lib-repo/pulls`]: () => [200, []], [`GET ${base}/lib-repo`]: meta });
    const detail = async (p: ReturnType<typeof hooked>) => (await apply({ owner: OWNER, plan: p, gh, updater: updater(), dryRun: true, only: ["lib-repo"] })).results.find((x) => x.repo === "lib-repo")?.detail;
    const both = await detail(hooked({ version: "node v.ts", [UPDATE_SCRIPT]: "node u.ts" }));
    expect(both).toContain("with the release of @ex/lib.");
    expect(both).toContain(`It starts the version script of ./package.json, then the script ${UPDATE_SCRIPT} of package.json.`);
    expect(await detail(hooked({ [UPDATE_SCRIPT]: "node u.ts" }))).toContain(`It starts the script ${UPDATE_SCRIPT} of package.json.`);
    expect(await detail(hooked({}))).not.toContain("It starts");
  });

  it("lists the new files of the update script in the step log and in the pull request", async () => {
    const { gh, calls } = server({
      [`GET ${base}/lib-repo/pulls`]: () => [200, []],
      [`GET ${base}/lib-repo`]: meta,
      [`POST ${base}/lib-repo/pulls`]: (b) => [201, { ...pull(9, "lib-repo"), ...b, labels: [] }],
      [`POST ${base}/lib-repo/labels`]: () => [201, {}],
      [`POST ${base}/lib-repo/issues/9/labels`]: () => [200, []],
      [`POST /graphql`]: () => [200, { data: { enablePullRequestAutoMerge: { clientMutationId: null } } }],
    });
    const lines: string[] = [];
    const up = updater({ updateFiles: ["data/new.json", "data/b.json"] });
    const r = await apply({ owner: OWNER, plan: hooked({ [UPDATE_SCRIPT]: "node u.ts" }), gh, updater: up, dryRun: false, only: ["lib-repo"], log: (l) => lines.push(l) });
    expect(r.results.find((x) => x.repo === "lib-repo")).toMatchObject({ state: "opened" });
    expect(lines).toContain(`lib-repo: the train added 2 new files of the script ${UPDATE_SCRIPT} to the commit: data/new.json, data/b.json.`);
    const body = String(calls.find((c) => c.method === "POST" && c.path.endsWith("/pulls"))?.body?.["body"]);
    expect(body).toContain(`## New files of ${UPDATE_SCRIPT}`);
    expect(body).toContain("- `data/new.json`\n- `data/b.json`");
    // A private repository gets only a count in the step log.
    expect(updateFilesLine("1f2e3d", true, ["data/hidden.json"])).toBe(`1f2e3d: the train added 1 new file of the script ${UPDATE_SCRIPT} to the commit.`);
    expect(updateFilesLine("lib-repo", false, [])).toBeNull();
  });
});

describe("a hold in a run of apply", () => {
  const pendingOne = () =>
    plan(
      buildGraph({
        owner: OWNER,
        repos: [
          repo("base-repo", { "": { name: "@ex/base", version: "2.0.0" } }),
          repo("dep-repo", { "": { name: "@ex/dep", version: "1.0.0", dependencies: { "@ex/base": "^1.0.0" } } }, { resolved: { "": { "@ex/base": "1.0.0" } } }),
        ],
        npm: { "@ex/base": npm("2.0.0"), "@ex/dep": npm("1.0.0") },
        now: new Date("2026-01-01T00:00:00Z"),
      }),
    );
  const routes: Record<string, Handler> = {
    [`GET ${base}/dep-repo/pulls`]: () => [200, [pull(5, "dep-repo")]],
    [`GET ${base}/dep-repo`]: meta,
    [`GET ${base}/dep-repo/contents/.github/workflows/release.yml`]: () => [404, {}],
    [`GET ${base}/dep-repo/commits/sha5/check-runs`]: () => [200, { check_runs: [{ status: "completed", conclusion: "success" }] }],
    [`GET ${base}/dep-repo/commits/sha5/status`]: () => [200, { state: "pending", total_count: 0 }],
    [`GET ${base}/dep-repo/compare/main...sha5`]: () => [200, { behind_by: 0 }],
  };
  const holds: LagHold[] = [{ package: "@ex/base", repo: "dep-repo", reason: "The owner keeps this version.", ruling: "https://example.test/r", until: "2026-11-07" }];

  it("sends no update, and does not merge the open pull request", async () => {
    const { gh, calls } = server(routes);
    const up = updater();
    const r = await apply({ owner: OWNER, plan: pendingOne(), gh, updater: up, dryRun: false, holds });
    expect(up.seen).toEqual([]);
    expect(calls.filter((c) => c.method === "PUT")).toEqual([]);
    expect(r.results.find((x) => x.repo === "dep-repo" && x.actionId === "update:dep-repo")).toMatchObject({ state: "waiting", pr: { number: 5 } });
  });

  it("works on the update with no hold", async () => {
    const { gh } = server(routes);
    const r = await apply({ owner: OWNER, plan: pendingOne(), gh, updater: updater(), dryRun: true });
    expect(r.results.find((x) => x.repo === "dep-repo" && x.actionId === "update:dep-repo")).toMatchObject({ state: "planned" });
  });
});

describe("apply", () => {
  it("changes nothing in a dry run", async () => {
    const { gh, calls } = server({
      [`GET ${base}/stale-repo/pulls`]: () => [200, [pull(3, "stale-repo")]],
      [`GET ${base}/lib-repo`]: meta,
      [`GET ${base}/secret-repo`]: meta,
    });
    const up = updater();
    const r = await apply({ owner: OWNER, plan: fixture(), gh, updater: up, dryRun: true });
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(up.seen).toEqual([]);
    const states = Object.fromEntries(r.results.map((x) => [x.repo, x.state]));
    expect(states).toEqual({ "stale-repo": "closed", "app-repo": "waiting", "lib-repo": "planned", "secret-repo": "planned" });
  });

  it("closes no pull request when the collector skipped a repository, because the plan is not complete", async () => {
    const { gh } = server({
      [`GET ${base}/stale-repo/pulls`]: () => [200, [pull(3, "stale-repo")]],
      [`GET ${base}/lib-repo`]: meta,
      [`GET ${base}/secret-repo`]: meta,
    });
    const r = await apply({ owner: OWNER, plan: fixture(), gh, updater: updater(), dryRun: true, skipped: 1 });
    expect(r.results.filter((x) => x.repo === "stale-repo")).toMatchObject([{ state: "waiting", pr: { number: 3 }, detail: expect.stringContaining("The plan is not complete") as string }]);
    expect(r.results.map((x) => x.state)).not.toContain("closed");
    expect(applySummary({ ...r, skipped: 2 })).toContain("No read: the reads of 2 repositories failed");
  });

  it("keeps the changes of an open pull request when the collector skipped a repository", async () => {
    const routes: Record<string, Handler> = {
      [`GET ${base}/secret-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(7, "secret-repo")] : []],
      [`GET ${base}/secret-repo/pulls/7`]: () => [200, { ...pull(7, "secret-repo"), mergeable: true }],
      [`GET ${base}/secret-repo`]: meta,
      [`GET ${base}/secret-repo/commits/sha7/check-runs`]: () => [200, { check_runs: [{ status: "completed", conclusion: "success" }] }],
      [`GET ${base}/secret-repo/commits/sha7/status`]: () => [200, { state: "pending", total_count: 0 }],
      [`GET ${base}/secret-repo/compare/main...sha7`]: () => [200, { behind_by: 0 }],
      [`PUT ${base}/secret-repo/pulls/7/merge`]: () => [200, { merged: true, sha: "m7" }],
    };
    for (const dryRun of [true, false]) {
      const up = updater();
      const { gh, calls } = server(routes);
      const r = await apply({ owner: OWNER, plan: fixture(), gh, updater: up, dryRun, skipped: 1, only: ["secret-repo"] });
      expect(r.results.find((x) => x.repo === "secret-repo")).toMatchObject({ state: "waiting", pr: { number: 7 }, detail: expect.stringContaining("The plan is not complete") as string });
      expect(up.seen).toEqual([]);
      expect(calls.filter((c) => c.method === "PATCH")).toEqual([]);
      // CI is green, but a release in flight of the skipped repository is not known, so the run does not merge.
      expect(calls.filter((c) => c.method === "PUT")).toEqual([]);
    }
    // With a complete plan, the same pull request gets the update.
    const up = updater();
    await apply({ owner: OWNER, plan: fixture(), gh: server(routes).gh, updater: up, dryRun: false, only: ["secret-repo"] });
    expect(up.seen.map((u) => u.repo)).toEqual(["secret-repo"]);
  });

  it("opens one pull request, updates an existing one and closes a stale one", async () => {
    const { gh, calls } = server({
      [`GET ${base}/stale-repo/pulls`]: () => [200, [pull(3, "stale-repo")]],
      [`GET ${base}/secret-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(7, "secret-repo")] : []],
      [`GET ${base}/secret-repo/pulls/7`]: () => [200, { ...pull(7, "secret-repo"), mergeable: true }],
      [`PATCH ${base}/secret-repo/pulls/7`]: (b) => [200, { ...pull(7, "secret-repo"), ...b }],
      [`GET ${base}/lib-repo`]: meta,
      [`GET ${base}/secret-repo`]: meta,
      [`POST ${base}/lib-repo/pulls`]: (b) => [201, { ...pull(9, "lib-repo"), ...b, labels: [] }],
      [`POST ${base}/lib-repo/labels`]: () => [201, {}],
      [`GET ${base}/secret-repo/labels`]: () => [200, [{ name: "release-train" }, { name: "Release-Train:Blocked" }]],
      // The pull request has no CI yet: the reads succeed and show no check.
      [`GET ${base}/secret-repo/commits/sha7/check-runs`]: () => [200, { check_runs: [] }],
      [`GET ${base}/secret-repo/commits/sha7/status`]: () => [200, { state: "pending", total_count: 0 }],
      [`POST ${base}/secret-repo/labels`]: () => [422, { message: "exists" }],
      [`POST ${base}/lib-repo/issues/9/labels`]: () => [200, []],
      [`PATCH ${base}/stale-repo/pulls/3`]: () => [200, {}],
      [`POST ${base}/stale-repo/issues/3/comments`]: () => [201, {}],
      [`DELETE ${base}/stale-repo/git/refs/heads/${TRAIN_BRANCH}`]: () => [204, null],
      [`POST /graphql`]: () => [200, { data: { enablePullRequestAutoMerge: { clientMutationId: null } } }],
    });
    const up = updater();
    const r = await apply({ owner: OWNER, plan: fixture(), gh, updater: up, dryRun: false });
    const by = Object.fromEntries(r.results.map((x) => [x.repo, x]));
    expect(by["lib-repo"]).toMatchObject({ state: "opened", autoMerge: "train", pr: { number: 9 } });
    expect(by["secret-repo"]).toMatchObject({ state: "updated", autoMerge: "train", pr: { number: 7 } });
    expect(by["stale-repo"]?.state).toBe("closed");

    const opened = calls.filter((c) => c.method === "POST" && c.path.endsWith("/pulls"));
    expect(opened.map((c) => c.path)).toEqual([`${base}/lib-repo/pulls`]);
    expect(opened[0]?.body).toMatchObject({ head: TRAIN_BRANCH, base: "main" });
    const body = String(opened[0]?.body?.["body"]);
    expect(body).toContain("`^1.0.0` -> `^2.0.0`");
    expect(body).toContain("`update:lib-repo`");
    expect(body.endsWith(CLAUDE_LINE)).toBe(true);
    expect(calls.some((c) => c.method === "PATCH" && c.path === `${base}/stale-repo/pulls/3` && c.body?.["state"] === "closed")).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.path === `${base}/lib-repo/issues/9/labels`)).toBe(true);
    // The PR of secret-repo already has the label of the train.
    expect(calls.some((c) => c.path === `${base}/secret-repo/issues/7/labels`)).toBe(false);
    // The train reads the labels of a repository one time, and makes only the labels that it does not have (any case).
    // lib-repo gives no list (404), so the train makes each label there, as before.
    expect(calls.filter((c) => c.method === "GET" && c.path.startsWith(`${base}/secret-repo/labels`))).toHaveLength(1);
    const made = calls.filter((c) => c.method === "POST" && c.path === `${base}/secret-repo/labels`).map((c) => c.body?.["name"]);
    expect(made).not.toContain("release-train");
    expect(made).not.toContain("release-train:blocked");
    expect(calls.filter((c) => c.method === "POST" && c.path === `${base}/lib-repo/labels`).map((c) => c.body?.["name"])).toContain("release-train");
  });

  it("holds a green pull request whose commit status cannot be read, and shows no read", async () => {
    const fp = selectUpdates(fixture(), ["secret-repo"]).ready[0]?.fingerprint;
    const body = `x <!-- release-train:fingerprint=${fp} -->`;
    const { gh, calls } = server({
      ...green,
      // An App with no permission for commit statuses, in a private repository.
      [`GET ${base}/secret-repo/commits/sha7/status`]: () => [403, { message: "Resource not accessible by integration" }],
      [`GET ${base}/secret-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(7, "secret-repo", { body })] : []],
      [`GET ${base}/secret-repo/pulls/7`]: () => [200, pull(7, "secret-repo", { body })],
      [`GET ${base}/secret-repo`]: meta,
      [`PUT ${base}/secret-repo/pulls/7/merge`]: () => [200, { merged: true }],
      [`DELETE ${base}/secret-repo/git/refs/heads/${TRAIN_BRANCH}`]: () => [204, null],
    });
    const up = updater();
    const r = await apply({ owner: OWNER, plan: fixture(), gh, updater: up, dryRun: false, only: ["secret-repo"], maxPushes: 0, now: slot(0) });
    expect(up.seen).toEqual([]);
    expect(r.results[0]).toMatchObject({ state: "unchanged", ci: "unread" });
    expect(r.results[0]?.detail).toContain("no read of the CI state");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("labels a pull request with a failed CI as blocked", async () => {
    const { gh, calls } = server({
      [`GET ${base}/secret-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(7, "secret-repo", { auto_merge: { merge_method: "merge" } })] : []],
      [`GET ${base}/secret-repo/pulls/7`]: () => [200, pull(7, "secret-repo")],
      [`PATCH ${base}/secret-repo/pulls/7`]: (b) => [200, { ...pull(7, "secret-repo", { auto_merge: { merge_method: "merge" } }), ...b }],
      [`GET ${base}/secret-repo`]: meta,
      [`POST ${base}/secret-repo/labels`]: () => [201, {}],
      [`GET ${base}/secret-repo/commits/sha7/check-runs`]: () => [200, { check_runs: [{ status: "completed", conclusion: "failure" }] }],
      [`GET ${base}/secret-repo/commits/sha7/status`]: () => [200, { state: "pending", total_count: 0 }],
      [`POST ${base}/secret-repo/issues/7/labels`]: () => [200, []],
      [`POST /graphql`]: () => [200, { data: { disablePullRequestAutoMerge: { clientMutationId: null } } }],
    });
    const r = await apply({ owner: OWNER, plan: fixture(), gh, updater: updater({ status: "same", sha: "sha7" }), dryRun: false, only: ["secret-repo"], candidatePolicy: SHADOW });
    expect(r.results).toHaveLength(1);
    // The native auto-merge of GitHub goes off, so only the train merges.
    expect(calls.some((c) => c.path === "/graphql" && String(c.body?.["query"]).includes("disablePullRequestAutoMerge"))).toBe(true);
    expect(r.results[0]).toMatchObject({ state: "blocked", ci: "failed", autoMerge: "train" });
    const label = calls.find((c) => c.path === `${base}/secret-repo/issues/7/labels`);
    expect(label?.body).toEqual({ labels: [BLOCKED_LABEL] });
  });

  it("merges a green pull request itself on the current default branch, and turns on no native auto-merge", async () => {
    const { gh, calls } = server({
      ...green,
      [`GET ${base}/secret-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(7, "secret-repo")] : []],
      [`GET ${base}/secret-repo/pulls/7`]: () => [200, pull(7, "secret-repo")],
      [`PATCH ${base}/secret-repo/pulls/7`]: (b) => [200, { ...pull(7, "secret-repo"), ...b }],
      [`GET ${base}/secret-repo`]: meta,
      [`PATCH ${base}/secret-repo`]: () => [403, { message: "Resource not accessible by integration" }],
      [`POST ${base}/secret-repo/labels`]: () => [201, {}],
      [`POST /graphql`]: () => [200, { errors: [{ message: "Auto merge is not allowed for this repository" }] }],
      [`PUT ${base}/secret-repo/pulls/7/merge`]: () => [200, { merged: true }],
      [`DELETE ${base}/secret-repo/git/refs/heads/${TRAIN_BRANCH}`]: () => [204, null],
    });
    const r = await apply({ owner: OWNER, plan: fixture(), gh, updater: updater({ status: "same", sha: "sha7" }), dryRun: false, only: ["secret-repo"], candidatePolicy: SHADOW });
    // The strict rule merges only a branch that is 0 commits behind.
    expect(r.results[0]).toMatchObject({ state: "merged", ci: "green", autoMerge: "train", mergedBehind: 0 });
    expect(publicReport(r).results[0]).toMatchObject({ private: true, mergedBehind: 0 });
    expect(calls.some((c) => c.path === "/graphql" || (c.method === "PATCH" && c.path === `${base}/secret-repo`))).toBe(false);
    expect(calls.some((c) => c.path === `${base}/secret-repo/compare/main...sha7`)).toBe(true);
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ merge_method: "merge", sha: "sha7" });
  });

  it("builds a green branch again from main, with a new install, when its base is behind main, and does not merge it", async () => {
    const routes = (behind: number) => ({
      ...green,
      [`GET ${base}/secret-repo/compare/main...sha7`]: () => [200, { behind_by: behind }],
      [`GET ${base}/secret-repo/pulls`]: (_b: unknown, u: URL) => [200, u.searchParams.get("state") === "open" ? [pull(7, "secret-repo")] : []],
      [`GET ${base}/secret-repo/pulls/7`]: () => [200, { ...pull(7, "secret-repo"), mergeable: true }],
      [`PATCH ${base}/secret-repo/pulls/7`]: (b: Record<string, unknown> | undefined) => [200, { ...pull(7, "secret-repo"), ...b }],
      [`GET ${base}/secret-repo`]: meta,
      [`POST ${base}/secret-repo/labels`]: () => [201, {}],
      [`PUT ${base}/secret-repo/pulls/7/merge`]: () => [200, { merged: true }],
      [`DELETE ${base}/secret-repo/git/refs/heads/${TRAIN_BRANCH}`]: () => [204, null],
    }) as Record<string, Handler>;
    // Behind: the updater gets rebuild, the branch gets a new head, and CI runs again before a merge.
    const behind = server(routes(2));
    const seen: boolean[] = [];
    const up: Updater = { async update(_u, ctx) { seen.push(ctx.rebuild); return { status: "pushed", sha: "newsha", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null }; } };
    const r = await apply({ owner: OWNER, plan: fixture(), gh: behind.gh, updater: up, dryRun: false, only: ["secret-repo"], candidatePolicy: SHADOW });
    expect(seen).toEqual([true]);
    expect(r.results[0]).toMatchObject({ state: "updated", ci: "none", autoMerge: "train" });
    expect(behind.calls.some((c) => c.method === "PUT")).toBe(false);
    // Up to date: no rebuild, and the green pull request merges.
    const current = server(routes(0));
    const seen2: boolean[] = [];
    const same: Updater = { async update(_u, ctx) { seen2.push(ctx.rebuild); return { status: "same", sha: "sha7", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null }; } };
    const r2 = await apply({ owner: OWNER, plan: fixture(), gh: current.gh, updater: same, dryRun: false, only: ["secret-repo"], candidatePolicy: SHADOW });
    expect(seen2).toEqual([false]);
    expect(r2.results[0]).toMatchObject({ state: "merged", ci: "green" });
  });

  it("waits for a branch that is behind while its CI runs, and builds it again when its CI is red or stuck (RT31)", async () => {
    const now = new Date("2026-12-03T05:00:00Z");
    const rebuildOf = async (checks: unknown[], workflowRuns: unknown[], baseAt = "2026-12-03T03:00:00Z"): Promise<boolean[]> => {
      const s = server({
        [`GET ${base}/secret-repo/commits/sha7/check-runs`]: () => [200, { check_runs: checks }],
        [`GET ${base}/secret-repo/commits/sha7/status`]: () => [200, { state: "pending", total_count: 0 }],
        [`GET ${base}/secret-repo/actions/runs`]: () => [200, { workflow_runs: workflowRuns }],
        [`GET ${base}/secret-repo/compare/main...sha7`]: () => [200, { behind_by: 2, merge_base_commit: mergeBaseCommit(baseAt), base_commit: { sha: "main1" } }],
        [`GET ${base}/secret-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(7, "secret-repo")] : []],
        [`GET ${base}/secret-repo/pulls/7`]: () => [200, { ...pull(7, "secret-repo"), mergeable: true }],
        [`PATCH ${base}/secret-repo/pulls/7`]: (b) => [200, { ...pull(7, "secret-repo"), ...b }],
        [`GET ${base}/secret-repo`]: meta,
        [`POST ${base}/secret-repo/labels`]: () => [201, {}],
      });
      const seen: boolean[] = [];
      const up: Updater = { async update(_u, ctx) { seen.push(ctx.rebuild); return { status: "same", sha: "sha7", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null }; } };
      await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: up, dryRun: false, only: ["secret-repo"], candidatePolicy: SHADOW, now });
      expect(s.calls.some((c) => c.method === "PUT")).toBe(false);
      return seen;
    };
    const running = [{ status: "in_progress", conclusion: null, check_suite: { id: 1 } }];
    // The labs started 1 hour ago: the branch waits for its CI, with no rebuild.
    expect(await rebuildOf(running, [{ workflow_id: 10, check_suite_id: 1, status: "in_progress", created_at: "2026-12-03T04:00:00Z" }])).toEqual([false]);
    // The run started 7 hours ago, more than stuckCiHours (6): the CI is stuck, so the branch gets the rebuild.
    expect(await rebuildOf(running, [{ workflow_id: 10, check_suite_id: 1, status: "in_progress", created_at: "2026-12-02T22:00:00Z" }])).toEqual([true]);
    // A job that stays in progress for 2 days after its workflow run ended is stuck, so the branch gets the rebuild.
    const dangling = [{ status: "in_progress", conclusion: null, started_at: "2026-12-01T05:00:00Z", check_suite: { id: 1 } }];
    expect(await rebuildOf(dangling, [{ workflow_id: 10, check_suite_id: 1, status: "completed", conclusion: "success", created_at: "2026-12-01T04:59:00Z" }])).toEqual([true]);
    // A red CI gets the rebuild.
    expect(await rebuildOf([{ status: "completed", conclusion: "failure", check_suite: { id: 1 } }], [])).toEqual([true]);
    // A merge base 25 hours old (the limit of behind-merge.ts is 24): the rebuild comes also while the CI runs.
    expect(await rebuildOf(running, [{ workflow_id: 10, check_suite_id: 1, status: "in_progress", created_at: "2026-12-03T04:00:00Z" }], "2026-12-02T04:00:00Z")).toEqual([true]);
  });

  it("does not merge a green branch that fell behind main during the run, and does not merge when GitHub does not compare", async () => {
    const run = async (compare: Handler) => {
      const s = server({
        ...green,
        [`GET ${base}/secret-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(7, "secret-repo")] : []],
        [`GET ${base}/secret-repo/pulls/7`]: () => [200, { ...pull(7, "secret-repo"), mergeable: true }],
        [`PATCH ${base}/secret-repo/pulls/7`]: (b) => [200, { ...pull(7, "secret-repo"), ...b }],
        [`GET ${base}/secret-repo`]: meta,
        [`POST ${base}/secret-repo/labels`]: () => [201, {}],
        [`GET ${base}/secret-repo/compare/main...sha7`]: compare,
        [`PUT ${base}/secret-repo/pulls/7/merge`]: () => [200, { merged: true }],
      });
      const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: updater({ status: "same", sha: "sha7" }), dryRun: false, only: ["secret-repo"], candidatePolicy: SHADOW });
      return { r, calls: s.calls };
    };
    // The first compare (before the update) gives 0, the second (before the merge) gives 1: main moved in between.
    let n = 0;
    const moved = await run(() => [200, { behind_by: n++ === 0 ? 0 : 1 }]);
    expect(moved.r.results[0]).toMatchObject({ state: "unchanged", ci: "green" });
    expect(moved.r.results[0]?.detail).toContain("1 commit(s) behind main");
    expect(moved.calls.some((c) => c.method === "PUT" && c.path.endsWith("/merge"))).toBe(false);
    // The train merges main into its own branch that fell behind, so CI runs again on the current base.
    expect(moved.calls.some((c) => c.method === "PUT" && c.path.endsWith("/pulls/7/update-branch"))).toBe(true);
    const unknown = await run(() => [404, { message: "Not Found" }]);
    expect(unknown.r.results[0]?.detail).toMatch(/did not compare the branch with main/);
    expect(unknown.calls.some((c) => c.method === "PUT")).toBe(false);
  });

  describe("a green branch of the train that is behind main (behind-merge.ts)", () => {
    const R = "secret-repo";
    // RT30: a busy default branch. The branch is 500 commits behind, but its merge base is 2 hours old, so it merges.
    it("merges a branch 500 commits behind on a merge base 2 hours old, as the age of the base is the limit (RT30)", async () => {
      const x = await run({ behind: 500 });
      expect(x.rebuilds).toEqual([false]);
      expect(x.row).toMatchObject({ state: "merged", mergedBehind: 500 });
    });

    /**
     * This function runs the train on the open pull request 7 of `secret-repo`. Its head sha7 is green and `behind` commits
     * behind the head main1 of main. `mergeable` gives the answers of the reads of the rule, in order: the last one again after
     * the end. With `moved`, the first compare gives 0, so the branch keeps its build and only settle reads the rule. The mode
     * is strict, so the candidate rules read no compare before the rebuild check. With `shadow`, the mode is shadow, as for alerts.
     */
    const run = async (o: { behind?: number; baseAt?: string | null; mainFiles?: string[]; mergeable?: (boolean | null)[]; testParent?: string; moved?: boolean; policy?: null; shadow?: boolean }) => {
      let compares = 0;
      let ruleReads = -1;
      const answers = o.mergeable ?? [true];
      const rebuilds: boolean[] = [];
      const up: Updater = {
        async update(_u, ctx) {
          rebuilds.push(ctx.rebuild);
          return ctx.rebuild ? { status: "pushed", sha: "newsha", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null } : { status: "same", sha: "sha7", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null };
        },
      };
      const s = server({
        ...green,
        // The files of the branch itself change the lockfile: the rule reads only the files of the commits behind.
        [`GET ${base}/${R}/compare/main...sha7`]: () => [200, { behind_by: o.moved && compares++ === 0 ? 0 : (o.behind ?? 3), files: [{ filename: "pnpm-lock.yaml" }], merge_base_commit: mergeBaseCommit(o.baseAt), base_commit: { sha: "main1" } }],
        [`GET ${base}/${R}/compare/base1...main1`]: () => {
          ruleReads = 0;
          return [200, { files: (o.mainFiles ?? ["src/a.ts"]).map((filename) => ({ filename })) }];
        },
        [`GET ${base}/${R}/pulls/7`]: () => {
          if (ruleReads < 0) return [200, { ...pull(7, R), mergeable: true }];
          return [200, { ...pull(7, R), mergeable: answers[Math.min(ruleReads++, answers.length - 1)], merge_commit_sha: "tm1" }];
        },
        [`GET ${base}/${R}/commits/tm1`]: () => [200, { parents: [{ sha: o.testParent ?? "main1" }, { sha: "sha7" }] }],
        [`GET ${base}/${R}/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(7, R)] : []],
        [`PATCH ${base}/${R}/pulls/7`]: (b) => [200, { ...pull(7, R), ...b }],
        [`GET ${base}/${R}`]: meta,
        [`POST ${base}/${R}/labels`]: () => [201, {}],
        [`POST ${base}/${R}/issues/7/labels`]: () => [200, []],
        [`PUT ${base}/${R}/pulls/7/update-branch`]: () => [202, { message: "Updating pull request branch." }],
        [`PUT ${base}/${R}/pulls/7/merge`]: () => [200, { merged: true }],
        [`DELETE ${base}/${R}/git/refs/heads/${TRAIN_BRANCH}`]: () => [204, null],
      });
      const sleeps: number[] = [];
      const r = await apply({
        owner: OWNER,
        plan: fixture(),
        gh: s.gh,
        updater: up,
        dryRun: false,
        only: [R],
        candidatePolicy: o.shadow ? SHADOW : { ...CANDIDATE_POLICY, mode: "strict" },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        now: BEHIND_NOW,
        ...(o.policy === null ? { behindMerge: null } : {}),
      });
      const put = (end: string) => s.calls.some((c) => c.method === "PUT" && c.path.endsWith(end));
      const labels = s.calls.filter((c) => c.method === "POST" && c.path.endsWith("/issues/7/labels")).flatMap((c) => (c.body?.["labels"] as string[] | undefined) ?? []);
      return { row: r.results.find((x) => x.repo === R), calls: s.calls, sleeps, rebuilds, merged: put("/pulls/7/merge"), updated: put("/pulls/7/update-branch"), labels, ruleReads: () => ruleReads };
    };

    it("merges a branch 3 commits behind with no rebuild when the commits behind change no install file, and labels it", async () => {
      // The mode shadow, as for alerts: the strict rule acts, and the candidate rules only read their facts.
      const x = await run({ shadow: true });
      expect(x.rebuilds).toEqual([false]);
      expect(x.row).toMatchObject({ state: "merged", ci: "green", mergedBehind: 3 });
      expect(x.row?.detail).toContain("3 commit(s) behind main [behind-merge]");
      expect(x.merged).toBe(true);
      expect(x.updated).toBe(false);
      expect(x.labels).toContain(BEHIND_LABEL);
      expect(x.calls.find((c) => c.method === "PUT" && c.path.endsWith("/merge"))?.body).toEqual({ merge_method: "merge", sha: "sha7" });
      // The check before the rebuild and settle share one read of the rule. The candidate rules read the same rule one time.
      expect(x.calls.filter((c) => c.path === `${base}/${R}/compare/base1...main1`)).toHaveLength(2);
    });

    it("builds the branch again from main when the commits behind change the lockfile, and tells why", async () => {
      const x = await run({ mainFiles: ["src/a.ts", "pnpm-lock.yaml"] });
      expect(x.rebuilds).toEqual([true]);
      expect(x.row).toMatchObject({ state: "updated" });
      expect(x.row?.detail).toContain("[blocked-file]");
      expect(x.row?.detail).toContain("pnpm-lock.yaml");
      expect(x.merged).toBe(false);
      expect(x.labels).not.toContain(BEHIND_LABEL);
    });

    it("merges main into a branch that fell behind during the run when the rule does not merge it", async () => {
      const cases: [Parameters<typeof run>[0], string][] = [
        [{ moved: true, mainFiles: ["packages/x/package.json"] }, "[blocked-file]"],
        [{ moved: true, baseAt: "2026-12-02T04:00:00Z" }, "[too-old]"],
        [{ moved: true, baseAt: null }, "[base-age-no-read]"],
        [{ moved: true, mainFiles: [".github/workflows/ci.yml"] }, "[blocked-file]"],
        [{ moved: true, testParent: "old-main" }, "[test-merge-stale]"],
      ];
      for (const [o, code] of cases) {
        const x = await run(o);
        expect(x.row).toMatchObject({ state: "unchanged", ci: "green" });
        expect(x.row?.detail).toContain(code);
        expect(x.updated).toBe(true);
        expect(x.merged).toBe(false);
      }
      // A branch that GitHub cannot merge has a conflict: no merge, and no merge of main into it.
      const conflict = await run({ moved: true, mergeable: [false] });
      expect(conflict.row?.detail).toContain("[not-mergeable]");
      expect(conflict.row?.detail).toContain("a conflict with main");
      expect(conflict.updated).toBe(false);
      expect(conflict.merged).toBe(false);
    });

    it("merges a branch that fell behind during the run when the rule holds", async () => {
      const x = await run({ moved: true, behind: 2 });
      expect(x.rebuilds).toEqual([false]);
      expect(x.row).toMatchObject({ state: "merged", mergedBehind: 2 });
      expect(x.updated).toBe(false);
      expect(x.labels).toContain(BEHIND_LABEL);
    });

    it("reads a null mergeable state again: null, null, true merges after 2 waits of 10 s", async () => {
      const x = await run({ moved: true, mergeable: [null, null, true] });
      expect(x.row).toMatchObject({ state: "merged" });
      expect(x.sleeps).toEqual([10_000, 10_000]);
      expect(x.ruleReads()).toBe(3);
    });

    it("merges main into the branch after 5 null reads, with the record mergeable unknown", async () => {
      const x = await run({ moved: true, mergeable: [null] });
      expect(x.row).toMatchObject({ state: "unchanged", ci: "green" });
      expect(x.row?.detail).toContain("mergeable unknown");
      expect(x.sleeps).toHaveLength(4);
      expect(x.updated).toBe(true);
      expect(x.merged).toBe(false);
    });

    it("keeps the strict rule when the policy is null", async () => {
      const x = await run({ policy: null });
      expect(x.rebuilds).toEqual([true]);
      expect(x.merged).toBe(false);
      expect(x.calls.some((c) => c.path.includes("/compare/base1...main1"))).toBe(false);
    });
  });

  describe("the backstop of a merge of a branch that was behind", () => {
    const R = "stale-repo";
    /**
     * This function runs the train two times on a merged pull request 5 of `stale-repo` with the label BEHIND_LABEL. Its merge
     * commit mc1 has the CI `merge`, and the first parent p1 of mc1 has the CI `parent`. The fake keeps the labels of the pull
     * request, so the second run sees the writes of the first.
     */
    const runs = async (o: { merge: string; parent?: string; mergedAt?: string; dryRun?: boolean; revert?: Handler }) => {
      const labels = new Set([BEHIND_LABEL]);
      const check =
        (conclusion: string): Handler =>
        () => [200, { check_runs: [conclusion === "running" ? { status: "in_progress", conclusion: null } : { status: "completed", conclusion }] }];
      const s = server({
        "GET /search/issues": (_b, u) => {
          const q = u.searchParams.get("q") ?? "";
          const hit = q.includes(`label:${BEHIND_LABEL}`) && labels.has(BEHIND_LABEL) && !labels.has(REVERTED_LABEL);
          return [200, { items: hit ? [{ number: 5, repository_url: `https://api.github.com/repos/${OWNER}/${R}` }] : [] }];
        },
        [`GET ${base}/${R}`]: meta,
        [`GET ${base}/${R}/pulls/5`]: () => [200, { ...pull(5, R), state: "closed", merged_at: o.mergedAt ?? "2026-01-01T00:00:00Z", merge_commit_sha: "mc1", labels: [...labels].map((name) => ({ name })) }],
        [`GET ${base}/${R}/commits/mc1/check-runs`]: check(o.merge),
        [`GET ${base}/${R}/commits/mc1/status`]: () => [200, { state: "pending", total_count: 0 }],
        [`GET ${base}/${R}/commits/mc1`]: () => [200, { parents: [{ sha: "p1" }, { sha: "sha5" }] }],
        [`GET ${base}/${R}/commits/p1/check-runs`]: check(o.parent ?? "success"),
        [`GET ${base}/${R}/commits/p1/status`]: () => [200, { state: "pending", total_count: 0 }],
        [`POST ${base}/${R}/issues/5/labels`]: (b) => {
          for (const l of (b?.["labels"] as string[] | undefined) ?? []) labels.add(l);
          return [200, []];
        },
        [`DELETE ${base}/${R}/issues/5/labels/${encodeURIComponent(BEHIND_LABEL)}`]: () => {
          labels.delete(BEHIND_LABEL);
          return [200, []];
        },
        [`DELETE ${base}/${R}/issues/5/labels/${encodeURIComponent(REVERTED_LABEL)}`]: () => {
          labels.delete(REVERTED_LABEL);
          return [200, []];
        },
        [`POST ${base}/${R}/issues/5/comments`]: () => [201, {}],
        "POST /graphql": o.revert ?? (() => [200, { data: { revertPullRequest: { revertPullRequest: { number: 12, url: `https://github.com/${OWNER}/${R}/pull/12` } } } }]),
      });
      const now = new Date("2026-01-02T00:00:00Z");
      const once = () => apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: updater(), dryRun: o.dryRun ?? false, only: [R], now });
      const first = (await once()).results.filter((x) => x.kind === BACKSTOP_KIND);
      const second = (await once()).results.filter((x) => x.kind === BACKSTOP_KIND);
      const reverts = s.calls.filter((c) => c.path === "/graphql" && String(c.body?.["query"]).includes("revertPullRequest"));
      return { first, second, reverts, labels, calls: s.calls };
    };

    it("opens one revert for a red merge commit on a green parent, and no second revert in a later run", async () => {
      const x = await runs({ merge: "failure" });
      expect(x.first).toHaveLength(1);
      expect(x.first[0]).toMatchObject({ repo: R, state: "opened", ci: "failed", pr: { number: 12 } });
      expect(x.first[0]?.detail).toContain("mc1");
      expect(x.second).toEqual([]);
      expect(x.reverts).toHaveLength(1);
      expect(x.reverts[0]?.body?.["variables"]).toMatchObject({ id: "PR_5" });
      expect(x.labels.has(REVERTED_LABEL)).toBe(true);
      expect(x.labels.has(BEHIND_LABEL)).toBe(false);
      expect(x.calls.some((c) => c.method === "POST" && c.path.endsWith("/issues/5/comments"))).toBe(true);
    });

    it("takes the label off again when GitHub does not open the revert, so a later run tries again", async () => {
      const x = await runs({ merge: "failure", revert: () => [200, { errors: [{ message: "example refusal" }] }] });
      expect(x.first[0]).toMatchObject({ state: "error" });
      expect(x.first[0]?.detail).toContain("example refusal");
      expect(x.second).toHaveLength(1);
      expect(x.reverts).toHaveLength(2);
      expect(x.labels.has(REVERTED_LABEL)).toBe(false);
    });

    it("clears the label of a green merge commit and of a red one on a red parent, with no revert", async () => {
      for (const o of [{ merge: "success" }, { merge: "failure", parent: "failure" }]) {
        const x = await runs(o);
        expect(x.reverts).toEqual([]);
        expect(x.labels.has(BEHIND_LABEL)).toBe(false);
        expect(x.first).toEqual([]);
      }
    });

    it("waits for CI that runs, and clears the label after the window", async () => {
      const young = await runs({ merge: "running" });
      expect(young.labels.has(BEHIND_LABEL)).toBe(true);
      expect(young.calls.some((c) => c.method !== "GET" && c.path.includes("/issues/5/"))).toBe(false);
      expect(young.reverts).toEqual([]);
      const old = await runs({ merge: "running", mergedAt: "2025-12-20T00:00:00Z" });
      expect(old.labels.has(BEHIND_LABEL)).toBe(false);
    });

    it("plans the revert in a dry run and writes nothing", async () => {
      const x = await runs({ merge: "failure", dryRun: true });
      expect(x.first[0]).toMatchObject({ state: "planned" });
      expect(x.reverts).toEqual([]);
      expect(x.calls.some((c) => c.method !== "GET")).toBe(false);
    });
  });

  it("waits with a green merge that changes workflow files while a release run of main is not done, so GitHub does not refuse the tag", async () => {
    const run = async (files: { filename: string }[], releaseRuns: Handler | null) => {
      const s = server({
        ...green,
        [`GET ${base}/secret-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(7, "secret-repo")] : []],
        [`GET ${base}/secret-repo/pulls/7`]: () => [200, { ...pull(7, "secret-repo"), mergeable: true }],
        [`PATCH ${base}/secret-repo/pulls/7`]: (b) => [200, { ...pull(7, "secret-repo"), ...b }],
        [`GET ${base}/secret-repo`]: meta,
        [`POST ${base}/secret-repo/labels`]: () => [201, {}],
        [`GET ${base}/secret-repo/compare/main...sha7`]: () => [200, { behind_by: 0, files }],
        ...(releaseRuns ? { [`GET ${base}/secret-repo/actions/workflows/release.yml/runs`]: releaseRuns } : {}),
        [`PUT ${base}/secret-repo/pulls/7/merge`]: () => [200, { merged: true }],
        [`DELETE ${base}/secret-repo/git/refs/heads/${TRAIN_BRANCH}`]: () => [204, null],
      });
      const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: updater({ status: "same", sha: "sha7" }), dryRun: false, only: ["secret-repo"], candidatePolicy: SHADOW });
      return { r, calls: s.calls };
    };
    const wf = [{ filename: ".github/workflows/ci.yml" }];
    const runs = (...status: string[]): Handler => (_b, u) => [200, { workflow_runs: u.searchParams.get("branch") === "main" ? status.map((x) => ({ status: x })) : [] }];
    // A queued release run holds the merge.
    const queued = await run(wf, runs("queued", "completed"));
    expect(queued.r.results[0]).toMatchObject({ state: "unchanged", ci: "green" });
    expect(queued.r.results[0]?.detail).toMatch(/1 release run\(s\) of main are not done/);
    expect(queued.calls.some((c) => c.method === "PUT")).toBe(false);
    // A run that waits for an approval holds it too.
    expect((await run(wf, runs("waiting"))).calls.some((c) => c.method === "PUT")).toBe(false);
    // An error of the read holds it for this run.
    const unread = await run(wf, () => [500, { message: "Server Error" }]);
    expect(unread.r.results[0]?.detail).toMatch(/did not list the release runs/);
    expect(unread.calls.some((c) => c.method === "PUT")).toBe(false);
    // Each run done, or no release workflow: the merge goes.
    expect((await run(wf, runs("completed"))).r.results[0]).toMatchObject({ state: "merged" });
    expect((await run(wf, null)).r.results[0]).toMatchObject({ state: "merged" });
    // A full file list of the compare API can hide a workflow file, so it holds too.
    const many = Array.from({ length: COMPARE_FILES_MAX }, (_, i) => ({ filename: `src/f${i}.ts` }));
    expect((await run(many, runs("in_progress"))).calls.some((c) => c.method === "PUT")).toBe(false);
    // No workflow file: the release runs are not read, and the merge goes.
    const plain = await run([{ filename: "package.json" }, { filename: "pnpm-lock.yaml" }], runs("queued"));
    expect(plain.r.results[0]).toMatchObject({ state: "merged" });
    expect(plain.calls.some((c) => c.path.endsWith("/actions/workflows/release.yml/runs"))).toBe(false);
  });

  describe("the label train-merge", () => {
    const R = "stale-repo";
    const pin = (extra: Record<string, unknown> = {}) =>
      pull(9, R, {
        title: "chore(deps): pin actions/checkout",
        body: `Renovate body

${RENOVATE_REBASE_BOX} If you want to rebase/retry this PR, check this box`,
        head: { sha: "sha9", ref: "renovate/actions", repo: { full_name: `${OWNER}/${R}` } },
        labels: [{ name: MERGE_LABEL }],
        ...extra,
      });
    const run = async (o: { pr?: Record<string, unknown>; behind?: number; files?: { filename: string }[]; release?: string[] | null; ci?: string; dryRun?: boolean; search?: Handler; update?: Handler }) => {
      const s = server({
        "GET /search/issues": o.search ?? ((_b, u) => [200, { items: u.searchParams.get("q")?.includes(`label:${MERGE_LABEL}`) ? [{ number: 9, repository_url: `https://api.github.com/repos/${OWNER}/${R}` }, { number: 3, repository_url: `https://api.github.com/repos/${OWNER}/not-in-plan` }] : [] }]),
        [`GET ${base}/${R}`]: meta,
        [`GET ${base}/${R}/pulls/9`]: () => [200, pin(o.pr)],
        [`PATCH ${base}/${R}/pulls/9`]: (b) => [200, { ...pin(o.pr), ...b }],
        [`GET ${base}/${R}/commits/sha9/check-runs`]: () => [200, { check_runs: [{ status: "completed", conclusion: o.ci ?? "success" }] }],
        [`GET ${base}/${R}/commits/sha9/status`]: () => [200, { state: "pending", total_count: 0 }],
        [`POST ${base}/${R}/issues/9/labels`]: () => [200, []],
        [`GET ${base}/${R}/compare/main...sha9`]: () => [200, { behind_by: o.behind ?? 0, files: o.files ?? [{ filename: ".github/workflows/ci.yml" }] }],
        ...(o.release === null ? {} : { [`GET ${base}/${R}/actions/workflows/release.yml/runs`]: () => [200, { workflow_runs: (o.release ?? ["completed"]).map((status) => ({ status })) }] }),
        [`PUT ${base}/${R}/pulls/9/merge`]: () => [200, { merged: true }],
        ...(o.update ? { [`PUT ${base}/${R}/pulls/9/update-branch`]: o.update } : {}),
      });
      const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: updater(), dryRun: o.dryRun ?? false, only: [R] });
      const mine = r.results.filter((x) => x.kind === "train-merge");
      return { r, mine, calls: s.calls };
    };

    it("merges a green pull request with the label, keeps its branch, and skips a repository that is not in the plan", async () => {
      const { r, mine, calls } = await run({});
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ repo: R, state: "merged", ci: "green", autoMerge: "train", pr: { number: 9 } });
      expect(calls.some((c) => c.method === "PUT" && c.path.includes("/pulls/9/merge"))).toBe(true);
      expect(calls.find((c) => c.method === "PUT")?.body).toMatchObject({ sha: "sha9" });
      expect(calls.some((c) => c.method === "DELETE")).toBe(false);
      expect(calls.some((c) => c.path.includes("not-in-plan"))).toBe(false);
      expect(applySummary(r)).toContain(`Label ${MERGE_LABEL}: 1 pull requests, 1 merged.`);
      expect(applySummary(r)).toContain(`- ${R} [${MERGE_LABEL}]: merged`);
    });

    it("holds a workflow change while a release run of main is not done, so GitHub does not refuse the tag", async () => {
      for (const status of ["queued", "in_progress", "waiting", "pending"]) {
        const { mine, calls } = await run({ release: [status, "completed"] });
        expect(mine[0]).toMatchObject({ state: "unchanged", ci: "green" });
        expect(mine[0]?.detail).toContain("1 release run(s) of main are not done");
        expect(calls.some((c) => c.method === "PUT")).toBe(false);
      }
      // No release workflow: the merge goes.
      expect((await run({ release: null })).mine[0]).toMatchObject({ state: "merged" });
    });

    it("ticks the Renovate rebase box of a branch that is behind, and does not merge it", async () => {
      const { mine, calls } = await run({ behind: 2 });
      expect(mine[0]).toMatchObject({ state: "unchanged", ci: "green" });
      expect(mine[0]?.detail).toContain("2 commit(s) behind main");
      expect(mine[0]?.detail).toContain("ticked the rebase box");
      const patch = calls.find((c) => c.method === "PATCH" && c.path.endsWith("/pulls/9"));
      expect(patch?.body?.["body"]).toContain("- [x] <!-- rebase-check -->");
      expect(patch?.body?.["body"]).not.toContain(RENOVATE_REBASE_BOX);
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
    });

    it("merges main into a branch with no rebase box that is behind, so CI runs again, and names a conflict", async () => {
      const update = (status: number): Handler => () => [status, status === 202 ? { message: "Updating pull request branch.", url: "u" } : { message: "merge conflict" }];
      const plain = await run({ behind: 1, pr: { body: "a person's pull request" }, update: update(202) });
      expect(plain.mine[0]).toMatchObject({ state: "unchanged", ci: "green" });
      expect(plain.mine[0]?.detail).toContain("The train merged main into the branch, so CI runs again.");
      const put = plain.calls.find((c) => c.method === "PUT" && c.path.endsWith("/pulls/9/update-branch"));
      expect(put?.body).toEqual({ expected_head_sha: "sha9" });
      expect(plain.calls.some((c) => c.method === "PATCH" || c.path.endsWith("/pulls/9/merge"))).toBe(false);
      // A conflict that GitHub finds at the update (HTTP 422) gives the one detail line for the author.
      const refused = await run({ behind: 1, pr: { body: "a person's pull request" }, update: update(422) });
      expect(refused.mine[0]?.detail).toContain("a conflict with main: its author must merge main into it");
      // A branch that GitHub marks as dirty gets no update call.
      const dirty = await run({ behind: 1, pr: { body: "a person's pull request", mergeable: false, mergeable_state: "dirty" }, update: update(202) });
      expect(dirty.mine[0]?.detail).toContain("a conflict with main");
      expect(dirty.calls.some((c) => c.path.endsWith("/update-branch"))).toBe(false);
      // A branch of a fork gets no update call.
      const fork = await run({ behind: 1, pr: { body: "x", head: { sha: "sha9", ref: "main", repo: { full_name: "someone/fork" } } }, update: update(202) });
      expect(fork.calls.some((c) => c.path.endsWith("/update-branch"))).toBe(false);
    });

    it("labels a failed one as blocked, plans only in a dry run, and skips a fork, another base and a draft", async () => {
      const red = await run({ ci: "failure" });
      expect(red.mine[0]).toMatchObject({ state: "blocked", ci: "failed" });
      expect(red.calls.some((c) => c.method === "PUT")).toBe(false);
      const dry = await run({ dryRun: true });
      expect(dry.mine[0]).toMatchObject({ state: "planned" });
      expect(dry.calls.some((c) => c.method !== "GET")).toBe(false);
      for (const pr of [
        { head: { sha: "sha9", ref: "renovate/actions", repo: { full_name: "someone/stale-repo" } } },
        { base: { ref: "next" } },
        { draft: true },
      ]) {
        const x = await run({ pr });
        expect(x.mine[0]).toMatchObject({ state: "skipped" });
        expect(x.calls.some((c) => c.method !== "GET")).toBe(false);
      }
    });

    it("goes on when the search fails", async () => {
      const { mine, r } = await run({ search: () => [422, { message: "Validation Failed" }] });
      expect(mine).toEqual([]);
      expect(r.results.every((x) => x.state !== "error")).toBe(true);
    });
  });

  it("waits with a green merge while a workflow run of another branch is not done, but not longer than YIELD_MAX_HOURS", async () => {
    const routes = (created: string) => ({
      ...green,
      [`GET ${base}/secret-repo/pulls`]: (_b: unknown, u: URL) => [200, u.searchParams.get("state") === "open" ? [pull(7, "secret-repo", { created_at: created })] : []],
      [`GET ${base}/secret-repo/pulls/7`]: () => [200, pull(7, "secret-repo", { created_at: created })],
      [`PATCH ${base}/secret-repo/pulls/7`]: (b: Record<string, unknown> | undefined) => [200, { ...pull(7, "secret-repo", { created_at: created }), ...b }],
      [`GET ${base}/secret-repo`]: meta,
      [`PATCH ${base}/secret-repo`]: () => [403, { message: "Resource not accessible by integration" }],
      [`POST ${base}/secret-repo/labels`]: () => [201, {}],
      [`POST /graphql`]: () => [200, { errors: [{ message: "Auto merge is not allowed for this repository" }] }],
      [`GET ${base}/secret-repo/actions/runs`]: (_b: unknown, u: URL) =>
        [200, { workflow_runs: u.searchParams.get("status") === "in_progress" ? [{ head_branch: "gate/x" }, { head_branch: "main" }, { head_branch: TRAIN_BRANCH }] : [] }],
      [`PUT ${base}/secret-repo/pulls/7/merge`]: () => [200, { merged: true }],
      [`DELETE ${base}/secret-repo/git/refs/heads/${TRAIN_BRANCH}`]: () => [204, null],
    }) as Record<string, Handler>;
    const now = new Date("2026-01-02T00:00:00Z");
    const run = (created: string) => {
      const s = server(routes(created));
      return apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: updater({ status: "same", sha: "sha7" }), dryRun: false, only: ["secret-repo"], now, candidatePolicy: SHADOW }).then((r) => ({ r, calls: s.calls }));
    };
    const young = await run("2026-01-01T12:00:00Z");
    expect(young.r.results[0]).toMatchObject({ state: "unchanged", ci: "green", autoMerge: "train" });
    expect(young.r.results[0]?.detail).toMatch(/1 workflow run\(s\) of other branches/);
    expect(young.calls.some((c) => c.method === "PUT")).toBe(false);
    const old = await run("2025-12-31T23:00:00Z");
    expect(old.r.results[0]).toMatchObject({ state: "merged", ci: "green", autoMerge: "train" });
  });

  it("does not open a pull request again that a person closed", async () => {
    const fp = selectUpdates(fixture(), ["lib-repo"]).ready[0]?.fingerprint;
    const { gh, calls } = server({
      [`GET ${base}/lib-repo/pulls`]: (_b, u) =>
        [200, u.searchParams.get("state") === "open" ? [] : [pull(4, "lib-repo", { state: "closed", merged_at: null, body: `x <!-- release-train:fingerprint=${fp} -->` })]],
      [`GET ${base}/lib-repo`]: meta,
    });
    const up = updater();
    const r = await apply({ owner: OWNER, plan: fixture(), gh, updater: up, dryRun: false, only: ["lib-repo"] });
    expect(r.results[0]?.state).toBe("declined");
    expect(up.seen).toEqual([]);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("opens no pull request when the lockfile does not get the target versions", async () => {
    const { gh, calls } = server({ [`GET ${base}/lib-repo/pulls`]: () => [200, []], [`GET ${base}/lib-repo`]: meta });
    const r = await apply({ owner: OWNER, plan: fixture(), gh, updater: updater({ status: "unresolved", unresolved: ["@ex/core"] }), dryRun: false, only: ["lib-repo"] });
    expect(r.results[0]?.state).toBe("skipped");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("skips a workspace with git submodules, because its clone cannot install", async () => {
    const p = fixture();
    p.repos = p.repos.map((r) => (r.name === "lib-repo" ? { ...r, submodules: ["libs/linked"] } : r));
    const { gh, calls } = server({ [`GET ${base}/lib-repo/pulls`]: () => [200, []], [`GET ${base}/lib-repo`]: meta });
    const up = updater();
    for (const dryRun of [true, false]) {
      const r = await apply({ owner: OWNER, plan: p, gh, updater: up, dryRun, only: ["lib-repo"] });
      expect(r.results[0]?.state).toBe("skipped");
      expect(r.results[0]?.detail).toMatch(/git submodules \(libs\/linked\)/);
    }
    expect(up.seen).toEqual([]);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("closes the pull request with a mark when its versions are younger than the minimumReleaseAge", async () => {
    const { gh, calls } = server({
      [`GET ${base}/lib-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(4, "lib-repo")] : []],
      [`GET ${base}/lib-repo/pulls/4`]: () => [200, pull(4, "lib-repo")],
      [`GET ${base}/lib-repo`]: meta,
      [`POST ${base}/lib-repo/issues/4/comments`]: () => [201, {}],
      [`PATCH ${base}/lib-repo/pulls/4`]: (b) => [200, { ...pull(4, "lib-repo"), ...b }],
      [`DELETE ${base}/lib-repo/git/refs/heads/${TRAIN_BRANCH}`]: () => [204, null],
    });
    const young = [{ dep: "@ex/core", version: "2.0.0", readyAt: "2026-01-02T00:00:00.000Z" }];
    const r = await apply({ owner: OWNER, plan: fixture(), gh, updater: updater({ status: "young", sha: null, young }), dryRun: false, only: ["lib-repo"] });
    expect(r.results[0]).toMatchObject({ state: "waiting" });
    expect(r.results[0]?.detail).toContain("@ex/core@2.0.0 at 2026-01-02T00:00:00.000Z");
    const patch = calls.find((c) => c.method === "PATCH" && c.path === `${base}/lib-repo/pulls/4`);
    expect(patch?.body?.["state"]).toBe("closed");
    expect(String(patch?.body?.["body"])).toContain("release-train:closed-by-train");
  });

  it("waits and keeps the open pull request when the tarball of a version is not ready", async () => {
    const { gh, calls } = server({
      [`GET ${base}/lib-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(4, "lib-repo")] : []],
      [`GET ${base}/lib-repo/pulls/4`]: () => [200, pull(4, "lib-repo")],
      [`GET ${base}/lib-repo`]: meta,
    });
    const r = await apply({ owner: OWNER, plan: fixture(), gh, updater: updater({ status: "tarball", sha: null, tarballs: ["@ex/core@2.0.0"] }), dryRun: false, only: ["lib-repo"] });
    expect(r.results[0]).toMatchObject({ state: "waiting", detail: "It waits for the tarball of @ex/core@2.0.0 on npm." });
    expect(r.results[0]?.pr).not.toBeNull();
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("opens a pull request again that the train closed itself", async () => {
    const fp = selectUpdates(fixture(), ["lib-repo"]).ready[0]?.fingerprint;
    const body = `x <!-- release-train:fingerprint=${fp} -->\n<!-- release-train:closed-by-train -->`;
    const { gh } = server({
      [`GET ${base}/lib-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [] : [pull(4, "lib-repo", { state: "closed", merged_at: null, body })]],
      [`GET ${base}/lib-repo`]: meta,
    });
    const up = updater({ status: "unresolved", unresolved: ["@ex/core"] });
    await apply({ owner: OWNER, plan: fixture(), gh, updater: up, dryRun: false, only: ["lib-repo"] });
    expect(up.seen.length).toBe(1);
  });

  it("shows only the items that are old enough in a partial update", async () => {
    const u = selectUpdates(fixture(), ["lib-repo"]).ready[0] as RepoUpdate;
    const text = prBody(u, { changes: [], unresolved: [], tool: "pnpm 12.0.0", young: [{ dep: "@ex/core", version: "2.0.0", readyAt: "2026-01-02T00:00:00.000Z" }] });
    expect(text).toContain("younger than the minimumReleaseAge of pnpm, so a later run adds them: `@ex/core@2.0.0` (ready at 2026-01-02T00:00:00.000Z)");
  });

  it("keeps each private name out of the log, the public report and the summary", async () => {
    const { gh } = server({ [`GET ${base}/secret-repo/pulls`]: () => [200, [pull(7, "secret-repo")]], [`GET ${base}/lib-repo`]: meta, [`GET ${base}/secret-repo`]: meta });
    const lines: string[] = [];
    const r = await apply({ owner: OWNER, plan: fixture(), gh, updater: updater(), dryRun: true, log: (l) => lines.push(l) });
    const pub = publicReport(r, "key");
    const text = `${lines.join("\n")}\n${applySummary(pub)}\n${JSON.stringify(pub)}`;
    expect(text).not.toContain("secret");
    expect(text).toContain("lib-repo");
    expect(applySummary(pub)).toContain("Wave 0: 2 pull requests. Public: lib-repo. Count of private repositories: 1.");
  });
});

/** A plan where each repository of `names` has one lockfile update of the same dev dependency. */
function fan(names: readonly string[], priv: readonly string[] = []) {
  const repos = [
    repo("tool-repo", { "": { name: "@ex/tool", version: "1.1.0" } }),
    ...names.map((n) => repo(n, { "": { name: n, private: true, devDependencies: { "@ex/tool": "^1.0.0" } } }, { private: priv.includes(n), resolved: { "": { "@ex/tool": "1.0.0" } } })),
  ];
  return plan(buildGraph({ owner: OWNER, repos, npm: { "@ex/tool": npm("1.1.0") }, now: new Date("2026-01-01T00:00:00Z") }));
}

/** The start of a run in the slot `n`. Slot 0 is even, so the update pushes go first. */
const slot = (n: number): Date => new Date(n * RUN_MS);

/** A GitHub that remembers the open pull requests of the train, so one run sees the pull requests of an earlier run. */
function memory(names: readonly string[]) {
  const prs = new Map<string, ReturnType<typeof pull>>();
  /** The committer date of the head commit of each pull request. A repository with no date gives HTTP 404. */
  const pushed = new Map<string, string>();
  const routes: Record<string, Handler> = {};
  names.forEach((name, i) => {
    const n = 10 + i;
    routes[`GET ${base}/${name}`] = meta;
    routes[`GET ${base}/${name}/pulls`] = (_b, u) => {
      const pr = prs.get(name);
      return [200, u.searchParams.get("state") === "open" && pr ? [pr] : []];
    };
    routes[`GET ${base}/${name}/pulls/${n}`] = () => [200, { ...prs.get(name), mergeable: true }];
    routes[`POST ${base}/${name}/pulls`] = (b) => {
      const pr = pull(n, name, { ...b, labels: [] });
      prs.set(name, pr);
      return [201, pr];
    };
    routes[`PATCH ${base}/${name}/pulls/${n}`] = () => [200, prs.get(name)];
    routes[`POST ${base}/${name}/labels`] = () => [201, {}];
    routes[`POST ${base}/${name}/issues/${n}/labels`] = () => [200, []];
    routes[`GET ${base}/${name}/compare/main...sha${n}`] = () => [200, { behind_by: 0 }];
    routes[`GET ${base}/${name}/commits/sha${n}/check-runs`] = () => [200, { check_runs: [{ status: "in_progress", conclusion: null }] }];
    routes[`GET ${base}/${name}/commits/sha${n}/status`] = () => [200, { state: "pending", total_count: 0 }];
    routes[`GET ${base}/${name}/commits/sha${n}`] = () => {
      const date = pushed.get(name);
      return date ? [200, { commit: { committer: { date } } }] : [404, { message: "Not Found" }];
    };
  });
  return { ...server(routes), prs, pushed, routes };
}

/** An updater that pushes a branch one time. After it, the branch has the changes, as with the real updater. */
function once(): Updater & { pushed: string[]; cloned: string[] } {
  const pushed: string[] = [];
  const cloned: string[] = [];
  return {
    pushed,
    cloned,
    async update(u) {
      cloned.push(u.repo);
      const first = !pushed.includes(u.repo);
      if (first) pushed.push(u.repo);
      return { status: first ? "pushed" : "same", sha: "newsha", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null };
    },
  };
}

const stateOf = (r: { results: { repo: string; state: string }[] }) => Object.fromEntries(r.results.map((x) => [x.repo, x.state]));

describe("the pace of the update pushes", () => {
  const names = ["a-repo", "b-repo", "c-repo", "d-repo", "e-repo"];

  it("stops the update pushes at the limit, with no clone and no write for the repositories that wait", async () => {
    const { gh, calls } = memory(names);
    const up = once();
    const r = await apply({ owner: OWNER, plan: fan(names), gh, updater: up, dryRun: false, maxPushes: 2, now: slot(0) });
    expect(up.cloned).toEqual(["a-repo", "b-repo"]);
    expect(stateOf(r)).toEqual({ "a-repo": "opened", "b-repo": "opened", "c-repo": "waiting", "d-repo": "waiting", "e-repo": "waiting" });
    expect(calls.filter((c) => c.method !== "GET" && /(c|d|e)-repo/.test(c.path))).toEqual([]);
    const waiting = r.results.find((x) => x.repo === "c-repo");
    expect(waiting).toMatchObject({ paced: true, pr: null, ci: null, autoMerge: null });
    expect(waiting?.detail).toContain("This run pushed 2 branches, the most of one run");
    expect(applySummary(r)).toContain("Waiting for a later run: 3. Public: c-repo, d-repo, e-repo. Count of private repositories: 0.");
    expect(applySummary(r)).not.toContain("Waiting for a release");
  });

  it("does not stop an update push while the runners are busy, and does not read the count of the runners", async () => {
    const { gh } = memory(names);
    const up = once();
    let counts = 0;
    const runnersBusy = async () => {
      counts += 1;
      return BUSY_LIMIT + 10;
    };
    const r = await apply({ owner: OWNER, plan: fan(names), gh, updater: up, dryRun: false, maxPushes: 2, runnersBusy, now: slot(0) });
    expect(up.pushed).toEqual(["a-repo", "b-repo"]);
    expect(counts).toBe(0);
    expect(r.results.find((x) => x.repo === "c-repo")?.detail).not.toContain("jobs run on the runners");
  });

  it("takes a repository that waits in a later run, pushes each repository one time, and clones no waiting repository", async () => {
    const { gh } = memory(names);
    const p = fan(names);
    const up = once();
    const pushedBy: number[] = [];
    let last = stateOf({ results: [] });
    for (let n = 0; n < 3; n++) {
      const before = up.pushed.length;
      last = stateOf(await apply({ owner: OWNER, plan: p, gh, updater: up, dryRun: false, maxPushes: 2, now: slot(2 * n) }));
      pushedBy.push(up.pushed.length - before);
    }
    expect(pushedBy).toEqual([2, 2, 1]);
    expect([...up.pushed].sort()).toEqual(names);
    expect(Object.values(last).includes("waiting")).toBe(false);
  });

  describe("a labeled pull request that is behind", () => {
    const L = "tool-repo";
    /** This function adds a green labeled pull request of another author in `tool-repo`, 1 commit behind, with its last push at `date`. */
    const labeled = (m: ReturnType<typeof memory>, date: string) => {
      m.routes["GET /search/issues"] = (_b, u) => [200, { items: u.searchParams.get("q")?.includes(`label:${MERGE_LABEL}`) ? [{ number: 9, repository_url: `https://api.github.com/repos/${OWNER}/${L}` }] : [] }];
      m.routes[`GET ${base}/${L}`] = meta;
      m.routes[`GET ${base}/${L}/pulls/9`] = () => [200, pull(9, L, { body: "a person's pull request", head: { sha: "sha9", ref: "feature", repo: { full_name: `${OWNER}/${L}` } }, labels: [{ name: MERGE_LABEL }], mergeable: true })];
      m.routes[`GET ${base}/${L}/commits/sha9/check-runs`] = () => [200, { check_runs: [{ status: "completed", conclusion: "success" }] }];
      m.routes[`GET ${base}/${L}/commits/sha9/status`] = () => [200, { state: "pending", total_count: 0 }];
      m.routes[`GET ${base}/${L}/commits/sha9`] = () => [200, { commit: { committer: { date } } }];
      m.routes[`GET ${base}/${L}/compare/main...sha9`] = () => [200, { behind_by: 1, files: [] }];
      m.routes[`PUT ${base}/${L}/pulls/9/update-branch`] = () => [202, { message: "Updating pull request branch." }];
    };
    const updates = (m: ReturnType<typeof memory>) => m.calls.filter((c) => c.method === "PUT" && c.path.endsWith(`/${L}/pulls/9/update-branch`)).length;

    it("gets its update within 2 runs at the limit, in the same longest-wait order as the pushes", async () => {
      // 5 updates and a limit of 2: each run is at the limit. The labeled branch waited longer than each update, so a push yields its turn.
      const m = memory(names);
      labeled(m, "1969-12-31T00:00:00Z");
      const up = once();
      const first = await apply({ owner: OWNER, plan: fan(names), gh: m.gh, updater: up, dryRun: false, maxPushes: 2, now: slot(0) });
      expect(up.pushed).toEqual(["a-repo"]);
      expect(updates(m)).toBe(1);
      expect(first.results.find((x) => x.kind === "train-merge")?.detail).toContain("The train merged main into the branch, so CI runs again.");
      const b = first.results.find((x) => x.repo === "b-repo");
      expect(b).toMatchObject({ state: "waiting", paced: true });
      // The merge took one place of the limit, so the second update waits for a later run.
      expect(b?.detail).toContain("This run pushed 2 branches, the most of one run");
    });

    it("goes before the pushes that waited longer, because its merge finishes work in flight", async () => {
      // The updates with no pull request wait from the start of the run, 00:00. The last push of the labeled branch is newer.
      const m = memory(names);
      labeled(m, "1970-01-01T02:30:00Z");
      const up = once();
      const first = await apply({ owner: OWNER, plan: fan(names), gh: m.gh, updater: up, dryRun: false, maxPushes: 2, now: slot(0) });
      expect(updates(m)).toBe(1);
      expect(up.pushed).toEqual(["a-repo"]);
      expect(first.results.find((x) => x.kind === "train-merge")?.detail).toContain("The train merged main into the branch, so CI runs again.");
      // At the limit 0, the merge waits too, and it tells the limit.
      const held = memory(names);
      labeled(held, "1970-01-01T02:30:00Z");
      const second = await apply({ owner: OWNER, plan: fan(names), gh: held.gh, updater: once(), dryRun: false, maxPushes: 0, now: slot(0) });
      expect(updates(held)).toBe(0);
      expect(second.results.find((x) => x.kind === "train-merge")?.detail).toContain("The merge of main into the branch waits: This run pushed 0 branches");
    });
  });

  it("pushes the newest versions when a repository that waited gets its turn", async () => {
    const { gh } = memory(["a-repo", "b-repo"]);
    const up = once();
    await apply({ owner: OWNER, plan: fan(["a-repo", "b-repo"]), gh, updater: up, dryRun: false, maxPushes: 1, now: slot(0) });
    const newer = plan(buildGraph({
      owner: OWNER,
      repos: [
        repo("tool-repo", { "": { name: "@ex/tool", version: "1.2.0" } }),
        ...["a-repo", "b-repo"].map((n) => repo(n, { "": { name: n, private: true, devDependencies: { "@ex/tool": "^1.0.0" } } }, { resolved: { "": { "@ex/tool": "1.0.0" } } })),
      ],
      npm: { "@ex/tool": npm("1.2.0") },
      now: new Date("2026-01-01T00:00:00Z"),
    }));
    const seen: string[] = [];
    const record: Updater = { async update(u) { seen.push(`${u.repo} ${u.items[0]?.to ?? ""}`); return { status: "same", sha: "newsha", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null }; } };
    await apply({ owner: OWNER, plan: newer, gh, updater: record, dryRun: false, maxPushes: 5, now: slot(2) });
    expect(seen).toContain("b-repo 1.2.0");
  });

  it("merges a green open pull request at the limit, with no clone", async () => {
    const fp = selectUpdates(fixture(), ["secret-repo"]).ready[0]?.fingerprint;
    const body = `x <!-- release-train:fingerprint=${fp} -->`;
    const { gh, calls } = server({
      ...green,
      [`GET ${base}/secret-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(7, "secret-repo", { body })] : []],
      [`GET ${base}/secret-repo/pulls/7`]: () => [200, pull(7, "secret-repo", { body })],
      [`GET ${base}/secret-repo`]: meta,
      [`PUT ${base}/secret-repo/pulls/7/merge`]: () => [200, { merged: true }],
      [`DELETE ${base}/secret-repo/git/refs/heads/${TRAIN_BRANCH}`]: () => [204, null],
    });
    const up = updater();
    const r = await apply({ owner: OWNER, plan: fixture(), gh, updater: up, dryRun: false, only: ["secret-repo"], maxPushes: 0, now: slot(0) });
    expect(up.seen).toEqual([]);
    expect(r.results[0]).toMatchObject({ state: "merged", ci: "green", autoMerge: "train" });
    expect(r.results[0]).not.toHaveProperty("paced");
    expect(calls.some((c) => c.method === "PUT")).toBe(true);
  });

  it("settles an open pull request whose push waits: green merges, red blocks, and a branch that is behind waits", async () => {
    const run = async (checks: { status: string; conclusion: string | null }[], behind: number) => {
      const s = server({
        ...green,
        [`GET ${base}/secret-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(7, "secret-repo")] : []],
        [`GET ${base}/secret-repo/pulls/7`]: () => [200, { ...pull(7, "secret-repo"), mergeable: true }],
        [`GET ${base}/secret-repo`]: meta,
        [`GET ${base}/secret-repo/commits/sha7/check-runs`]: () => [200, { check_runs: checks }],
        [`GET ${base}/secret-repo/compare/main...sha7`]: () => [200, { behind_by: behind }],
        [`PUT ${base}/secret-repo/pulls/7/merge`]: () => [200, { merged: true }],
        [`DELETE ${base}/secret-repo/git/refs/heads/${TRAIN_BRANCH}`]: () => [204, null],
        [`POST ${base}/secret-repo/issues/7/labels`]: () => [200, []],
      });
      const up = updater();
      const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: up, dryRun: false, only: ["secret-repo"], maxPushes: 0, now: slot(0), candidatePolicy: SHADOW });
      expect(up.seen).toEqual([]);
      return { x: r.results[0], calls: s.calls };
    };
    const ok = { status: "completed", conclusion: "success" };
    expect((await run([ok], 0)).x).toMatchObject({ state: "merged", ci: "green" });
    const red = await run([{ status: "completed", conclusion: "failure" }], 0);
    expect(red.x).toMatchObject({ state: "blocked", ci: "failed" });
    expect(red.calls.find((c) => c.path === `${base}/secret-repo/issues/7/labels`)?.body).toEqual({ labels: [BLOCKED_LABEL] });
    const behind = await run([ok], 2);
    expect(behind.x).toMatchObject({ state: "waiting", ci: "green", paced: true, pr: { number: 7 } });
    expect(behind.x?.detail).toContain("2 commit(s) behind main");
    expect(behind.x?.detail).toContain("the most of one run");
    expect(behind.calls.some((c) => c.method === "PUT" && c.path.endsWith("/merge"))).toBe(false);
    // The merge of main starts CI as a push does, so it also waits for the limit of pushes.
    expect(behind.calls.some((c) => c.method === "PUT" && c.path.endsWith("/pulls/7/update-branch"))).toBe(false);
    expect(behind.x?.detail).toContain("The merge of main into the branch waits");
    // The detail tells the limit of the run once, not again after the text of the merge.
    expect(behind.x?.detail.split("This run pushed 0 branches")).toHaveLength(2);
  });

  it("counts only a real push: a clone that pushes nothing leaves the limit free, and a branch that has its changes can still push", async () => {
    const quiet = updater({ status: "young", sha: null, young: [{ dep: "@ex/tool", version: "1.1.0", readyAt: "2026-01-02T00:00:00.000Z" }] });
    await apply({ owner: OWNER, plan: fan(names), gh: memory(names).gh, updater: quiet, dryRun: false, maxPushes: 1, now: slot(0) });
    expect(quiet.seen).toHaveLength(names.length);

    const two = ["a-repo", "b-repo"];
    const m = memory(two);
    const fp = selectUpdates(fan(two), ["a-repo"]).ready[0]?.fingerprint;
    m.prs.set("a-repo", pull(10, "a-repo", { body: `x <!-- release-train:fingerprint=${fp} -->` }));
    const up = updater();
    const r = await apply({ owner: OWNER, plan: fan(two), gh: m.gh, updater: up, dryRun: false, maxPushes: 1, now: slot(0) });
    expect(up.seen.map((u) => u.repo)).toEqual(["a-repo"]);
    expect(stateOf(r)).toEqual({ "a-repo": "updated", "b-repo": "waiting" });
  });

  it("gives each repository a turn when the first repositories need a push in each run", async () => {
    const m = memory(names);
    const p = fan(names);
    const up = updater();
    for (let n = 0; n < names.length; n++) {
      m.prs.clear();
      await apply({ owner: OWNER, plan: p, gh: m.gh, updater: up, dryRun: false, maxPushes: 1, now: slot(n) });
    }
    expect(up.seen.map((u) => u.repo).sort()).toEqual(names);
    expect(rotate(["a", "b", "c"], 4)).toEqual(["b", "c", "a"]);
    expect(rotate([], 4)).toEqual([]);
  });

  it("pushes first the open pull requests that waited longest, not only the start of the rotation", async () => {
    const m = memory(names);
    // a-repo has the newest push and e-repo the oldest. The rotation of slot 0 starts at a-repo.
    names.forEach((name, i) => {
      m.prs.set(name, pull(10 + i, name));
      m.pushed.set(name, `2026-01-0${9 - i}T00:00:00Z`);
    });
    const up = updater();
    await apply({ owner: OWNER, plan: fan(names), gh: m.gh, updater: up, dryRun: false, maxPushes: 2, now: slot(0) });
    expect(up.seen.map((u) => u.repo)).toEqual(["e-repo", "d-repo"]);
    const times: Record<string, string> = { x: "2026-01-02T00:00:00Z", z: "2026-01-01T00:00:00Z", w: "not a time" };
    // An item with no pull request, or with no time that parses, goes first in the order of the list.
    expect(longestWaitFirst(["x", "y", "z", "w"], (k) => times[k])).toEqual(["y", "w", "z", "x"]);
    expect(longestWaitFirst([], () => undefined)).toEqual([]);
    // With since, an item with no pull request waits from that time: after z and before x.
    expect(longestWaitFirst(["x", "y", "z"], (k) => times[k], "2026-01-01T12:00:00Z")).toEqual(["z", "y", "x"]);
  });

  it("puts the finishing items first, then the oldest key, then the place in the rotation", () => {
    const list = [
      { at: 1, tie: 0 },
      { at: 5, tie: 1, finish: true },
      { at: 3, tie: 2, finish: true },
      { at: 0, tie: 3, finish: false },
      { at: Number.NEGATIVE_INFINITY, tie: 4 },
      { at: 3, tie: 5, finish: true },
    ];
    expect(queueOrder(list).map((x) => x.tie)).toEqual([2, 5, 1, 4, 3, 0]);
    expect(queueOrder([])).toEqual([]);
  });

  it("pushes first an open pull request that is green and behind, before a push that waited longer", async () => {
    // Both repositories have an open pull request. CI runs on a-repo, which had its last push first. b-repo is green and
    // 33 commits behind, so the behind rule asks for a new build: one push lets it merge.
    const two = ["a-repo", "b-repo"];
    const m = memory(two);
    two.forEach((name, i) => m.prs.set(name, pull(10 + i, name)));
    m.pushed.set("a-repo", "1969-12-30T00:00:00Z");
    m.pushed.set("b-repo", "1969-12-31T00:00:00Z");
    m.routes[`GET ${base}/b-repo/compare/main...sha11`] = () => [200, { behind_by: 33, files: [] }];
    m.routes[`GET ${base}/b-repo/commits/sha11/check-runs`] = () => [200, { check_runs: [{ status: "completed", conclusion: "success" }] }];
    const up = once();
    const r = await apply({ owner: OWNER, plan: fan(two), gh: m.gh, updater: up, dryRun: false, maxPushes: 1, now: slot(0), candidatePolicy: { ...CANDIDATE_POLICY, mode: "strict" } });
    expect(up.cloned).toEqual(["b-repo"]);
    expect(r.results.find((x) => x.repo === "a-repo")).toMatchObject({ state: "waiting", paced: true });
    // With no pace, the run reads no compare for the order.
    const free = memory(two);
    two.forEach((name, i) => free.prs.set(name, pull(10 + i, name)));
    await apply({ owner: OWNER, plan: fan(two), gh: free.gh, updater: once(), dryRun: true, now: slot(0), candidatePolicy: { ...CANDIDATE_POLICY, mode: "strict" } });
    expect(free.calls.filter((c) => c.path.includes("/compare/")).length).toBeLessThanOrEqual(two.length);
  });

  it("puts the items of the first list before all other tiers", () => {
    const list = [
      { at: 1, tie: 0 },
      { at: 5, tie: 1, finish: true },
      { at: 3, tie: 2, finish: true },
      { at: 0, tie: 3, finish: false },
      { at: Number.NEGATIVE_INFINITY, tie: 4 },
      { at: 3, tie: 5, finish: true },
      { at: 9, tie: 6, first: true },
      { at: 2, tie: 7, first: true, finish: true },
    ];
    expect(queueOrder(list).map((x) => x.tie)).toEqual([7, 6, 2, 5, 1, 4, 3, 0]);
  });

  it("gives the one push to a repository of the first list, before 4 finishing items that waited longer", async () => {
    // f1 to f4 are green and 30 commits behind, so each finishes work in flight, and each had its last push before t-repo.
    // t-repo is not behind and has the newest push. Only the first list puts it first.
    const five = ["f1-repo", "f2-repo", "f3-repo", "f4-repo", "t-repo"];
    const setUp = () => {
      const m = memory(five);
      five.forEach((name, i) => {
        m.prs.set(name, pull(10 + i, name));
        m.pushed.set(name, `1969-12-2${i + 1}T00:00:00Z`);
        if (name !== "t-repo") {
          m.routes[`GET ${base}/${name}/compare/main...sha${10 + i}`] = () => [200, { behind_by: 30, files: [] }];
          m.routes[`GET ${base}/${name}/commits/sha${10 + i}/check-runs`] = () => [200, { check_runs: [{ status: "completed", conclusion: "success" }] }];
        }
      });
      return m;
    };
    const strict = { ...CANDIDATE_POLICY, mode: "strict" as const };
    const run = async (first: readonly string[], priv: readonly string[] = []) => {
      const up = once();
      const lines: string[] = [];
      const r = await apply({ owner: OWNER, plan: fan(five, priv), gh: setUp().gh, updater: up, dryRun: false, maxPushes: 1, now: slot(0), candidatePolicy: strict, first, log: (l) => lines.push(l) });
      return { up, r, lines };
    };
    const listed = await run([`${OWNER}/t-repo`, "other-owner/none"]);
    expect(listed.up.cloned).toEqual(["t-repo"]);
    expect(listed.r.results.find((x) => x.repo === "f1-repo")).toMatchObject({ state: "waiting", paced: true });
    expect(listed.lines).toContain(`The first list puts ${OWNER}/t-repo first in the queue. The names of the list that are not a public repository of the plan have no effect: 1.`);
    // With no first list, the finishing item with the oldest push goes first.
    expect((await run([])).up.cloned).toEqual(["f1-repo"]);
    // A private repository on the list has no effect, and the log does not name it.
    const hidden = await run([`${OWNER}/t-repo`], ["t-repo"]);
    expect(hidden.up.cloned).toEqual(["f1-repo"]);
    expect(hidden.lines.filter((l) => l.startsWith("The first list puts"))).toEqual([
      "The first list puts no repository first in the queue. The names of the list that are not a public repository of the plan have no effect: 1.",
    ]);
  });

  it("keeps the place of a pull request that gets a label or an edit with no push", async () => {
    const m = memory(names);
    // e-repo has the oldest push. An edit with no push (a label, the auto-merge switch) gave it the newest updated_at.
    names.forEach((name, i) => {
      m.prs.set(name, pull(10 + i, name, { updated_at: name === "e-repo" ? "2026-02-01T00:00:00Z" : "2026-01-20T00:00:00Z" }));
      m.pushed.set(name, name === "e-repo" ? "2026-01-01T00:00:00Z" : "2026-01-05T00:00:00Z");
    });
    const up = updater();
    await apply({ owner: OWNER, plan: fan(names), gh: m.gh, updater: up, dryRun: false, maxPushes: 1, now: slot(0) });
    expect(up.seen.map((u) => u.repo)).toEqual(["e-repo"]);
    // With no readable commit, the time is updated_at. Then e-repo is the last.
    m.pushed.clear();
    up.seen.length = 0;
    await apply({ owner: OWNER, plan: fan(names), gh: m.gh, updater: up, dryRun: false, maxPushes: 1, now: slot(0) });
    expect(up.seen.map((u) => u.repo)).toEqual(["a-repo"]);
  });

  describe("and the waves", () => {
    /** mid-repo adopts @ex/base and then releases. top-repo waits for that release. The other repositories only adopt. */
    const waves = () => {
      const repos = [
        repo("base-repo", { "": { name: "@ex/base", version: "2.0.0" } }),
        repo("mid-repo", { "": { name: "@ex/mid", version: "1.0.0", dependencies: { "@ex/base": "^1.0.0" } } }, { resolved: { "": { "@ex/base": "1.0.0" } } }),
        repo("top-repo", { "": { name: "top", private: true, dependencies: { "@ex/mid": "^1.0.0" } } }, { resolved: { "": { "@ex/mid": "1.0.0" } } }),
        ...["a-repo", "b-repo", "z-repo"].map((n) => repo(n, { "": { name: n, private: true, devDependencies: { "@ex/base": "^1.0.0" } } }, { resolved: { "": { "@ex/base": "1.0.0" } } })),
      ];
      return plan(buildGraph({ owner: OWNER, repos, npm: { "@ex/base": npm("2.0.0"), "@ex/mid": npm("1.0.0") }, now: new Date("2026-01-01T00:00:00Z") }));
    };
    const all = ["mid-repo", "top-repo", "a-repo", "b-repo", "z-repo"];

    it("keeps a later wave behind the earlier wave, and pushes first the update that an older pull request waits for", async () => {
      const p = waves();
      const later = selectUpdates(p).waiting.find((w) => w.repo === "top-repo");
      expect(later?.dependsOn).toContain("release:mid-repo");
      expect(selectUpdates(p).ready.every((u) => u.wave === 0)).toBe(true);
      for (let n = 0; n < 8; n++) {
        // top-repo has an open pull request from before the run. mid-repo inherits its wait, so it is the oldest in each slot.
        const m = memory(all);
        m.prs.set("top-repo", pull(11, "top-repo"));
        m.pushed.set("top-repo", "1969-12-01T00:00:00Z");
        const up = once();
        const r = await apply({ owner: OWNER, plan: p, gh: m.gh, updater: up, dryRun: false, maxPushes: 1, now: slot(n) });
        expect(up.pushed).toEqual(["mid-repo"]);
        const top = r.results.find((x) => x.repo === "top-repo");
        expect(top).toMatchObject({ state: "waiting" });
        expect(top).not.toHaveProperty("paced");
      }
    });

    it("does not deadlock: the limit stops no wave for good, and the later wave stays out of the count", async () => {
      const m = memory(all);
      const p = waves();
      const up = once();
      for (let n = 0; n < 4; n++) await apply({ owner: OWNER, plan: p, gh: m.gh, updater: up, dryRun: false, maxPushes: 1, now: slot(2 * n) });
      expect([...up.pushed].sort()).toEqual(["a-repo", "b-repo", "mid-repo", "z-repo"]);
    });
  });

  describe("as one queue, by fast-check", () => {
    /** The start of the need of key `k`: minute `k` of 1969-12-01. Each start is before each run. */
    const keyTime = (k: number): string => new Date(Date.parse("1969-12-01T00:00:00Z") + k * 60_000).toISOString();
    /**
     * This function runs the train until each update is pushed. Before run r, the repositories of `arrivals[r]` arrive,
     * with their stable keys. A pushed pull request merges before the next run. The function gives for each run the
     * candidates in key order and the pushes, and for each repository its run of arrival and of push.
     */
    const simulate = async (arrivals: readonly (readonly { name: string; key: number }[])[], limit: number) => {
      const names = arrivals.flat().map((a) => a.name);
      const m = memory(names);
      const up = once();
      const keys = new Map<string, number>();
      const arrived = new Map<string, number>();
      const pushedIn = new Map<string, number>();
      const waiting: string[] = [];
      const runs: { order: string[]; pushed: string[] }[] = [];
      for (let r = 0; r < arrivals.length || waiting.length > 0; r++) {
        if (r > 100) throw new Error("the simulation does not end");
        for (const a of arrivals[r] ?? []) {
          keys.set(a.name, a.key);
          arrived.set(a.name, r);
          waiting.push(a.name);
        }
        const order = [...waiting].sort((x, y) => (keys.get(x) ?? 0) - (keys.get(y) ?? 0));
        const before = up.pushed.length;
        if (waiting.length > 0) {
          await apply({ owner: OWNER, plan: fan(waiting), gh: m.gh, updater: up, dryRun: false, maxPushes: limit, needSince: (u) => keyTime(keys.get(u.repo) ?? 0), now: slot(r) });
        }
        const pushed = up.pushed.slice(before);
        for (const name of pushed) {
          m.prs.delete(name);
          waiting.splice(waiting.indexOf(name), 1);
          pushedIn.set(name, r);
        }
        runs.push({ order, pushed });
      }
      return { runs, keys, arrived, pushedIn };
    };
    /**
     * A backlog of at most 4 L repositories at the first run, then at most L new repositories in each run, with distinct
     * keys. Without the backlog, each run pushes all candidates, and the order has no effect.
     */
    const scenario = fc
      .integer({ min: 1, max: 3 })
      .chain((limit) => fc.tuple(fc.constant(limit), fc.integer({ min: 0, max: 4 * limit }), fc.array(fc.integer({ min: 0, max: limit }), { maxLength: 4 })))
      .chain(([limit, backlog, more]) => {
        const counts = [backlog, ...more];
        const total = counts.reduce((a, b) => a + b, 0);
        return fc.uniqueArray(fc.integer({ min: 0, max: 50_000 }), { minLength: total, maxLength: total }).map((keys) => {
          let i = 0;
          const arrivals = counts.map((c) => Array.from({ length: c }, () => ({ name: `r${i}-repo`, key: keys[i++] as number })));
          return { limit, arrivals };
        });
      });
    const params = { numRuns: 40, seed: 20261109 };

    it("pushes in each run a prefix of the key order of its candidates", async () => {
      await fc.assert(
        fc.asyncProperty(scenario, async ({ limit, arrivals }) => {
          const { runs } = await simulate(arrivals, limit);
          for (const run of runs) expect(run.pushed).toEqual(run.order.slice(0, limit));
        }),
        params,
      );
    }, 120_000);

    it("pushes each update within floor((Q - 1 + M) / L) + 1 runs of its arrival", async () => {
      // Q is the place of the update in the key order at its arrival. M is the count of later arrivals with an older key.
      // Each run pushes L candidates from the front, so at most Q - 1 + M candidates go before the update.
      await fc.assert(
        fc.asyncProperty(scenario, async ({ limit, arrivals }) => {
          const { runs, keys, arrived, pushedIn } = await simulate(arrivals, limit);
          for (const [name, r] of arrived) {
            const key = keys.get(name) ?? 0;
            const q = (runs[r]?.order ?? []).filter((x) => (keys.get(x) ?? 0) <= key).length;
            const later = [...arrived].filter(([x, rx]) => rx > r && (keys.get(x) ?? 0) < key).length;
            const took = (pushedIn.get(name) ?? Number.POSITIVE_INFINITY) - r + 1;
            expect(took).toBeLessThanOrEqual(Math.floor((q - 1 + later) / limit) + 1);
          }
        }),
        params,
      );
    }, 120_000);
  });

  it("reports the same plan in a dry run, and pushes nothing", async () => {
    const two = ["a-repo", "b-repo"];
    const fp = selectUpdates(fan(names), ["a-repo"]).ready[0]?.fingerprint;
    const seed = (m: ReturnType<typeof memory>) => m.prs.set("a-repo", pull(10, "a-repo", { body: `x <!-- release-train:fingerprint=${fp} -->` }));
    const options = { owner: OWNER, plan: fan(names), maxPushes: 2, now: slot(0) };
    const dry = memory(names);
    seed(dry);
    const dryUp = once();
    const planned = await apply({ ...options, gh: dry.gh, updater: dryUp, dryRun: true });
    expect(dry.calls.every((c) => c.method === "GET")).toBe(true);
    expect(dryUp.cloned).toEqual([]);
    expect(planned.results.find((x) => x.repo === "a-repo")?.detail).toContain("keeps PR #10");
    const real = memory(names);
    seed(real);
    // The branch of a-repo has its changes, so its update pushes nothing.
    const realUp = once();
    realUp.pushed.push("a-repo");
    const done = await apply({ ...options, gh: real.gh, updater: realUp, dryRun: false });
    const asPlanned = (s: string): string => (s === "waiting" ? "waiting" : "planned");
    expect(Object.fromEntries(planned.results.map((x) => [x.repo, x.state]))).toEqual(Object.fromEntries(done.results.map((x) => [x.repo, asPlanned(x.state)])));
    expect(planned.results.filter((x) => x.state === "waiting").map((x) => x.repo)).toEqual(names.filter((n) => !two.includes(n) && n !== "c-repo"));
  });

  it("keeps each private name out of the report of a repository that waits", async () => {
    const lines: string[] = [];
    const list = ["a-repo", "secret-repo"];
    const r = await apply({ owner: OWNER, plan: fan(list, ["secret-repo"]), gh: memory(list).gh, updater: once(), dryRun: false, maxPushes: 0, now: slot(0), log: (l) => lines.push(l) });
    const pub = publicReport(r, "key");
    const text = `${lines.join("\n")}\n${applySummary(pub)}\n${JSON.stringify(pub)}`;
    expect(text).not.toContain("secret");
    expect(applySummary(pub)).toContain("Waiting for a later run: 2. Public: a-repo. Count of private repositories: 1.");
  });
});

/** A plan as `fan`, where each repository of `noCi` has no workflow file on its default branch. */
function fanNoCi(names: readonly string[], noCi: readonly string[]) {
  const repos = [
    repo("tool-repo", { "": { name: "@ex/tool", version: "1.1.0" } }),
    ...names.map((n) => ({ ...repo(n, { "": { name: n, private: true, devDependencies: { "@ex/tool": "^1.0.0" } } }, { resolved: { "": { "@ex/tool": "1.0.0" } } }), ci: !noCi.includes(n) })),
  ];
  return plan(buildGraph({ owner: OWNER, repos, npm: { "@ex/tool": npm("1.1.0") }, now: new Date("2026-01-01T00:00:00Z") }));
}

describe("a repository with no CI", () => {
  const names = ["a-repo", "b-repo", "c-repo", "d-repo", "e-repo"];

  it("keeps the flag of the snapshot in the plan", () => {
    const p = fanNoCi(names, ["c-repo"]);
    expect(p.repos.find((r) => r.name === "c-repo")?.ci).toBe(false);
    expect(p.repos.find((r) => r.name === "a-repo")?.ci).toBe(true);
    // A snapshot from before the field gives no flag, so its pushes count.
    expect(fan(names).repos.find((r) => r.name === "a-repo")?.ci).toBeUndefined();
  });

  it("pushes a repository with no CI outside the limit of pushes, because its push starts no CI run", async () => {
    const { gh } = memory(names);
    const up = once();
    const lines: string[] = [];
    const r = await apply({ owner: OWNER, plan: fanNoCi(names, ["c-repo", "d-repo"]), gh, updater: up, dryRun: false, maxPushes: 2, now: slot(0), log: (l) => lines.push(l) });
    expect([...up.pushed].sort()).toEqual(["a-repo", "b-repo", "c-repo", "d-repo"]);
    expect(stateOf(r)).toEqual({ "a-repo": "opened", "b-repo": "opened", "c-repo": "opened", "d-repo": "opened", "e-repo": "waiting" });
    expect(r.results.find((x) => x.repo === "c-repo")?.detail).toBe(NO_CI_WAIT);
    expect(r.results.find((x) => x.repo === "a-repo")?.detail).toBe("The train merges it on green in a later run.");
    expect(r.results.find((x) => x.repo === "e-repo")?.detail).toContain("This run pushed 2 branches, the most of one run");
    // The log gives only a count, because the log of a run is public.
    expect(lines).toContain("2 repositories of the plan have no CI workflow: their pushes are outside the limit of pushes, and their pull requests do not merge.");
  });

  it("counts the push of a repository with an unknown CI flag, as before", async () => {
    const { gh } = memory(names);
    const up = once();
    await apply({ owner: OWNER, plan: fan(names), gh, updater: up, dryRun: false, maxPushes: 2, now: slot(0) });
    expect(up.pushed).toEqual(["a-repo", "b-repo"]);
  });

  it("pushes each repository with no CI and at most the limit of the others (property over the sets and the limits)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.subarray(names), fc.integer({ min: 0, max: 5 }), async (noCi, max) => {
        const up = once();
        await apply({ owner: OWNER, plan: fanNoCi(names, noCi), gh: memory(names).gh, updater: up, dryRun: false, maxPushes: max, now: slot(0) });
        const withCi = up.pushed.filter((n) => !noCi.includes(n));
        expect(withCi.length).toBe(Math.min(max, names.length - noCi.length));
        for (const n of noCi) expect(up.pushed).toContain(n);
      }),
      { numRuns: 25, seed: 1221 },
    );
  });

  it("tells that the pull request of a repository with no CI waits for a CI workflow", async () => {
    const m = memory(["c-repo"]);
    const p = fanNoCi(["c-repo"], ["c-repo"]);
    await apply({ owner: OWNER, plan: p, gh: m.gh, updater: once(), dryRun: false, maxPushes: 2, now: slot(0) });
    m.routes[`GET ${base}/c-repo/commits/sha10/check-runs`] = () => [200, { check_runs: [] }];
    m.routes[`GET ${base}/c-repo/commits/sha10/status`] = () => [200, { state: "pending", total_count: 0 }];
    const second = once();
    second.pushed.push("c-repo");
    const r = await apply({ owner: OWNER, plan: p, gh: m.gh, updater: second, dryRun: false, maxPushes: 2, now: slot(2) });
    const row = r.results.find((x) => x.repo === "c-repo");
    expect(row?.ci).toBe("none");
    expect(row?.detail).toContain(NO_CI_WAIT);
    expect(row?.detail).not.toContain("in a later run");
  });
});

describe("an urgent update", () => {
  /** y-repo and z-repo adopt the fix of @ex/fix. They are the last of the plan. a-repo and b-repo adopt another package. */
  const mixed = (priv: readonly string[] = []) => {
    const dev = (n: string, dep: string) => repo(n, { "": { name: n, private: true, devDependencies: { [dep]: "^1.0.0" } } }, { private: priv.includes(n), resolved: { "": { [dep]: "1.0.0" } } });
    const repos = [
      repo("fix-repo", { "": { name: "@ex/fix", version: "1.0.1" } }),
      repo("other-repo", { "": { name: "@ex/other", version: "1.1.0" } }),
      dev("a-repo", "@ex/other"),
      dev("b-repo", "@ex/other"),
      dev("y-repo", "@ex/fix"),
      dev("z-repo", "@ex/fix"),
    ];
    return plan(buildGraph({ owner: OWNER, repos, npm: { "@ex/fix": npm("1.0.1"), "@ex/other": npm("1.1.0") }, now: new Date("2026-01-01T00:00:00Z") }));
  };
  const all = ["a-repo", "b-repo", "y-repo", "z-repo"];
  const urgent = ["@ex/fix"];

  it("passes the limit of pushes, and does not use the count", async () => {
    const up = once();
    const r = await apply({ owner: OWNER, plan: mixed(), gh: memory(all).gh, updater: up, dryRun: false, maxPushes: 1, urgent, now: slot(0) });
    expect(up.pushed).toEqual(["y-repo", "z-repo", "a-repo"]);
    expect(stateOf(r)).toEqual({ "y-repo": "opened", "z-repo": "opened", "a-repo": "opened", "b-repo": "waiting" });
  });

  it("lets an update of another package wait, even with no room in the limit", async () => {
    const up = once();
    const r = await apply({ owner: OWNER, plan: mixed(), gh: memory(all).gh, updater: up, dryRun: false, maxPushes: 0, urgent, now: slot(0) });
    expect(up.pushed).toEqual(["y-repo", "z-repo"]);
    expect(r.results.find((x) => x.repo === "a-repo")).toMatchObject({ state: "waiting", paced: true });
    expect(r.results.find((x) => x.repo === "a-repo")).not.toHaveProperty("urgent");
    expect(r.results.find((x) => x.repo === "y-repo")).toMatchObject({ urgent: true });
    expect(r.results.find((x) => x.repo === "y-repo")).not.toHaveProperty("paced");
    expect(applySummary(r)).toContain("Urgent: 2 (opened 2). Public: y-repo, z-repo. Count of private repositories: 0.");
    expect(applySummary(r)).toContain("Waiting for a later run: 2. Public: a-repo, b-repo.");
  });

  it("goes first in each slot of the rotation", async () => {
    for (let n = 0; n < 8; n++) {
      const up = once();
      await apply({ owner: OWNER, plan: mixed(), gh: memory(all).gh, updater: up, dryRun: false, maxPushes: 0, urgent, now: slot(n) });
      expect([...up.cloned].sort()).toEqual(["y-repo", "z-repo"]);
      const order = once();
      await apply({ owner: OWNER, plan: mixed(), gh: memory(all).gh, updater: order, dryRun: false, maxPushes: 9, urgent, now: slot(n) });
      expect([...order.cloned.slice(0, 2)].sort()).toEqual(["y-repo", "z-repo"]);
    }
  });

  it("keeps the age rule: a young version waits, and the run reports it", async () => {
    const up = updater({ status: "young", sha: null, young: [{ dep: "@ex/fix", version: "1.0.1", readyAt: "2026-01-02T00:00:00.000Z" }] });
    const r = await apply({ owner: OWNER, plan: mixed(), gh: memory(all).gh, updater: up, dryRun: false, maxPushes: 0, urgent, now: slot(0) });
    const y = r.results.find((x) => x.repo === "y-repo");
    expect(y).toMatchObject({ state: "waiting", urgent: true });
    expect(y?.detail).toContain("minimumReleaseAge");
    expect(y?.detail).toContain("2026-01-02T00:00:00.000Z");
    expect(applySummary(r)).toContain("Urgent: 2 (waiting 2).");
  });

  it("names only the urgent packages to the updater", async () => {
    const seen: (string[] | undefined)[] = [];
    const up: Updater = { async update(u) { seen.push(u.urgentDeps); return { status: "pushed", sha: "newsha", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null }; } };
    await apply({ owner: OWNER, plan: mixed(), gh: memory(all).gh, updater: up, dryRun: false, maxPushes: 9, urgent, now: slot(0) });
    expect(seen.filter(Boolean)).toEqual([["@ex/fix"], ["@ex/fix"]]);
    expect(seen.filter((names) => names === undefined).length).toBeGreaterThan(0);
  });

  it("tells a reader the exact versions that pass the age rule", () => {
    const u = selectUpdates(mixed(), ["y-repo"]).ready[0];
    if (!u) throw new Error("no update");
    expect(prBody(u, { changes: [], unresolved: [], tool: "pnpm 12.0.0", young: [], urgentAge: ["fix@1.0.1"] })).toContain("gets each exact version: `fix@1.0.1`.");
  });

  it("keeps the closed pull request of a person", async () => {
    const fp = selectUpdates(mixed(), ["y-repo"]).ready[0]?.fingerprint;
    const body = `x <!-- release-train:fingerprint=${fp} -->`;
    const { gh } = server({
      [`GET ${base}/y-repo`]: meta,
      [`GET ${base}/y-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [] : [pull(4, "y-repo", { state: "closed", merged_at: null, body })]],
    });
    const up = once();
    const r = await apply({ owner: OWNER, plan: mixed(), gh, updater: up, dryRun: false, only: ["y-repo"], urgent, maxPushes: 0, now: slot(0) });
    expect(r.results[0]).toMatchObject({ state: "declined", urgent: true });
    expect(up.cloned).toEqual([]);
  });

  it("keeps the wave order: an update that waits for a release stays out, and the run counts the name", async () => {
    const repos = [
      repo("base-repo", { "": { name: "@ex/base", version: "2.0.0" } }),
      repo("mid-repo", { "": { name: "@ex/mid", version: "1.0.0", dependencies: { "@ex/base": "^1.0.0" } } }, { resolved: { "": { "@ex/base": "1.0.0" } } }),
      repo("top-repo", { "": { name: "top", private: true, dependencies: { "@ex/mid": "^1.0.0" } } }, { resolved: { "": { "@ex/mid": "1.0.0" } } }),
    ];
    const p = plan(buildGraph({ owner: OWNER, repos, npm: { "@ex/base": npm("2.0.0"), "@ex/mid": npm("1.0.0") }, now: new Date("2026-01-01T00:00:00Z") }));
    const up = once();
    const r = await apply({ owner: OWNER, plan: p, gh: memory(["mid-repo", "top-repo"]).gh, updater: up, dryRun: false, maxPushes: 0, urgent: ["@ex/mid"], now: slot(0) });
    expect(up.cloned).toEqual([]);
    expect(r.results.find((x) => x.repo === "top-repo")).toMatchObject({ state: "waiting" });
    expect(r.urgentUnused).toBe(1);
    expect(applySummary(r)).toContain("Urgent names with no ready update: 1.");
  });

  it("pushes nothing in a dry run, and reports the same plan", async () => {
    const m = memory(all);
    const up = once();
    const r = await apply({ owner: OWNER, plan: mixed(), gh: m.gh, updater: up, dryRun: true, maxPushes: 1, urgent, now: slot(0) });
    expect(m.calls.every((c) => c.method === "GET")).toBe(true);
    expect(up.cloned).toEqual([]);
    expect(stateOf(r)).toEqual({ "y-repo": "planned", "z-repo": "planned", "a-repo": "planned", "b-repo": "waiting" });
    expect(r.results.find((x) => x.repo === "y-repo")).toMatchObject({ urgent: true });
  });

  it("gives a private repository only as a count", async () => {
    const lines: string[] = [];
    const list = ["a-repo", "b-repo", "secret-repo", "z-repo"];
    const repos = mixed(["y-repo"]);
    const text = JSON.stringify(repos).replaceAll("y-repo", "secret-repo");
    const r = await apply({ owner: OWNER, plan: JSON.parse(text) as typeof repos, gh: memory(list).gh, updater: once(), dryRun: false, maxPushes: 0, urgent, now: slot(0), log: (l) => lines.push(l) });
    const pub = publicReport(r, "key");
    const out = `${lines.join("\n")}\n${applySummary(pub)}\n${JSON.stringify(pub)}`;
    expect(out).not.toContain("secret");
    expect(applySummary(pub)).toContain("Urgent: 2 (opened 2). Public: z-repo. Count of private repositories: 1.");
  });

  it("ignores the name of a private package, and the report has only a count", async () => {
    const repos = [
      repo("hidden-repo", { "": { name: "@ex/hidden", version: "1.1.0" } }, { private: true }),
      repo("a-repo", { "": { name: "a-repo", private: true, devDependencies: { "@ex/hidden": "^1.0.0" } } }, { resolved: { "": { "@ex/hidden": "1.0.0" } } }),
    ];
    const p = plan(buildGraph({ owner: OWNER, repos, npm: { "@ex/hidden": npm("1.1.0") }, now: new Date("2026-01-01T00:00:00Z") }));
    const up = once();
    const r = await apply({ owner: OWNER, plan: p, gh: memory(["a-repo"]).gh, updater: up, dryRun: false, maxPushes: 0, urgent: ["@ex/hidden"], now: slot(0) });
    expect(up.cloned).toEqual([]);
    expect(r.results.find((x) => x.repo === "a-repo")).toMatchObject({ state: "waiting", paced: true });
    expect(r.urgentUnused).toBe(1);
    expect(`${applySummary(publicReport(r, "key"))}\n${JSON.stringify(publicReport(r, "key"))}`).not.toContain("hidden");
  });
});

describe("a security update that the train finds", () => {
  const GHSA = "GHSA-aaaa-bbbb-cccc";
  const ranges = [{ id: GHSA, package: "@ex/fix", range: "vers:npm/<1.0.1", level: "high" as const, patched: null }];
  const REASON = `\`@ex/fix\` 1.0.0 -> 1.0.2: ${GHSA} (level high, first good version 1.0.1)`;
  const all = ["a-repo", "b-repo", "y-repo", "z-repo"];
  /** y-repo has the version that the advisory covers. z-repo already has the fix and gets a later version. */
  const fixed = (more: { private?: boolean; hiddenFix?: boolean } = {}) => {
    const dev = (n: string, dep: string, from: string, priv = false) => repo(n, { "": { name: n, private: true, devDependencies: { [dep]: "^1.0.0" } } }, { private: priv, resolved: { "": { [dep]: from } } });
    const repos = [
      repo("fix-repo", { "": { name: "@ex/fix", version: "1.0.2" } }, { private: more.hiddenFix ?? false }),
      repo("other-repo", { "": { name: "@ex/other", version: "1.1.0" } }),
      dev("a-repo", "@ex/other", "1.0.0"),
      dev("b-repo", "@ex/other", "1.0.0"),
      dev("y-repo", "@ex/fix", "1.0.0", more.private),
      dev("z-repo", "@ex/fix", "1.0.1"),
    ];
    return plan(buildGraph({ owner: OWNER, repos, npm: { "@ex/fix": npm("1.0.2"), "@ex/other": npm("1.1.0") }, now: new Date("2026-01-01T00:00:00Z") }));
  };
  /** This function runs the train with no urgent name of a person. */
  const run = async (p = fixed(), reading: Partial<AdvisoryReading> = {}, more: { urgent?: string[]; maxPushes?: number } = {}) => {
    const asked: AdvisoryTarget[][] = [];
    const lines: string[] = [];
    const seen: RepoUpdate[] = [];
    const m = memory(all);
    const up: Updater = { async update(u) { seen.push(u); return { status: "pushed", sha: "newsha", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null }; } };
    const advisories = async (targets: readonly AdvisoryTarget[]) => { asked.push([...targets]); return { ranges, failed: 0, unreadable: 0, ...reading }; };
    const r = await apply({ owner: OWNER, plan: p, gh: m.gh, updater: up, dryRun: false, maxPushes: 0, advisories, now: slot(0), log: (l) => lines.push(l), ...more });
    return { r, asked, lines, seen, calls: m.calls };
  };

  it("passes the limit of pushes, and an update with no fix waits", async () => {
    const { r, seen } = await run();
    expect(seen.map((u) => u.repo)).toEqual(["y-repo"]);
    expect(r.results.find((x) => x.repo === "y-repo")).toMatchObject({ state: "opened", urgent: true });
    expect(r.results.find((x) => x.repo === "z-repo")).toMatchObject({ state: "waiting", paced: true });
    expect(r.results.find((x) => x.repo === "z-repo")).not.toHaveProperty("urgent");
    expect(r.security).toMatchObject({ packages: 2, updates: 1, advisories: [GHSA], coveredUpdates: 0, covered: [], failed: 0, unreadable: 0 });
    expect(applySummary(r)).toContain(`Security updates that the train found: 1 (${GHSA}), in 2 packages.`);
    expect(applySummary(r)).toContain(`Goes first: ${REASON}.`);
  });

  it("goes before each other update, also when the limit has room for all", async () => {
    const { seen } = await run(fixed(), {}, { maxPushes: 9 });
    expect(seen).toHaveLength(4);
    expect(seen[0]?.repo).toBe("y-repo");
  });

  it("gives no first place to a new version that the advisory still covers, and the plan tells it", async () => {
    const { r } = await run(fixed(), { ranges: [{ ...ranges[0]!, range: "vers:npm/<1.0.5" }] });
    expect(r.results.find((x) => x.repo === "y-repo")).toMatchObject({ state: "waiting", paced: true });
    expect(r.results.some((x) => x.urgent)).toBe(false);
    expect(r.security).toMatchObject({ updates: 0, coveredUpdates: 2 });
    expect(applySummary(r)).toContain("so the advisory does not make them urgent: 2.");
    expect(applySummary(r)).toContain(`Still covered: \`@ex/fix\` 1.0.0 -> 1.0.2: ${GHSA} (level high, first good version 1.0.5).`);
  });

  it("lets the name of a person win over the advisory that still covers the new version", async () => {
    const { r, seen } = await run(fixed(), { ranges: [{ ...ranges[0]!, range: "vers:npm/<1.0.5" }] }, { urgent: ["@ex/fix"] });
    expect(r.results.find((x) => x.repo === "y-repo")).toMatchObject({ state: "opened", urgent: true });
    expect(seen.map((u) => u.urgentDeps)).toEqual([["@ex/fix"], ["@ex/fix"]]);
  });

  it("keeps the age rule, because no person named the version", async () => {
    const { seen } = await run();
    expect(seen[0]?.urgentDeps ?? []).toEqual([]);
  });

  it("tells the advisory in the pull request", async () => {
    const { calls } = await run();
    const body = JSON.stringify(calls.find((c) => c.method === "POST" && c.path.endsWith("/pulls"))?.body);
    expect(body).toContain(`https://github.com/advisories/${GHSA}`);
    expect(body).toContain("`@ex/fix` 1.0.0 -> 1.0.2");
    expect(body).toContain("(level high, first good version 1.0.1)");
  });

  it("asks only for public packages that a ready update changes", async () => {
    expect((await run()).asked).toEqual([[{ package: "@ex/fix", repo: `${OWNER}/fix-repo` }, { package: "@ex/other", repo: `${OWNER}/other-repo` }]]);
    const hidden = await run(fixed({ hiddenFix: true }));
    expect(hidden.asked).toEqual([[{ package: "@ex/other", repo: `${OWNER}/other-repo` }]]);
  });

  it("gives an advisory that only a private repository has as a count", async () => {
    const { r, lines } = await run(fixed({ private: true }));
    expect(r.security).toMatchObject({ updates: 1, advisories: [], reasons: [] });
    expect(`${lines.join("\n")}\n${JSON.stringify(publicReport(r, "key"))}\n${applySummary(r)}`).not.toContain(GHSA);
  });

  it("goes on after a failed read, and tells it", async () => {
    const { r, lines } = await run(fixed(), { ranges: [], failed: 2 });
    expect(r.results.map((x) => [x.repo, x.state])).toEqual((await run(fixed(), { ranges: [] })).r.results.map((x) => [x.repo, x.state]));
    expect(r.results.find((x) => x.repo === "y-repo")).toMatchObject({ state: "waiting", paced: true });
    expect(applySummary(r)).toContain("No read: 2 lists of advisories.");
    expect(lines.some((l) => l.startsWith("::warning::The run did not read 2 lists"))).toBe(true);
  });
});

describe("helpers", () => {
  it("joins the check runs and the commit status", () => {
    expect(ciState([], null)).toBe("none");
    expect(ciState([{ status: "in_progress", conclusion: null }], null)).toBe("running");
    expect(ciState([{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "skipped" }], null)).toBe("green");
    expect(ciState([{ status: "completed", conclusion: "success" }], { state: "failure", total_count: 1 })).toBe("failed");
    expect(ciState([{ status: "completed", conclusion: "cancelled" }], null)).toBe("failed");
  });

  it("gives no read, never green or none, when a read of the CI failed", () => {
    // The check runs pass, but the commit status gave the answer 403 (an App with no permission for commit statuses).
    expect(ciState([{ status: "completed", conclusion: "success" }], null, true)).toBe("unread");
    expect(ciState([], null, true)).toBe("unread");
    expect(ciState([{ status: "in_progress", conclusion: null }], null, true)).toBe("unread");
    // A failure that a read shows still decides.
    expect(ciState([{ status: "completed", conclusion: "failure" }], null, true)).toBe("failed");
    expect(ciState([], { state: "error", total_count: 1 }, true)).toBe("failed");
  });

  it("counts only the newest run of each workflow, so a cancelled older run of the same commit does not fail it", () => {
    const runs = [
      { status: "completed", conclusion: "cancelled", check_suite: { id: 1 } },
      { status: "completed", conclusion: "success", check_suite: { id: 2 } },
      { status: "completed", conclusion: "success", check_suite: { id: 3 } },
      { status: "completed", conclusion: "success", check_suite: null },
    ];
    const workflows = [
      { workflow_id: 10, check_suite_id: 1, created_at: "2026-11-02T00:33:00Z" },
      { workflow_id: 10, check_suite_id: 2, created_at: "2026-11-02T00:34:00Z" },
      { workflow_id: 11, check_suite_id: 3, created_at: "2026-11-02T00:33:00Z" },
    ];
    expect(latestRuns(runs, workflows).map((r) => r.check_suite?.id ?? null)).toEqual([2, 3, null]);
    expect(ciState(latestRuns(runs, workflows), null)).toBe("green");
    // A newest run that failed still fails
    const later = [...workflows, { workflow_id: 11, check_suite_id: 4, created_at: "2026-11-02T00:35:00Z" }];
    expect(ciState(latestRuns([...runs, { status: "completed", conclusion: "failure", check_suite: { id: 4 } }], later), null)).toBe("failed");
    // Without the workflow runs, each check counts
    expect(ciState(latestRuns(runs, []), null)).toBe("failed");
  });

  it("takes the higher id as the newer run when two runs of a workflow start in the same second", () => {
    // layout-contract#331: two runs of "Carry sources" started at 03:12:11Z. The older one was cancelled and the newer one passed.
    // GitHub listed the cancelled run first.
    const runs = [
      { status: "completed", conclusion: "cancelled", check_suite: { id: 1 } },
      { status: "completed", conclusion: "success", check_suite: { id: 2 } },
    ];
    const at = "2026-11-16T03:12:11Z";
    const workflows = [
      { id: 43796727398, workflow_id: 10, check_suite_id: 1, created_at: at, status: "completed", conclusion: "cancelled" },
      { id: 43796728538, workflow_id: 10, check_suite_id: 2, created_at: at, status: "completed", conclusion: "success" },
    ];
    expect(latestRuns(runs, workflows).map((r) => r.check_suite?.id)).toEqual([2]);
    expect(ciState(latestRuns(runs, workflows), null)).toBe("green");
    // The order of the list does not change the result
    expect(ciState(latestRuns(runs, [...workflows].reverse()), null)).toBe("green");
    // When the newer run failed, the commit fails
    const newerFailed = workflows.map((w) => ({ ...w, id: w.check_suite_id === 1 ? 43796728538 : 43796727398 }));
    expect(ciState(latestRuns(runs, newerFailed), null)).toBe("failed");
  });

  it("leaves out a failed job of a workflow run that ended in success, because the job has continue-on-error", () => {
    // The CI of lag#160: the job "Safari on iOS" failed, and its workflow run ended in success
    const runs = [
      { name: "Browser tests (Safari on iOS, simulator)", status: "completed", conclusion: "failure", check_suite: { id: 1 } },
      { name: "Unit tests", status: "completed", conclusion: "success", check_suite: { id: 1 } },
      { name: "Audit", status: "completed", conclusion: "success", check_suite: { id: 2 } },
    ];
    const workflows = [
      { workflow_id: 10, check_suite_id: 1, created_at: "2026-11-16T04:19:10Z", status: "completed", conclusion: "success" },
      { workflow_id: 11, check_suite_id: 2, created_at: "2026-11-16T04:19:10Z", status: "completed", conclusion: "success" },
    ];
    expect(latestRuns(runs, workflows).map((r) => r.name)).toEqual(["Unit tests", "Audit"]);
    expect(ciState(latestRuns(runs, workflows), null)).toBe("green");
    // A workflow run that ended in failure keeps its failed job
    const failed = workflows.map((w) => (w.check_suite_id === 1 ? { ...w, conclusion: "failure" } : w));
    expect(ciState(latestRuns(runs, failed), null)).toBe("failed");
    // A workflow run that is not done keeps its failed job, because its end is not known
    const running = workflows.map((w) => (w.check_suite_id === 1 ? { ...w, status: "in_progress", conclusion: null } : w));
    expect(ciState(latestRuns(runs, running), null)).toBe("failed");
    // A workflow run with no conclusion in the answer keeps each check, as before
    const unread = workflows.map(({ workflow_id, check_suite_id, created_at }) => ({ workflow_id, check_suite_id, created_at }));
    expect(ciState(latestRuns(runs, unread), null)).toBe("failed");
    // A check run of another app, with no check suite, still counts
    expect(ciState(latestRuns([...runs, { name: "external", status: "completed", conclusion: "failure", check_suite: null }], workflows), null)).toBe("failed");
  });

  it("writes the fingerprint and the lockfile changes into the body", () => {
    const u = selectUpdates(fixture(), ["lib-repo"]).ready[0] as RepoUpdate;
    const body = prBody(u, {
      tool: "pnpm 12.0.0",
      unresolved: [],
      changes: [
        { path: "", dep: "@ex/core", from: "1.0.0", to: "2.0.0", intended: true },
        { path: "", dep: "other", from: "abc", to: "def", intended: false },
      ],
    });
    expect(bodyFingerprint(body)).toBe(u.fingerprint);
    expect(body).toContain("| `@ex/core` | `.` | devDependencies | `^1.0.0` -> `^2.0.0` | 1.0.0 -> 2.0.0 |");
    expect(body).toContain("- `other` in `.`: abc -> def");
  });

  it("changes a range and keeps the format of package.json", () => {
    expect(replaceRange("^1.0.0", "^1.0.0", "^2.0.0")).toBe("^2.0.0");
    expect(replaceRange("npm:@ex/core@^1.0.0", "^1.0.0", "^2.0.0")).toBe("npm:@ex/core@^2.0.0");
    expect(replaceRange("workspace:*", "^1.0.0", "^2.0.0")).toBeNull();
    const text = '{\n    "name": "x",\n    "dependencies": {\n        "@ex/core": "^1.0.0"\n    }\n}\n';
    const out = editManifest(text, [{ type: "dependencies", dep: "@ex/core", range: "^1.0.0", newRange: "^2.0.0" }]);
    expect(out.text).toBe(text.replace("^1.0.0", "^2.0.0"));
    expect(editManifest(text, [{ type: "devDependencies", dep: "@ex/core", range: "^1.0.0", newRange: "^2.0.0" }]).failed).toEqual(["@ex/core"]);
  });

  it("edits only own keys, so a name such as __proto__ does not change Object.prototype", () => {
    // JSON.parse makes "__proto__" an own key, so the guard of the names is necessary as well as the own-key check.
    const text = '{\n  "dependencies": {\n    "__proto__": "^1.0.0",\n    "@ex/core": "^1.0.0"\n  }\n}\n';
    const edits = [
      { type: "dependencies", dep: "__proto__", range: "^1.0.0", newRange: "^2.0.0" },
      { type: "__proto__", dep: "toString", range: "^1.0.0", newRange: "^2.0.0" },
      { type: "dependencies", dep: "constructor", range: "^1.0.0", newRange: "^2.0.0" },
    ];
    const out = editManifest(text, edits);
    expect(out.failed).toEqual(["__proto__", "toString", "constructor"]);
    expect(out.text).toBe(text);
    expect(({} as Record<string, unknown>)["^2.0.0"]).toBeUndefined();
    expect(typeof Object.prototype.toString).toBe("function");
  });

  it("lists the lockfile changes and marks the intended ones", () => {
    const c = lockChanges({ "": { a: "1.0.0", b: "1.0.0" } }, { "": { a: "1.1.0", b: "1.0.0", c: "1.0.0" } }, new Set(["|a"]));
    expect(c).toEqual([
      { path: "", dep: "a", from: "1.0.0", to: "1.1.0", intended: true },
      { path: "", dep: "c", from: null, to: "1.0.0", intended: false },
    ]);
  });
});

describe("redaction", () => {
  it("replaces only whole names", async () => {
    const { redactName } = await import("./cli.ts");
    expect(redactName("Private: 1. Privat: x", "Privat", "H")).toBe("Private: 1. H: x");
    expect(redactName("repo secret-repo and @ex/secret-repo and github.com/o/secret-repo/pull/1.", "secret-repo", "H")).toBe("repo H and @ex/H and github.com/o/H/pull/1.");
    expect(redactName("my-secret-repo2", "secret-repo", "H")).toBe("my-secret-repo2");
  });
});

describe("merge method", () => {
  it("uses a merge commit when the repository permits it", async () => {
    const { mergeMethod } = await import("./apply.ts");
    expect(mergeMethod(null)).toBe("merge");
    expect(mergeMethod({ allow_merge_commit: true })).toBe("merge");
    expect(mergeMethod({ allow_merge_commit: false, allow_squash_merge: true })).toBe("squash");
    expect(mergeMethod({ allow_merge_commit: false, allow_squash_merge: false })).toBe("rebase");
  });
});

describe("author", () => {
  it("reads Name <email>", async () => {
    const { parseAuthor } = await import("./cli.ts");
    expect(parseAuthor("bot[bot] <1+bot[bot]@users.noreply.github.com>")).toEqual({ name: "bot[bot]", email: "1+bot[bot]@users.noreply.github.com" });
    expect(parseAuthor(null).name).toBe("release-train");
    expect(parseAuthor("no email").name).toBe("release-train");
  });
});

describe("minimumReleaseAge", () => {
  it("reads the policy from pnpm-workspace.yaml and .npmrc, with the default of pnpm 11 and later", () => {
    expect(releaseAgePolicy("", "", "12.10.1")).toEqual({ minutes: 1440, exclude: [] });
    expect(releaseAgePolicy("", "", "10.4.0")).toEqual({ minutes: 0, exclude: [] });
    expect(releaseAgePolicy("packages:\n  - a\nminimumReleaseAge: 0\n", "", "12.0.0").minutes).toBe(0);
    expect(releaseAgePolicy("", "minimum-release-age=60\n", "12.0.0").minutes).toBe(60);
    const yaml = "minimumReleaseAge: 30\nminimumReleaseAgeExclude:\n  - '@ex/*'\n  - other@1.0.0\nonlyBuiltDependencies: []\n";
    expect(releaseAgePolicy(yaml, "", "12.0.0")).toEqual({ minutes: 30, exclude: ["@ex/*", "other@1.0.0"] });
    expect(releaseAgePolicy("minimumReleaseAgeExclude: [a, \"@b/c\"]\n", "", "12.0.0").exclude).toEqual(["a", "@b/c"]);
  });

  it("matches the exclude patterns by name and version", () => {
    expect(ageExcluded(["@ex/*"], "@ex/core", "2.0.0")).toBe(true);
    expect(ageExcluded(["@ex/*"], "@other/core", "2.0.0")).toBe(false);
    expect(ageExcluded(["@ex/core@1.0.0 || 2.0.0"], "@ex/core", "2.0.0")).toBe(true);
    expect(ageExcluded(["@ex/core@1.0.0"], "@ex/core", "2.0.0")).toBe(false);
  });

  it("gives young when each target version is too young, before it changes a file", async () => {
    const cmds: string[] = [];
    const run: RunFn = async (cmd, args) => {
      cmds.push(`${cmd} ${args[0] ?? ""}`);
      return { code: 0, stdout: cmd === "pnpm" ? "12.10.1\n" : "", stderr: "" };
    };
    const f: FetchFn = async () => new Response(JSON.stringify({ time: { "2.0.0": "2026-01-01T12:00:00.000Z" } }), { status: 200 });
    const up = gitUpdater({ owner: OWNER, token: "t", author: { name: "a", email: "a@b" }, run, fetch: f, now: () => Date.parse("2026-01-02T00:00:00.000Z") });
    const u = selectUpdates(fixture(), ["lib-repo"]).ready[0] as RepoUpdate;
    const one = { ...u, lockKind: "pnpm" as const, items: u.items.filter((i) => i.dep === "@ex/core") };
    const r = await up.update(one, { defaultBranch: "main", rebuild: false });
    expect(r.status).toBe("young");
    expect(r.young).toEqual([{ dep: "@ex/core", version: "2.0.0", readyAt: "2026-01-02T12:00:00.000Z" }]);
    expect(cmds.some((c) => c.startsWith("pnpm update"))).toBe(false);
  });
});

describe("gitUpdater and conventions fix", () => {
  /** The update of lib-repo, with conventions at the version `to` in place of @ex/util. */
  const update = (to: string): RepoUpdate => {
    const u = selectUpdates(fixture(), ["lib-repo"]).ready[0] as RepoUpdate;
    return { ...u, lockKind: "pnpm" as const, items: u.items.filter((i) => i.dep === "@ex/util").map((i) => ({ ...i, dep: CONVENTIONS, to })) };
  };
  /**
   * `typecheck` gives the exit code of the typecheck script from the text of tsconfig.test.json. Without it, the
   * repository has no typecheck script. The fix writes "fixed" into tsconfig.test.json, and the clone has "old".
   */
  const start = async (u: RepoUpdate, typecheck?: (config: string) => number, prettier = false) => {
    const cmds: string[] = [];
    const trees: string[] = [];
    const fixEnv: NodeJS.ProcessEnv[] = [];
    const events: string[] = [];
    let message = "";
    const run: RunFn = async (cmd, args, opts) => {
      cmds.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "git" && args[0] === "clone") {
        const scripts = typecheck === undefined ? {} : { scripts: { typecheck: "tsc -p tsconfig.test.json" } };
        const devDependencies = { [CONVENTIONS]: "^0.8.0", ...(prettier ? { prettier: "^3.0.0" } : {}) };
        writeFileSync(join(opts.cwd, "package.json"), `${JSON.stringify({ name: "x", ...scripts, devDependencies }, null, 2)}\n`);
        writeFileSync(join(opts.cwd, "tsconfig.test.json"), "old");
        mkdirSync(join(opts.cwd, ".git"), { recursive: true });
        writeFileSync(join(opts.cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
      }
      if (cmd === "git" && args[0] === "write-tree") {
        trees.push(readFileSync(join(opts.cwd, "tsconfig.test.json"), "utf8"));
        return { code: 0, stdout: `tree${String(trees.length)}\n`, stderr: "" };
      }
      if (cmd === "git" && args[0] === "show") {
        const [tree, file] = (args[1] ?? "").split(":");
        const text = trees[Number((tree ?? "").slice(4)) - 1];
        return file === "tsconfig.test.json" && text !== undefined ? { code: 0, stdout: text, stderr: "" } : { code: 128, stdout: "", stderr: "no such path" };
      }
      if (cmd === "pnpm" && args[0] === "run" && args[1] === "typecheck") {
        const code = typecheck?.(readFileSync(join(opts.cwd, "tsconfig.test.json"), "utf8")) ?? 0;
        const stdout = code === 0 ? "" : "vitest.config.ts(4,16): error TS9037: Default exports can't be inferred with --isolatedDeclarations.\n";
        return { code, stdout, stderr: "" };
      }
      // gone.ts is a file that the fix removed
      if (cmd === "git" && args[0] === "diff" && args[1] === "--name-only" && args.length === 2) return { code: 0, stdout: "package.json\npnpm-lock.yaml\nvitest.config.ts\ngone.ts\n", stderr: "" };
      if (cmd === "git" && args.includes("commit")) message = args[args.indexOf("-m") + 1] ?? "";
      // The branch of the train does not exist yet
      if (cmd === "git" && args[0] === "fetch") return { code: 128, stdout: "", stderr: "no such ref" };
      if (cmd === "pnpm" && args[0] === "install") {
        const to = u.items[0]?.to ?? "";
        writeFileSync(join(opts.cwd, "pnpm-lock.yaml"), `lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n      '${CONVENTIONS}':\n        specifier: ^0.8.0\n        version: ${to}\n`);
      }
      if (cmd === "pnpm" && args[0] === "dlx") {
        fixEnv.push(opts.env ?? {});
        const event = opts.env?.["GITHUB_EVENT_PATH"];
        events.push(event !== undefined && existsSync(event) ? readFileSync(event, "utf8") : "");
        if (typecheck !== undefined) {
          writeFileSync(join(opts.cwd, "tsconfig.test.json"), "fixed");
          writeFileSync(join(opts.cwd, "vitest.config.ts"), "export default {};\n");
          return { code: 0, stdout: JSON.stringify({ changed: ["tsconfig.test.json", "vitest.config.ts"], passes: 2, failed: false }), stderr: "" };
        }
        return { code: 1, stdout: JSON.stringify({ changed: [".github/workflows/ci.yml", "vitest.config.ts"], passes: 2, failed: true }), stderr: "" };
      }
      const stdout = cmd === "pnpm" && args[0] === "--version" ? "12.10.1\n" : cmd === "git" && args[0] === "status" ? " M package.json\n" : "";
      return { code: 0, stdout, stderr: "" };
    };
    const up = gitUpdater({ owner: OWNER, token: "t", author: { name: "a", email: "a@b" }, run, fetch: async () => new Response("{}", { status: 200 }) });
    const result = await up.update(u, { defaultBranch: "main", rebuild: false });
    return { cmds, fixEnv, events, message, result };
  };

  it("starts the fix of the target version with the repository of the clone, and keeps its files in the commit", async () => {
    const { cmds, fixEnv, events, message, result } = await start(update("0.8.2"));
    // typed-files needs the typescript of the repository: an install with no scripts, just before the fix
    const fix = cmds.indexOf(`pnpm dlx ${CONVENTIONS}@0.8.2 fix --json`);
    expect(fix).toBeGreaterThan(0);
    expect(cmds.slice(0, fix).filter((c) => c.startsWith("pnpm")).at(-1)).toBe("pnpm install --frozen-lockfile --ignore-scripts");
    expect(fixEnv[0]?.["GITHUB_REPOSITORY"]).toBe(`${OWNER}/lib-repo`);
    expect(fixEnv[0]).not.toHaveProperty("GITHUB_STEP_SUMMARY");
    expect(fixEnv[0]?.["GITHUB_REF_NAME"]).toBe("main");
    // The fake git gives no commit, so the fix gets no GITHUB_SHA, and never the commit of the train
    expect(fixEnv[0]).not.toHaveProperty("GITHUB_SHA");
    for (const name of ["GITHUB_ENV", "GITHUB_PATH", "GITHUB_OUTPUT"]) expect(fixEnv[0], name).not.toHaveProperty(name);
    expect(Object.keys(fixEnv[0] ?? {}).filter((key) => key.startsWith("GIT_CONFIG_"))).toEqual([]);
    // The event file names the clone and its visibility, not the train: a rule of conventions reads the visibility there
    const event = fixEnv[0]?.["GITHUB_EVENT_PATH"] ?? "";
    expect(event.replace(/\\/g, "/").endsWith(`/${CLONE_EVENT_FILE}`)).toBe(true);
    expect(events[0]).toBe(cloneEvent(`${OWNER}/lib-repo`, update("0.8.2").private));
    expect(result).toMatchObject({ status: "pushed", fixed: [".github/workflows/ci.yml", "vitest.config.ts"] });
    expect(message).toContain("- conventions fix: .github/workflows/ci.yml, vitest.config.ts");
    // A new file of the fix is not tracked, so `git add -u` does not stage it: the train stages each file of the fix by name
    const commit = cmds.findIndex((c) => c.includes(" commit "));
    expect(cmds.slice(0, commit)).toContain("git add -A -- .github/workflows/ci.yml vitest.config.ts");
    expect(prBody(update("0.8.2"), result)).toContain("## Conventions fix");
  });

  it("removes a fix when the typecheck fails with it and passes without it", async () => {
    const { cmds, message, result } = await start(update("0.8.2"), (config) => (config === "fixed" ? 2 : 0));
    expect(cmds.filter((c) => c === "pnpm run typecheck")).toHaveLength(2);
    expect(result).not.toHaveProperty("fixed");
    expect(result).toMatchObject({ status: "pushed", reverted: ["tsconfig.test.json", "vitest.config.ts"] });
    expect(result.fixError).toContain("TS9037");
    expect(message).toContain("- conventions fix removed, it broke typecheck: tsconfig.test.json, vitest.config.ts");
    const body = prBody(update("0.8.2"), result);
    expect(body).toContain("## Conventions fix removed");
    expect(body).toContain("error TS9037");
  });

  it("keeps a fix when the typecheck passes with it, or fails also without it", async () => {
    const passes = await start(update("0.8.2"), () => 0);
    expect(passes.cmds.filter((c) => c === "pnpm run typecheck")).toHaveLength(1);
    expect(passes.result).toMatchObject({ fixed: ["tsconfig.test.json", "vitest.config.ts"] });
    const fails = await start(update("0.8.2"), () => 2);
    expect(fails.cmds.filter((c) => c === "pnpm run typecheck")).toHaveLength(2);
    expect(fails.result).toMatchObject({ fixed: ["tsconfig.test.json", "vitest.config.ts"] });
    expect(fails.result).not.toHaveProperty("reverted");
    // The fix is back: the second snapshot restored it
    expect(fails.cmds.filter((c) => c.startsWith("git show tree2:"))).toHaveLength(2);
  });

  it("gives the changed files the format of a repository with Prettier, but not the lockfile", async () => {
    const { cmds } = await start(update("0.8.2"), () => 0, true);
    const format = cmds.filter((c) => c.startsWith("pnpm exec prettier"));
    expect(format).toEqual(["pnpm exec prettier --write --ignore-unknown -- package.json vitest.config.ts"]);
    expect(cmds.indexOf(format[0] ?? "")).toBeGreaterThan(cmds.indexOf(`pnpm dlx ${CONVENTIONS}@0.8.2 fix --json`));
    const without = await start(update("0.8.2"), () => 0);
    expect(without.cmds.some((c) => c.includes("prettier"))).toBe(false);
  });

  it("does not start the fix for a version before the command", async () => {
    const { cmds, result } = await start(update("0.8.1"));
    expect(cmds.some((c) => c.startsWith("pnpm dlx"))).toBe(false);
    expect(result).not.toHaveProperty("fixed");
    expect(prBody(update("0.8.1"), result)).not.toContain("## Conventions fix");
  });
});

describe("gitUpdater and the first API report", () => {
  const update = (dep: string = CONVENTIONS): RepoUpdate => {
    const u = selectUpdates(fixture(), ["lib-repo"]).ready[0] as RepoUpdate;
    return { ...u, lockKind: "pnpm" as const, items: u.items.filter((i) => i.dep === "@ex/util").map((i) => ({ ...i, dep, to: "0.29.0" })) };
  };
  const REPORT = "packages/a/test/api/public-api.txt";

  /** The clone has the script `start`. The fix adds `check:api` and writes LICENSE. The step `broken` fails. */
  const start = async (options: { had?: boolean; script?: string; broken?: string; config?: string; noBuild?: boolean; noReport?: string; tool?: boolean; committed?: boolean } = {}) => {
    const dep = options.tool === true ? API_REPORT_PACKAGE : CONVENTIONS;
    const cmds: string[] = [];
    const trees: { manifest: string; lock: string }[] = [];
    let message = "";
    let manifest = "";
    let reportStayed = false;
    const run: RunFn = async (cmd, args, opts) => {
      const line = `${cmd} ${args.join(" ")}`;
      cmds.push(line);
      const file = join(opts.cwd, "package.json");
      if (cmd === "git" && args[0] === "clone") {
        const apiReport = options.config === undefined ? {} : { apiReport: { report: options.config } };
        const scripts = { ...(options.noBuild === true ? {} : { build: "tsc" }), ...(options.had === true ? { "check:api": options.script ?? "api-report check" } : {}) };
        writeFileSync(file, `${JSON.stringify({ name: "x", scripts, ...apiReport, devDependencies: { [dep]: "^0.8.0" } }, null, 2)}\n`);
        if (options.committed === true) {
          mkdirSync(join(opts.cwd, "packages/a/test/api"), { recursive: true });
          writeFileSync(join(opts.cwd, REPORT), "old report\n");
        }
      }
      if (cmd === "git" && args[0] === "write-tree") {
        trees.push({ manifest: readFileSync(file, "utf8"), lock: readFileSync(join(opts.cwd, "pnpm-lock.yaml"), "utf8") });
        return { code: 0, stdout: `tree${String(trees.length)}\n`, stderr: "" };
      }
      if (cmd === "git" && args[0] === "show") {
        const [tree, name] = (args[1] ?? "").split(":");
        const saved = trees[Number((tree ?? "").slice(4)) - 1];
        const text = name === "package.json" ? saved?.manifest : name === "pnpm-lock.yaml" ? saved?.lock : undefined;
        return text !== undefined ? { code: 0, stdout: text, stderr: "" } : { code: 128, stdout: "", stderr: "no such path" };
      }
      if (cmd === "git" && args[0] === "ls-files") {
        const made = [REPORT, "packages/a/api.md", "LICENSE"].filter((name) => existsSync(join(opts.cwd, name)));
        return { code: 0, stdout: made.map((name) => `${name}\n`).join(""), stderr: "" };
      }
      if (cmd === "git" && args[0] === "fetch") return { code: 128, stdout: "", stderr: "no such ref" };
      if (cmd === "git" && args.includes("commit")) {
        message = args[args.indexOf("-m") + 1] ?? "";
        manifest = readFileSync(file, "utf8");
        reportStayed = existsSync(join(opts.cwd, REPORT));
      }
      if (cmd === "pnpm" && args[0] === "dlx") {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as { scripts: Record<string, string> };
        parsed.scripts["check:api"] = "api-report check";
        writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`);
        writeFileSync(join(opts.cwd, "LICENSE"), "MIT\n");
        return { code: 0, stdout: JSON.stringify({ changed: ["package.json", "LICENSE"], passes: 2, failed: false }), stderr: "" };
      }
      if (options.broken !== undefined && line.startsWith(options.broken)) return { code: 1, stdout: "", stderr: "src/a.ts(1,1): error TS2307: Cannot find module.\n" };
      if (options.noReport !== undefined && line === "pnpm exec api-report update") return { code: 1, stdout: `Errors:\n  packages/a: ${options.noReport}\n\nNext line.\n`, stderr: "" };
      if (cmd === "pnpm" && args[0] === "exec" && args[1] === "api-report") {
        mkdirSync(join(opts.cwd, "packages/a/test/api"), { recursive: true });
        writeFileSync(join(opts.cwd, REPORT), "report\n");
        writeFileSync(join(opts.cwd, "packages/a/api.md"), "report\n");
      }
      if (cmd === "pnpm" && args[0] === "install") {
        const to = update().items[0]?.to ?? "";
        writeFileSync(join(opts.cwd, "pnpm-lock.yaml"), `lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n      '${dep}':\n        specifier: ^0.8.0\n        version: ${to}\n`);
      }
      const stdout = cmd === "pnpm" && args[0] === "--version" ? "12.10.1\n" : cmd === "git" && args[0] === "status" ? " M package.json\n" : "";
      return { code: 0, stdout, stderr: "" };
    };
    const up = gitUpdater({ owner: OWNER, token: "t", author: { name: "a", email: "a@b" }, run, fetch: async () => new Response("{}", { status: 200 }) });
    const result = await up.update(update(dep), { defaultBranch: "main", rebuild: false });
    return { cmds, message, result, manifest, reportStayed };
  };

  it("builds and writes the report in the commit of the fix that adds the script", async () => {
    const { cmds, message, result, manifest } = await start();
    const fix = cmds.indexOf(`pnpm dlx ${CONVENTIONS}@0.29.0 fix --json`);
    const after = cmds.slice(fix + 1);
    const order = ["pnpm install --lockfile-only", "pnpm install --frozen-lockfile --ignore-scripts", "pnpm run build", "pnpm exec api-report update"].map((c) => after.indexOf(c));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(result).toMatchObject({ status: "pushed", fixed: ["package.json", "LICENSE", REPORT] });
    expect(message).toContain(`- conventions fix: package.json, LICENSE, ${REPORT}`);
    expect(cmds.slice(0, cmds.findIndex((c) => c.includes(" commit ")))).toContain(`git add -A -- package.json LICENSE ${REPORT}`);
    expect(manifest).toContain("check:api");
  });

  it("builds each package when the root has no script build, as CI does", async () => {
    const { cmds, result } = await start({ noBuild: true });
    const built = cmds.indexOf("pnpm -r --if-present run build");
    expect(built).toBeGreaterThan(-1);
    expect(cmds).not.toContain("pnpm run build");
    expect(built).toBeLessThan(cmds.indexOf("pnpm exec api-report update"));
    expect(result).toMatchObject({ status: "pushed", fixed: ["package.json", "LICENSE", REPORT] });
  });

  it("gives the reason of the report in the indented lines below the heading", async () => {
    const { result } = await start({ noReport: ".: build/index.d.ts is missing. Build the package first." });
    expect(result.fixError).toBe("Errors:\n  packages/a: .: build/index.d.ts is missing. Build the package first.");
    expect(prBody(update(), result)).toContain("is missing. Build the package first.");
  });

  it("uses the report file that the repository names", async () => {
    const { result } = await start({ config: "./api.md" });
    expect(result).toMatchObject({ fixed: ["package.json", "LICENSE", "packages/a/api.md"] });
  });

  it("writes the reports in the commit of an update that moves api-report", async () => {
    const { cmds, message, result } = await start({ had: true, tool: true });
    const order = ["pnpm install --lockfile-only", "pnpm install --frozen-lockfile --ignore-scripts", "pnpm run build", "pnpm exec api-report update"].map((c) => cmds.lastIndexOf(c));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(result).toMatchObject({ status: "pushed", apiReports: [REPORT] });
    expect(result.fixed).toBeUndefined();
    expect(message).toContain("- api-report update: 1 report");
    expect(cmds.slice(0, cmds.findIndex((c) => c.includes(" commit ")))).toContain(`git add -A -- ${REPORT}`);
    expect(prBody(update(API_REPORT_PACKAGE), result)).toContain("## API reports\n");
  });

  it("builds only the packages with a report and their dependencies when the root has no script build", async () => {
    // highways 2026-11-15: the build of packages/site read the history of git, and the clone has one commit
    const { cmds, result } = await start({ had: true, tool: true, noBuild: true, committed: true });
    const built = cmds.indexOf("pnpm -r --if-present --filter {packages/a}... run build");
    expect(built).toBeGreaterThan(-1);
    expect(cmds).not.toContain("pnpm -r --if-present run build");
    expect(built).toBeLessThan(cmds.lastIndexOf("pnpm exec api-report update"));
    expect(result).toMatchObject({ status: "pushed", apiReports: [REPORT] });
  });

  it("writes the reports of the folders that the script check:api names", async () => {
    // Logger 2026-11-06: the workspace names only site, and the script is `api-report check .`
    const { cmds, result } = await start({ had: true, tool: true, script: "api-report check ." });
    expect(cmds).toContain("pnpm exec api-report update .");
    expect(cmds).not.toContain("pnpm exec api-report update");
    expect(result).toMatchObject({ status: "pushed", apiReports: [REPORT] });
  });

  it("keeps the update and tells the step when a step of the reports fails", async () => {
    for (const broken of ["pnpm run build", "pnpm exec api-report update"]) {
      const { message, result, manifest } = await start({ had: true, tool: true, broken });
      expect(result).toMatchObject({ status: "pushed", apiReportStep: broken });
      expect(result.apiReportError).toContain("TS2307");
      expect(result.apiReports).toBeUndefined();
      expect(message).toContain(`- api-report update did not finish, it failed at ${broken}`);
      expect(manifest).toContain(API_REPORT_PACKAGE);
      expect(prBody(update(API_REPORT_PACKAGE), result)).toContain("## API reports not updated");
    }
  });

  it("does not start api-report update when the repository has no script", async () => {
    const { cmds, result } = await start({ tool: true });
    expect(cmds).not.toContain("pnpm exec api-report update");
    expect(result.apiReports).toBeUndefined();
  });

  it("writes no report for a repository that already has the script", async () => {
    const { cmds, result } = await start({ had: true });
    expect(cmds).not.toContain("pnpm exec api-report update");
    expect(cmds).not.toContain("pnpm run build");
    expect(result).toMatchObject({ fixed: ["package.json", "LICENSE"] });
  });

  it("removes the script and keeps the other fixes when a step of the report fails", async () => {
    for (const broken of ["pnpm run build", "pnpm exec api-report update"]) {
      const { cmds, message, result, manifest, reportStayed } = await start({ broken });
      expect(cmds).toContain(broken);
      expect(result).toMatchObject({ status: "pushed", fixed: ["LICENSE"], reverted: ["package.json"] });
      expect(result.fixStep).toContain(broken);
      expect(result.fixError).toContain("TS2307");
      expect(message).toContain(`- conventions fix removed, it broke the first API report (${broken}): package.json`);
      expect(manifest).not.toContain("check:api");
      expect(reportStayed).toBe(false);
      const body = prBody(update(), result);
      expect(body).toContain("## Conventions fix removed");
      expect(body).toContain("until a person adds the script");
    }
  });
});

describe("gitUpdater with pnpm", () => {
  it("pins each target version first, then restores the final range, and does not use pnpm update", async () => {
    const u = selectUpdates(fixture(), ["lib-repo"]).ready[0] as RepoUpdate;
    const pnpmU = { ...u, lockKind: "pnpm" as const };
    const cmds: string[] = [];
    const seen: Record<string, string>[] = [];
    const specs = (cwd: string): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const i of pnpmU.items) {
        const m = JSON.parse(readFileSync(join(cwd, i.path, "package.json"), "utf8")) as Record<string, Record<string, string>>;
        out[`${i.path}|${i.dep}`] = m[i.type]?.[i.dep] ?? "";
      }
      return out;
    };
    const run: RunFn = async (cmd, args, opts) => {
      cmds.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "git" && args[0] === "clone") {
        for (const path of [...new Set(pnpmU.items.map((i) => i.path))]) {
          const m: Record<string, Record<string, string>> = {};
          for (const i of pnpmU.items.filter((x) => x.path === path)) m[i.type] = { ...m[i.type], [i.dep]: i.range };
          mkdirSync(join(opts.cwd, path), { recursive: true });
          writeFileSync(join(opts.cwd, path, "package.json"), `${JSON.stringify({ name: "x", ...m }, null, 2)}\n`);
        }
      }
      if (cmd === "pnpm" && args[0] === "install") seen.push(specs(opts.cwd));
      return { code: 0, stdout: cmd === "pnpm" && args[0] === "--version" ? "10.0.0\n" : "", stderr: "" };
    };
    const up = gitUpdater({ owner: OWNER, token: "t", author: { name: "a", email: "a@b" }, run, fetch: async () => new Response("{}", { status: 200 }) });
    await up.update(pnpmU, { defaultBranch: "main", rebuild: false });
    expect(cmds.some((c) => c.startsWith("pnpm update"))).toBe(false);
    expect(cmds.filter((c) => c.startsWith("pnpm install"))).toEqual([
      "pnpm install --lockfile-only",
      "pnpm install --lockfile-only",
      "pnpm install --lockfile-only --frozen-lockfile",
    ]);
    for (const i of pnpmU.items) {
      expect(seen[0]?.[`${i.path}|${i.dep}`]).toBe(i.to);
      expect(seen[1]?.[`${i.path}|${i.dep}`]).toBe(i.newRange ?? i.range);
    }
  });
});

describe("apiReportUpdateArgs", () => {
  it("gives update with the folders and options of the check", () => {
    expect(apiReportUpdateArgs("api-report check")).toEqual(["update"]);
    expect(apiReportUpdateArgs("api-report check .")).toEqual(["update", "."]);
    expect(apiReportUpdateArgs("  api-report check packages/a packages/b  ")).toEqual(["update", "packages/a", "packages/b"]);
    expect(apiReportUpdateArgs("api-report check --packages=packages/* !packages/site")).toEqual(["update", "--packages=packages/*", "!packages/site"]);
  });

  it("gives update alone for each other form of the script", () => {
    for (const script of [undefined, "", "pnpm -r run check:api", "api-report check . && tsc", "api-report check \"a b\"", "api-report update .", "node scripts/api.ts check"]) {
      expect(apiReportUpdateArgs(script)).toEqual(["update"]);
    }
  });
});

describe("the candidate rules in a run of apply", () => {
  const S = "secret-repo";
  const RETRY = CANDIDATE_POLICY.retryLabel;
  const NOW = new Date("2026-11-11T12:00:00Z");
  /** The mode one-candidate for each repository, so the test does not depend on the default share. */
  const one = { ...CANDIDATE_POLICY, mode: "one-candidate" as const, share: 1 };
  const fp = (repo: string = S): string => selectUpdates(fixture(), [repo]).ready[0]?.fingerprint ?? "";
  /**
   * The routes of a repository with the open candidate #7. The default repository is the private repository `S`. By
   * default, the candidate is green, 2 commits behind on a merge base 3 hours old, and the rule of behind-merge.ts merges it.
   */
  const routes = (o: { repo?: string; body?: string; labels?: { name: string }[]; checks?: unknown[]; behind?: number; baseAt?: string; mainFiles?: string[]; pushedAt?: string; merge?: Handler } = {}): Record<string, Handler> => {
    const R = o.repo ?? S;
    const pr = pull(7, R, { body: o.body ?? `x <!-- release-train:fingerprint=${fp(R)} -->`, labels: o.labels ?? [{ name: TRAIN_LABEL }] });
    return {
      [`GET ${base}/${R}`]: meta,
      [`GET ${base}/${R}/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pr] : []],
      [`GET ${base}/${R}/pulls/7`]: () => [200, { ...pr, mergeable: true, merge_commit_sha: "tm1" }],
      [`PATCH ${base}/${R}/pulls/7`]: (b) => [200, { ...pr, ...b }],
      [`POST ${base}/${R}/labels`]: () => [201, {}],
      [`POST ${base}/${R}/issues/7/labels`]: () => [200, []],
      [`DELETE ${base}/${R}/issues/7/labels/${encodeURIComponent(RETRY)}`]: () => [200, []],
      [`GET ${base}/${R}/commits/sha7/check-runs`]: () => [200, { check_runs: o.checks ?? [{ status: "completed", conclusion: "success" }] }],
      [`GET ${base}/${R}/commits/sha7/status`]: () => [200, { state: "pending", total_count: 0 }],
      [`GET ${base}/${R}/commits/sha7`]: () => [200, { commit: { committer: { date: o.pushedAt ?? "2026-11-11T08:00:00Z" } } }],
      [`GET ${base}/${R}/actions/runs`]: () => [200, { workflow_runs: [] }],
      [`GET ${base}/${R}/compare/main...sha7`]: () => [200, { behind_by: o.behind ?? 2, files: [{ filename: "package.json" }], merge_base_commit: { sha: "mb1", commit: { committer: { date: o.baseAt ?? "2026-11-11T09:00:00Z" } } }, base_commit: { sha: "main1" } }],
      [`GET ${base}/${R}/compare/mb1...main1`]: () => [200, { files: (o.mainFiles ?? ["src/index.ts"]).map((filename) => ({ filename })) }],
      [`GET ${base}/${R}/commits/tm1`]: () => [200, { parents: [{ sha: "main1" }, { sha: "sha7" }] }],
      [`GET ${base}/${R}/commits/main`]: () => [200, { sha: "head1" }],
      [`PUT ${base}/${R}/pulls/7/merge`]: o.merge ?? (() => [200, { merged: true }]),
      [`DELETE ${base}/${R}/git/refs/heads/${TRAIN_BRANCH}`]: () => [204, null],
    };
  };
  /** An updater that records the value `rebuild` of each update. */
  const recorder = () => {
    const rebuilds: boolean[] = [];
    const up: Updater = {
      async update(_u, ctx) {
        rebuilds.push(ctx.rebuild);
        return { status: "pushed", sha: "newsha", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null };
      },
    };
    return { up, rebuilds };
  };
  const patched = (calls: Call[]): string => String(calls.find((c) => c.method === "PATCH" && c.path === `${base}/${S}/pulls/7`)?.body?.["body"]);

  it("in the mode shadow acts as the strict rule, and counts and logs the decision of the candidate rules", async () => {
    const s = server(routes({ mainFiles: ["pnpm-lock.yaml"] }));
    const { up, rebuilds } = recorder();
    const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: up, dryRun: false, only: [S], now: NOW, candidatePolicy: SHADOW });
    // The commits behind change the lockfile. One rule (behind-merge.ts) decides in each mode, so both build the branch again.
    expect(rebuilds).toEqual([true]);
    expect(r.results[0]).toMatchObject({ state: "updated" });
    expect(s.calls.some((c) => c.method === "PUT")).toBe(false);
    expect(r.candidates?.mode).toBe("shadow");
    // Each row of the pairs has the code of the decision.
    expect(r.candidates?.pairs).toEqual([{ today: "push", next: "push", rule: "R2", code: "behind-blocked-file", count: 1 }]);
    expect(r.candidates?.requests).toBeGreaterThan(0);
    const summary = applySummary(publicReport(r));
    expect(summary).toContain(`Candidate rules (mode shadow, share ${SHADOW.share}): 0 decisions applied, 1 decisions compared`);
    expect(summary).toContain("| Strict rule | Candidate rules | Rule | Code | Count |");
    expect(summary).toContain("| push | push | R2 | behind-blocked-file | 1 |");
    // The marks of the body: the attempt and the items. CI was green before the push, so the attempt starts at 1 again.
    // The mode shadow tells nothing of the retry label.
    const body = patched(s.calls);
    expect(body).toContain("<!-- release-train:attempt=1 -->");
    expect(body).toContain("<!-- release-train:items=@ex/util@1.4.0 -->");
    expect(body).not.toContain(RETRY);
  });

  it("keeps the name and the reason of a private repository out of the shadow log and the public report", async () => {
    const s = server(routes());
    const lines: string[] = [];
    const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: recorder().up, dryRun: false, only: [S], now: NOW, log: (l) => lines.push(l), candidatePolicy: SHADOW });
    const pair = lines.filter((l) => l.includes("candidate rules (update)"));
    expect(pair).toHaveLength(1);
    // The line of a private repository has the code and no reason.
    expect(pair[0]).toMatch(/: candidate rules \(update\): strict push, candidate merge by R2 \[green-behind-main-no-read\]\.$/);
    for (const text of [...lines, applySummary(publicReport(r)), JSON.stringify(publicReport(r))]) expect(text).not.toContain(S);
  });

  it("logs the reason of a public repository", async () => {
    const { gh } = server({
      [`GET ${base}/lib-repo`]: meta,
      [`GET ${base}/lib-repo/pulls`]: () => [200, []],
      [`POST ${base}/lib-repo/pulls`]: (b) => [201, { ...pull(9, "lib-repo"), ...b, labels: [] }],
      [`POST ${base}/lib-repo/labels`]: () => [201, {}],
      [`POST ${base}/lib-repo/issues/9/labels`]: () => [200, []],
    });
    const lines: string[] = [];
    const r = await apply({ owner: OWNER, plan: fixture(), gh, updater: updater(), dryRun: false, only: ["lib-repo"], now: NOW, log: (l) => lines.push(l), candidatePolicy: SHADOW });
    expect(r.results[0]).toMatchObject({ state: "opened" });
    // The line of a public repository has the code and the reason.
    expect(lines).toContain("lib-repo: candidate rules (update): strict push, candidate push by R3 [no-candidate]: the branch has no open candidate.");
  });

  it("in the mode shadow puts a decision that the push limit held in the held table, with no fact read", async () => {
    const s = server({
      [`GET ${base}/lib-repo`]: meta,
      [`GET ${base}/lib-repo/pulls`]: () => [200, []],
    });
    const lines: string[] = [];
    // With no `only`, the pace of R3 needs the time of the last push. The limit holds the branch, so the run does not read it.
    const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: updater(), dryRun: false, now: NOW, maxPushes: 0, log: (l) => lines.push(l), candidatePolicy: SHADOW });
    expect(r.results.find((x) => x.repo === "lib-repo")).toMatchObject({ state: "waiting" });
    // The limit holds the strict push before the candidate rules, so this decision is not a pair to compare.
    expect(r.candidates?.pairs).toEqual([]);
    expect(r.candidates?.held).toEqual([{ cause: "limit", next: "not read", count: 1 }]);
    // A held branch with no candidate costs no request for the facts.
    expect(r.candidates?.requests).toBe(0);
    // The reader of the last push lists the closed pull requests with per_page=100. The strict rule lists them with 20.
    expect(s.calls.some((c) => (c.path.includes("state=closed") && c.path.includes("per_page=100")) || c.path.includes("/commits/") || c.path.includes("/actions/runs"))).toBe(false);
    expect(lines).toContain("lib-repo: candidate rules (update): held by limit before the rules, candidate not read.");
    const summary = applySummary(publicReport(r));
    expect(summary).toContain(`Candidate rules (mode shadow, share ${SHADOW.share}): 0 decisions applied, 0 decisions compared, 1 held by the run before the rules, 0 GitHub requests for their facts.`);
    expect(summary).toContain("| limit | not read | 1 |");
    // The summary gives the rate limit when the report has it, and a failed read never fails the summary.
    expect(summary).not.toContain("GitHub rate limit");
    expect(applySummary({ ...publicReport(r), rateLimit: { start: null, end: null } })).toContain("GitHub rate limit: no read.");
  });

  it("in the mode shadow counts a merge of the default branch into the candidate as a strict push", async () => {
    // The first two compares (the candidate rules and the strict rule) give 0 commits behind. The compare of settle gives 1.
    let n = 0;
    const s = server({
      ...routes(),
      [`GET ${base}/${S}/compare/main...sha7`]: () => [200, { behind_by: n++ < 2 ? 0 : 1, files: [{ filename: "package.json" }], merge_base_commit: { sha: "mb1" } }],
      [`PUT ${base}/${S}/pulls/7/update-branch`]: () => [202, { message: "Updating pull request branch." }],
    });
    const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: updater({ status: "same", sha: "sha7" }), dryRun: false, only: [S], now: NOW, candidatePolicy: SHADOW });
    expect(r.results[0]).toMatchObject({ state: "unchanged", ci: "green" });
    expect(s.calls.some((c) => c.method === "PUT" && c.path.endsWith("/pulls/7/update-branch"))).toBe(true);
    // The catch-up merge starts CI as a push does, so the strict side of the pair is push, not wait.
    expect(r.candidates?.pairs).toEqual([{ today: "push", next: "merge", rule: "R2", code: "green-current", count: 1 }]);
  });

  it("in the mode shadow counts the attempt up for a new build of a red plan", async () => {
    const s = server(routes({ body: `x <!-- release-train:fingerprint=${fp()} --> <!-- release-train:attempt=3 -->`, checks: [{ status: "completed", conclusion: "failure" }] }));
    const { up, rebuilds } = recorder();
    const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: up, dryRun: false, only: [S], now: NOW, candidatePolicy: SHADOW });
    expect(rebuilds).toEqual([true]);
    expect(r.results[0]).toMatchObject({ state: "updated" });
    expect(patched(s.calls)).toContain("<!-- release-train:attempt=4 -->");
  });

  it("in the mode strict reads no fact of the candidate rules and writes no mark", async () => {
    const s = server(routes({ mainFiles: ["pnpm-lock.yaml"] }));
    const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: recorder().up, dryRun: false, only: [S], now: NOW, candidatePolicy: { ...CANDIDATE_POLICY, mode: "strict" } });
    expect(r.candidates).toBeUndefined();
    // The strict rule reads the runs of the head for the CI state. Only the candidate rules read the runs of other branches (R0) and the head of main (R4).
    expect(s.calls.some((c) => c.path.includes("/actions/runs?status=") || c.path.endsWith("/commits/main"))).toBe(false);
    expect(patched(s.calls)).not.toContain("release-train:attempt");
  });

  it("in the mode one-candidate merges a green candidate that is behind when the rule of behind-merge.ts merges it, with no push", async () => {
    const s = server(routes());
    const { up, rebuilds } = recorder();
    const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: up, dryRun: false, only: [S], now: NOW, candidatePolicy: one });
    expect(rebuilds).toEqual([]);
    expect(r.results[0]).toMatchObject({ state: "merged", ci: "green", mergedBehind: 2 });
    expect(r.results[0]?.detail).toContain("2 commit(s) behind on a merge base 3.0 hours old");
    // The count is not a name, so the public report keeps it for a private repository.
    expect(publicReport(r).results[0]).toMatchObject({ private: true, mergedBehind: 2 });
    expect(s.calls.find((c) => c.method === "PUT")?.body).toEqual({ merge_method: "merge", sha: "sha7" });
    expect(s.calls.some((c) => c.method === "DELETE" && c.path.endsWith(`/refs/heads/${TRAIN_BRANCH}`))).toBe(true);
    // In the mode one-candidate, the candidate rules act, so there is no pair to compare.
    expect(r.candidates?.pairs).toEqual([]);
  });

  it("in the mode one-candidate builds the candidate again in the same run when GitHub refuses the merge", async () => {
    const s = server(routes({ merge: () => [405, { message: "Base branch was modified" }] }));
    const { up, rebuilds } = recorder();
    const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: up, dryRun: false, only: [S], now: NOW, candidatePolicy: one });
    expect(rebuilds).toEqual([true]);
    expect(r.results[0]).toMatchObject({ state: "updated" });
    // CI was green before the push, so the new build is attempt 1, not the second build of a red plan.
    const body = patched(s.calls);
    expect(body).toContain("<!-- release-train:attempt=1 -->");
    expect(body).toContain(`add the label \`${RETRY}\``);
  });

  it("in the mode one-candidate builds a red candidate again for the retry label, removes the label and makes it", async () => {
    const s = server(routes({ labels: [{ name: TRAIN_LABEL }, { name: RETRY }], checks: [{ status: "completed", conclusion: "failure" }], behind: 0 }));
    const { up, rebuilds } = recorder();
    const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: up, dryRun: false, only: [S], now: NOW, candidatePolicy: one });
    expect(rebuilds).toEqual([true]);
    expect(r.results[0]).toMatchObject({ state: "updated" });
    expect(s.calls.some((c) => c.method === "DELETE" && c.path === `${base}/${S}/issues/7/labels/${encodeURIComponent(RETRY)}`)).toBe(true);
    expect(s.calls.some((c) => c.method === "POST" && c.path === `${base}/${S}/labels` && c.body?.["name"] === RETRY)).toBe(true);
  });

  it("in the mode one-candidate keeps a red candidate on the current default branch, and until the backoff ends", async () => {
    const red = [{ status: "completed", conclusion: "failure" }];
    const current = server(routes({ checks: red, behind: 0 }));
    const a = recorder();
    const r = await apply({ owner: OWNER, plan: fixture(), gh: current.gh, updater: a.up, dryRun: false, only: [S], now: NOW, candidatePolicy: one });
    expect(a.rebuilds).toEqual([]);
    expect(r.results[0]).toMatchObject({ state: "blocked", ci: "failed" });
    expect(r.results[0]?.detail).toContain(`add the label ${RETRY}`);
    expect(current.calls.find((c) => c.path === `${base}/${S}/issues/7/labels`)?.body).toEqual({ labels: [BLOCKED_LABEL] });
    // The default branch moved, but the last push was 30 minutes ago: the backoff of the first attempt is 1 hour.
    const moved = server(routes({ checks: red, behind: 3, pushedAt: "2026-11-11T11:30:00Z" }));
    const b = recorder();
    const r2 = await apply({ owner: OWNER, plan: fixture(), gh: moved.gh, updater: b.up, dryRun: false, only: [S], now: NOW, candidatePolicy: one });
    expect(b.rebuilds).toEqual([]);
    expect(r2.results[0]?.detail).toContain("next retry at 2026-11-11T12:30");
  });

  describe("the wait note on a pull request", () => {
    const P = "lib-repo";
    const red = [{ status: "completed", conclusion: "failure" }];
    /** A run on the open pull request 7 of `repo`. GitHub cannot merge it, or its CI is red. Its last push was 30 minutes ago. */
    const run = async (o: { repo?: string; red?: boolean; only?: boolean; comments?: { id: number; body: string }[]; listed?: boolean; dryRun?: boolean; pushedAt?: string } = {}) => {
      const R = o.repo ?? P;
      const all = routes({ repo: R, behind: 3, pushedAt: o.pushedAt ?? "2026-11-11T11:30:00Z", ...(o.red ? { checks: red } : {}) });
      const s = server({
        ...all,
        [`GET ${base}/${R}/pulls/7`]: () => [200, { ...pull(7, R), mergeable: o.red === true }],
        [`GET ${base}/${R}/issues/7/comments`]: () => (o.listed === false ? [500, { message: "Server Error" }] : [200, o.comments ?? []]),
        [`POST ${base}/${R}/issues/7/comments`]: () => [201, {}],
        [`PATCH ${base}/${R}/issues/comments/55`]: () => [200, {}],
      });
      const { up, rebuilds } = recorder();
      const lines: string[] = [];
      const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: up, dryRun: o.dryRun ?? false, ...(o.only ? { only: [R] } : {}), now: NOW, log: (l) => lines.push(l), candidatePolicy: one });
      const notes = s.calls.filter((c) => c.method !== "GET" && c.path.startsWith(`${base}/${R}/issues/`) && c.path.includes("/comments"));
      return { r, lines, rebuilds, notes, body: String(notes[0]?.body?.["body"]), read: s.calls.some((c) => c.method === "GET" && c.path.startsWith(`${base}/${R}/issues/7/comments`)) };
    };

    it("tells the rule, the reason and the time when the pace of R3 holds a pull request with a conflict", async () => {
      const { r, notes, body, lines } = await run();
      expect(r.results.find((x) => x.repo === P)).toMatchObject({ state: "unchanged" });
      expect(notes.map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${base}/${P}/issues/7/comments`]);
      expect(body).toContain("- Rule: R3 (`pace-wait`)");
      expect(body).toContain("- Reason: GitHub cannot merge the candidate, but the pace of the branch permits the next push at");
      expect(body).toMatch(/- The wait ends at: 2026-11-1\dT\d\d:\d\d:00\.000Z/);
      expect(body).toContain(`start the train with \`only=${P}\``);
      expect(body).toMatch(/<!-- release-train:wait rule=R3 code=pace-wait until=2026-11-1\dT\d\d:\d\d:00\.000Z -->/);
      expect(body).toContain(CLAUDE_LINE);
      expect(lines).toContain(`${P}: the wait note on the pull request tells the reason.`);
    });

    it("writes nothing for the same wait, and edits the note for a new wait", async () => {
      const { body } = await run();
      const comments = [{ id: 9, body: "a comment of a person" }, { id: 55, body }];
      expect((await run({ comments })).notes).toEqual([]);
      const next = await run({ comments, pushedAt: "2026-11-11T11:45:00Z" });
      expect(next.notes.map((c) => `${c.method} ${c.path}`)).toEqual([`PATCH ${base}/${P}/issues/comments/55`]);
      expect(next.body).not.toBe(body);
    });

    it("tells the backoff of R5, also with only, and keeps the name of a private repository out of the log", async () => {
      const { notes, body, lines } = await run({ repo: S, red: true, only: true });
      expect(notes).toHaveLength(1);
      expect(body).toContain("- Rule: R5 (`red-backoff`)");
      expect(body).toContain("- The wait ends at: 2026-11-11T12:30:00.000Z");
      expect(body).toContain(`To pass the wait, add the label \`${RETRY}\`.`);
      expect(lines).toContain(`${hashName(S)}: the wait note on the pull request tells the reason.`);
      for (const line of lines) expect(line).not.toContain(S);
    });

    it("writes no note when only passes the pace, in a dry run, or when GitHub does not list the comments", async () => {
      const passed = await run({ only: true });
      expect(passed.rebuilds).toEqual([true]);
      expect(passed.read).toBe(false);
      expect((await run({ dryRun: true })).read).toBe(false);
      const unlisted = await run({ listed: false });
      expect(unlisted.read).toBe(true);
      expect(unlisted.notes).toEqual([]);
    });

    it("gives no note for a decision with no end time", () => {
      const wait = { action: "wait", rule: "R1", code: "building", reason: "building" } as const;
      expect(waitNote(wait, P, RETRY)).toBeNull();
      expect(waitNote({ ...wait, until: NOW.getTime() }, P, RETRY)?.mark).toBe(`${WAIT_MARK} rule=R1 code=building until=${NOW.toISOString()} -->`);
      expect(waitNote({ ...wait, action: "push", until: NOW.getTime() }, P, RETRY)).toBeNull();
    });
  });

  it("in the mode one-candidate does not push a new plan while CI runs", async () => {
    const s = server(routes({ body: "old body", checks: [{ status: "in_progress", conclusion: null }] }));
    const { up, rebuilds } = recorder();
    const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: up, dryRun: false, only: [S], now: NOW, candidatePolicy: one });
    expect(rebuilds).toEqual([]);
    expect(r.results[0]).toMatchObject({ state: "unchanged", ci: "running", detail: "building." });
    expect(s.calls.some((c) => c.method === "PATCH" || c.method === "PUT")).toBe(false);
  });

  describe("the record of an applied decision", () => {
    const P = "lib-repo";
    /** The label of the private repository `S` in the log. */
    const SL = hashName(S);
    /** This function runs apply on the routes, and gives the report, the log lines and the calls. */
    const run = async (routes: Record<string, Handler>, only: string[], extra: Partial<Parameters<typeof apply>[0]> = {}) => {
      const s = server(routes);
      const lines: string[] = [];
      const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: recorder().up, dryRun: false, only, now: NOW, log: (l) => lines.push(l), candidatePolicy: one, ...extra });
      return { r, lines, calls: s.calls, acted: lines.filter((l) => l.includes(": candidate rules (update): acted")) };
    };
    const row = (action: string, rule: string | null, code: string | null, held: string | null, state: string, count = 1) => ({ action, rule, code, held, state, count });

    it("records a merge: the line of a public repository has the reason, the line of a private repository does not", async () => {
      const { r, lines, acted } = await run({ ...routes({ behind: 0 }), ...routes({ repo: P, behind: 0 }) }, [S, P]);
      expect(r.results.map((x) => x.state)).toEqual(["merged", "merged"]);
      expect(acted).toEqual(
        expect.arrayContaining([
          `${P}: candidate rules (update): acted merge by R2 [green-current], result merged: green on the current default branch.`,
          `${SL}: candidate rules (update): acted merge by R2 [green-current], result merged.`,
        ]),
      );
      expect(acted).toHaveLength(2);
      expect(r.candidates).toMatchObject({ mode: "one-candidate", share: 1, pairs: [], held: [], acted: [row("merge", "R2", "green-current", null, "merged", 2)] });
      const summary = applySummary(publicReport(r));
      expect(summary).toContain("Candidate rules (mode one-candidate, share 1): 2 decisions applied, 0 decisions compared, 0 held by the run before the rules,");
      expect(summary).toContain("| Decision | Rule | Code | Held by | Result | Count |");
      expect(summary).toContain("| merge | R2 | green-current | - | merged | 2 |");
      // The public report keeps the candidates part as it is: it has codes and counts, and no name.
      expect(publicReport(r).candidates).toEqual(r.candidates);
      for (const text of [...lines, summary, JSON.stringify(publicReport(r))]) expect(text).not.toContain(S);
    });

    it("records the wait of a red candidate", async () => {
      const red = [{ status: "completed", conclusion: "failure" }];
      const { r, acted } = await run({ ...routes({ checks: red, behind: 0 }), ...routes({ repo: P, checks: red, behind: 0 }) }, [S, P]);
      expect(r.results.map((x) => x.state)).toEqual(["blocked", "blocked"]);
      expect(acted).toContain(`${P}: candidate rules (update): acted wait by R5 [red-current], result blocked: red: the next build comes after the default branch moves, or add the label ${RETRY}.`);
      expect(acted).toContain(`${SL}: candidate rules (update): acted wait by R5 [red-current], result blocked.`);
      expect(r.candidates?.acted).toEqual([row("wait", "R5", "red-current", null, "blocked", 2)]);
    });

    it("records a push that updates a candidate and a push that opens one", async () => {
      const { r, acted } = await run(
        {
          ...routes({ body: "old body", behind: 0 }),
          [`GET ${base}/${P}`]: meta,
          [`GET ${base}/${P}/pulls`]: () => [200, []],
          [`POST ${base}/${P}/pulls`]: (b) => [201, { ...pull(9, P), ...b, labels: [] }],
          [`POST ${base}/${P}/labels`]: () => [201, {}],
          [`POST ${base}/${P}/issues/9/labels`]: () => [200, []],
        },
        [S, P],
      );
      expect(Object.fromEntries(r.results.map((x) => [x.repo, x.state]))).toEqual({ [S]: "updated", [P]: "opened" });
      expect(acted).toContain(`${SL}: candidate rules (update): acted push by R3 [plan-changed-no-items], result updated.`);
      expect(acted).toContain(`${P}: candidate rules (update): acted push by R3 [no-candidate], result opened: the branch has no open candidate.`);
      expect(r.candidates?.acted).toEqual(
        expect.arrayContaining([row("push", "R3", "plan-changed-no-items", null, "updated"), row("push", "R3", "no-candidate", null, "opened")]),
      );
      expect(r.candidates?.acted).toHaveLength(2);
    });

    it("records a push that the limit of the run holds", async () => {
      const { r, acted, calls } = await run(routes({ body: "old body", behind: 0 }), [S], { maxPushes: 0 });
      expect(r.results[0]).toMatchObject({ state: "waiting", paced: true });
      expect(calls.some((c) => c.method === "PATCH" || c.method === "PUT")).toBe(false);
      expect(acted).toEqual([`${SL}: candidate rules (update): acted push by R3 [plan-changed-no-items], result waiting, held by limit.`]);
      expect(r.candidates?.acted).toEqual([row("push", "R3", "plan-changed-no-items", "limit", "waiting")]);
      expect(applySummary(publicReport(r))).toContain("| push | R3 | plan-changed-no-items | limit | waiting | 1 |");
    });

    it("records a merge that waits for a release run of the default branch", async () => {
      const { r, acted, calls } = await run(
        {
          ...routes({ behind: 0 }),
          [`GET ${base}/${S}/compare/main...sha7`]: () => [200, { behind_by: 0, files: [{ filename: ".github/workflows/ci.yml" }], merge_base_commit: { sha: "mb1" } }],
          [`GET ${base}/${S}/actions/workflows/release.yml/runs`]: () => [200, { workflow_runs: [{ status: "queued" }] }],
        },
        [S],
      );
      expect(r.results[0]).toMatchObject({ state: "unchanged", ci: "green" });
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
      expect(acted).toEqual([`${SL}: candidate rules (update): acted merge by R2 [green-current], result unchanged, held by release-run.`]);
      expect(r.candidates?.acted).toEqual([row("merge", "R2", "green-current", "release-run", "unchanged")]);
    });

    it("records a refused merge of a current candidate as merge-failed, with no push after", async () => {
      const { r, acted, calls } = await run(routes({ behind: 0, merge: () => [405, { message: "Base branch was modified" }] }), [S]);
      expect(r.results[0]).toMatchObject({ state: "unchanged", ci: "green" });
      expect(r.results[0]?.detail).toContain("the merge failed (HTTP 405");
      expect(calls.some((c) => c.method === "PATCH")).toBe(false);
      expect(acted).toEqual([`${SL}: candidate rules (update): acted merge by R2 [green-current], result unchanged, held by merge-failed.`]);
      expect(r.candidates?.acted).toEqual([row("merge", "R2", "green-current", "merge-failed", "unchanged")]);
    });

    it("records the second decision after a refused merge of a candidate that is behind", async () => {
      const { r, acted } = await run(routes({ merge: () => [405, { message: "Base branch was modified" }] }), [S]);
      expect(r.results[0]).toMatchObject({ state: "updated" });
      // The decision that counts is the push after the refused merge, not the merge.
      expect(acted).toEqual([`${SL}: candidate rules (update): acted push by R2 [merge-refused], result updated.`]);
      expect(r.candidates?.acted).toEqual([row("push", "R2", "merge-refused", null, "updated")]);
    });

    it("records a failed read of the facts as not read, with the result error", async () => {
      const { r, acted, lines } = await run(
        {
          ...routes(),
          [`GET ${base}/${S}/commits/sha7/check-runs`]: () => {
            throw new Error("network down");
          },
        },
        [S],
      );
      expect(r.results[0]).toMatchObject({ state: "error" });
      expect(acted).toEqual([`${SL}: candidate rules (update): acted not read, result error.`]);
      expect(r.candidates?.acted).toEqual([row("not read", null, null, null, "error")]);
      expect(applySummary(publicReport(r))).toContain("| not read | - | - | - | error | 1 |");
      expect(lines.some((l) => l.includes(": candidate rules (update): strict"))).toBe(false);
    });

    it("records a planned decision of a dry run with no cause", async () => {
      const { r, acted, calls } = await run(routes({ behind: 0 }), [S], { dryRun: true });
      expect(r.results[0]).toMatchObject({ state: "planned" });
      expect(calls.some((c) => c.method !== "GET")).toBe(false);
      expect(acted).toEqual([`${SL}: candidate rules (update): acted merge by R2 [green-current], result planned.`]);
    });

    it("records a push that changes no file as skip", async () => {
      const { r, acted } = await run(routes({ body: "old body", behind: 0 }), [S], { updater: updater({ status: "same", sha: "sha7" }) });
      expect(r.results[0]).toMatchObject({ state: "unchanged" });
      expect(acted).toEqual([`${SL}: candidate rules (update): acted push by R3 [plan-changed-no-items], result unchanged, held by skip.`]);
      expect(r.candidates?.acted).toEqual([row("push", "R3", "plan-changed-no-items", "skip", "unchanged")]);
    });

    it("acts below the share and logs a pair above it, with both tables in the summary", async () => {
      const policy = { ...CANDIDATE_POLICY, mode: "one-candidate" as const, share: 0.25 };
      // The private repository is below the share and acts. The public repository is above the share and stays in shadow.
      expect(shareOf(SL)).toBeLessThan(policy.share);
      expect(shareOf(P)).toBeGreaterThanOrEqual(policy.share);
      const { r, lines } = await run({ ...routes({ behind: 0 }), ...routes({ repo: P, behind: 0 }) }, [S, P], { candidatePolicy: policy });
      const of = (who: string) => lines.filter((l) => l.startsWith(`${who}: candidate rules (update):`));
      expect(of(SL)).toEqual([`${SL}: candidate rules (update): acted merge by R2 [green-current], result merged.`]);
      expect(of(P)).toHaveLength(1);
      expect(of(P)[0]).toMatch(/^lib-repo: candidate rules \(update\): strict \w+, candidate merge by R2 \[green-current\]: green on the current default branch\.$/);
      expect(r.candidates).toMatchObject({ mode: "one-candidate", share: 0.25, acted: [row("merge", "R2", "green-current", null, "merged")] });
      expect(r.candidates?.pairs).toHaveLength(1);
      const summary = applySummary(publicReport(r));
      expect(summary).toContain("Candidate rules (mode one-candidate, share 0.25): 1 decisions applied, 1 decisions compared, 0 held by the run before the rules,");
      expect(summary).toContain("| Strict rule | Candidate rules | Rule | Code | Count |");
      expect(summary).toContain("Applied decisions:");
      expect(summary).toContain("| merge | R2 | green-current | - | merged | 1 |");
      for (const text of [...lines, summary, JSON.stringify(publicReport(r))]) expect(text).not.toContain(S);
    });

    describe("the release check of a repository that publishes", () => {
      const publishes = (status = 200): Record<string, Handler> => ({
        [`GET ${base}/${P}/contents/.github/workflows/release.yml`]: () => [status, status === 200 ? { content: Buffer.from("on:\n  push:\n").toString("base64") } : {}],
        [`GET ${base}/${S}/contents/.github/workflows/release.yml`]: () => [status, status === 200 ? { content: Buffer.from("on:\n  push:\n").toString("base64") } : {}],
      });
      const checks = (release: string | null) => [{ name: "ci / checks", status: "completed", conclusion: "success" }, ...(release ? [{ name: "ci / release-check", status: "completed", conclusion: release }] : [])];

      it("holds the merge of a public repository with no release check, and merges after the check passed", async () => {
        const held = await run({ ...routes({ repo: P, behind: 0, checks: checks(null) }), ...publishes() }, [P]);
        expect(held.r.results[0]).toMatchObject({ state: "unchanged", ci: "green" });
        expect(held.r.results[0]?.detail).toContain("the release check of this commit is missing");
        expect(held.calls.some((c) => c.method === "PUT")).toBe(false);
        expect(held.acted).toEqual([expect.stringMatching(/^lib-repo: candidate rules \(update\): acted merge by R2 \[green-current\], result unchanged, held by release-check: /)]);
        expect(held.r.candidates?.acted).toEqual([row("merge", "R2", "green-current", "release-check", "unchanged")]);
        const passed = await run({ ...routes({ repo: P, behind: 0, checks: checks("success") }), ...publishes() }, [P]);
        expect(passed.r.results[0]).toMatchObject({ state: "merged", ci: "green" });
      });

      it("lets a skipped release check pass only in a private repository", async () => {
        const pub = await run({ ...routes({ repo: P, behind: 0, checks: checks("skipped") }), ...publishes() }, [P]);
        expect(pub.r.results[0]).toMatchObject({ state: "unchanged" });
        expect(pub.r.results[0]?.detail).toContain("the release check of this commit is skipped");
        const priv = await run({ ...routes({ behind: 0, checks: checks("skipped") }), ...publishes() }, [S]);
        expect(priv.r.results[0]).toMatchObject({ state: "merged" });
        const none = await run({ ...routes({ behind: 0, checks: checks(null) }), ...publishes() }, [S]);
        expect(none.r.results[0]).toMatchObject({ state: "unchanged" });
        expect(none.r.candidates?.acted).toEqual([row("merge", "R2", "green-current", "release-check", "unchanged")]);
      });

      it("holds the merge when GitHub does not tell if the repository publishes, and needs no check where nothing publishes", async () => {
        const unknown = await run({ ...routes({ repo: P, behind: 0 }), ...publishes(502) }, [P]);
        expect(unknown.r.results[0]).toMatchObject({ state: "unchanged" });
        expect(unknown.r.results[0]?.detail).toContain("GitHub did not tell if the repository publishes");
        const nothing = await run({ ...routes({ repo: P, behind: 0, checks: checks(null) }), ...publishes(404) }, [P]);
        expect(nothing.r.results[0]).toMatchObject({ state: "merged" });
      });

      it("holds the merge of the strict rule in the mode shadow in the same way", async () => {
        const held = await run({ ...routes({ repo: P, behind: 0, checks: checks(null) }), ...publishes() }, [P], { candidatePolicy: SHADOW, updater: updater({ status: "same", sha: "sha7" }) });
        expect(held.r.results[0]).toMatchObject({ state: "unchanged", ci: "green" });
        expect(held.r.results[0]?.detail).toContain("the release check of this commit is missing");
        expect(held.calls.some((c) => c.method === "PUT")).toBe(false);
        const passed = await run({ ...routes({ repo: P, behind: 0, checks: checks("success") }), ...publishes() }, [P], { candidatePolicy: SHADOW, updater: updater({ status: "same", sha: "sha7" }) });
        expect(passed.r.results[0]).toMatchObject({ state: "merged", ci: "green" });
      });
    });

    describe("the merge gates of a repository", () => {
      const GATES = [{ files: ["pnpm-lock.yaml"], status: "install-fits", maxAgeMinutes: 10 }];
      /** The root package.json of the default branch, with the gates. */
      const manifest = (gates: unknown, status = 200): Record<string, Handler> => ({
        [`GET ${base}/${S}/contents/package.json`]: () => [status, status === 200 ? { content: Buffer.from(JSON.stringify({ name: "x", releaseTrain: { mergeGates: gates } })).toString("base64") } : { message: "Server Error" }],
      });
      /** The files that the candidate changes, and no commit behind. */
      const changes = (files: string[]): Record<string, Handler> => ({
        [`GET ${base}/${S}/compare/main...sha7`]: () => [200, { behind_by: 0, files: files.map((filename) => ({ filename })), merge_base_commit: { sha: "mb1" } }],
      });
      /** The status install-fits of the head commit, `minutesAgo` old, or no status. */
      const fits = (minutesAgo: number | null): Record<string, Handler> => ({
        [`GET ${base}/${S}/commits/sha7/status`]: () => [
          200,
          minutesAgo === null
            ? { state: "pending", total_count: 0, statuses: [] }
            : { state: "success", total_count: 1, statuses: [{ context: "install-fits", state: "success", updated_at: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString() }] },
        ],
      });
      const LOCK = ["pnpm-lock.yaml", "package.json"];

      it("holds a merge that changes the lockfile until its status is success and fresh", async () => {
        const none = await run({ ...routes({ behind: 0 }), ...changes(LOCK), ...manifest(GATES), ...fits(null) }, [S]);
        expect(none.r.results[0]).toMatchObject({ state: "unchanged", ci: "green" });
        expect(none.r.results[0]?.detail).toContain("a merge gate holds it: the head commit has no status install-fits");
        expect(none.calls.some((c) => c.method === "PUT")).toBe(false);
        expect(none.r.candidates?.acted).toEqual([expect.objectContaining({ action: "merge", held: "merge-gate", state: "unchanged" })]);
        const old = await run({ ...routes({ behind: 0 }), ...changes(LOCK), ...manifest(GATES), ...fits(30) }, [S]);
        expect(old.r.results[0]).toMatchObject({ state: "unchanged", ci: "green" });
        expect(old.r.results[0]?.detail).toContain("the status install-fits is 30 minutes old, and the gate takes at most 10");
        const fresh = await run({ ...routes({ behind: 0 }), ...changes(LOCK), ...manifest(GATES), ...fits(5) }, [S]);
        expect(fresh.r.results[0]).toMatchObject({ state: "merged", ci: "green" });
        // The train reads the gates of a repository once in a run, from its default branch.
        expect(fresh.calls.filter((c) => c.path.startsWith(`${base}/${S}/contents/package.json`)).map((c) => c.path)).toEqual([`${base}/${S}/contents/package.json?ref=main`]);
      });

      it("merges a change that no gate covers, and holds each change when GitHub cut the list of files", async () => {
        const other = await run({ ...routes({ behind: 0 }), ...changes(["package.json", "src/a.ts"]), ...manifest(GATES), ...fits(null) }, [S]);
        expect(other.r.results[0]).toMatchObject({ state: "merged" });
        const many = Array.from({ length: 300 }, (_, i) => `src/f${i}.ts`);
        const cut = await run({ ...routes({ behind: 0 }), ...changes(many), ...manifest(GATES), ...fits(null) }, [S]);
        expect(cut.r.results[0]).toMatchObject({ state: "unchanged" });
        expect(cut.r.candidates?.acted).toEqual([expect.objectContaining({ held: "merge-gate" })]);
      });

      it("holds each merge when the gates cannot be read or are not valid, and needs no status with no root package.json", async () => {
        const unread = await run({ ...routes({ behind: 0 }), ...changes(["src/a.ts"]), ...manifest(GATES, 502) }, [S]);
        expect(unread.r.results[0]).toMatchObject({ state: "unchanged" });
        expect(unread.r.results[0]?.detail).toContain("GitHub did not give the root package.json of main");
        const wrong = await run({ ...routes({ behind: 0 }), ...changes(["src/a.ts"]), ...manifest([{ files: [], status: "install-fits", maxAgeMinutes: 10 }]) }, [S]);
        expect(wrong.r.results[0]).toMatchObject({ state: "unchanged" });
        expect(wrong.r.results[0]?.detail).toContain("the merge gates of the root package.json are not valid: mergeGates[0].files is not a list of one or more paths");
        const absent = await run({ ...routes({ behind: 0 }), ...changes(LOCK), ...manifest(GATES, 404), ...fits(null) }, [S]);
        expect(absent.r.results[0]).toMatchObject({ state: "merged" });
      });

      it("holds the merge of the strict rule in the mode shadow in the same way", async () => {
        const extra = { candidatePolicy: SHADOW, updater: updater({ status: "same", sha: "sha7" }) };
        const held = await run({ ...routes({ behind: 0 }), ...changes(LOCK), ...manifest(GATES), ...fits(null) }, [S], extra);
        expect(held.r.results[0]).toMatchObject({ state: "unchanged", ci: "green" });
        expect(held.r.results[0]?.detail).toContain("a merge gate holds it: the head commit has no status install-fits");
        expect(held.calls.some((c) => c.method === "PUT")).toBe(false);
        const fresh = await run({ ...routes({ behind: 0 }), ...changes(LOCK), ...manifest(GATES), ...fits(5) }, [S], extra);
        expect(fresh.r.results[0]).toMatchObject({ state: "merged", ci: "green" });
      });
    });
  });
});

describe("releaseCheckOf and releaseCheckLets", () => {
  const run = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion });
  it("reads the release check of a caller of reusable-ci.yml at each depth, and of a job of the repository", () => {
    expect(releaseCheckOf([run("ci / release-check", "completed", "success")])).toBe("passed");
    expect(releaseCheckOf([run("CI / ci / release-check", "completed", "skipped")])).toBe("skipped");
    expect(releaseCheckOf([run("release-check", "in_progress", null)])).toBe("running");
    expect(releaseCheckOf([run("release-check", "completed", "failure")])).toBe("failed");
    expect(releaseCheckOf([run("ci / checks", "completed", "success"), run("pre-release-checker", "completed", "success")])).toBe("missing");
    expect(releaseCheckOf([])).toBe("missing");
    expect(releaseCheckOf([run("a / release-check", "completed", "skipped"), run("b / release-check", "completed", "success")])).toBe("passed");
  });

  it("lets a merge go after a passed check, and after a skipped check only in a private repository", () => {
    for (const isPrivate of [false, true]) {
      expect(releaseCheckLets("passed", isPrivate)).toBe(true);
      for (const c of ["missing", "failed", "running"] as const) expect(releaseCheckLets(c, isPrivate)).toBe(false);
    }
    expect(releaseCheckLets("skipped", true)).toBe(true);
    expect(releaseCheckLets("skipped", false)).toBe(false);
  });
});

describe("a stop of the guard in a run of apply", () => {
  const next = `${base}/next-repo`;
  const dispatchText = Buffer.from("on:\n  workflow_dispatch:\n").toString("base64");
  // A push of lib-repo with a new pull request, the start of the release workflow of next-repo, and then the label search.
  const routes = (search: Handler): Record<string, Handler> => ({
    [`GET ${base}/lib-repo`]: meta,
    [`POST ${base}/lib-repo/pulls`]: (b) => [201, { ...pull(9, "lib-repo"), ...b, labels: [] }],
    [`POST ${base}/lib-repo/labels`]: () => [201, {}],
    [`POST ${base}/lib-repo/issues/9/labels`]: () => [200, []],
    [`GET ${next}/contents/.github/workflows/release.yml`]: () => [200, { content: dispatchText }],
    [`GET ${next}`]: meta,
    [`GET ${next}/pulls`]: () => [200, []],
    [`GET ${next}/actions/workflows/release.yml/runs`]: () => [200, { workflow_runs: [{ status: "completed", conclusion: "success" }] }],
    [`GET ${next}/commits/main`]: () => [200, { sha: "m1" }],
    [`GET ${next}/commits/m1/check-runs`]: () => [200, { check_runs: [{ status: "completed", conclusion: "success" }] }],
    [`GET ${next}/commits/m1/status`]: () => [200, { state: "pending", total_count: 0 }],
    [`POST ${next}/actions/workflows/release.yml/dispatches`]: () => [204, null],
    "GET /search/issues": search,
  });
  const run = (search: Handler) => {
    const s = server(routes(search));
    const up = updater();
    const r = apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: up, dryRun: false, only: ["lib-repo", "next-repo"], releaseDispatch: true });
    return { r, up, calls: s.calls };
  };

  it("keeps the push and the started release in the report when the guard stops the run at the label search", async () => {
    const reset = "2026-11-16T18:01:55.000Z";
    // The guard of the run throws its stop in place of the request (budget.ts).
    const stop = new RateStop(`Rate guard: GitHub refused a request, because the rate limit is spent until ${reset}.`, reset);
    const { r, up, calls } = run(() => {
      throw stop;
    });
    const report = await r;
    expect(up.seen.map((u) => u.repo)).toEqual(["lib-repo"]);
    expect(report.results.find((x) => x.repo === "lib-repo")).toMatchObject({ state: "opened", pr: { number: 9 } });
    expect(report.results.find((x) => x.actionId === "release:next-repo")).toMatchObject({ state: "opened" });
    expect(report.inFlight).toEqual([{ name: "@ex/next", version: "2.0.0" }]);
    expect(calls.filter((c) => c.method === "POST" && c.path.endsWith("/dispatches"))).toHaveLength(1);
    expect(calls.filter((c) => c.path.startsWith("/search/issues"))).toHaveLength(1);
    // The stop ends the steps: no row of the label train-merge, and no row with the stop as an error.
    expect(report.results.some((x) => x.kind === "train-merge")).toBe(false);
    expect(report.results.some((x) => x.state === "error")).toBe(false);
  });

  it("gives each other error of a step to the caller, as before", async () => {
    const { r } = run(() => {
      throw new Error("example failure");
    });
    await expect(r).rejects.toThrow("example failure");
  });
});

describe("the error note on a pull request", () => {
  const author = { name: "train-app[bot]", email: "1+train-app[bot]@users.noreply.github.com" };
  const byTrain: CompareCommit = { sha: "aaaaaaa1", commit: { author: { name: author.name, email: author.email } }, author: { login: author.name } };

  /** A run whose push to the open pull request 7 of the private repository secret-repo fails with `error`. */
  const run = async (error: string, opts: { comments?: { id: number; body: string }[]; dryRun?: boolean; listed?: boolean } = {}) => {
    const s = server({
      ...green,
      [`GET ${base}/secret-repo/commits/sha7/check-runs`]: () => [200, { check_runs: [{ status: "in_progress", conclusion: null }] }],
      [`GET ${base}/secret-repo/compare/main...sha7`]: () => [200, { behind_by: 0, ahead_by: 1, commits: [byTrain] }],
      [`GET ${base}/secret-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(7, "secret-repo")] : []],
      [`GET ${base}/secret-repo/pulls/7`]: () => [200, { ...pull(7, "secret-repo"), mergeable: true }],
      [`GET ${base}/secret-repo`]: meta,
      [`POST ${base}/secret-repo/labels`]: () => [201, {}],
      [`GET ${base}/secret-repo/issues/7/comments`]: () => (opts.listed === false ? [500, { message: "Server Error" }] : [200, opts.comments ?? []]),
      [`POST ${base}/secret-repo/issues/7/comments`]: () => [201, {}],
      [`PATCH ${base}/secret-repo/issues/comments/55`]: () => [200, {}],
    });
    // A second private repository: its name in a reason becomes its hash.
    const p = fixture();
    for (const r of p.repos) if (r.name === "stale-repo") r.private = true;
    const r = await apply({ owner: OWNER, plan: p, gh: s.gh, updater: updater({ status: "failed", sha: null, error }), dryRun: opts.dryRun ?? false, only: ["secret-repo"], candidatePolicy: SHADOW, author });
    const writes = s.calls.filter((c) => (c.method === "POST" || c.method === "PATCH") && c.path.includes("/comments"));
    return { r, calls: s.calls, writes };
  };

  it("writes the reason of a private repository on its own pull request, with the other private names hidden", async () => {
    const first = await run("pnpm install --lockfile-only failed (exit 1): ERR_PNPM_FETCH_404 stale-repo of secret-repo");
    expect(first.r.results[0]).toMatchObject({ repo: "secret-repo", state: "error" });
    expect(first.writes.map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${base}/secret-repo/issues/7/comments`]);
    const body = String(first.writes[0]?.body?.["body"]);
    expect(body).toContain(`ERR_PNPM_FETCH_404 ${hashName("stale-repo")} of secret-repo`);
    expect(body).not.toContain("stale-repo");
    expect(body).toContain(ERROR_MARK);
    expect(body).toContain(CLAUDE_LINE);
    // The public report still hides the reason.
    expect(publicReport(first.r).results[0]?.detail).toBe("A private repository: error.");
    // The same reason in a later run writes nothing; a new reason edits the note.
    const same = await run("pnpm install --lockfile-only failed (exit 1): ERR_PNPM_FETCH_404 stale-repo of secret-repo", { comments: [{ id: 55, body }] });
    expect(same.writes).toEqual([]);
    const next = await run("git push failed (exit 1): remote rejected", { comments: [{ id: 9, body: "a comment of a person" }, { id: 55, body }] });
    expect(next.writes.map((c) => `${c.method} ${c.path}`)).toEqual([`PATCH ${base}/secret-repo/issues/comments/55`]);
    expect(String(next.writes[0]?.body?.["body"])).toContain("git push failed (exit 1): remote rejected");
  });

  it("writes no note in a dry run, or when GitHub does not list the comments", async () => {
    const dry = await run("example failure", { dryRun: true });
    expect(dry.calls.some((c) => c.path.includes("/comments"))).toBe(false);
    const unlisted = await run("example failure", { listed: false });
    expect(unlisted.writes).toEqual([]);
  });

  it("keeps the day of the first run with the same reasons in the mark", () => {
    const a = errorNote(["one", "two"], "2026-11-18");
    expect(a.body).toContain("in its run of 2026-11-18:\n\n- one\n- two");
    expect(errorNote(["one", "two"], "2026-11-19").mark).toBe(a.mark);
    expect(errorNote(["one"], "2026-11-18").mark).not.toBe(a.mark);
    expect(a.mark.startsWith(ERROR_MARK)).toBe(true);
  });
});

describe("a commit of another author on a train branch", () => {
  const author = { name: "train-app[bot]", email: "1+train-app[bot]@users.noreply.github.com" };
  const byTrain = (sha: string): CompareCommit => ({ sha, commit: { author: { name: author.name, email: author.email } }, author: { login: author.name } });
  const byPerson = (sha: string): CompareCommit => ({ sha, commit: { author: { name: "A Person", email: "a.person@example.com" } }, author: { login: "a-person" } });

  it("finds the commits that the train did not write, by the git email or the GitHub user", () => {
    expect(otherCommits({ ahead_by: 2, commits: [byTrain("aaaaaaa1"), byPerson("bbbbbbb2")] }, author)).toEqual(["bbbbbbb by a-person"]);
    // The email matches with no GitHub user (case ignored), and the GitHub user matches with another email.
    const mixed = [{ sha: "c1", commit: { author: { email: author.email.toUpperCase() } }, author: null }, { sha: "c2", commit: { author: { email: "other@example.com" } }, author: { login: author.name } }];
    expect(otherCommits({ ahead_by: 2, commits: mixed }, author)).toEqual([]);
    expect(otherCommits({ ahead_by: 1, commits: [{ sha: "d1234567", commit: { author: { name: "Somebody", email: "s@example.com" } }, author: null }] }, author)).toEqual(["d123456 by Somebody"]);
    // GitHub did not list each commit after the default branch, or gave no count.
    expect(otherCommits({ ahead_by: 3, commits: [byTrain("a1")] }, author)).toBeNull();
    expect(otherCommits({ commits: [] }, author)).toBeNull();
  });

  it("reads the commits of the App that opened the pull request as commits of the train, so a local run and a CI run decide the same", () => {
    const local = { name: "release-train", email: "release-train@users.noreply.github.com" };
    const branch = { ahead_by: 2, commits: [byTrain("aaaaaaa1"), byPerson("bbbbbbb2")] };
    const app = { login: author.name, type: "Bot" };
    // The CI run has the author of the App. The local run has the default author, and the App opened the pull request.
    expect(otherCommits(branch, local, app)).toEqual(otherCommits(branch, author, app));
    expect(otherCommits(branch, local, app)).toEqual(["bbbbbbb by a-person"]);
    expect(otherCommits({ ahead_by: 1, commits: [byTrain("a1")] }, local, app)).toEqual([]);
    // With no opener, or a person as opener, the commits of the App stay commits of another author for the local run.
    expect(otherCommits({ ahead_by: 1, commits: [byTrain("a1")] }, local)).toEqual(["a1 by train-app[bot]"]);
    expect(otherCommits({ ahead_by: 1, commits: [byPerson("b1")] }, local, { login: "a-person", type: "User" })).toEqual(["b1 by a-person"]);
    expect(trainOpener({ login: "x[bot]" })).toBe(true);
    expect(trainOpener({ login: "x", type: "User" })).toBe(false);
    expect(trainOpener(null)).toBe(false);
  });

  it("tells how to keep the commits or let the train build the branch again", () => {
    const one = othersText(["bbbbbbb by a-person"], "main", CANDIDATE_POLICY.retryLabel);
    expect(one).toContain("The branch has 1 commit that the train did not write (bbbbbbb by a-person).");
    expect(one).toContain("It merges the pull request at green CI with them.");
    expect(one).toContain(`add the label \`${CANDIDATE_POLICY.retryLabel}\``);
    const two = othersText(["a by x", "b by y"], "main", null);
    expect(two).toContain("2 commits");
    expect(two).not.toContain("label");
    expect(othersText(null, "main", null)).toMatch(/^GitHub did not list the commits of the branch after main/);
  });

  /** A run with an open pull request whose branch is 0 commits behind main and has a new plan, so the strict rule pushes. */
  const run = async (commits: CompareCommit[] | null, opts: { ci?: "green" | "running"; comments?: { body: string }[]; dryRun?: boolean } = {}) => {
    const s = server({
      ...green,
      ...(opts.ci === "running" ? { [`GET ${base}/secret-repo/commits/sha7/check-runs`]: () => [200, { check_runs: [{ status: "in_progress", conclusion: null }] }] as [number, unknown] } : {}),
      [`GET ${base}/secret-repo/compare/main...sha7`]: () => (commits ? [200, { behind_by: 0, ahead_by: commits.length, commits }] : [404, { message: "Not Found" }]),
      [`GET ${base}/secret-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "open" ? [pull(7, "secret-repo")] : []],
      [`GET ${base}/secret-repo/pulls/7`]: () => [200, { ...pull(7, "secret-repo"), mergeable: true }],
      [`PATCH ${base}/secret-repo/pulls/7`]: (b) => [200, { ...pull(7, "secret-repo"), ...b }],
      [`GET ${base}/secret-repo`]: meta,
      [`POST ${base}/secret-repo/labels`]: () => [201, {}],
      [`GET ${base}/secret-repo/issues/7/comments`]: () => [200, opts.comments ?? []],
      [`POST ${base}/secret-repo/issues/7/comments`]: () => [201, {}],
      [`PUT ${base}/secret-repo/pulls/7/merge`]: () => [200, { merged: true }],
      [`DELETE ${base}/secret-repo/git/refs/heads/${TRAIN_BRANCH}`]: () => [204, null],
    });
    const up = updater();
    const r = await apply({ owner: OWNER, plan: fixture(), gh: s.gh, updater: up, dryRun: opts.dryRun ?? false, only: ["secret-repo"], candidatePolicy: SHADOW, author });
    const posted = s.calls.filter((c) => c.method === "POST" && c.path === `${base}/secret-repo/issues/7/comments`);
    return { r, up, calls: s.calls, posted };
  };

  it("does not push to a branch with a commit of a person, writes one comment for each head, and waits for CI", async () => {
    const held = await run([byTrain("aaaaaaa1"), byPerson("bbbbbbb2")], { ci: "running" });
    expect(held.up.seen).toEqual([]);
    expect(held.r.results[0]).toMatchObject({ state: "waiting", autoMerge: "train" });
    expect(held.r.results[0]?.detail).toContain("The branch has 1 commit that the train did not write (bbbbbbb by a-person).");
    expect(held.posted).toHaveLength(1);
    const body = String(held.posted[0]?.body?.["body"]);
    expect(body).toContain(`${OTHERS_MARK} sha7 -->`);
    expect(body).toContain(CLAUDE_LINE);
    expect(held.calls.some((c) => c.method === "PUT")).toBe(false);
    // The next run finds the comment of this head and writes no second one.
    const again = await run([byTrain("aaaaaaa1"), byPerson("bbbbbbb2")], { ci: "running", comments: [{ body }] });
    expect(again.up.seen).toEqual([]);
    expect(again.posted).toEqual([]);
  });

  it("merges a green branch with the commit of a person, with no push", async () => {
    const merged = await run([byPerson("bbbbbbb2")], { ci: "green" });
    expect(merged.up.seen).toEqual([]);
    expect(merged.r.results[0]).toMatchObject({ state: "merged", ci: "green" });
    expect(merged.calls.find((c) => c.method === "PUT")?.body).toEqual({ merge_method: "merge", sha: "sha7" });
  });

  it("pushes to a branch with only commits of the train, and reads no comments", async () => {
    const pushed = await run([byTrain("aaaaaaa1"), byTrain("ccccccc3")], { ci: "running" });
    expect(pushed.up.seen).toHaveLength(1);
    expect(pushed.r.results[0]?.state).toBe("updated");
    expect(pushed.calls.some((c) => c.path.startsWith(`${base}/secret-repo/issues/7/comments`))).toBe(false);
  });

  it("does not push when GitHub does not list the commits, and writes no comment", async () => {
    const unread = await run(null, { ci: "running" });
    expect(unread.up.seen).toEqual([]);
    expect(unread.r.results[0]?.detail).toMatch(/GitHub did not list the commits of the branch after main/);
    expect(unread.posted).toEqual([]);
  });

  it("writes nothing in a dry run", async () => {
    const dry = await run([byPerson("bbbbbbb2")], { ci: "green", dryRun: true });
    expect(dry.up.seen).toEqual([]);
    expect(dry.r.results[0]).toMatchObject({ state: "waiting" });
    expect(dry.calls.every((c) => c.method === "GET")).toBe(true);
  });
});
