// The check texts in the first tests have the form of real check texts (11-13), with made-up names.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TRAIN_BRANCH, hashName, prBody } from "./apply.ts";
import type { RepoUpdate } from "./apply.ts";
import type { FetchFn } from "./collect.ts";
import { gitHub } from "./github.ts";
import {
  CRASH_REASONS,
  FIX_TEXT,
  FIX_TRAILER,
  REPORT_LEFT,
  REPORT_MARK,
  decideFix,
  fixCommitMessage,
  fixTrailer,
  parseFixMarks,
  parseMissingChangesets,
  onlyGeneratedNames,
  parseUnshipped,
  patchTarget,
  pullScope,
  readCheck,
  versionFixRun,
  versionFixSummary,
} from "./version-fix.ts";
import type { CiFacts, FixJob, FixResult, PullInfo, VersionFixer } from "./version-fix.ts";
import { gitUpdater } from "./workspace.ts";
import type { RunFn } from "./workspace.ts";

const GENERIC = "Process completed with exit code 1.";
const HEAD = "The release skips a version that is on npm, so these changes would not ship. Set a greater version (SemVer) in each package.json:";

// A meter repository, the check "ci / release-check" (template scripts/release/pack.ts)
const LAG_HUD = `${HEAD}\n  @acme/meter@0.3.0 is on npm, but these shipped files differ from it:\n    build/index.d.ts (changed)\n    build/index.d.ts.map (changed)`;
// collections#119, the check "ci / release-check"
const COLLECTIONS = `${HEAD}\n  @acme/lists@0.10.0 is on npm, but these shipped files differ from it:\n    build/dag/index.d.ts (changed)\n    build/dag/index.d.ts.map (changed)\n    build/graph/index.d.ts (changed)\n    build/graph/index.d.ts.map (changed)\n    build/index.d.ts (changed)\n    build/index.d.ts.map (changed)\n    build/index.js (changed)\n    build/index.js.map (changed)\n    build/summary-tree/index.d.ts (changed)\n    build/testing/index.d.ts (changed)\n    build/testing/index.d.ts.map (changed)\n    build/testing/index.js.map (changed)`;
// strategy-space#23, a pull request of the train: conventions fix changed package.json
const STRATEGY_SPACE = `${HEAD}\n  @acme/grid@0.0.5 is on npm, but these shipped files differ from it:\n    package.json (changed)`;
// A bench repository, the check "checks / release-check"
const SYSTEMS = `${HEAD}\n  @acme/bench@0.15.6 is on npm, but these shipped files differ from it:\n    package.json (changed)\n  @acme/cluster@0.14.3 is on npm, but these shipped files differ from it:\n    package.json (changed)`;
// A bench repository, the end of the job log of "pack / Build, pack and plan the tags": the annotations of that job hold only the last line.
const SYSTEMS_PACK_LOG = [
  "2026-11-13T02:14:17.2377863Z /home/runner/work/_temp/release/acme-cluster-0.14.3.tgz",
  "2026-11-13T02:14:17.2874778Z @acme/cluster@0.14.3: acme-cluster-0.14.3.tgz",
  "2026-11-13T02:14:17.3306953Z package: @acme/fsm@0.3.33",
  "2026-11-13T02:14:17.3307252Z Tarball Contents",
  "2026-11-13T02:14:17.3308720Z /home/runner/work/_temp/release/acme-fsm-0.3.33.tgz",
  `2026-11-13T02:14:17.3868646Z ${HEAD}`,
  "2026-11-13T02:14:17.3869672Z @acme/fsm@0.3.33: acme-fsm-0.3.33.tgz",
  "2026-11-13T02:14:17.3870414Z   @acme/bench@0.15.6 is on npm, but these shipped files differ from it:",
  "2026-11-13T02:14:17.3870995Z     package.json (changed)",
  "2026-11-13T02:14:17.3871407Z   @acme/cluster@0.14.3 is on npm, but these shipped files differ from it:",
  "2026-11-13T02:14:17.3871757Z     package.json (changed)",
  "2026-11-13T02:14:17.3961815Z ##[error]Process completed with exit code 1.",
  "2026-11-13T02:14:17.4083861Z Post job cleanup.",
].join("\n");
// A bench repository, the job log of the summary job "ci": its annotations hold only the last line.
const SYSTEMS_CI_LOG = [
  '2026-11-13T02:17:11.6792544Z \u001b[36;1mecho "checks: $CHECKS, pack: $PACK, site: $SITE, checker: $CHECKER, native: $NATIVE"\u001b[0m',
  "2026-11-13T02:17:14.5172158Z env:",
  "2026-11-13T02:17:14.5172425Z   CHECKS: failure",
  "2026-11-13T02:17:14.5172721Z   PACK: failure",
  "2026-11-13T02:17:14.5174622Z ##[endgroup]",
  "2026-11-13T02:17:14.5316716Z checks: failure, pack: failure, site: success, checker: success, native: success",
  "2026-11-13T02:17:14.5328540Z ##[error]Process completed with exit code 1.",
].join("\n");
// client#549, the check "CI / changesets" (template .github/actions/changeset-check/check.ts)
const CLIENT_CHANGESETS =
  'These published packages change and have no changeset: @procedures/s3. Add one with "pnpm changeset" (patch, minor or major). For a change with no release, add an empty changeset ("pnpm changeset --empty") or the label "no-changeset".';

describe("parseUnshipped", () => {
  it("reads the package and the version on npm from the message of the release check", () => {
    expect(parseUnshipped(LAG_HUD)).toEqual([{ name: "@acme/meter", version: "0.3.0" }]);
    expect(parseUnshipped(COLLECTIONS)).toEqual([{ name: "@acme/lists", version: "0.10.0" }]);
    expect(parseUnshipped(STRATEGY_SPACE)).toEqual([{ name: "@acme/grid", version: "0.0.5" }]);
    expect(parseUnshipped(SYSTEMS)).toEqual([
      { name: "@acme/bench", version: "0.15.6" },
      { name: "@acme/cluster", version: "0.14.3" },
    ]);
  });

  it("reads a job log with time stamps, and not the output lines of pnpm pack", () => {
    const found = parseUnshipped(SYSTEMS_PACK_LOG);
    expect(found).toEqual([
      { name: "@acme/bench", version: "0.15.6" },
      { name: "@acme/cluster", version: "0.14.3" },
    ]);
    expect(found.map((x) => x.name)).not.toContain("@acme/fsm");
  });

  it("reads no package outside the error block: a pending changeset is not an error", () => {
    const pending = "A pending changeset raises the version of these packages, so these changes ship with the next version:\n  @ex/lib@1.0.0 is on npm, but these shipped files differ from it:\n    index.js (changed)";
    expect(parseUnshipped(pending)).toEqual([]);
    expect(parseUnshipped(`${HEAD}\n  @ex/a@1.0.0 is on npm, but these shipped files differ from it:\n    a.js (changed)\n${pending}`)).toEqual([{ name: "@ex/a", version: "1.0.0" }]);
    expect(parseUnshipped("  @ex/a@1.0.0 is on npm, but these shipped files differ from it:")).toEqual([]);
    expect(parseUnshipped(GENERIC)).toEqual([]);
    expect(parseUnshipped(`${HEAD}\n  @ex/a@not-a-version is on npm, but these shipped files differ from it:`)).toEqual([]);
  });
});

describe("parseMissingChangesets", () => {
  it("reads the packages of the changeset check, also as an error line of a log", () => {
    expect(parseMissingChangesets(CLIENT_CHANGESETS)).toEqual(["@procedures/s3"]);
    const two = CLIENT_CHANGESETS.replace("@procedures/s3", "@ex/a, @ex/b");
    expect(parseMissingChangesets(`2026-11-13T02:14:17.3961815Z ::error::${two}`)).toEqual(["@ex/a", "@ex/b"]);
    expect(parseMissingChangesets(LAG_HUD)).toEqual([]);
  });
});

