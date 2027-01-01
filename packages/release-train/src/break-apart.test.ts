import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BLOCKED_LABEL, TRAIN_BRANCH, TRAIN_LABEL, apply, fingerprint, prBody, prTitle, type RepoUpdate, type UpdateItem, type Updater } from "./apply.ts";
import { APART_MARK, BREAK_BRANCH, BREAK_TEXT_MAX, breakBranch, breakText, goesApart, isUpdateBranch, splitBreaking } from "./break-apart.ts";
import type { FetchFn } from "./collect.ts";
import { buildGraph } from "./graph.ts";
import { gitHub } from "./github.ts";
import { plan } from "./plan.ts";
import type { Manifest, RepoSnapshot, Resolved } from "./types.ts";
import { pullScope } from "./version-fix.ts";

const item = (dep: string, breaking: boolean, over: Partial<UpdateItem> = {}): UpdateItem => ({
  path: "",
  dependent: "@ex/app",
  dep,
  type: "devDependencies",
  range: "^1.0.0",
  newRange: breaking ? "^2.0.0" : null,
  from: "1.0.0",
  to: breaking ? "2.0.0" : "1.1.0",
  why: "",
  ...over,
});
const update = (items: UpdateItem[], over: Partial<RepoUpdate> = {}): RepoUpdate => ({
  repo: "app-repo",
  private: false,
  actionId: "update:app-repo",
  kind: "adopt-breaking",
  wave: 0,
  why: "why",
  lockKind: "pnpm",
  items,
  fingerprint: fingerprint(items),
  ...over,
});
const alone = new Map<string, number>();
const depsOf = (parts: readonly RepoUpdate[]) => parts.map((p) => p.items.map((i) => i.dep));

describe("splitBreaking", () => {
  it("puts each breaking step in its own part, after the other updates", () => {
    const parts = splitBreaking(update([item("@ex/a", true), item("@ex/b", false), item("@ex/c", true)]), alone);
    expect(depsOf(parts)).toEqual([["@ex/b"], ["@ex/a"], ["@ex/c"]]);
    expect(parts.map((p) => p.breaking?.branch)).toEqual([undefined, `${BREAK_BRANCH}ex__a`, `${BREAK_BRANCH}ex__c`]);
    expect(parts.map((p) => p.kind)).toEqual(["adopt-in-range", "adopt-breaking", "adopt-breaking"]);
    expect(parts[0]?.apart).toEqual(["@ex/a", "@ex/c"]);
  });

  it("keeps an update whole when a split isolates nothing", () => {
    for (const u of [update([item("@ex/a", true)]), update([item("@ex/a", false), item("@ex/b", false)]), update([])]) expect(splitBreaking(u, alone)).toEqual([u]);
  });

  it("keeps the last step on its open branch, so the commits of a person stay", () => {
    const u = update([item("@ex/a", true)]);
    expect(splitBreaking(u, alone, new Set([breakBranch("@ex/a")]))[0]?.breaking?.branch).toBe(breakBranch("@ex/a"));
    expect(splitBreaking(u, alone, new Set([breakBranch("@ex/z")]))).toEqual([u]);
  });

  it("keeps the packages of one move set together, also a package with no break", () => {
    const sets = new Map([["@ex/a", 1], ["@ex/b", 1], ["@ex/c", 2]]);
    expect(depsOf(splitBreaking(update([item("@ex/a", true), item("@ex/b", false), item("@ex/c", false)]), sets))).toEqual([["@ex/c"], ["@ex/a", "@ex/b"]]);
  });

  it("keeps the ranges of one release together, and the release goes with them", () => {
    const run = { type: "dependencies" as const, dependent: "@ex/lib" };
    const releases = [{ name: "@ex/lib", path: "", from: "1.0.0", changes: [{ dep: "@ex/a", type: "dependencies" }, { dep: "@ex/c", type: "dependencies" }] }];
    const parts = splitBreaking(update([item("@ex/a", true, run), item("@ex/b", true), item("@ex/c", true, run)], { releases }), alone);
    expect(depsOf(parts)).toEqual([["@ex/a", "@ex/c"], ["@ex/b"]]);
    expect(parts.map((p) => p.releases)).toEqual([releases, undefined]);
  });

  it("loses no item and copies none, and no two parts share a branch (property)", () => {
    const names = ["@ex/a", "@ex/b", "@ex/c", "@ex/d", "@ex/e", "plain"];
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.record({ dep: fc.constantFrom(...names), breaking: fc.boolean(), path: fc.constantFrom("", "packages/x") }), { selector: (x) => `${x.dep}|${x.path}`, maxLength: 10 }),
        fc.array(fc.integer({ min: 0, max: 3 }), { minLength: names.length, maxLength: names.length }),
        (rows, setIds) => {
          const items = rows.map((r) => item(r.dep, r.breaking, { path: r.path }));
          const sets = new Map(names.map((n, i) => [n, setIds[i] as number]));
          const parts = splitBreaking(update(items), sets);
          const key = (i: UpdateItem) => `${i.dep}|${i.path}`;
          expect(parts.flatMap((p) => p.items.map(key)).sort()).toEqual(items.map(key).sort());
          const branches = parts.map((p) => p.breaking?.branch ?? TRAIN_BRANCH);
          expect(new Set(branches).size).toBe(branches.length);
          // With a split, the update branch has no break, and no move set is in two parts.
          if (parts.length > 1) {
            for (const p of parts) if (!p.breaking) expect(p.items.every((i) => i.newRange === null)).toBe(true);
            const partsOfSet = new Map<number, Set<number>>();
            parts.forEach((p, n) => p.items.forEach((i) => partsOfSet.set(sets.get(i.dep) as number, (partsOfSet.get(sets.get(i.dep) as number) ?? new Set()).add(n))));
            for (const inParts of partsOfSet.values()) expect(inParts.size).toBe(1);
          }
        },
      ),
      { seed: 20261222 },
    );
  });
});

