import { describe, expect, it } from "vitest";
import type { GhResponse, GitHub } from "./github.ts";
import { lagOver, lagSummary } from "./lag.ts";
import type { LagReport } from "./lag.ts";
import { PIN_LIMIT_MS, PIN_WALK, pinRows } from "./pin-lag.ts";

const NOW = new Date("2026-12-03T12:00:00Z").getTime();
const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const PIN = "a".repeat(40);
const NEW = "b".repeat(40);
const T = "/repos/o/template";
const CI = ".github/workflows/reusable-ci.yml";

const commit = (sha: string, at: string, title = "fix: a change") => ({ sha, commit: { message: `${title}\n\nbody`, committer: { date: at } } });
const sha = (n: number): string => n.toString(16).padStart(40, "0");
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

const workflow = (pins: readonly string[]): string =>
  ["on: push", "jobs:", ...pins.flatMap((p, n) => [`  j${n}:`, `    uses: o/template/${p} # main`])].join("\n");

interface Fake {
  routes: Record<string, unknown>;
  /** The workflow files of each repository, by file name. Null: the read fails. */
  trees: Record<string, Record<string, string | null> | null>;
}

const ghOf = (fake: Fake, calls: string[] = []): GitHub => ({
  async request<T>(_method: string, path: string): Promise<GhResponse<T>> {
    calls.push(path);
    if (!(path in fake.routes)) return { status: 404, ok: false, data: null, message: "Not Found" };
    return { status: 200, ok: true, data: fake.routes[path] as T, message: null };
  },
  async graphql<T>(_query: string, variables: Record<string, unknown>) {
    const files = fake.trees[String(variables["name"])];
    if (files === undefined || files === null) return { data: null, errors: ["Could not resolve to a Repository"] };
    const entries = Object.entries(files).map(([name, text]) => ({ name, type: "blob", object: { text, isBinary: text === null ? true : false } }));
    return { data: { repository: { object: { entries } } } as T, errors: [] };
  },
});

const run = (fake: Fake, repos: readonly string[] = Object.keys(fake.trees), calls: string[] = []) =>
  pinRows({ owner: "o", gh: ghOf(fake, calls), repos: repos.map((name) => ({ name, private: false })), branches: new Map(repos.map((r) => [r, "main"])), now: NOW });

/** A template with one docs commit and then one change of the shared CI workflow after the pin. */
const template = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  [`${T}/compare/${PIN}...main`]: {
    status: "ahead",
    total_commits: 3,
    commits: [commit(sha(1), ago(5 * DAY), "docs: a page"), commit(sha(2), ago(4 * DAY)), commit(sha(3), ago(1 * DAY))],
    files: [{ filename: "README.md" }, { filename: CI }],
  },
  [`${T}/commits/${sha(1)}`]: { files: [{ filename: "README.md" }] },
  [`${T}/commits/${sha(2)}`]: { files: [{ filename: CI }] },
  [`${T}/commits/${sha(3)}`]: { files: [{ filename: CI }] },
  [`${T}/contents/${CI}?ref=main`]: { content: b64("on: workflow_call\njobs:\n  a:\n    runs-on: ubuntu-latest\n") },
  [`${T}/compare/${NEW}...main`]: { status: "identical", total_commits: 0, commits: [], files: [] },
  ...extra,
});