describe("readCheck", () => {
  it("reads a summary job as an aggregate, and the last line of a job as no reason", () => {
    expect(readCheck({ name: "CI OK", annotations: [GENERIC, "ci: failure"] })).toEqual({ unshipped: [], missing: [], aggregate: true, api: [], other: [], crash: null });
    expect(readCheck({ name: "CI OK", annotations: [GENERIC, "changesets: failure", "ci: failure"] }).aggregate).toBe(true);
    expect(readCheck({ name: "ci", annotations: [GENERIC], log: SYSTEMS_CI_LOG })).toEqual({ unshipped: [], missing: [], aggregate: true, api: [], other: [], crash: null });
  });

  it("reads a job that the summary job names as skipped as an aggregate, with no other error", () => {
    expect(readCheck({ name: "CI / CI OK", annotations: [GENERIC, "site was skipped, and ALLOW_SKIP does not name it"] })).toEqual({ unshipped: [], missing: [], aggregate: true, api: [], other: [], crash: null });
    expect(readCheck({ name: "CI OK", annotations: [GENERIC, "ci: failure", "site was skipped, and ALLOW_SKIP does not name it"] }).other).toEqual([]);
    // Only the exact form of the summary job counts. Another text about a skip is another error.
    expect(readCheck({ name: "CI OK", annotations: [GENERIC, "site was skipped"] }).other).toEqual(["site was skipped"]);
  });

  it("reads each result line of the action gate-summary of the template as an aggregate, and each fault of the gate as an error", () => {
    // The summary job that the conventions check writes uses the action gate-summary: its summary.jq gives "FAIL <line>", and the action writes each one as an error.
    for (const line of ["site: failure", 'site: skipped, and the last result of "test" on abc1234 is failure (run 42)', 'mutate: skipped, and the last result of "Mutation (shard 1)" on 0f3e9a1 is timed_out (run 4242)']) {
      expect(readCheck({ name: "Mutation OK", annotations: [GENERIC, line] }), line).toEqual({ unshipped: [], missing: [], aggregate: true, api: [], other: [], crash: null });
    }
    // A summary job that cannot read a job tells a fault of the gate, not a result of another job.
    for (const line of ["site: skipped, and the check runs of abc1234 cannot be read: HTTP 403", "changes: no output match (none)", "needs: the summary job has no job in needs", "no job in needs"]) {
      expect(readCheck({ name: "Mutation OK", annotations: [GENERIC, line] }).other, line).toEqual([line]);
    }
    const lastResult = failed({ name: "Mutation / Mutation OK", annotations: [GENERIC, 'site: skipped, and the last result of "test" on abc1234 is failure (run 42)'] }, { name: "CI / ci / release-check", annotations: [GENERIC, LAG_HUD] });
    expect(decideFix("renovate", lastResult, [])).toEqual({ act: true, source: "renovate", needs: [{ name: "@acme/meter", version: "0.3.0" }] });
  });

  it("reads a result line in the log of a summary job as in an annotation", () => {
    const log = '2026-12-10T01:02:03.4Z ##[error]site: skipped, and the last result of "test" on abc1234 is failure (run 42)\n2026-12-10T01:02:03.5Z ##[error]Process completed with exit code 1.';
    expect(readCheck({ name: "Mutation OK", annotations: [GENERIC], log })).toEqual({ unshipped: [], missing: [], aggregate: true, api: [], other: [], crash: null });
    expect(readCheck({ name: "Mutation OK", annotations: [GENERIC], log: "##[error]no job in needs" }).other).toEqual(["no job in needs"]);
  });

  it("reads the message from the log when the annotations hold only the last line", () => {
    const r = readCheck({ name: "pack", annotations: [GENERIC], log: SYSTEMS_PACK_LOG });
    expect(r.unshipped.map((x) => x.name)).toEqual(["@acme/bench", "@acme/cluster"]);
    expect(r.other).toEqual([]);
  });

  it("gives each other error", () => {
    expect(readCheck({ name: "test", annotations: [GENERIC, "expected 2 to be 3"] }).other).toEqual(["expected 2 to be 3"]);
    expect(readCheck({ name: "test", annotations: [GENERIC], log: "2026-11-13T02:14:17.3Z ##[error]Type error TS2322\n##[error]Process completed with exit code 2." }).other).toEqual(["Type error TS2322"]);
    // A single result line in a log is not a summary job: the log of a test can hold such a line.
    expect(readCheck({ name: "test", annotations: [GENERIC], log: "status: failure" }).aggregate).toBe(false);
  });
});

const TRAIN = "ex-train[bot]";
const pr = (extra: Partial<PullInfo> = {}): PullInfo => ({ number: 1, author: "renovate[bot]", headRef: "renovate/npm-patch", headSha: "a".repeat(40), sameRepo: true, body: "", ...extra });
const trainBody = (kind: string): string => `Why. (plan action \`update:lib\`, kind \`${kind}\`, wave 0).`;

// The annotations of the job of the scripts in reusable-ci.yml of the template, when only check:api failed
const API_RED = [GENERIC, "pnpm run check:api failed (exit code 1).", "These scripts failed: check:api"];

describe("a failed check:api on the branch of the lock file", () => {
  const release = { name: "ci / release-check", annotations: [GENERIC, LAG_HUD] };
  const scripts = { name: "ci / checks (ubuntu-latest, node 26)", annotations: API_RED };

  it("asks for the report with the PATCH, or for the report alone", () => {
    expect(decideFix("renovate", failed(release, scripts), [], true)).toEqual({ act: true, source: "renovate", needs: [{ name: "@acme/meter", version: "0.3.0" }], report: true });
    expect(decideFix("renovate", failed({ name: "CI OK", annotations: [GENERIC, "ci: failure"] }, scripts), [], true)).toEqual({ act: true, source: "renovate", needs: [], report: true });
    const log = { name: scripts.name, annotations: [GENERIC], log: API_RED.map((line) => `2026-11-13T02:14:17.3Z ##[error]${line}`).join("\n") };
    expect(decideFix("renovate", failed(log), [], true)).toMatchObject({ act: true, report: true });
  });

  it("stays another error on each other branch, and when a second script failed", () => {
    const skipped = { act: false, reason: "a check failed with another error", detail: `${scripts.name}: ${API_RED[1]}` };
    expect(decideFix("renovate", failed(release, scripts), [])).toEqual(skipped);
    expect(decideFix("train", failed(release, scripts), [])).toEqual(skipped);
    const two = { name: scripts.name, annotations: [GENERIC, "pnpm run test failed (exit code 1).", API_RED[1] ?? "", "These scripts failed: test check:api"] };
    expect(decideFix("renovate", failed(release, two), [], true)).toEqual({ ...skipped, detail: `${scripts.name}: pnpm run test failed (exit code 1).` });
  });
});

/** An API report in the form of api-report: the names of the entry, and then the declaration of each name. */
const apiReport = (o: { local?: string; ref?: string; own?: string; extra?: string; names?: string } = {}): string => `# The public API of @ex/lib

## . (build/index.d.ts): names

Rect: build/index.d.ts#${o.local ?? "Rect"}
type Point: @ex/shapes#Point (external)
${o.names ?? "area: build/index.d.ts#area\n"}
## Declarations

### build/index.d.ts#${o.local ?? "Rect"}
export interface ${o.local ?? "Rect"}${o.own ?? ""} {
  readonly kind: "Rect";
  readonly at: Point$1;
}

${o.extra ?? "### build/index.d.ts#area\n"}${o.extra === undefined ? `export declare function area(rect: ${o.ref ?? o.local ?? "Rect"}, at: Point$1): number;\n` : ""}`;