describe("goesApart", () => {
  it("splits after a red CI, and stays apart by the mark or by an open step", () => {
    const red = [{ name: BLOCKED_LABEL }];
    expect(goesApart({ update: null, breaking: 0 })).toBeNull();
    expect(goesApart({ update: { body: "x", labels: [{ name: TRAIN_LABEL }] }, breaking: 0 })).toBeNull();
    expect(goesApart({ update: { body: "x", labels: red }, breaking: 0 })).toBe("red");
    expect(goesApart({ update: { body: `x\n${APART_MARK}` }, breaking: 0 })).toBe("apart");
    expect(goesApart({ update: null, breaking: 1 })).toBe("apart");
  });
});

describe("the branch of a step", () => {
  it("is a valid git ref with a name for each package", () => {
    expect(breakBranch("@ex/a.b")).toBe(`${BREAK_BRANCH}ex__a.b`);
    expect(breakBranch("ex-a")).not.toBe(breakBranch("@ex/a"));
    for (const bad of ["a..b", "a.", "a.lock", "a~b"]) expect(breakBranch(bad)).not.toMatch(/\.\.|\.$|\.lock$|~/);
  });

  it("is an update branch, so the version fix acts on it", () => {
    expect(isUpdateBranch(breakBranch("@ex/a"))).toBe(true);
    expect(isUpdateBranch("release-train/template")).toBe(false);
    const pr = { number: 1, author: "train[bot]", headRef: breakBranch("@ex/a"), headSha: "s", sameRepo: true, body: "(plan action `x`, kind `adopt-breaking`, wave 0)" };
    expect(pullScope(pr, "train[bot]")).toEqual({ act: true, source: "train" });
  });
});

describe("breakText", () => {
  const log = "# Changelog\n\n## 3.0.0\n\n### Breaking\n\n- three\n\n## 2.0.0\n\n### Breaking\n\n- two\n\n## 1.1.0\n\n- a feature\n\n## 1.0.0\n\n### Breaking\n\n- one\n";
  it("gives the marked sections after the old version, up to the new version", () => {
    const text = breakText(log, "1.0.0", "2.0.0");
    expect(text).toContain("- two");
    for (const other of ["- three", "- a feature", "- one"]) expect(text).not.toContain(other);
  });
  it("gives null with no marked section", () => {
    expect(breakText(log, "1.0.0", "1.1.0")).toBeNull();
    expect(breakText("", "1.0.0", "2.0.0")).toBeNull();
  });
  it("cuts a long text", () => {
    const text = breakText(`## 2.0.0\n\n### Breaking\n\n- ${"x".repeat(BREAK_TEXT_MAX * 2)}\n`, "1.0.0", "2.0.0") as string;
    expect(text.length).toBeLessThan(BREAK_TEXT_MAX + 100);
    expect(text).toContain("The text is longer");
  });
});

