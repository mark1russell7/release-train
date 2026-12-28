// All repository names in these tests are made up. No test uses the network.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs, runReportList } from "./cli.ts";
import type { FetchFn } from "./collect.ts";
import { bumpStep, ciCalls, publicReports, reportsOpen, stepEffect } from "./report-list.ts";
import type { ReportList } from "./report-list.ts";

const DEP = "@mark1russell7/api-report";
/** The shared CI before the repair of its step, after it, and with no step. The files hold the real text of the step. */
const step = (file: string): string => `jobs:\n  checks:\n    steps:\n      - name: Extra\n        run: echo\n${readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8")}`;
const SHARED: Record<string, string> = {
  old: step("bump-step.old.yml"),
  repaired: step("bump-step.repaired.yml"),
  before: "jobs:\n  checks:\n    steps:\n      - name: Extra\n        run: echo\n",
};

const caller = (pin: string, scripts?: string): string => `jobs:
  ci:
    uses: example-owner/template/.github/workflows/reusable-ci.yml@${pin} # main
${scripts === undefined ? "" : `    with:\n      scripts: ${scripts}\n`}`;
const lock = (version: string): string => `importers:\n  .:\n    devDependencies:\n      '${DEP}':\n        specifier: x\n        version: ${version}\n`;

/** One repository of the false GitHub. */
interface Repo {
  readonly private?: boolean;
  readonly pnpm?: string;
  readonly npm?: string;
  readonly cut?: boolean;
  readonly root?: Record<string, unknown> | null;
  readonly workflows?: Record<string, string>;
  /** The repository gives an error in place of its files. */
  readonly broken?: boolean;
}
const ROOT = { scripts: { "check:api": "api-report check" }, devDependencies: { [DEP]: "^0.5.3" } };

/** This function gives the network of the tests. It answers only for the reads that the list makes. */
function network(repos: Record<string, Repo>, calls: string[] = []): FetchFn {
  const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  return async (url, init) => {
    const { pathname, searchParams } = new URL(String(url));
    calls.push(`${init?.method ?? "GET"} ${pathname}`);
    if (pathname === "/graphql") {
      const { name } = (JSON.parse(String(init?.body)) as { variables: { name: string } }).variables;
      const found = repos[name];
      if (found === undefined || found.broken === true) return json({ data: { repository: null }, errors: [{ message: "no answer" }] });
      const file = (text: string | undefined): unknown => (text === undefined ? null : found.cut === true ? { text: text.slice(0, 20), isTruncated: true, oid: name } : { text, isTruncated: false, oid: name });
      const entries = Object.entries(found.workflows ?? { "ci.yml": caller("old") }).map(([entry, text]) => ({ name: entry, type: "blob", object: { text, isBinary: false } }));
      return json({ data: { repository: { pnpm: file(found.pnpm), npm: file(found.npm), root: found.root === null ? null : { text: JSON.stringify(found.root ?? ROOT), isTruncated: false, oid: "r" }, object: { entries } } } });
    }
    const blob = /^\/repos\/example-owner\/([^/]+)\/git\/blobs\//.exec(pathname);
    if (blob !== null) return json({ content: Buffer.from(repos[blob[1] ?? ""]?.pnpm ?? "").toString("base64") });
    if (pathname.endsWith("/contents/.github/workflows/reusable-ci.yml")) {
      const text = SHARED[searchParams.get("ref") ?? ""];
      return text === undefined ? json({ message: "Not Found" }, 404) : json({ content: Buffer.from(text).toString("base64") });
    }
    if (/\/repos$/.test(pathname)) return json(Object.entries(repos).map(([name, repo]) => ({ name, private: repo.private ?? false, fork: false, archived: false, default_branch: "main", owner: { login: "example-owner" } })));
    return json({ message: "Not Found" }, 404);
  };
}

describe("the step of the shared CI", () => {
  it("tells the day and the kind of the probe from the text of the workflow", () => {
    expect(bumpStep(SHARED["old"] ?? "")).toEqual({ failsFrom: "2027-01-15", readsHelp: false });
    expect(bumpStep(SHARED["repaired"] ?? "")).toEqual({ failsFrom: "2027-01-15", readsHelp: true });
    expect(bumpStep(SHARED["before"] ?? "")).toBeNull();
  });

  it("gives an error only for an old version at an old pin", () => {
    const [old, repaired] = [bumpStep(SHARED["old"] ?? ""), bumpStep(SHARED["repaired"] ?? "")];
    expect([stepEffect(old, ["0.5.40"]), stepEffect(repaired, ["0.5.40"]), stepEffect(old, ["0.7.3"]), stepEffect(old, ["0.7.3", "0.5.40"]), stepEffect(null, ["0.5.40"])]).toEqual(["fails", "notice", "checks", "fails", "absent"]);
  });

  it("reads each call of the shared CI, and not a call of another workflow", () => {
    const texts = [caller("a"), caller("b", "build test"), caller("c", "build check:api"), "jobs:\n  x:\n    uses: other/template/.github/workflows/reusable-ci.yml@d\n", ""];
    expect(ciCalls(texts, "example-owner")).toEqual([{ pin: "a", runs: true }, { pin: "b", runs: false }, { pin: "c", runs: true }]);
  });
});