describe("onlyGeneratedNames", () => {
  it("accepts a name that gets, loses or changes its number in each place of the file", () => {
    expect(onlyGeneratedNames(apiReport(), apiReport({ local: "Rect$1" }))).toBe(true);
    expect(onlyGeneratedNames(apiReport({ local: "Rect$1" }), apiReport())).toBe(true);
    expect(onlyGeneratedNames(apiReport({ local: "Rect$1" }), apiReport({ local: "Rect$2" }))).toBe(true);
    expect(onlyGeneratedNames(apiReport(), apiReport().replaceAll("Point$1", "Point$3"))).toBe(true);
    expect(onlyGeneratedNames(apiReport(), apiReport())).toBe(true);
    // Two names of one file can exchange their numbers.
    const both = (a: string, b: string): string => `### a.d.ts#${a}\ninterface ${a} {}\n### a.d.ts#${b}\ntype ${b} = 1;\n### a.d.ts#f\nexport declare function f(a: ${a}, b: ${b}): void;\n`;
    expect(onlyGeneratedNames(both("Rect", "Rect$1"), both("Rect$1", "Rect"))).toBe(true);
    // Each file has its own names.
    const files = (a: string): string => `### a.d.ts#${a}\nlet x: ${a};\n### b.d.ts#T\nlet x: T;\n`;
    expect(onlyGeneratedNames(files("T"), files("T$1"))).toBe(true);
  });

  it("refuses a removed export, a new export and a new name of an export", () => {
    expect(onlyGeneratedNames(apiReport(), apiReport({ names: "" }))).toBe(false);
    expect(onlyGeneratedNames(apiReport(), apiReport({ names: "", extra: "" }))).toBe(false);
    expect(onlyGeneratedNames(apiReport(), apiReport({ local: "Rect$1", names: "", extra: "" }))).toBe(false);
    expect(onlyGeneratedNames(apiReport({ names: "" }), apiReport())).toBe(false);
    expect(onlyGeneratedNames(apiReport(), apiReport().replace("Rect: build", "Rect$1: build"))).toBe(false);
    expect(onlyGeneratedNames(apiReport(), apiReport().replace("type Point: @ex/shapes#Point", "type Point: @ex/other#Point"))).toBe(false);
  });

  it("reads a long line with many marks in a short time", () => {
    const start = performance.now();
    for (const head of ["### ", "9: "]) {
      const line = `${head}${"!#".repeat(100_000)}`;
      expect(onlyGeneratedNames(`${line} `, `${line}  `)).toBe(false);
    }
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it("refuses each other change of a declaration, also next to a new number", () => {
    const next = apiReport({ local: "Rect$1" });
    expect(onlyGeneratedNames(apiReport(), next.replace("number;", "string;"))).toBe(false);
    expect(onlyGeneratedNames(apiReport(), next.replace("at: Point$1;", "at?: Point$1;"))).toBe(false);
    expect(onlyGeneratedNames(apiReport(), next.replace('"Rect"', '"Rect$1"'))).toBe(false);
    expect(onlyGeneratedNames(apiReport(), next.replace(" at: Point$1", " to: Point$1"))).toBe(false);
    expect(onlyGeneratedNames(apiReport(), apiReport({ local: "Rect$1", own: "<T>" }))).toBe(false);
  });

  it("refuses a new number on a name that the report does not declare", () => {
    // The report has no imports. So `Event$1` can be the type of a dependency in place of the global `Event`.
    const on = (type: string): string => apiReport({ extra: `### build/index.d.ts#area\nexport declare function area(): ${type};\n` });
    expect(onlyGeneratedNames(on("Event"), on("Event$1"))).toBe(false);
    expect(onlyGeneratedNames(on("{ id$1: string }"), on("{ id: string }"))).toBe(false);
  });

  it("refuses a reference that goes to a different type with the same plain name", () => {
    // The declaration stays Rect, and only the function takes the other type Rect$1.
    expect(onlyGeneratedNames(apiReport(), apiReport({ ref: "Rect$1" }))).toBe(false);
    const both = "### a.d.ts#f\nexport declare function f(a: Rect, b: Rect$1): void;\n";
    expect(onlyGeneratedNames(both, both.replace("b: Rect$1", "b: Rect"))).toBe(false);
  });
});

describe("pullScope", () => {
  it("acts on the groups of non-breaking updates of Renovate", () => {
    for (const headRef of ["renovate/npm-patch", "renovate/npm-minor", "renovate/npm-dev-minor", "renovate/lock-file-maintenance"]) {
      expect(pullScope(pr({ headRef }), TRAIN)).toEqual({ act: true, source: "renovate" });
    }
  });

  it("skips the 0.x minor group, a major update, another branch, a fork, a person and another bot", () => {
    expect(pullScope(pr({ headRef: "renovate/npm-zero-minor" }), TRAIN)).toMatchObject({ act: false, reason: "a 0.x minor update can break, so a person reviews it" });
    expect(pullScope(pr({ headRef: "renovate/major-typescript" }), TRAIN)).toMatchObject({ act: false, reason: "a major update can break, so a person reviews it" });
    expect(pullScope(pr({ headRef: "renovate/actions" }), TRAIN)).toMatchObject({ act: false, reason: "the Renovate branch is not a group of non-breaking npm updates" });
    expect(pullScope(pr({ sameRepo: false }), TRAIN)).toMatchObject({ act: false, reason: "the head branch is in a fork" });
    expect(pullScope(pr({ author: "someone" }), TRAIN)).toMatchObject({ act: false, reason: "a pull request of a person" });
    expect(pullScope(pr({ author: "dependabot[bot]" }), TRAIN)).toMatchObject({ act: false, reason: "a pull request of another bot" });
  });

  it("acts on each update of the train", () => {
    const train = (headRef: string, body: string | null) => pullScope(pr({ author: TRAIN, headRef, body }), TRAIN);
    expect(train(TRAIN_BRANCH, trainBody("adopt-in-range"))).toEqual({ act: true, source: "train" });
    expect(train(TRAIN_BRANCH, trainBody("settings"))).toEqual({ act: true, source: "train" });
    // A breaking adoption in devDependencies has no cascade release. A bundled development dependency changes the shipped
    // files, so the release check names the package, and the version fix adds its PATCH.
    expect(train(TRAIN_BRANCH, trainBody("adopt-breaking"))).toEqual({ act: true, source: "train" });
    expect(train(TRAIN_BRANCH, null)).toMatchObject({ act: false, reason: "the body of the train pull request names no kind" });
    expect(train("release-train/template", trainBody("adopt-in-range"))).toMatchObject({ act: false, reason: "the template sync is not a dependency update" });
    expect(train("release-train/other", trainBody("adopt-in-range"))).toMatchObject({ act: false, reason: "the branch is not the update branch of the train" });
    // With no login of the train, a pull request of the train is a pull request of another bot.
    expect(pullScope(pr({ author: TRAIN, headRef: TRAIN_BRANCH, body: trainBody("adopt-in-range") }), null)).toMatchObject({ act: false });
  });
});

const failed = (...checks: CiFacts["failed"]): CiFacts => ({ state: "failed", statusFailed: false, failed: checks });

describe("decideFix", () => {
  it("acts when each failed check is a known message or a summary job", () => {
    const ci = failed({ name: "CI OK", annotations: [GENERIC, "ci: failure"] }, { name: "ci / release-check", annotations: [GENERIC, LAG_HUD] });
    expect(decideFix("renovate", ci, [])).toEqual({ act: true, source: "renovate", needs: [{ name: "@acme/meter", version: "0.3.0" }] });
    const systems = failed(
      { name: "ci", annotations: [GENERIC], log: SYSTEMS_CI_LOG },
      { name: "pack / Build, pack and plan the tags", annotations: [GENERIC], log: SYSTEMS_PACK_LOG },
      { name: "checks / release-check", annotations: [GENERIC, SYSTEMS] },
    );
    expect(decideFix("renovate", systems, [])).toMatchObject({ act: true, needs: [{ name: "@acme/bench", version: "0.15.6" }, { name: "@acme/cluster", version: "0.14.3" }] });
    const changesets = failed({ name: "CI OK", annotations: [GENERIC, "changesets: failure", "ci: failure"] }, { name: "CI / changesets", annotations: [GENERIC, CLIENT_CHANGESETS] }, { name: "Changesets", annotations: [GENERIC, CLIENT_CHANGESETS] });
    expect(decideFix("renovate", changesets, [])).toMatchObject({ act: true, needs: [{ name: "@procedures/s3", version: null }] });
    // A lock file refresh (metrograph-labs/capacity#68): the release check failed, so the job site was skipped.
    const skippedSite = failed({ name: "CI / CI OK", annotations: [GENERIC, "site was skipped, and ALLOW_SKIP does not name it"] }, { name: "CI / ci / release-check", annotations: [GENERIC, LAG_HUD] });
    expect(decideFix("renovate", skippedSite, [])).toEqual({ act: true, source: "renovate", needs: [{ name: "@acme/meter", version: "0.3.0" }] });
  });

  it("skips a head that runs, has no CI, is green, or has a failed commit status", () => {
    expect(decideFix("renovate", { state: "running", statusFailed: false, failed: [] }, [])).toEqual({ act: false, reason: "CI runs" });
    expect(decideFix("renovate", { state: "none", statusFailed: false, failed: [] }, [])).toEqual({ act: false, reason: "the head has no CI result" });
    expect(decideFix("renovate", { state: "unread", statusFailed: false, failed: [] }, [])).toEqual({ act: false, reason: "no read of the CI state" });
    expect(decideFix("renovate", { state: "green", statusFailed: false, failed: [] }, [])).toEqual({ act: false, reason: "CI is green" });
    expect(decideFix("renovate", { ...failed({ name: "x", annotations: [LAG_HUD] }), statusFailed: true }, [])).toEqual({ act: false, reason: "a commit status failed" });
  });

  it("skips a head with another error, a check with no known message, or only summary jobs", () => {
    const other = failed({ name: "ci / release-check", annotations: [GENERIC, LAG_HUD] }, { name: "ci / test", annotations: [GENERIC, "expected 2 to be 3"] });
    expect(decideFix("renovate", other, [])).toEqual({ act: false, reason: "a check failed with another error", detail: "ci / test: expected 2 to be 3" });
    const silent = failed({ name: "ci / release-check", annotations: [GENERIC, LAG_HUD] }, { name: "ci / build", annotations: [GENERIC] });
    expect(decideFix("renovate", silent, [])).toEqual({ act: false, reason: "a check failed with no known message", detail: "ci / build" });
    expect(decideFix("renovate", failed({ name: "CI OK", annotations: [GENERIC, "ci: failure"] }), [])).toEqual({ act: false, reason: "no failed check names a package" });
  });

  it("names a crash of a job as its own class, before another error and before a known message", () => {
    // The lines of a real heap abort (AsyncBrowserContext#89, 12-03), with the time stamps of a job log.
    const heapLog = [
      "2026-12-03T16:48:09.5901503Z [2510:0x3d6cd000]    84273 ms: Mark-Compact 4068.2 (4113.9) -> 4042.7 (4114.6) MB, allocation failure; scavenge might not succeed",
      "2026-12-03T16:48:09.5902724Z FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory",
      "2026-12-03T16:48:38.7445720Z Aborted (core dumped)",
      "2026-12-03T16:48:38.7615029Z  ELIFECYCLE  Command failed with exit code 134.",
      "2026-12-03T16:48:38.7804380Z ##[error]Process completed with exit code 134.",
    ].join("\n");
    const exit = (code: number): string => `Process completed with exit code ${code}.`;
    expect(readCheck({ name: "Build", annotations: [exit(134)], log: heapLog }).crash).toBe("heap");
    expect(readCheck({ name: "Build", annotations: [exit(134)] }).crash).toBe("abort");
    expect(readCheck({ name: "Build", annotations: [exit(137)] }).crash).toBe("kill");
    expect(readCheck({ name: "Build", annotations: [exit(139)] }).crash).toBe("segfault");
    expect(readCheck({ name: "Build", annotations: [exit(1)] }).crash).toBeNull();
    // The heap line alone tells the kind, also when the annotations have no exit code.
    expect(readCheck({ name: "Build", annotations: [], log: heapLog }).crash).toBe("heap");
    // The two parts count only in their order. A long line of repeated parts takes linear time.
    expect(readCheck({ name: "Build", annotations: ["JavaScript heap out of memory, then FATAL ERROR: x"] }).crash).toBeNull();
    expect(readCheck({ name: "Build", annotations: [], log: "FATAL ERROR: ".repeat(50_000) }).crash).toBeNull();
    // A heap line in the log explains the exit code 134 of the annotations, in either order of the reads.
    expect(readCheck({ name: "Build", annotations: [exit(134), exit(1)], log: `${exit(1)}\n${heapLog}` }).crash).toBe("heap");

    const heap = failed({ name: "ci / release-check", annotations: [GENERIC, LAG_HUD] }, { name: "Build", annotations: [exit(134)], log: heapLog });
    expect(decideFix("renovate", heap, [])).toEqual({ act: false, reason: CRASH_REASONS.heap, detail: "Build" });
    const killed = failed({ name: "ci / test", annotations: [exit(137), "expected 2 to be 3"] });
    expect(decideFix("renovate", killed, [])).toEqual({ act: false, reason: CRASH_REASONS.kill, detail: "ci / test" });
    // Each kind has its own reason, and no reason names a repository or a package.
    expect(new Set(Object.values(CRASH_REASONS)).size).toBe(4);
    for (const reason of Object.values(CRASH_REASONS)) expect(reason).toMatch(/^a check crashed: /);
  });

  it("never raises a version two times: a mark of the package on the head stops the fix", () => {
    const ci = failed({ name: "ci / release-check", annotations: [LAG_HUD] });
    const marks = parseFixMarks([fixCommitMessage([{ name: "@acme/meter", from: "0.3.0", to: "0.3.1" }])]);
    expect(decideFix("renovate", ci, marks)).toEqual({ act: false, reason: "the head has a version fix for a package already, so a person decides", detail: "@acme/meter" });
  });
});

describe("patchTarget", () => {
  it("gives the PATCH of the version on npm, and refuses a version that npm has or a version that is not the greatest", () => {
    expect(patchTarget("0.3.0", { versions: ["0.2.0", "0.3.0"], latest: "0.3.0" })).toEqual({ to: "0.3.1" });
    expect(patchTarget("0.3.0", { versions: ["0.3.0", "0.3.1"], latest: "0.3.0" })).toEqual({ reason: "npm has 0.3.1 already" });
    expect(patchTarget("0.3.0", { versions: ["0.3.0", "0.4.0"], latest: "0.4.0" })).toEqual({ reason: "0.3.1 is not greater than the latest version 0.4.0 on npm" });
    expect(patchTarget("0.3.0", null)).toEqual({ reason: "npm gives no versions of the package" });
    expect(patchTarget("x", { versions: [], latest: null })).toEqual({ reason: "x is not a SemVer version" });
  });
});

describe("the marks of a version fix", () => {
  it("writes the trailers in the commit message and reads them back", () => {
    const marks = [
      { name: "@ex/a", from: "1.0.0", to: "1.0.1" },
      { name: "@ex/b", from: null, to: null },
    ];
    const message = fixCommitMessage(marks);
    expect(message.split("\n")[0]).toBe("chore(release): patch version of 2 packages");
    expect(message).toContain(FIX_TEXT);
    expect(message).toContain(`${FIX_TRAILER}: @ex/a 1.0.0 -> 1.0.1`);
    expect(message).toContain(`${FIX_TRAILER}: @ex/b changeset`);
    expect(parseFixMarks([message])).toEqual(marks);
    expect(fixTrailer(marks[0] as (typeof marks)[0])).toBe(`${FIX_TRAILER}: @ex/a 1.0.0 -> 1.0.1`);
  });
});

/** A made-up GitHub API: each route gives its answer, and the client reads job logs as text. */
function api(routes: Record<string, unknown>) {
  const calls: string[] = [];
  const f: FetchFn = async (url) => {
    const u = new URL(url);
    calls.push(`${u.pathname}${u.search}`);
    const data = routes[u.pathname];
    if (data === undefined) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    return new Response(typeof data === "string" ? data : JSON.stringify(data), { status: 200 });
  };
  return { gh: gitHub({ token: "t", fetch: f }), calls };
}

const OWNER = "ex-owner";
const SHA = "b".repeat(40);
const openPull = (n: number, ref: string, login: string, repo: string, body = "") => ({
  number: n,
  body,
  user: { login },
  head: { sha: SHA, ref, repo: { full_name: `${OWNER}/${repo}` } },
  base: { repo: { full_name: `${OWNER}/${repo}` } },
});
const exUnshipped = (name: string, version: string): string => `${HEAD}\n  ${name}@${version} is on npm, but these shipped files differ from it:\n    build/index.js (changed)`;

/** The routes of one repository with one pull request whose release check failed. */
function repoRoutes(repo: string, opts: { pulls: unknown[]; release: string[]; log?: string; commits?: string[] }): Record<string, unknown> {
  const base = `/repos/${OWNER}/${repo}`;
  return {
    [`${base}/pulls`]: opts.pulls,
    [`${base}/commits/${SHA}/check-runs`]: {
      check_runs: [
        { id: 11, name: "CI OK", status: "completed", conclusion: "failure", check_suite: { id: 1 }, app: { slug: "github-actions" } },
        { id: 12, name: "ci / release-check", status: "completed", conclusion: "failure", check_suite: { id: 1 }, app: { slug: "github-actions" } },
        { id: 13, name: "ci / test", status: "completed", conclusion: "success", check_suite: { id: 1 }, app: { slug: "github-actions" } },
      ],
    },
    [`${base}/commits/${SHA}/status`]: { state: "pending", total_count: 0 },
    [`${base}/actions/runs`]: { workflow_runs: [{ workflow_id: 1, check_suite_id: 1, created_at: "2026-11-13T00:00:00Z" }] },
    [`${base}/check-runs/11/annotations`]: [{ annotation_level: "failure", message: GENERIC }, { annotation_level: "failure", message: "ci: failure" }],
    [`${base}/check-runs/12/annotations`]: opts.release.map((message) => ({ annotation_level: "failure", message })),
    ...(opts.log === undefined ? {} : { [`${base}/actions/jobs/12/logs`]: opts.log }),
    [`${base}/pulls/1/commits`]: (opts.commits ?? ["fix(deps): update npm patch updates"]).map((message) => ({ commit: { message } })),
  };
}

class FakeFixer implements VersionFixer {
  jobs: FixJob[] = [];
  async versionFix(job: FixJob): Promise<FixResult> {
    this.jobs.push(job);
    return { status: "pushed", sha: "c".repeat(40), done: job.needs.map((n) => ({ name: n.name, path: "", via: "version", from: n.version, to: "9.9.9" })), ...(job.report ? { reports: ["test/api/public-api.txt"] } : {}), left: [], error: null };
  }
}

describe("versionFixRun", () => {
  it("gives a pull request in scope to the writer, and logs one line for each pull request", async () => {
    const { gh } = api({
      ...repoRoutes("lib-repo", {
        pulls: [openPull(1, "renovate/npm-patch", "renovate[bot]", "lib-repo"), openPull(2, "renovate/npm-zero-minor", "renovate[bot]", "lib-repo")],
        release: [GENERIC, exUnshipped("@ex/lib", "1.2.0")],
      }),
    });
    const fixer = new FakeFixer();
    const lines: string[] = [];
    const rows = await versionFixRun({ gh, owner: OWNER, repos: [{ name: "lib-repo", private: false }], fixer, trainLogin: TRAIN, log: (l) => lines.push(l) });
    expect(fixer.jobs).toEqual([{ repo: "lib-repo", branch: "renovate/npm-patch", sha: SHA, needs: [{ name: "@ex/lib", version: "1.2.0" }] }]);
    expect(rows.map((r) => [r.pr, r.action])).toEqual([
      [1, "fixed"],
      [2, "skipped"],
    ]);
    expect(lines).toHaveLength(2);
    expect(lines.find((l) => l.includes("lib-repo#1"))).toContain("Packages: @ex/lib 1.2.0 -> 9.9.9.");
    expect(versionFixSummary(rows, false)).toContain("1 fixed");
  });

  it("changes nothing in a dry run", async () => {
    const { gh } = api(repoRoutes("lib-repo", { pulls: [openPull(1, "renovate/npm-minor", "renovate[bot]", "lib-repo")], release: [GENERIC, exUnshipped("@ex/lib", "1.2.0")] }));
    const rows = await versionFixRun({ gh, owner: OWNER, repos: [{ name: "lib-repo", private: false }], fixer: null, trainLogin: TRAIN });
    expect(rows).toMatchObject([{ action: "planned", packages: ["@ex/lib@1.2.0"] }]);
    expect(versionFixSummary(rows, true)).toContain("(dry run)");
  });

  it("reads the job log when the annotations of the check hold only the last line", async () => {
    const { gh, calls } = api(repoRoutes("lib-repo", { pulls: [openPull(1, "renovate/npm-patch", "renovate[bot]", "lib-repo")], release: [GENERIC], log: `2026-11-13T02:14:17.3Z ${exUnshipped("@ex/lib", "1.2.0").replaceAll("\n", "\n2026-11-13T02:14:17.3Z ")}\n##[error]${GENERIC}` }));
    const fixer = new FakeFixer();
    await versionFixRun({ gh, owner: OWNER, repos: [{ name: "lib-repo", private: false }], fixer, trainLogin: TRAIN });
    expect(calls).toContain(`/repos/${OWNER}/lib-repo/actions/jobs/12/logs`);
    expect(fixer.jobs[0]?.needs).toEqual([{ name: "@ex/lib", version: "1.2.0" }]);
  });

  it("does not raise a version again when a commit of the pull request has the mark", async () => {
    const commits = ["fix(deps): update", fixCommitMessage([{ name: "@ex/lib", from: "1.2.0", to: "1.2.1" }])];
    const { gh } = api(repoRoutes("lib-repo", { pulls: [openPull(1, "renovate/npm-patch", "renovate[bot]", "lib-repo")], release: [GENERIC, exUnshipped("@ex/lib", "1.2.1")], commits }));
    const fixer = new FakeFixer();
    const rows = await versionFixRun({ gh, owner: OWNER, repos: [{ name: "lib-repo", private: false }], fixer, trainLogin: TRAIN });
    expect(fixer.jobs).toEqual([]);
    expect(rows).toMatchObject([{ action: "skipped", reason: "the head has a version fix for a package already, so a person decides" }]);
  });

  it("gives a private repository only as a hash, with no package name and no detail", async () => {
    const { gh } = api(repoRoutes("secret-repo", { pulls: [openPull(1, "renovate/npm-patch", "renovate[bot]", "secret-repo")], release: [GENERIC, exUnshipped("@ex/secret-lib", "1.2.0")] }));
    const lines: string[] = [];
    const rows = await versionFixRun({
      gh,
      owner: OWNER,
      repos: [{ name: "secret-repo", private: true }],
      fixer: new FakeFixer(),
      trainLogin: TRAIN,
      log: (l) => lines.push(l),
      label: (repo, priv) => (priv ? hashName(repo, "k") : repo),
    });
    const text = [...lines, versionFixSummary(rows, false)].join("\n");
    expect(text).toContain(hashName("secret-repo", "k"));
    expect(text).toContain("Packages: 1.");
    expect(text).not.toContain("secret");
  });
});

// The writer, on a real git repository in a temporary folder. The clone URL of GitHub goes to a bare repository.
const git = (args: readonly string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    execFile("git", [...args], { cwd, timeout: 60_000 }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
  });
const ID = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"];

const temps: string[] = [];
afterEach(() => {
  for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true });
});