describe("the text of the pull requests", () => {
  const [rest, step] = splitBreaking(update([item("@ex/a", true), item("@ex/b", false)]), alone) as [RepoUpdate, RepoUpdate];
  it("names the step and gives the break text", () => {
    expect(prTitle(step)).toBe("chore(deps): breaking step of @ex/a");
    const body = prBody(step, null, null, [{ dep: "@ex/a", text: "- two" }]);
    expect(body).toContain("### The breaks of `@ex/a`");
    expect(body).toContain("- two");
    expect(body).not.toContain(APART_MARK);
    expect(prBody(step, null)).toContain("marks no break between the two versions");
  });
  it("lists the steps in the update, with the mark for the next run", () => {
    expect(prTitle(rest)).toBe("chore(deps): release train update of @ex/b");
    expect(prBody(rest, null)).toContain(APART_MARK);
  });
});

describe("apply with breakApart", () => {
  const OWNER = "ex";
  const base = `/repos/${OWNER}/app-repo`;
  const input = (name: string, manifests: Record<string, Manifest>, resolved: Resolved = {}): RepoSnapshot => ({
    name,
    private: false,
    defaultBranch: "main",
    manifests: Object.entries(manifests).map(([path, manifest]) => ({ path, manifest })),
    lockKind: "pnpm",
    resolved,
    warnings: [],
  });
  const thePlan = (deps: Record<string, string> = { "@ex/a": "^1.0.0", "@ex/b": "^1.0.0", "@ex/c": "^1.0.0" }) =>
    plan(
      buildGraph({
        owner: OWNER,
        repos: [
          input("a-repo", { "": { name: "@ex/a", version: "2.0.0" } }),
          input("b-repo", { "": { name: "@ex/b", version: "1.1.0" } }),
          input("c-repo", { "": { name: "@ex/c", version: "2.0.0" } }),
          input("app-repo", { "": { name: "app", private: true, devDependencies: deps } }, { "": Object.fromEntries(Object.keys(deps).map((d) => [d, "1.0.0"])) }),
        ],
        npm: { "@ex/a": { exists: true, latest: "2.0.0" }, "@ex/b": { exists: true, latest: "1.1.0" }, "@ex/c": { exists: true, latest: "2.0.0" } },
        now: new Date("2026-01-01T00:00:00Z"),
      }),
    );
  const pr = (number: number, ref: string, over: Record<string, unknown> = {}) => ({
    number, html_url: `https://github.com/ex/app-repo/pull/${number}`, node_id: `PR_${number}`, title: "t", body: "old", state: "open", auto_merge: null,
    head: { sha: `sha${number}`, ref, repo: { full_name: "ex/app-repo" } }, base: { ref: "main" }, labels: [{ name: TRAIN_LABEL }], ...over,
  });
  const red = { labels: [{ name: TRAIN_LABEL }, { name: BLOCKED_LABEL }] };
  const run = async (open: unknown[], o: { breakApart?: boolean; commits?: unknown[]; plan?: ReturnType<typeof thePlan> } = {}) => {
    const writes: { method: string; path: string; body: Record<string, unknown> }[] = [];
    const f: FetchFn = async (url, init) => {
      const u = new URL(url);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      const reply = (status: number, data: unknown) => new Response(status === 204 ? null : JSON.stringify(data), { status });
      if (method !== "GET") {
        writes.push({ method, path: u.pathname, body });
        if (method === "POST" && u.pathname === `${base}/pulls`) return reply(201, pr(50 + writes.length, String(body["head"]), body));
        return method === "DELETE" ? reply(204, null) : reply(200, {});
      }
      if (u.pathname === base) return reply(200, { default_branch: "main" });
      if (u.pathname === `${base}/pulls`) {
        const head = u.searchParams.get("head");
        const listed = u.searchParams.get("state") === "open" ? (open as { head: { ref: string } }[]) : [];
        return reply(200, head === null ? listed : listed.filter((p) => head === `ex:${p.head.ref}`));
      }
      if (u.pathname.startsWith(`${base}/compare/`)) return reply(200, { behind_by: 0, ahead_by: (o.commits ?? []).length, commits: o.commits ?? [], files: [] });
      if (u.pathname === `/repos/ex/a-repo/contents/CHANGELOG.md`) return reply(200, { content: Buffer.from("## 2.0.0\n\n### Breaking\n\n- the export moved\n").toString("base64") });
      return reply(404, { message: "Not Found" });
    };
    const seen: RepoUpdate[] = [];
    const updater: Updater = {
      async update(u) {
        seen.push(u);
        return { status: "pushed", sha: "new", changes: [], unresolved: [], young: [], tool: "pnpm", error: null };
      },
    };
    const lines: string[] = [];
    const report = await apply({ owner: OWNER, plan: o.plan ?? thePlan(), gh: gitHub({ token: "t", fetch: f }), updater, dryRun: false, only: ["app-repo"], breakApart: o.breakApart ?? true, author: { name: "train", email: "train@ex.test" }, log: (l) => lines.push(l) });
    return { seen: seen.map((u) => [u.breaking?.branch ?? TRAIN_BRANCH, u.items.map((i) => i.dep).join(",")]), writes, report, lines };
  };
  const whole = [[TRAIN_BRANCH, "@ex/a,@ex/b,@ex/c"]];
  const split = [[TRAIN_BRANCH, "@ex/b"], [breakBranch("@ex/a"), "@ex/a"], [breakBranch("@ex/c"), "@ex/c"]];

  it("keeps a new update and a green one whole, and a red one too with no option", async () => {
    expect((await run([])).seen).toEqual(whole);
    expect((await run([pr(1, TRAIN_BRANCH)])).seen).toEqual(whole);
    expect((await run([pr(1, TRAIN_BRANCH, red)], { breakApart: false })).seen).toEqual(whole);
  });

  it("splits a red update: the update has only the rest, and each step gets its pull request", async () => {
    const r = await run([pr(1, TRAIN_BRANCH, red)]);
    expect(r.seen).toEqual(split);
    const made = r.writes.filter((w) => w.method === "POST" && w.path === `${base}/pulls`).map((w) => w.body);
    expect(made.map((b) => b["head"])).toEqual([breakBranch("@ex/a"), breakBranch("@ex/c")]);
    expect(made[0]?.["body"]).toContain("- the export moved");
    expect(made[1]?.["body"]).toContain("marks no break");
    expect(r.lines.some((l) => l.includes("2 breaking step(s) go apart, because the CI of the update failed"))).toBe(true);
  });

  it("does not split a red update with a commit of another author", async () => {
    const commit = (login: string, email: string) => ({ sha: login, author: { login }, commit: { author: { name: login, email }, committer: { name: login, email }, message: "m" } });
    const r = await run([pr(1, TRAIN_BRANCH, { ...red, user: { login: "train" } })], { commits: [commit("train", "train@ex.test"), commit("person", "person@ex.test")] });
    expect(r.seen).toEqual([]);
    expect(r.writes.filter((w) => w.path === `${base}/pulls`)).toEqual([]);
  });

  it("stays apart in the next run, by the mark and by an open step", async () => {
    expect((await run([pr(1, TRAIN_BRANCH, { body: APART_MARK })])).seen).toEqual(split);
    expect((await run([pr(2, breakBranch("@ex/a"))])).seen).toEqual(split);
  });

  it("keeps the last step on its own branch", async () => {
    expect((await run([pr(2, breakBranch("@ex/a"))], { plan: thePlan({ "@ex/a": "^1.0.0" }) })).seen).toEqual([[breakBranch("@ex/a"), "@ex/a"]]);
  });

  it("closes the pull request of a step that the plan no longer has", async () => {
    const r = await run([pr(2, breakBranch("@ex/z"))], { plan: thePlan({ "@ex/b": "^1.0.0" }) });
    expect(r.report.results).toContainEqual(expect.objectContaining({ state: "closed", pr: expect.objectContaining({ number: 2 }) }));
    expect(r.writes.some((w) => w.method === "DELETE" && w.path.endsWith(breakBranch("@ex/z")))).toBe(true);
  });

  it("does not take a branch of a fork", async () => {
    const fork = { head: { sha: "f", ref: breakBranch("@ex/a"), repo: { full_name: "other/app-repo" } } };
    expect((await run([pr(2, "x", fork)])).seen).toEqual(whole);
  });
});