describe("the command report-list", () => {
  const out: string[] = [];
  const err: string[] = [];
  beforeEach(() => {
    out.length = 0;
    err.length = 0;
    vi.stubEnv("GITHUB_ACTIONS", "");
    vi.stubEnv("GITHUB_STEP_SUMMARY", "");
    vi.stubEnv("RELEASE_TRAIN_HASH_KEY", "test-key");
    vi.spyOn(process.stdout, "write").mockImplementation((text) => (out.push(String(text)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((text) => (err.push(String(text)), true));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const run = (repos: Record<string, Repo>, more: string[] = [], calls: string[] = []): Promise<number> =>
    runReportList(parseArgs(["report-list", "--owner", "example-owner", "--also-owner", "", ...more]), { fetch: network(repos, calls), token: "example-token" });
  const list = async (repos: Record<string, Repo>, calls: string[] = []): Promise<ReportList> => {
    await run(repos, ["--json"], calls);
    return JSON.parse(out.join("")) as ReportList;
  };

  it("gives each open repository with the day of its step", async () => {
    const calls: string[] = [];
    const result = await list(
      {
        "a-old": { pnpm: lock("0.5.40") },
        "b-repaired": { pnpm: lock("0.5.40"), workflows: { "ci.yml": caller("repaired") } },
        "c-before": { pnpm: lock("0.5.40"), workflows: { "ci.yml": caller("before") } },
        "d-skipped": { pnpm: lock("0.5.40"), workflows: { "ci.yml": caller("old", "build test") } },
        "e-moved": { pnpm: lock("0.7.3") },
        "f-home": { pnpm: lock("link:packages/api-report"), root: { devDependencies: { [DEP]: "workspace:*" } } },
        "g-none": { pnpm: lock("0.5.40").replace(DEP, "vitest"), root: {} },
        "h-npm": { npm: JSON.stringify({ packages: { "": {}, [`node_modules/${DEP}`]: { version: "0.5.38" } } }) },
        "i-cut": { pnpm: lock("0.5.40"), cut: true },
        "j-empty": { root: null },
      },
      calls,
    );
    expect(result.unread).toEqual([]);
    expect(result.rows.map((row) => [row.repo, row.state, row.locked.join(), row.step?.effect ?? null, row.step?.failsFrom ?? null])).toEqual([
      ["a-old", "open", "0.5.40", "fails", "2027-01-15"],
      ["b-repaired", "open", "0.5.40", "notice", "2027-01-15"],
      ["c-before", "open", "0.5.40", "absent", null],
      ["d-skipped", "open", "0.5.40", "skipped", null],
      ["e-moved", "moved", "0.7.3", "checks", "2027-01-15"],
      ["f-home", "home", "link:packages/api-report", null, null],
      ["g-none", "none", "", null, null],
      ["h-npm", "open", "0.5.38", "fails", "2027-01-15"],
      ["i-cut", "open", "0.5.40", "fails", "2027-01-15"],
      ["j-empty", "none", "", null, null],
    ]);
    // One read of the shared CI for each different pin
    expect(calls.filter((call) => call.includes("/contents/"))).toHaveLength(3);
  });

  it("gives a repository with no read a place in the list, and the gate fails for it", async () => {
    expect(await run({ "a-moved": { pnpm: lock("0.7.3") } }, ["--gate"])).toBe(0);
    expect(await run({ "a-moved": { pnpm: lock("0.7.3") }, "b-broken": { broken: true } }, ["--gate"])).toBe(1);
    expect(out.join("")).toContain("No read of b-broken: GitHub did not give the files: no answer.");
    expect(await run({ "a-no-lock": {} }, ["--gate"])).toBe(1);
    expect(out.join("")).toContain("No read of a-no-lock: The root package.json names api-report, and no lockfile");
    expect(await run({ "a-pin": { pnpm: lock("0.7.3"), workflows: { "ci.yml": caller("gone") } } }, ["--gate"])).toBe(1);
    expect(await run({ "a-old": { pnpm: lock("0.5.40") } }, ["--gate"])).toBe(1);
    expect(await run({ "a-old": { pnpm: lock("0.5.40") } })).toBe(0);
  });

  it("names no private repository", async () => {
    await run({ "secret-name": { private: true, pnpm: lock("0.5.40") }, "secret-broken": { private: true, broken: true } });
    expect(`${out.join("")}${err.join("")}`).not.toMatch(/secret-/);
    expect(out.join("")).toMatch(/\| private-[0-9a-f]{8} \| 0\.5\.40 \| fails from 2027-01-15/);
  });

  it("puts the repository with the nearest day at the top", async () => {
    await run({ "a-skipped": { pnpm: lock("0.5.40"), workflows: { "ci.yml": caller("old", "test") } }, "b-old": { pnpm: lock("0.5.40") } });
    expect(out.join("").indexOf("b-old")).toBeLessThan(out.join("").indexOf("a-skipped"));
  });

  it("does not start in GitHub Actions with no hash key", async () => {
    vi.stubEnv("GITHUB_ACTIONS", "true");
    vi.stubEnv("RELEASE_TRAIN_HASH_KEY", "");
    expect(await run({})).toBe(2);
  });
});

it("counts an open repository and a repository with no read as open", () => {
  expect(reportsOpen({ target: "0.7.0", rows: [], unread: [] })).toBe(false);
  expect(reportsOpen({ target: "0.7.0", rows: [], unread: [{ repo: "a", private: false, detail: "x" }] })).toBe(true);
});

it("gives the hash of each private name also with no redaction of the text", () => {
  const row = { state: "open", locked: ["0.5.40"], step: null } as const;
  const shown = publicReports({ target: "0.7.0", rows: [{ repo: "hidden", private: true, ...row }, { repo: "open", private: false, ...row }], unread: [{ repo: "hidden", private: true, detail: "x" }] }, "key");
  expect(shown.rows.map((item) => item.repo)).toEqual([expect.stringMatching(/^private-/), "open"]);
  expect(shown.unread[0]?.repo).toMatch(/^private-/);
});