/** This function makes a bare repository with the branch main, and gives the commands of the fixture. */
async function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "rt-fix-test-"));
  temps.push(root);
  const bare = join(root, "origin.git");
  const work = join(root, "work");
  mkdirSync(work);
  await git(["init", "--quiet", "--bare", "--initial-branch=main", bare], root);
  await git(["init", "--quiet", "--initial-branch=main"], work);
  const write = (more: Record<string, string>): void => {
    for (const [path, text] of Object.entries(more)) {
      mkdirSync(join(work, path, ".."), { recursive: true });
      writeFileSync(join(work, path), text);
    }
  };
  const commit = async (message: string, branch: string): Promise<string> => {
    await git(["add", "-A"], work);
    await git([...ID, "commit", "--quiet", "-m", message], work);
    await git(["push", "--quiet", "--force", bare, `HEAD:refs/heads/${branch}`], work);
    return (await git(["rev-parse", "HEAD"], work)).stdout.trim();
  };
  write(files);
  await commit("first", "main");
  const url = `file:///${bare.replaceAll("\\", "/")}`;
  const cmds: string[] = [];
  const run: RunFn = async (cmd, args, opts) => {
    cmds.push(`${cmd} ${args.join(" ")}`);
    if (cmd !== "git") return { code: 0, stdout: "", stderr: "" };
    const mapped = args.map((a) => (a.startsWith("https://github.com/") ? url : a));
    const at = mapped.indexOf("commit");
    const final = at >= 0 ? [...mapped.slice(0, at), "-c", "commit.gpgsign=false", ...mapped.slice(at)] : mapped;
    return git(final, opts.cwd);
  };
  const show = async (ref: string, path: string): Promise<string | null> => {
    const r = await git(["--git-dir", bare, "show", `${ref}:${path}`], root);
    return r.code === 0 ? r.stdout : null;
  };
  const message = async (ref: string): Promise<string> => (await git(["--git-dir", bare, "log", "-1", "--format=%B", ref], root)).stdout;
  const author = async (ref: string): Promise<string> => (await git(["--git-dir", bare, "log", "-1", "--format=%an <%ae>", ref], root)).stdout.trim();
  return { write, commit, run, show, message, author, cmds, work };
}