describe("pinRows", () => {
  it("gives a pin that misses a change of its surface, with the age of the first change and not of the first commit", async () => {
    const { rows, unread } = await run({ routes: template(), trees: { r: { "ci.yml": workflow([`${CI}@${PIN}`]), "notes.txt": "x" } } });
    expect(unread).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ repo: "r", file: ".github/workflows/ci.yml", sha: PIN, paths: [CI], behind: 3, ageDays: 4, partial: false, over: true });
    expect(rows[0]?.firstChange).toEqual({ sha: sha(2), title: "fix: a change", at: ago(4 * DAY) });
  });

  it("gives no row for a current pin, and for a pin whose surface did not change", async () => {
    const docsOnly = {
      [`${T}/compare/${PIN}...main`]: { status: "ahead", total_commits: 1, commits: [commit(sha(1), ago(9 * DAY), "docs: a page")], files: [{ filename: "README.md" }] },
    };
    const { rows } = await run({ routes: template(docsOnly), trees: { r: { "ci.yml": workflow([`${CI}@${PIN}`]) }, s: { "ci.yml": workflow([`${CI}@${NEW}`]) } } });
    expect(rows).toEqual([]);
  });

  it("keeps a row under the limit, and the gate fails only on a row over it", async () => {
    const young = template({
      [`${T}/compare/${PIN}...main`]: { status: "ahead", total_commits: 1, commits: [commit(sha(2), ago(PIN_LIMIT_MS / 2))], files: [{ filename: CI }] },
    });
    const { rows } = await run({ routes: young, trees: { r: { "ci.yml": workflow([`${CI}@${PIN}`]) } } });
    expect(rows.map((x) => x.over)).toEqual([false]);
    const report: LagReport = { owner: "o", generatedAt: ago(0), packages: 0, rows: [], red: [], unread: [], pins: rows };
    expect(lagOver(report)).toBe(false);
    expect(lagOver({ ...report, pins: rows.map((x) => ({ ...x, over: true })) })).toBe(true);
  });

  it("reads the surface of an action as its folder, and gives one row for each file and commit", async () => {
    const action = ".github/actions/setup-pnpm";
    const routes = template({
      [`${T}/compare/${PIN}...main`]: { status: "ahead", total_commits: 1, commits: [commit(sha(4), ago(3 * DAY))], files: [{ filename: `${action}/action.yml` }] },
      [`${T}/commits/${sha(4)}`]: { files: [{ filename: `${action}/action.yml` }] },
    });
    const { rows } = await run({ routes, trees: { r: { "ci.yml": workflow([`${CI}@${PIN}`, `${action}@${PIN}`]), "release.yml": workflow([`${CI}@${NEW}`]) } } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ file: ".github/workflows/ci.yml", paths: [action, CI], ageDays: 3 });
  });

  it("counts a commit with unknown files as a change, so a failed read gives a row", async () => {
    const routes = template();
    delete routes[`${T}/commits/${sha(1)}`];
    const { rows } = await run({ routes, trees: { r: { "ci.yml": workflow([`${CI}@${PIN}`]) } } });
    expect(rows[0]?.firstChange.sha).toBe(sha(1));
  });

  it("gives a partial row when no commit of the walk changes the surface and more commits are not read", async () => {
    const commits = Array.from({ length: PIN_WALK + 5 }, (_, n) => commit(sha(100 + n), ago((80 - n) * DAY), "docs: a page"));
    const routes: Record<string, unknown> = {
      [`${T}/compare/${PIN}...main`]: { status: "ahead", total_commits: 400, commits, files: [{ filename: CI }] },
      [`${T}/contents/${CI}?ref=main`]: { content: b64("on: workflow_call\n") },
    };
    for (const c of commits) routes[`${T}/commits/${c.sha}`] = { files: [{ filename: "README.md" }] };
    const { rows } = await run({ routes, trees: { r: { "ci.yml": workflow([`${CI}@${PIN}`]) } } });
    expect(rows[0]).toMatchObject({ partial: true, behind: 400 });
    expect(rows[0]?.firstChange.sha).toBe(sha(100 + PIN_WALK - 1));
  });

  it("lists a repository that it cannot read, and a failed compare, as not read", async () => {
    const routes = template();
    delete routes[`${T}/compare/${PIN}...main`];
    const { rows, unread } = await run({ routes, trees: { gone: null, r: { "ci.yml": workflow([`${CI}@${PIN}`]), "big.yml": null } } });
    expect(rows).toEqual([]);
    expect(unread.map((x) => x.repo)).toEqual(["gone", "r", "r"]);
    expect(unread.map((x) => x.detail).join(" ")).toContain("did not compare the pin aaaaaaa");
  });

  it("reads no pin of the template itself, and one compare for each pinned commit", async () => {
    const calls: string[] = [];
    const file = { "ci.yml": workflow([`${CI}@${PIN}`]) };
    const { rows } = await run({ routes: template(), trees: { template: file, r: file, s: file } }, ["template", "r", "s"], calls);
    expect(rows.map((x) => x.repo)).toEqual(["r", "s"]);
    expect(calls.filter((c) => c.includes("/compare/"))).toHaveLength(1);
  });
});

describe("the pins in the lag summary", () => {
  it("names each pin, its age and its first change, and counts the pins over the limit", async () => {
    const { rows } = await run({ routes: template(), trees: { r: { "ci.yml": workflow([`${CI}@${PIN}`]) } } });
    const text = lagSummary({ owner: "o", generatedAt: ago(0), packages: 0, rows: [], red: [], unread: [], pins: rows, pinsUnread: [{ repo: "q", private: false, detail: "No read." }] });
    expect(text).toContain("The gate fails: 1 row over its limit");
    expect(text).toContain("1 of 1 pins of the template that miss a change are over 2 days.");
    expect(text).toContain(`| r | .github/workflows/ci.yml | aaaaaaa | 3 | 4 (over) | ${sha(2).slice(0, 7)} fix: a change |`);
    expect(text).toContain("- q (pins): No read.");
  });

  it("says nothing of pins in a report that read no pin", () => {
    const text = lagSummary({ owner: "o", generatedAt: ago(0), packages: 0, rows: [], red: [], unread: [] });
    expect(text).not.toContain("pins");
  });
});