const manifest = (name: string, version: string, extra: Record<string, unknown> = {}): string => `${JSON.stringify({ name, version, ...extra }, null, 2)}\n`;
const registry = (versions: string[], latest: string): FetchFn => async () =>
  new Response(JSON.stringify({ "dist-tags": { latest }, versions: Object.fromEntries(versions.map((v) => [v, {}])) }), { status: 200 });
const BOT = { name: "ex-train[bot]", email: "1+ex-train[bot]@users.noreply.github.com" };

describe("the writer of the version fix", () => {
  it("adds the PATCH of the version on npm and a CHANGELOG section, and pushes one commit of the App", async () => {
    const fx = await fixture({ "package.json": manifest("@ex/lib", "1.2.0"), "CHANGELOG.md": "# Changelog\n\n## 1.2.0\n\nOld.\n" });
    fx.write({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const sha = await fx.commit("fix(deps): update", "renovate/npm-patch");
    const up = gitUpdater({ owner: OWNER, token: "t", author: BOT, run: fx.run, fetch: registry(["1.1.0", "1.2.0"], "1.2.0") });
    const r = await up.versionFix({ repo: "lib-repo", branch: "renovate/npm-patch", sha, needs: [{ name: "@ex/lib", version: "1.2.0" }] });
    expect(r).toMatchObject({ status: "pushed", done: [{ name: "@ex/lib", path: "", via: "version", from: "1.2.0", to: "1.2.1" }], left: [] });
    expect(JSON.parse((await fx.show("renovate/npm-patch", "package.json")) ?? "{}")).toMatchObject({ version: "1.2.1" });
    expect(await fx.show("renovate/npm-patch", "CHANGELOG.md")).toBe(`# Changelog\n\n## 1.2.1\n\n${FIX_TEXT}\n\n## 1.2.0\n\nOld.\n`);
    expect(await fx.author("renovate/npm-patch")).toBe(`${BOT.name} <${BOT.email}>`);
    expect(await fx.message("renovate/npm-patch")).toContain(`${FIX_TRAILER}: @ex/lib 1.2.0 -> 1.2.1`);
    // The push has no force: a new head of the branch wins
    expect(fx.cmds.find((c) => c.startsWith("git push"))).not.toContain("--force");
    // No version script and no Prettier: no install
    expect(fx.cmds.filter((c) => !c.startsWith("git "))).toEqual([]);
  }, 60_000);

  it("does nothing on a second run: the branch has the greater version already", async () => {
    const fx = await fixture({ "package.json": manifest("@ex/lib", "1.2.0") });
    const sha = await fx.commit("fix(deps): update", "renovate/npm-patch");
    const up = gitUpdater({ owner: OWNER, token: "t", author: BOT, run: fx.run, fetch: registry(["1.2.0"], "1.2.0") });
    const first = await up.versionFix({ repo: "lib-repo", branch: "renovate/npm-patch", sha, needs: [{ name: "@ex/lib", version: "1.2.0" }] });
    expect(first.status).toBe("pushed");
    const second = await up.versionFix({ repo: "lib-repo", branch: "renovate/npm-patch", sha: first.sha ?? "", needs: [{ name: "@ex/lib", version: "1.2.0" }] });
    expect(second).toMatchObject({ status: "no-change", done: [], left: [{ name: "@ex/lib", reason: "the branch has 1.2.1 already, greater than 1.2.0 on npm" }] });
    expect(fx.cmds.filter((c) => c.startsWith("git push"))).toHaveLength(1);
  }, 60_000);

  it("changes nothing when the branch has a new head, or when npm has the PATCH", async () => {
    const fx = await fixture({ "package.json": manifest("@ex/lib", "1.2.0") });
    const sha = await fx.commit("fix(deps): update", "renovate/npm-patch");
    const moved = gitUpdater({ owner: OWNER, token: "t", author: BOT, run: fx.run, fetch: registry(["1.2.0"], "1.2.0") });
    expect(await moved.versionFix({ repo: "lib-repo", branch: "renovate/npm-patch", sha: "0".repeat(40), needs: [{ name: "@ex/lib", version: "1.2.0" }] })).toMatchObject({ status: "moved", sha });
    const taken = gitUpdater({ owner: OWNER, token: "t", author: BOT, run: fx.run, fetch: registry(["1.2.0", "1.2.1"], "1.2.1") });
    expect(await taken.versionFix({ repo: "lib-repo", branch: "renovate/npm-patch", sha, needs: [{ name: "@ex/lib", version: "1.2.0" }] })).toMatchObject({
      status: "no-change",
      left: [{ name: "@ex/lib", reason: "npm has 1.2.1 already" }],
    });
    expect(fx.cmds.filter((c) => c.startsWith("git push"))).toEqual([]);
  }, 60_000);

  it("writes one patch changeset in a repository with Changesets", async () => {
    const fx = await fixture({
      "package.json": manifest("ex-root", "0.0.0", { private: true }),
      ".changeset/config.json": "{}\n",
      "packages/s3/package.json": manifest("@ex/s3", "0.4.0"),
      "packages/s3/test/fixture/package.json": manifest("@ex/s3", "0.0.0"),
    });
    const sha = await fx.commit("fix(deps): update", "renovate/npm-minor");
    const up = gitUpdater({ owner: OWNER, token: "t", author: BOT, run: fx.run, fetch: registry(["0.4.0"], "0.4.0") });
    const r = await up.versionFix({ repo: "client-repo", branch: "renovate/npm-minor", sha, needs: [{ name: "@ex/s3", version: null }] });
    expect(r).toMatchObject({ status: "pushed", done: [{ name: "@ex/s3", path: "packages/s3", via: "changeset", from: null, to: null }] });
    const files = await git(["--git-dir", join(fx.work, "..", "origin.git"), "ls-tree", "-r", "--name-only", "renovate/npm-minor"], fx.work);
    const changeset = files.stdout.split("\n").find((f) => f.startsWith(".changeset/release-train-")) ?? "";
    expect(await fx.show("renovate/npm-minor", changeset)).toBe(`---\n"@ex/s3": patch\n---\n\n${FIX_TEXT}\n`);
    expect(JSON.parse((await fx.show("renovate/npm-minor", "packages/s3/package.json")) ?? "{}")).toMatchObject({ version: "0.4.0" });
    expect(await fx.message("renovate/npm-minor")).toContain(`${FIX_TRAILER}: @ex/s3 changeset`);
  }, 60_000);
});

describe("the API report in the commit of the version fix", () => {
  const REPORT = "test/api/public-api.txt";
  const PAGE = "docs/reference.md";
  const BRANCH = "renovate/lock-file-maintenance";
  /** A branch of the lock file with a report. The command `api-report update` of the fixture writes `built`, or it fails. */
  async function branch(built: string | null, o: { report?: string; scripts?: Record<string, string>; onVersion?: (cwd: string) => void; page?: string; noList?: string; noInstall?: boolean } = {}) {
    const fx = await fixture({
      ...(o.page === undefined ? {} : { [PAGE]: "old page\n" }),
      "package.json": manifest("@ex/lib", "1.2.0", { ...(o.page === undefined ? {} : { apiReport: { pages: [{ package: ".", pages: [], reference: PAGE }] } }), scripts: { build: "tsdown", "check:api": "api-report check", ...o.scripts } }),
      "build/index.js": "export {};\n",
      [REPORT]: o.report ?? apiReport(),
    });
    fx.write({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    const sha = await fx.commit("chore(deps): lock file maintenance", BRANCH);
    const run: RunFn = async (cmd, args, opts) => {
      if (cmd === "pnpm" && args.join(" ") === "run build") writeFileSync(join(opts.cwd, "build/index.js"), "export const built = 1;\n");
      if (cmd === "pnpm" && args.join(" ") === "exec api-report update") {
        if (built === null) return { code: 1, stdout: "Errors:\n  .: no file build/index.d.ts\n", stderr: "" };
        writeFileSync(join(opts.cwd, REPORT), built);
        if (o.page !== undefined) writeFileSync(join(opts.cwd, PAGE), o.page);
      }
      if (o.noInstall === true && cmd === "pnpm" && args[0] === "install") return { code: 1, stdout: "", stderr: "ERR_PNPM_META_FETCH_FAIL\n" };
      if (o.noList !== undefined && cmd === "git" && args.join(" ").startsWith(o.noList)) return { code: 128, stdout: "", stderr: "fatal: index file corrupt\n" };
      if (cmd === "pnpm" && args.join(" ") === "run version") o.onVersion?.(opts.cwd);
      return fx.run(cmd, args, opts);
    };
    const up = gitUpdater({ owner: OWNER, token: "t", author: BOT, run, fetch: registry(["1.2.0"], "1.2.0") });
    const fix = (needs: FixJob["needs"]) => up.versionFix({ repo: "lib-repo", branch: BRANCH, sha, needs, report: true });
    return { fx, sha, fix, pushes: () => fx.cmds.filter((c) => c.startsWith("git push")) };
  }
  const need = [{ name: "@ex/lib", version: "1.2.0" }];

  it("commits a report that differs only in generated names with the PATCH", async () => {
    const renamed = apiReport({ local: "Rect$1" });
    const { fx, fix } = await branch(renamed);
    expect(await fix(need)).toMatchObject({ status: "pushed", done: [{ name: "@ex/lib", to: "1.2.1" }], reports: [REPORT], left: [] });
    expect(await fx.show(BRANCH, REPORT)).toBe(renamed);
    expect(JSON.parse((await fx.show(BRANCH, "package.json")) ?? "{}")).toMatchObject({ version: "1.2.1" });
    // The output of the build stays out of the commit, and the fix does not write the lock file again.
    expect(await fx.show(BRANCH, "build/index.js")).toBe("export {};\n");
    expect(fx.cmds).not.toContain("pnpm install --lockfile-only");
    const message = await fx.message(BRANCH);
    expect(message).toContain(`${FIX_TRAILER}: @ex/lib 1.2.0 -> 1.2.1`);
    expect(message).toContain(`- ${REPORT}`);
  }, 60_000);

  it("commits the reference page that comes from the report", async () => {
    const { fx, fix } = await branch(apiReport({ local: "Rect$1" }), { page: "new page\n" });
    expect(await fix(need)).toMatchObject({ status: "pushed" });
    expect(await fx.show(BRANCH, PAGE)).toBe("new page\n");
    expect(await fx.show(BRANCH, "build/index.js")).toBe("export {};\n");
  }, 60_000);

  it("fails with the error of git when a list of the files fails", async () => {
    for (const noList of ["ls-files --modified", "ls-files"]) {
      const { fix, pushes } = await branch(apiReport({ local: "Rect$1" }), { noList });
      expect(await fix(need)).toMatchObject({ status: "failed", error: expect.stringContaining("index file corrupt") as string });
      expect(pushes()).toEqual([]);
    }
  }, 60_000);

  it("keeps the version that a version script writes into the report", async () => {
    const withVersion = (version: string, local: string): string => `${apiReport({ local })}\n### build/index.d.ts#VERSION\nexport declare const VERSION = "${version}";\n`;
    const { fx, fix } = await branch(withVersion("1.2.0", "Rect$1"), {
      report: withVersion("1.2.0", "Rect"),
      scripts: { version: "node scripts/version.mjs" },
      onVersion: (cwd) => writeFileSync(join(cwd, REPORT), readFileSync(join(cwd, REPORT), "utf8").replace('"1.2.0"', '"1.2.1"')),
    });
    expect(await fix(need)).toMatchObject({ status: "pushed", reports: [REPORT] });
    expect(await fx.show(BRANCH, REPORT)).toBe(withVersion("1.2.1", "Rect$1"));
  }, 60_000);

  it("commits the report alone when no package needs a PATCH", async () => {
    const { fx, fix } = await branch(apiReport({ local: "Rect$1" }));
    expect(await fix([])).toMatchObject({ status: "pushed", done: [], reports: [REPORT] });
    expect(await fx.message(BRANCH)).toMatch(/^chore\(api\): write the API report again\n/);
    expect(JSON.parse((await fx.show(BRANCH, "package.json")) ?? "{}")).toMatchObject({ version: "1.2.0" });
  }, 60_000);

  it("commits nothing when the report has a removed export, also next to a new number", async () => {
    for (const built of [apiReport({ names: "", extra: "" }), apiReport({ local: "Rect$1", names: "", extra: "" })]) {
      const { fx, sha, fix, pushes } = await branch(built);
      expect(await fix(need)).toMatchObject({ status: "no-change", sha, done: [], left: [{ name: "API report", reason: `${REPORT} differs in more than generated names, so a person decides` }] });
      expect(pushes()).toEqual([]);
      expect(await fx.show(BRANCH, REPORT)).toBe(apiReport());
    }
  }, 60_000);

  it("commits nothing when no report changes, or when a step fails", async () => {
    const same = await branch(apiReport());
    expect(await same.fix(need)).toMatchObject({ status: "no-change", left: [{ name: "API report", reason: "api-report update changes no report, so check:api fails for another reason" }] });
    // The report gives the same error for the same head, so a person decides. An install can pass in the next run.
    const broken = await branch(null);
    expect(await broken.fix(need)).toMatchObject({ status: "no-change", left: [{ name: REPORT_LEFT, reason: expect.stringContaining("pnpm exec api-report update failed (exit 1)") as string }] });
    const offline = await branch(apiReport(), { noInstall: true });
    expect(await offline.fix(need)).toMatchObject({ status: "failed", error: expect.stringContaining("pnpm install --frozen-lockfile --ignore-scripts failed (exit 1)") as string });
    expect([...same.pushes(), ...broken.pushes(), ...offline.pushes()]).toEqual([]);
  }, 60_000);

  it("tells the cause of a refused report one time, and does not build that head again", async () => {
    for (const isPrivate of [false, true]) {
      const comments: { body: string }[] = [];
      const routes = repoRoutes("lib-repo", { pulls: [openPull(1, BRANCH, "renovate[bot]", "lib-repo")], release: API_RED });
      const f: FetchFn = async (url, init) => {
        const path = new URL(url).pathname;
        if (path === `/repos/${OWNER}/lib-repo/issues/1/comments`) {
          if (init?.method === "POST") comments.push(JSON.parse(String(init.body)) as { body: string });
          return new Response(JSON.stringify(comments), { status: 200 });
        }
        return new Response(JSON.stringify(routes[path] ?? { message: "Not Found" }), { status: routes[path] === undefined ? 404 : 200 });
      };
      const jobs: FixJob[] = [];
      const fixer: VersionFixer = {
        versionFix: async (job) => {
          jobs.push(job);
          return { status: "no-change", sha: SHA, done: [], left: [{ name: REPORT_LEFT, reason: "the cause" }], error: null };
        },
      };
      const run = () => versionFixRun({ gh: gitHub({ token: "t", fetch: f }), owner: OWNER, repos: [{ name: "lib-repo", private: isPrivate }], fixer, trainLogin: null });
      const first = versionFixSummary(await run(), false);
      expect(first).toContain("no-change, the API report needs a person");
      expect(first.includes("the cause")).toBe(!isPrivate);
      expect(comments).toHaveLength(1);
      expect(comments[0]?.body).toContain("the cause");
      expect(comments[0]?.body).toContain(`${REPORT_MARK} ${SHA} -->`);
      expect(versionFixSummary(await run(), false)).toContain("a comment tells the cause");
      expect(jobs).toHaveLength(1);
      expect(comments).toHaveLength(1);
    }
  });

  it("gives the writer the report only for the branch of the lock file, and logs it", async () => {
    const jobOf = async (ref: string, dry = false) => {
      const { gh } = api(repoRoutes("lib-repo", { pulls: [openPull(1, ref, "renovate[bot]", "lib-repo")], release: API_RED }));
      const fixer = new FakeFixer();
      const lines: string[] = [];
      await versionFixRun({ gh, owner: OWNER, repos: [{ name: "lib-repo", private: false }], fixer: dry ? null : fixer, trainLogin: null, log: (l) => lines.push(l) });
      return { jobs: fixer.jobs, log: lines.join("\n") };
    };
    expect((await jobOf(BRANCH)).jobs).toEqual([{ repo: "lib-repo", branch: BRANCH, sha: SHA, needs: [], report: true }]);
    expect((await jobOf(BRANCH)).log).toContain("1 API report is pushed");
    expect((await jobOf(BRANCH, true)).log).toContain("a dry run, the run writes the API report again if only generated names differ");
    expect((await jobOf("renovate/npm-minor")).jobs).toEqual([]);
  });
});

describe("the update of the train keeps a version fix of its branch", () => {
  const update = (): RepoUpdate => ({
    repo: "lib-repo",
    private: false,
    actionId: "update:lib-repo",
    kind: "adopt-in-range",
    wave: 0,
    why: "Why.",
    lockKind: "none",
    items: [{ path: "", dependent: "@ex/lib", dep: "@ex/core", type: "dependencies", range: "^1.0.0", newRange: "^2.0.0", from: null, to: "2.0.0", why: "w" }],
    fingerprint: "f".repeat(64),
  });
  /** The branch of the train: the update commit of an earlier run, then the commit of the version fix. */
  const branch = async (mainVersion: string) => {
    const fx = await fixture({ "package.json": manifest("@ex/lib", mainVersion, { dependencies: { "@ex/core": "^1.0.0" } }), "CHANGELOG.md": "# Changelog\n" });
    const up = gitUpdater({ owner: OWNER, token: "t", author: BOT, run: fx.run, fetch: registry(["1.2.0"], "1.2.0") });
    const first = await up.update(update(), { defaultBranch: "main", rebuild: false });
    expect(first.status).toBe("pushed");
    const fixed = await up.versionFix({ repo: "lib-repo", branch: TRAIN_BRANCH, sha: first.sha ?? "", needs: [{ name: "@ex/lib", version: "1.2.0" }] });
    expect(fixed.status).toBe("pushed");
    return { fx, up, fixed };
  };

  it("builds the same content again, so the run does not push the fix away", async () => {
    const { fx, up, fixed } = await branch("1.2.0");
    const again = await up.update(update(), { defaultBranch: "main", rebuild: false });
    expect(again).toMatchObject({ status: "same", sha: fixed.sha, versionFixes: [{ name: "@ex/lib", via: "version", from: "1.2.0", to: "1.2.1" }] });
    expect(fx.cmds.filter((c) => c.startsWith("git push"))).toHaveLength(2);
    // A new build of the branch (a rebuild) keeps the fix and its trailer, so the next run reads it again
    const rebuilt = await up.update(update(), { defaultBranch: "main", rebuild: true });
    expect(rebuilt.status).toBe("pushed");
    expect(JSON.parse((await fx.show(TRAIN_BRANCH, "package.json")) ?? "{}")).toMatchObject({ version: "1.2.1", dependencies: { "@ex/core": "^2.0.0" } });
    expect(await fx.message(TRAIN_BRANCH)).toContain(`${FIX_TRAILER}: @ex/lib 1.2.0 -> 1.2.1`);
    expect(prBody(update(), rebuilt)).toContain("## Version fix");
  }, 90_000);

  it("drops the fix when the default branch has a new version", async () => {
    const { fx, up } = await branch("1.2.0");
    fx.write({ "package.json": manifest("@ex/lib", "1.3.0", { dependencies: { "@ex/core": "^1.0.0" } }) });
    await fx.commit("chore(release): 1.3.0", "main");
    const again = await up.update(update(), { defaultBranch: "main", rebuild: true });
    expect(again.status).toBe("pushed");
    expect(again).not.toHaveProperty("versionFixes");
    expect(JSON.parse((await fx.show(TRAIN_BRANCH, "package.json")) ?? "{}")).toMatchObject({ version: "1.3.0" });
  }, 90_000);
});

describe("versionFixRun at a rate limit", () => {
  const refused = (headers: Record<string, string>, message: string): Response => new Response(JSON.stringify({ message }), { status: 403, headers });

  it("stops at the first refusal for a spent rate limit, and logs one line in place of one line for each repository", async () => {
    // Train 43898917642 logged one refusal for each of 32 repositories after the limit was spent.
    const calls: string[] = [];
    const f: FetchFn = async (url) => {
      calls.push(new URL(url).pathname);
      return refused({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" }, "API rate limit exceeded for installation ID 1.");
    };
    const lines: string[] = [];
    const repos = ["a-repo", "b-repo", "c-repo"].map((name) => ({ name, private: false }));
    const rows = await versionFixRun({ gh: gitHub({ token: "t", fetch: f }), owner: OWNER, repos, fixer: new FakeFixer(), trainLogin: TRAIN, log: (l) => lines.push(l), concurrency: 1 });
    expect(rows).toEqual([]);
    expect(calls).toEqual([`/repos/${OWNER}/a-repo/pulls`]);
    expect(lines).toEqual(["version fix: GitHub refused a read (HTTP 403) for a spent rate limit, so the run stops. 3 repositories are not read to the end. The next run reads them."]);
  });

  it("decides nothing on the facts of a pull request when a rate limit refused one of its reads", async () => {
    const routes = repoRoutes("lib-repo", { pulls: [openPull(1, "renovate/npm-patch", "renovate[bot]", "lib-repo")], release: [GENERIC, exUnshipped("@ex/lib", "1.2.0")] });
    const f: FetchFn = async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/check-runs")) return refused({}, "You have exceeded a secondary rate limit.");
      const data = routes[path];
      return data === undefined ? new Response("{}", { status: 404 }) : new Response(JSON.stringify(data), { status: 200 });
    };
    const fixer = new FakeFixer();
    const lines: string[] = [];
    const rows = await versionFixRun({ gh: gitHub({ token: "t", fetch: f }), owner: OWNER, repos: [{ name: "lib-repo", private: false }], fixer, trainLogin: TRAIN, log: (l) => lines.push(l) });
    expect(fixer.jobs).toEqual([]);
    expect(rows).toEqual([]);
    expect(lines).toEqual(["version fix: GitHub refused a read (HTTP 403) for a secondary rate limit, so the run stops. 1 repository is not read to the end. The next run reads them."]);
  });

  it("goes on after a refusal with no sign of a rate limit, as before", async () => {
    const f: FetchFn = async (url) => {
      const path = new URL(url).pathname;
      if (path === `/repos/${OWNER}/a-repo/pulls`) return refused({}, "Resource not accessible by integration");
      return new Response("[]", { status: 200 });
    };
    const lines: string[] = [];
    const repos = ["a-repo", "b-repo"].map((name) => ({ name, private: false }));
    await versionFixRun({ gh: gitHub({ token: "t", fetch: f }), owner: OWNER, repos, fixer: null, trainLogin: TRAIN, log: (l) => lines.push(l), concurrency: 1 });
    expect(lines).toEqual(["version fix a-repo: the open pull requests are not readable (HTTP 403)."]);
  });
});
