// All repository and package names in these tests are made up.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addSummaryJob, withOneJob } from "@mark1russell7/conventions";
import { BUSY_LIMIT, NO_CI_WAIT, RUN_MS, TRAIN_LABEL, apply, applySummary, bodyFingerprint, busyRunners, publicReport, syncKeepsBuild, syncPrBody } from "./apply.ts";
import type { Updater } from "./apply.ts";
import { CANDIDATE_POLICY } from "./candidate-policy.ts";
import type { FetchFn } from "./collect.ts";
import { gitHub } from "./github.ts";
import { buildGraph } from "./graph.ts";
import { plan } from "./plan.ts";
import {
  CLI_COPY_SCRIPT,
  LOCKFILE_CALLER,
  PERMISSIONS_WAIT,
  SYNC_BRANCH,
  SYNC_KIND,
  WORKFLOWS_WAIT,
  formatJson,
  inSurface,
  jsonWidthOf,
  movePins,
  pinSurface,
  pinsOf,
  pinsStale,
  printWidthOf,
  releaseInFlight,
  renovateDays,
  renovateInput,
  syncBody,
  syncFacts,
  syncFingerprint,
  syncRepo,
  workflowsRefused,
} from "./sync.ts";
import { POLICIES_WAIT } from "./spaces.ts";
import type { RepoFiles, RunFacts, SyncFacts, SyncJob, SyncPush, SyncUpdater } from "./sync.ts";
import type { Manifest, NpmInfo, RepoSnapshot, Resolved } from "./types.ts";
import { needStarts } from "./state.ts";
import { CREDENTIAL_NAME, gitUpdater, needsGitAuth } from "./workspace.ts";
import type { RunFn } from "./workspace.ts";

const OWNER = "example-owner";
const OLD = "1".repeat(40);
const MID = "2".repeat(40);
const NEW = "3".repeat(40);
const T = `${OWNER}/template`;

function mem(files: Record<string, string>): RepoFiles {
  return { paths: Object.keys(files).sort(), read: async (p) => files[p] ?? null };
}

function facts(extra: Partial<SyncFacts> = {}): SyncFacts {
  return {
    owner: OWNER,
    repo: "demo-repo",
    templateSha: NEW,
    templatePaths: new Set([".github/workflows/reusable-ci.yml", ".github/workflows/reusable-release-build.yml", ".github/actions/npm-publish"]),
    cliVersion: "0.4.1",
    releaseInFlight: false,
    // MID and NEW contain the merge of the release scripts change. OLD does not.
    contains: async (sha) => sha === MID || sha === NEW,
    ...extra,
  };
}

const ci = (sha: string) => `jobs:\n  ci:\n    uses: ${T}/.github/workflows/reusable-ci.yml@${sha} # v1\n`;
const release = (sha: string) =>
  [
    "jobs:",
    "  build:",
    `    uses: "${T}/.github/workflows/reusable-release-build.yml@${sha}" # main`,
    "  publish:",
    "    steps:",
    `      - uses: ${T}/.github/actions/npm-publish@${sha}`,
    "",
  ].join("\n");
const scripts = { "scripts/release/pack.mjs": "x", "scripts/release/tags.mjs": "y" };
/** A release workflow whose job `version` grants only `contents: write` and `pull-requests: write` to the called workflow. */
const releaseVersion = (sha: string) =>
  [
    "permissions: {}",
    "jobs:",
    "  version:",
    `    uses: ${T}/.github/workflows/reusable-release-version.yml@${sha} # main`,
    "    permissions:",
    "      contents: write",
    "      pull-requests: write",
    "",
  ].join("\n");
/** The called workflow as at template commit 8ad943e (it asks for `actions: write`), or as at c348dc5 (it does not). */
const calledVersion = (asksActions: boolean) =>
  ["on:", "  workflow_call:", "jobs:", "  version:", "    runs-on: ubuntu-latest", "    permissions:", "      contents: write", "      pull-requests: write", ...(asksActions ? ["      actions: write"] : []), "    steps:", "      - run: echo", ""].join("\n");
const rootPkg = (s: Record<string, string>, dev: Record<string, string> = { "a-tool": "^1.0.0", "z-tool": "^1.0.0" }) =>
  `${JSON.stringify({ name: "demo", private: true, scripts: s, devDependencies: dev }, null, 2)}\n`;
const outcome = (r: Awaited<ReturnType<typeof syncRepo>>, rule: string) => r.outcomes.find((o) => o.rule === rule);

describe("pins", () => {
  it("moves each pin of the template to main, with the comment main, and keeps the quotes and the line ends", () => {
    const text = release(OLD).replace(/\n/g, "\r\n");
    const r = movePins(text, OWNER, NEW, null);
    expect(r.moved).toBe(2);
    expect(r.text).toContain(`uses: "${T}/.github/workflows/reusable-release-build.yml@${NEW}" # main\r\n`);
    expect(r.text).toContain(`- uses: ${T}/.github/actions/npm-publish@${NEW} # main\r\n`);
    expect(movePins(r.text, OWNER, NEW, null).moved).toBe(0);
  });

  it("does not move a pin to a path that the template does not have, and reports it", async () => {
    const files = mem({ ".github/workflows/x.yml": `    uses: ${T}/.github/workflows/gone.yml@${OLD}\n` });
    const r = await syncRepo(files, facts());
    expect(outcome(r, "pins")).toMatchObject({ state: "report", changes: [] });
    expect(outcome(r, "pins")?.needs[0]).toContain("`.github/workflows/gone.yml`");
  });

  describe("the surface of a pin", () => {
    const shared = [
      "jobs:",
      "  ci:",
      "    steps:",
      "      - uses: actions/checkout@v6",
      "        with:",
      "          repository: ${{ job.workflow_repository }}",
      "          ref: ${{ job.workflow_sha }}",
      "          sparse-checkout: .github/actions",
      "      - uses: actions/checkout@v6",
      "        with:",
      "          repository: ${{ job.workflow_repository }}",
      "          sparse-checkout: |",
      "            scripts/release",
      "            scripts/ai-review/",
      "          path: x",
      "",
    ].join("\n");

    it("is the file of a shared workflow and the sparse-checkout paths of its checkouts of the template", () => {
      expect(pinSurface(".github/workflows/reusable-ci.yml", shared)).toEqual([
        ".github/workflows/reusable-ci.yml",
        ".github/actions",
        "scripts/release",
        "scripts/ai-review",
      ]);
      expect(pinSurface(".github/actions/npm-publish", null)).toEqual([".github/actions/npm-publish"]);
    });

    it("is the whole template when a checkout of the template has no sparse-checkout, or the text is not known", () => {
      expect(pinSurface(".github/workflows/reusable-ci.yml", shared.replace("          sparse-checkout: .github/actions\n", ""))).toBeNull();
      expect(pinSurface(".github/workflows/reusable-ci.yml", null)).toBeNull();
    });

    it("has a file of a folder, but not a file whose name only starts with the folder name", () => {
      expect(inSurface(".github/actions/site-pages/action.yml", [".github/actions"])).toBe(true);
      expect(inSurface(".github/actions-test.yml", [".github/actions"])).toBe(false);
    });

    const surfaceFacts = (changed: string[] | null) =>
      facts({
        changedSince: async (sha) => (sha === OLD ? changed : []),
        readTemplate: async (p) => (p === ".github/workflows/reusable-ci.yml" ? shared : null),
      });

    it("moves no pin when only files outside the surface changed, such as the docs of the template", async () => {
      const files = mem({ ".github/workflows/ci.yml": ci(OLD) });
      const r = await syncRepo(files, surfaceFacts(["docs/ROADMAP.md", "README.md", ".github/workflows/actions-test.yml"]));
      expect(r.writes).toEqual({});
      expect(outcome(r, "pins")).toBeUndefined();
      expect(await pinsStale(pinsOf(ci(OLD), OWNER), surfaceFacts(["docs/ROADMAP.md"]))).toBe(false);
    });

    it("moves all pins of the repository when a file of one surface changed", async () => {
      const files = mem({ ".github/workflows/ci.yml": ci(OLD), ".github/workflows/release.yml": release(NEW).replace(`npm-publish@${NEW}`, `npm-publish@${OLD}`) });
      const r = await syncRepo(files, surfaceFacts(["scripts/release/pack.ts"]));
      expect(Object.keys(r.writes).sort()).toEqual([".github/workflows/ci.yml", ".github/workflows/release.yml"]);
    });

    it("moves the pins when the change is not known, as before", async () => {
      const r = await syncRepo(mem({ ".github/workflows/ci.yml": ci(OLD) }), surfaceFacts(null));
      expect(Object.keys(r.writes)).toEqual([".github/workflows/ci.yml"]);
      expect(await pinsStale(pinsOf(ci(OLD), OWNER), facts())).toBe(true);
    });
  });

  describe("the permission gate", () => {
    const gateFacts = (asksActions: boolean) =>
      facts({
        templatePaths: new Set([".github/workflows/reusable-ci.yml", ".github/workflows/reusable-release-version.yml"]),
        readTemplate: async (p) => (p === ".github/workflows/reusable-release-version.yml" ? calledVersion(asksActions) : p === ".github/workflows/reusable-ci.yml" ? "jobs:\n  ci:\n    runs-on: x\n" : null),
      });

    it("holds all pins of the repository when a called workflow at the new commit asks for more than its caller grants (8ad943e)", async () => {
      const files = mem({ ".github/workflows/ci.yml": ci(OLD), ".github/workflows/release.yml": releaseVersion(OLD) });
      const r = await syncRepo(files, gateFacts(true));
      expect(r.writes).toEqual({});
      expect(r.fingerprint).toBe("");
      const o = outcome(r, "pins");
      expect(o).toMatchObject({ state: "held", waits: [PERMISSIONS_WAIT] });
      expect(o?.changes).toHaveLength(2);
      expect(o?.needs).toHaveLength(1);
      expect(o?.needs[0]).toContain("`.github/workflows/release.yml` job `version` calls `.github/workflows/reusable-release-version.yml` at `3333333`");
      expect(o?.needs[0]).toContain("`actions: write` (the caller grants `none`)");
      expect(syncBody(r)).toContain(PERMISSIONS_WAIT);
    });

    it("moves the pins when each called job asks only for what its caller grants (c348dc5)", async () => {
      const files = mem({ ".github/workflows/ci.yml": ci(OLD), ".github/workflows/release.yml": releaseVersion(OLD) });
      const r = await syncRepo(files, gateFacts(false));
      expect(Object.keys(r.writes).sort()).toEqual([".github/workflows/ci.yml", ".github/workflows/release.yml"]);
      expect(outcome(r, "pins")).toMatchObject({ state: "applied", needs: [], waits: [] });
    });
  });

  it("holds release.yml for a version not on npm yet, not for a pending changeset (alerts 12-01)", async () => {
    // alerts had a changeset on most days, and the old hold kept release.yml 78 template commits behind ci.yml.
    const pending = new Map([["shipping", [{ name: "@o/shipping", version: "1.2.0" }]]]);
    expect(releaseInFlight("shipping", pending)).toBe(true);
    expect(releaseInFlight("busy", pending)).toBe(false);
    const files = mem({ ".github/workflows/ci.yml": ci(OLD), ".github/workflows/release.yml": release(OLD) });
    const r = await syncRepo(files, facts({ releaseInFlight: releaseInFlight("busy", pending) }));
    expect(Object.keys(r.writes).sort()).toEqual([".github/workflows/ci.yml", ".github/workflows/release.yml"]);
    expect(outcome(r, "pins")?.waits).toEqual([]);
  });

  it("keeps the pins of release.yml while a version is in flight", async () => {
    const files = mem({ ".github/workflows/ci.yml": ci(OLD), ".github/workflows/release.yml": release(OLD) });
    const r = await syncRepo(files, facts({ releaseInFlight: true }));
    expect(Object.keys(r.writes)).toEqual([".github/workflows/ci.yml"]);
    expect(outcome(r, "pins")?.waits[0]).toContain("in flight");
  });

  it("does not change the template repository", async () => {
    const r = await syncRepo(mem({ ".github/workflows/ci.yml": ci(OLD) }), facts({ repo: "template" }));
    expect(r.outcomes).toEqual([]);
    expect(r.fingerprint).toBe("");
  });

  it("waits for the Workflows permission of the App", async () => {
    const r = await syncRepo(mem({ ".github/workflows/ci.yml": ci(OLD) }), facts(), undefined, false);
    expect(outcome(r, "pins")).toMatchObject({ state: "held", waits: [WORKFLOWS_WAIT] });
    expect(r.writes).toEqual({});
    expect(r.fingerprint).toBe("");
  });
});

describe("retired", () => {
  const caller = `on: pull_request\njobs:\n  review:\n    uses: ${T}/.github/workflows/reusable-ai-review.yml@${OLD} # main\n`;

  it("deletes each retired file of the template, before a later rule moves its pins", async () => {
    const r = await syncRepo(mem({ ".github/workflows/ai-review.yml": caller, "AI-REVIEW.md": "# The AI review\n", "README.md": "# demo\n" }), facts());
    expect(outcome(r, "retired")?.state).toBe("applied");
    expect(outcome(r, "retired")?.changes).toEqual([
      "`.github/workflows/ai-review.yml` is deleted: the template retired it on 2026-12-03.",
      "`AI-REVIEW.md` is deleted: the template retired it on 2026-12-03.",
    ]);
    expect(r.removes).toEqual([".github/workflows/ai-review.yml", "AI-REVIEW.md"]);
    expect(outcome(r, "pins")).toBeUndefined();
  });

  it("waits for the Workflows permission when a retired file is a workflow", async () => {
    const r = await syncRepo(mem({ ".github/workflows/codex-review.yml": caller, "CODEX-REVIEW.md": "# The second review\n" }), facts(), undefined, false);
    expect(outcome(r, "retired")).toMatchObject({ state: "held" });
    expect(outcome(r, "retired")?.waits).toContain(WORKFLOWS_WAIT);
    expect(r.removes).toEqual([]);
  });

  it("deletes a retired doc without the Workflows permission", async () => {
    const r = await syncRepo(mem({ "AI-REVIEW.md": "# The AI review\n" }), facts(), undefined, false);
    expect(outcome(r, "retired")?.state).toBe("applied");
    expect(r.removes).toEqual(["AI-REVIEW.md"]);
  });

  it("keeps a retired file that a workflow line names, asks for a hand, and deletes the others", async () => {
    const ci = "on: push\njobs:\n  docs:\n    runs-on: ubuntu-latest\n    steps:\n      - run: cat AI-REVIEW.md\n";
    const r = await syncRepo(mem({ ".github/workflows/ci.yml": ci, "AI-REVIEW.md": "x\n", "CODEX-REVIEW.md": "x\n" }), facts());
    expect(outcome(r, "retired")?.state).toBe("applied");
    expect(outcome(r, "retired")?.needs).toEqual(["`AI-REVIEW.md` stays, because `.github/workflows/ci.yml` refers to it."]);
    expect(r.removes).toEqual(["CODEX-REVIEW.md"]);
  });

  it("does not count a retired file that names another retired file", async () => {
    const r = await syncRepo(mem({ ".github/workflows/ai-review.yml": `${caller}      # AI-REVIEW.md\n    with:\n      doc: AI-REVIEW.md\n`, "AI-REVIEW.md": "x\n" }), facts());
    expect(outcome(r, "retired")?.needs).toEqual([]);
    expect(r.removes).toEqual([".github/workflows/ai-review.yml", "AI-REVIEW.md"]);
  });

  it("changes nothing in a repository with no retired file, nor in the template", async () => {
    expect(outcome(await syncRepo(mem({ "README.md": "# demo\n", "docs/AI-REVIEW.md": "x\n" }), facts()), "retired")).toBeUndefined();
    expect(outcome(await syncRepo(mem({ "AI-REVIEW.md": "x\n" }), facts({ repo: "template" })), "retired")).toBeUndefined();
  });
});

describe("release-scripts", () => {
  it("deletes scripts/release/ after the pins move to a template commit with the change", async () => {
    const r = await syncRepo(mem({ ".github/workflows/release.yml": release(OLD), ...scripts }), facts());
    expect(outcome(r, "release-scripts")?.state).toBe("applied");
    expect(r.removes).toEqual(["scripts/release"]);
  });

  it("waits with the pins when the App cannot change workflow files", async () => {
    const r = await syncRepo(mem({ ".github/workflows/release.yml": release(OLD), ...scripts }), facts(), undefined, false);
    expect(outcome(r, "release-scripts")).toMatchObject({ state: "held" });
    expect(outcome(r, "release-scripts")?.waits).toContain(WORKFLOWS_WAIT);
    expect(r.removes).toEqual([]);
  });

  it("deletes scripts/release/ without the Workflows permission when the pin already has the change", async () => {
    const r = await syncRepo(mem({ ".github/workflows/release.yml": release(MID), ...scripts }), facts(), undefined, false);
    expect(outcome(r, "pins")?.state).toBe("held");
    expect(outcome(r, "release-scripts")?.state).toBe("applied");
    expect(r.removes).toEqual(["scripts/release"]);
  });

  it("keeps scripts/release/ when a script still refers to it, and asks for a hand", async () => {
    const files = mem({ ".github/workflows/release.yml": release(NEW), ...scripts, "package.json": rootPkg({ "test:release": "node --test scripts/release/*.test.mjs" }) });
    const r = await syncRepo(files, facts());
    expect(outcome(r, "release-scripts")).toMatchObject({ state: "report", changes: [] });
    expect(outcome(r, "release-scripts")?.needs[0]).toContain("`test:release`");
    expect(r.removes).toEqual([]);
  });

  it("ignores a comment that names scripts/release", async () => {
    const files = mem({ ".github/workflows/release.yml": `# It runs scripts/release/pack.mjs.\n${release(NEW)}`, ...scripts });
    expect((await syncRepo(files, facts())).removes).toEqual(["scripts/release"]);
  });
});

describe("template-cli", () => {
  const copy = { "packages/cli/package.json": JSON.stringify({ name: "@demo/cli", private: true }), "packages/cli/src/index.ts": "x" };

  it("deletes packages/cli/, starts the published CLI and asks for a lockfile update", async () => {
    const files = mem({ "package.json": rootPkg({ package: CLI_COPY_SCRIPT, template: "tsx packages/cli/src/index.ts repo" }), ...copy });
    const r = await syncRepo(files, facts());
    expect(outcome(r, "template-cli")?.state).toBe("applied");
    expect(r.removes).toEqual(["packages/cli"]);
    expect(r.install).toBe(true);
    const m = JSON.parse(r.writes["package.json"] ?? "{}") as { scripts: Record<string, string>; devDependencies: Record<string, string> };
    expect(m.scripts).toEqual({ package: "template package", template: "template repo" });
    expect(Object.entries(m.devDependencies)).toEqual([
      ["@example-owner/template-cli", "^0.4.1"],
      ["a-tool", "^1.0.0"],
      ["z-tool", "^1.0.0"],
    ]);
    expect(r.writes["package.json"]?.endsWith("}\n")).toBe(true);
  });

  it("does not add the template script when the repository has none", async () => {
    const r = await syncRepo(mem({ "package.json": rootPkg({ package: CLI_COPY_SCRIPT }), ...copy }), facts());
    const m = JSON.parse(r.writes["package.json"] ?? "{}") as { scripts: Record<string, string> };
    expect(m.scripts).toEqual({ package: "template package" });
  });

  it("keeps packages/cli/ when another script uses the copy", async () => {
    const files = mem({ "package.json": rootPkg({ package: CLI_COPY_SCRIPT, build: "pnpm --filter @demo/cli build" }), ...copy });
    const r = await syncRepo(files, facts());
    expect(outcome(r, "template-cli")).toMatchObject({ state: "report", changes: [] });
    expect(outcome(r, "template-cli")?.needs[0]).toContain("`build`");
    expect(r.removes).toEqual([]);
  });

  it("keeps packages/cli/ when its package is not private, and when npm has no CLI", async () => {
    const pub = mem({ "package.json": rootPkg({ package: CLI_COPY_SCRIPT }), "packages/cli/package.json": JSON.stringify({ name: "@demo/cli" }) });
    expect(outcome(await syncRepo(pub, facts()), "template-cli")?.needs[0]).toContain("not private");
    const none = mem({ "package.json": rootPkg({ package: CLI_COPY_SCRIPT }), ...copy });
    expect(outcome(await syncRepo(none, facts({ cliVersion: null })), "template-cli")?.needs[0]).toContain("npm has no version");
  });

  it("does not change a repository that already uses the published CLI", async () => {
    const r = await syncRepo(mem({ "package.json": rootPkg({ package: "template package" }) }), facts());
    expect(r.outcomes).toEqual([]);
  });
});

describe("coverage", () => {
  const lock = { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "pnpm-workspace.yaml": "packages:\n  - packages/*\n" };
  const pkg = (test: string, dev: Record<string, string> = {}) => JSON.stringify({ name: "@demo/a", scripts: { test }, devDependencies: dev });
  const devOf = (r: Awaited<ReturnType<typeof syncRepo>>) =>
    (JSON.parse(r.writes["package.json"] ?? "{}") as { devDependencies: Record<string, string> }).devDependencies;

  it("adds the provider to the root at the range of the root Vitest, in sorted order, and asks for a lockfile update", async () => {
    const files = mem({ ...lock, "package.json": rootPkg({}, { "a-tool": "^1.0.0", vitest: "^3.2.4" }), "packages/a/package.json": pkg("vitest run") });
    const r = await syncRepo(files, facts());
    expect(outcome(r, "coverage")?.state).toBe("applied");
    expect(r.install).toBe(true);
    expect(Object.entries(devOf(r))).toEqual([
      ["@vitest/coverage-v8", "^3.2.4"],
      ["a-tool", "^1.0.0"],
      ["vitest", "^3.2.4"],
    ]);
  });

  it("takes the range of the packages when the root has no Vitest and the packages agree", async () => {
    const files = mem({
      ...lock,
      "package.json": rootPkg({}),
      "packages/a/package.json": pkg("vitest run", { vitest: "^3.2.4" }),
      "packages/b/package.json": pkg("vitest run --passWithNoTests", { vitest: "^3.2.4" }),
    });
    expect(devOf(await syncRepo(files, facts()))["@vitest/coverage-v8"]).toBe("^3.2.4");
  });

  it("reports and changes nothing when the packages name different ranges, or a catalog range", async () => {
    const two = mem({
      ...lock,
      "package.json": rootPkg({}),
      "packages/a/package.json": pkg("vitest run", { vitest: "^3.2.4" }),
      "packages/b/package.json": pkg("vitest run", { vitest: "^2.1.0" }),
    });
    const r = await syncRepo(two, facts());
    expect(outcome(r, "coverage")).toMatchObject({ state: "report", changes: [] });
    expect(outcome(r, "coverage")?.needs[0]).toContain("2 ranges");
    expect(r.writes["package.json"]).toBeUndefined();
    const catalog = mem({ ...lock, "package.json": rootPkg({}, { vitest: "catalog:" }), "packages/a/package.json": pkg("vitest run") });
    expect(outcome(await syncRepo(catalog, facts()), "coverage")?.needs[0]).toContain("`catalog:`");
  });

  it("does nothing when the provider is there, when no test uses Vitest, without a pnpm lockfile, and outside the workspace", async () => {
    const has = mem({ ...lock, "package.json": rootPkg({}, { "@vitest/coverage-v8": "^3.2.4", vitest: "^3.2.4" }), "packages/a/package.json": pkg("vitest run") });
    const inPkg = mem({ ...lock, "package.json": rootPkg({}), "packages/a/package.json": pkg("vitest run", { "@vitest/coverage-v8": "^3.2.4", vitest: "^3.2.4" }) });
    const other = mem({ ...lock, "package.json": rootPkg({}, { vitest: "^3.2.4" }), "packages/a/package.json": pkg("node --test") });
    const npm = mem({ "package.json": rootPkg({}, { vitest: "^3.2.4" }), "packages/a/package.json": pkg("vitest run") });
    const data = mem({ ...lock, "package.json": rootPkg({}, { vitest: "^3.2.4" }), "examples/x/package.json": pkg("vitest run") });
    for (const files of [has, inPkg, other, npm, data]) expect(outcome(await syncRepo(files, facts()), "coverage")).toBeUndefined();
  });

  it("counts the root when its own test script starts Vitest", async () => {
    const files = mem({ ...lock, "package.json": rootPkg({ test: "vitest run" }, { vitest: "^3.2.4" }) });
    const r = await syncRepo(files, facts());
    expect(outcome(r, "coverage")?.changes[0]).toContain("1 package with Vitest tests");
  });
});

describe("callers", () => {
  it("reports a release.yml and a ci.yml that do not call the shared workflows, and changes nothing", async () => {
    const files = mem({ ".github/workflows/release.yml": "jobs:\n  x:\n    runs-on: ubuntu-latest\n", ".github/workflows/ci.yml": `# ${T}/.github/workflows/reusable-ci.yml@x\njobs: {}\n` });
    const r = await syncRepo(files, facts());
    expect(outcome(r, "callers")).toMatchObject({ state: "report", changes: [] });
    expect(outcome(r, "callers")?.needs).toHaveLength(2);
    expect(r.fingerprint).toBe("");
  });

  it("reports a lockfile.yml that does not use the shared lockfile workflow", async () => {
    const files = mem({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", [LOCKFILE_CALLER]: "jobs:\n  x:\n    runs-on: ubuntu-latest\n" });
    const r = await syncRepo(files, facts({ private: false, readTemplate: async () => null }));
    expect(outcome(r, "lockfile-caller")).toBeUndefined();
    expect(outcome(r, "callers")?.needs).toEqual([`\`${LOCKFILE_CALLER}\` does not call \`reusable-lockfile.yml\` of the template.`]);
  });
});

describe("lockfile-caller", () => {
  /** The lockfile.yml of the template: it uses the shared workflow by its local path. */
  const caller = ["name: Lockfile", "on:", "  workflow_dispatch:", "permissions: {}", "jobs:", "  lockfile:", "    uses: ./.github/workflows/reusable-lockfile.yml", "    permissions:", "      contents: read", ""].join("\n");
  const pinned = caller.replace("./.github/workflows/reusable-lockfile.yml", `${T}/.github/workflows/reusable-lockfile.yml@${NEW} # main`);
  const lock = { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "package.json": rootPkg({}) };
  const pub = (extra: Partial<SyncFacts> = {}): SyncFacts => facts({ private: false, readTemplate: async (p) => (p === LOCKFILE_CALLER ? caller : null), ...extra });

  it("adds the lockfile.yml of the template, pinned to main, to a public pnpm repository with none", async () => {
    const r = await syncRepo(mem(lock), pub());
    expect(outcome(r, "lockfile-caller")).toMatchObject({ state: "applied", needs: [], waits: [] });
    expect(outcome(r, "lockfile-caller")?.changes).toEqual([`\`${LOCKFILE_CALLER}\` is added. It uses \`reusable-lockfile.yml\` of the template at \`${NEW.slice(0, 7)}\` (\`main\`).`]);
    expect(r.writes[LOCKFILE_CALLER]).toBe(pinned);
    expect(r.install).toBe(false);
    expect(r.fingerprint).not.toBe("");
    // The rule `callers` reads the new file, and it uses the shared workflow
    expect(outcome(r, "callers")).toBeUndefined();
  });

  it("gives the same text for the same template commit, and a new text for a new commit", async () => {
    const a = await syncRepo(mem(lock), pub());
    const b = await syncRepo(mem(lock), pub());
    const c = await syncRepo(mem(lock), pub({ templateSha: MID }));
    expect(b.writes[LOCKFILE_CALLER]).toBe(a.writes[LOCKFILE_CALLER]);
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(c.writes[LOCKFILE_CALLER]).toContain(`reusable-lockfile.yml@${MID} # main`);
    expect(c.fingerprint).not.toBe(a.fingerprint);
  });

  it("leaves a repository with a lockfile workflow, with no pnpm lockfile, that is private or of unknown visibility, and the template", async () => {
    const own = `jobs:\n  lockfile:\n    uses: ${T}/.github/workflows/reusable-lockfile.yml@${NEW} # main\n`;
    const cases: [Record<string, string>, SyncFacts][] = [
      [{ ...lock, [LOCKFILE_CALLER]: own }, pub()],
      [{ ...lock, ".github/workflows/lockfile.yaml": own }, pub()],
      [{ "package.json": rootPkg({}) }, pub()],
      [lock, pub({ private: true })],
      [lock, pub({ private: undefined })],
      [lock, pub({ repo: "template" })],
      [lock, pub({ readTemplate: async () => null })],
    ];
    for (const [files, f] of cases) {
      const r = await syncRepo(mem(files), f);
      expect(outcome(r, "lockfile-caller")).toBeUndefined();
      expect(r.writes[LOCKFILE_CALLER]).toBeUndefined();
    }
  });

  it("waits when the App cannot change workflow files", async () => {
    const r = await syncRepo(mem(lock), pub(), undefined, false);
    expect(outcome(r, "lockfile-caller")).toMatchObject({ state: "held", waits: [WORKFLOWS_WAIT] });
    expect(r.writes[LOCKFILE_CALLER]).toBeUndefined();
  });
});

describe("summary-job", () => {
  const gate = ["name: CI", "on:", "  pull_request:", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - run: echo test", ""].join("\n");
  const scans = [
    "name: Security",
    "on:",
    "  pull_request:",
    "jobs:",
    "  security:",
    `    uses: ${T}/.github/workflows/reusable-security.yml@${OLD}`,
    "  summary:",
    "    name: Security OK",
    "    if: ${{ !cancelled() }}",
    "    needs: [security]",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: echo ok",
    "",
  ].join("\n");
  const pub = (extra: Partial<SyncFacts> = {}): SyncFacts => facts({ private: false, ...extra });

  it("adds the summary job of the conventions rule to a gate workflow of a public repository with no conventions check", async () => {
    const r = await syncRepo(mem({ ".github/workflows/ci.yml": gate }), pub());
    const expected = addSummaryJob(gate, ".github/workflows/ci.yml");
    if (!("text" in expected)) throw new Error(expected.reason);
    expect(outcome(r, "summary-job")).toMatchObject({ state: "applied", needs: [] });
    expect(r.writes[".github/workflows/ci.yml"]).toBe(expected.text);
    expect(r.writes[".github/workflows/ci.yml"]).toContain("CI OK");
  });

  it("puts one job Security OK in place of a caller of reusable-security.yml and its summary job", async () => {
    const r = await syncRepo(mem({ ".github/workflows/security.yml": scans }), pub());
    const expected = withOneJob(scans);
    if (!("text" in expected)) throw new Error(expected.reason);
    expect(r.writes[".github/workflows/security.yml"]).toBe(expected.text);
    expect(r.writes[".github/workflows/security.yml"]).not.toContain("reusable-security.yml");
    expect(r.writes[".github/workflows/security.yml"]).toContain("Security OK");
  });

  it("leaves a repository with the conventions check, a private repository and a repository of unknown visibility", async () => {
    const withCheck = { ".github/workflows/ci.yml": gate, "package.json": JSON.stringify({ devDependencies: { "@mark1russell7/conventions": "^0.50.4" } }) };
    for (const [files, f] of [
      [withCheck, pub()],
      [{ ".github/workflows/ci.yml": gate }, facts({ private: true })],
      [{ ".github/workflows/ci.yml": gate }, facts()],
    ] as const) {
      const r = await syncRepo(mem(files), f);
      expect(outcome(r, "summary-job")).toBeUndefined();
      expect(r.writes).toEqual({});
    }
  });

  it("leaves a gate with a summary job, a gate that does not start on a pull request and a workflow that is not a gate", async () => {
    const done = addSummaryJob(gate, ".github/workflows/ci.yml");
    if (!("text" in done)) throw new Error(done.reason);
    const files = {
      ".github/workflows/ci.yml": done.text,
      ".github/workflows/security.yml": gate.replace("  pull_request:", "  push:"),
      ".github/workflows/pages.yml": gate,
    };
    const r = await syncRepo(mem(files), pub());
    expect(outcome(r, "summary-job")).toBeUndefined();
    expect(r.writes).toEqual({});
  });

  it("waits for the Workflows permission of the App", async () => {
    const r = await syncRepo(mem({ ".github/workflows/ci.yml": gate }), pub(), undefined, false);
    expect(outcome(r, "summary-job")).toMatchObject({ state: "held", waits: [WORKFLOWS_WAIT] });
    expect(r.writes).toEqual({});
  });
});

describe("renovate-day", () => {
  const PRESET = `github>${OWNER}/template//renovate/default`;
  const renovate = (extra: Record<string, unknown> = {}) => `${JSON.stringify({ $schema: "s", extends: [PRESET], ...extra }, null, 2)}\n`;

  it("writes the day of the run into renovate.json, after extends", async () => {
    const files = mem({ "renovate.json": renovate({ labels: ["deps"] }) });
    const r = await syncRepo(files, facts({ renovateDay: () => "thursday" }));
    expect(outcome(r, "renovate-day")?.state).toBe("applied");
    const text = r.writes["renovate.json"] ?? "";
    expect(Object.keys(JSON.parse(text) as object)).toEqual(["$schema", "extends", "schedule", "labels"]);
    expect(JSON.parse(text)).toMatchObject({ schedule: ["before 6am on thursday"] });
    expect(text.endsWith("}\n")).toBe(true);
  });

  it("writes the day into .github/renovate.json, and only into the file that Renovate reads when both are there", async () => {
    const day = facts({ renovateDay: () => "thursday" });
    const moved = await syncRepo(mem({ ".github/renovate.json": renovate() }), day);
    expect(outcome(moved, "renovate-day")).toMatchObject({ state: "applied", changes: [expect.stringContaining("`.github/renovate.json` gets the schedule")] });
    expect(Object.keys(moved.writes)).toEqual([".github/renovate.json"]);
    expect(JSON.parse(moved.writes[".github/renovate.json"] ?? "")).toMatchObject({ schedule: ["before 6am on thursday"] });
    const both = await syncRepo(mem({ "renovate.json": renovate(), ".github/renovate.json": renovate() }), day);
    expect(Object.keys(both.writes)).toEqual(["renovate.json"]);
    expect(await renovateInput("demo-repo", mem({ ".github/renovate.json": renovate() }), day)).toMatchObject({ repo: "demo-repo", current: null });
  });

  it("changes nothing when Renovate reads renovate.json5 before .github/renovate.json", async () => {
    const day = facts({ renovateDay: () => "thursday" });
    const files = mem({ "renovate.json5": "{ extends: [] }\n", ".github/renovate.json": renovate() });
    expect((await syncRepo(files, day)).writes).toEqual({});
    expect(await renovateInput("demo-repo", files, day)).toBeNull();
  });

  it("changes nothing when the day is already there, with no day, or for a schedule of another form", async () => {
    const day = facts({ renovateDay: () => "monday" });
    expect(outcome(await syncRepo(mem({ "renovate.json": renovate({ schedule: ["before 6am on monday"] }) }), day), "renovate-day")).toBeUndefined();
    expect(outcome(await syncRepo(mem({ "renovate.json": renovate() }), facts()), "renovate-day")).toBeUndefined();
    expect(outcome(await syncRepo(mem({ "renovate.json": renovate({ schedule: ["every weekend"] }) }), day), "renovate-day")).toBeUndefined();
    expect(outcome(await syncRepo(mem({ "renovate.json": `{"extends": ["config:recommended"]}\n` }), day), "renovate-day")).toBeUndefined();
    expect(outcome(await syncRepo(mem({ "renovate.json": renovate() }), facts({ repo: "template", renovateDay: () => "friday" })), "renovate-day")).toBeUndefined();
  });

  it("gives a new fingerprint for a new content of a written file with the same change texts, and the same one for the same content", async () => {
    const day = facts({ renovateDay: () => "thursday" });
    const a = await syncRepo(mem({ "renovate.json": renovate() }), day);
    const b = await syncRepo(mem({ "renovate.json": renovate({ labels: ["deps"] }) }), day);
    expect(outcome(a, "renovate-day")?.changes).toEqual(outcome(b, "renovate-day")?.changes);
    expect(a.writes["renovate.json"]).not.toBe(b.writes["renovate.json"]);
    expect(a.fingerprint).not.toBe(b.fingerprint);
    expect((await syncRepo(mem({ "renovate.json": renovate() }), day)).fingerprint).toBe(a.fingerprint);
  });

  it("weighs a repository by the jobs of one pull request, with the shared workflows of the template", async () => {
    const shared = "on: workflow_call\njobs:\n  checks:\n    strategy:\n      matrix:\n        os: [a, b]\n  changesets: {}\n";
    const f = facts({ readTemplate: async (p) => (p === ".github/workflows/reusable-ci.yml" ? shared : null) });
    const files = mem({ "renovate.json": renovate(), ".github/workflows/ci.yml": `on: pull_request\n${ci(NEW)}` });
    expect(await renovateInput("demo-repo", files, f)).toEqual({ repo: "demo-repo", weight: 3, current: null });
    expect(await renovateInput("template", files, f)).toEqual({ repo: "template", weight: 3, current: "monday", fixed: true });
    expect(await renovateInput("demo-repo", mem({ ".github/workflows/ci.yml": ci(NEW) }), f)).toBeNull();
  });

  it("spreads the repositories of a run over the days", async () => {
    const repos = Array.from({ length: 14 }, (_, i) => ({
      repo: `repo-${i}`,
      files: mem({ "renovate.json": renovate(), ".github/workflows/ci.yml": "on: pull_request\njobs:\n  a: {}\n" }),
    }));
    const dayOf = await renovateDays([...repos, { repo: "empty-repo", files: null }], facts());
    const days = repos.map((r) => dayOf(r.repo));
    expect(new Set(days).size).toBe(7);
    expect(dayOf("empty-repo")).toBeNull();
  });

  it("writes renovate.json in the layout of Prettier with the print width of the repository", async () => {
    // The text of Prettier 3 with printWidth 100 for this config: short arrays on one line, the objects open.
    const prettier = [
      "{",
      '  "$schema": "https://docs.renovatebot.com/renovate-schema.json",',
      `  "extends": ["${PRESET}"],`,
      '  "packageRules": [',
      "    {",
      '      "matchPackageNames": ["@types/node"],',
      '      "matchUpdateTypes": ["major"],',
      '      "enabled": false',
      "    }",
      "  ]",
      "}",
      "",
    ].join("\n");
    const files = mem({ "renovate.json": prettier, ".prettierrc.json": '{ "printWidth": 100 }\n' });
    const text = (await syncRepo(files, facts({ renovateDay: () => "thursday" }))).writes["renovate.json"] ?? "";
    expect(text).toBe(prettier.replace(`],\n  "packageRules"`, `],\n  "schedule": ["before 6am on thursday"],\n  "packageRules"`));
  });
});

describe("formatJson", () => {
  const value = { name: "x", files: ["dist", "README.md"], rules: [{ id: "a", on: ["b"] }], grid: [[1, 2], [3, 4]], none: [], empty: {} };

  it("gives the text of JSON.stringify for a file that Prettier formats with json-stringify", () => {
    expect(formatJson('{\n    "a": 1\n}\n', value)).toBe(`${JSON.stringify(value, null, "    ")}\n`);
    expect(formatJson('{\r\n  "a": 1\r\n}', value)).toBe(JSON.stringify(value, null, 2).replace(/\n/g, "\r\n"));
  });

  it("puts a short array on one line, and opens objects, lists of lists and long arrays", () => {
    expect(formatJson("{}\n", value, 80)).toBe(
      [
        "{",
        '  "name": "x",',
        '  "files": ["dist", "README.md"],',
        '  "rules": [',
        "    {",
        '      "id": "a",',
        '      "on": ["b"]',
        "    }",
        "  ],",
        '  "grid": [',
        "    [1, 2],",
        "    [3, 4]",
        "  ],",
        '  "none": [],',
        '  "empty": {}',
        "}",
        "",
      ].join("\n"),
    );
  });

  it("counts the indent, the key and the comma in the line width", () => {
    const v = { k: ["aaaa", "bbbb"], z: 1 };
    // '  "k": ["aaaa", "bbbb"],' has 24 characters, and 23 with no comma.
    expect(formatJson("", v, 24)).toBe('{\n  "k": ["aaaa", "bbbb"],\n  "z": 1\n}');
    expect(formatJson("", v, 23)).toBe('{\n  "k": [\n    "aaaa",\n    "bbbb"\n  ],\n  "z": 1\n}');
    expect(formatJson("", { k: ["aaaa", "bbbb"] }, 23)).toBe('{\n  "k": ["aaaa", "bbbb"]\n}');
  });

  it("keeps a tab indent", () => {
    expect(formatJson('{\n\t"a": 1\n}\n', { a: [1], b: { c: 2 } }, 80)).toBe('{\n\t"a": [1],\n\t"b": {\n\t\t"c": 2\n\t}\n}\n');
  });
});

describe("printWidthOf and jsonWidthOf", () => {
  it("reads printWidth from the key prettier of package.json, else from the first config file", async () => {
    expect(await printWidthOf(mem({ "package.json": '{ "prettier": { "printWidth": 120 } }', ".prettierrc.json": '{ "printWidth": 90 }' }))).toBe(120);
    expect(await printWidthOf(mem({ "package.json": '{ "prettier": "@example/prettier-config" }', ".prettierrc.json": '{ "printWidth": 90 }' }))).toBe(80);
    expect(await printWidthOf(mem({ "package.json": "{}", ".prettierrc.json": '{ "printWidth": 90 }' }))).toBe(90);
    expect(await printWidthOf(mem({ ".prettierrc": "printWidth: 110\nsemi: false\n" }))).toBe(110);
    expect(await printWidthOf(mem({ "prettier.config.mjs": "export default { printWidth: 140 };\n" }))).toBe(140);
    expect(await printWidthOf(mem({ ".prettierrc.json": '{ "semi": false }' }))).toBe(80);
    expect(await printWidthOf(mem({}))).toBe(80);
  });

  it("gives null for package.json, package-lock.json and composer.json in each folder", async () => {
    const files = mem({ ".prettierrc.json": '{ "printWidth": 100 }' });
    expect(await jsonWidthOf(files, "package.json")).toBeNull();
    expect(await jsonWidthOf(files, "packages/core/package.json")).toBeNull();
    expect(await jsonWidthOf(files, "package-lock.json")).toBeNull();
    expect(await jsonWidthOf(files, "renovate.json")).toBe(100);
  });
});

describe("fingerprint", () => {
  it("is the same for the same changes and changes with the template commit", async () => {
    const files = mem({ ".github/workflows/ci.yml": ci(OLD) });
    const a = await syncRepo(files, facts());
    expect(a.fingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect((await syncRepo(files, facts())).fingerprint).toBe(a.fingerprint);
    expect((await syncRepo(files, facts({ templateSha: MID }))).fingerprint).not.toBe(a.fingerprint);
    expect(bodyFingerprint(syncPrBody(a, null))).toBe(a.fingerprint);
  });

  it("covers the content of each write and each remove, in no order of the keys", () => {
    const applied = [{ rule: "pins", state: "applied" as const, changes: ["x"], needs: [], waits: [] }];
    const base = syncFingerprint(applied, false, { "a.json": "1", "b.yml": "2" }, ["old"]);
    expect(syncFingerprint(applied, false, { "b.yml": "2", "a.json": "1" }, ["old"])).toBe(base);
    expect(syncFingerprint(applied, false, { "a.json": "1 ", "b.yml": "2" }, ["old"])).not.toBe(base);
    expect(syncFingerprint(applied, false, { "a.json": "1", "b.yml": "2" }, ["other"])).not.toBe(base);
    expect(syncFingerprint(applied, false, { "a.json": "1" }, ["old"])).not.toBe(base);
    expect(syncFingerprint(applied, true, { "a.json": "1", "b.yml": "2" }, ["old"])).not.toBe(base);
    expect(syncFingerprint([], false, { "a.json": "1" })).toBe("");
  });
});

describe("workflowsRefused", () => {
  it("matches the refusal of GitHub", () => {
    expect(workflowsRefused("refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission")).toBe(true);
    expect(workflowsRefused("remote: Permission denied")).toBe(false);
  });
});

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
  return { gh: gitHub({ token: "t", fetch: f }), calls, f };
}

const b64 = (s: string) => Buffer.from(s).toString("base64");
const base = `/repos/${OWNER}`;

/** A GitHub with one public repository: its CI pins an old template commit and it has a copy of the template CLI. */
function repoRoutes(repo: string, extra: Record<string, Handler> = {}): Record<string, Handler> {
  const files: Record<string, string> = {
    ".github/workflows/ci.yml": ci(OLD),
    "package.json": rootPkg({ package: CLI_COPY_SCRIPT }),
    "packages/cli/package.json": JSON.stringify({ name: "@demo/cli", private: true }),
  };
  const routes: Record<string, Handler> = {
    [`GET ${base}/${repo}/git/trees/HEAD`]: () => [200, { tree: Object.keys(files).map((path) => ({ path, type: "blob" })) }],
    [`GET ${base}/${repo}`]: () => [200, { default_branch: "main", allow_auto_merge: false }],
    [`GET ${base}/${repo}/pulls`]: () => [200, []],
    [`POST ${base}/${repo}/pulls`]: (b) => [201, { number: 5, html_url: `https://github.com/${OWNER}/${repo}/pull/5`, node_id: "PR_5", title: "", body: b?.["body"], state: "open", head: { sha: "s5", ref: SYNC_BRANCH }, base: { ref: "main" }, labels: [] }],
    [`POST ${base}/${repo}/labels`]: () => [201, {}],
    [`POST ${base}/${repo}/issues/5/labels`]: () => [200, []],
    [`POST /graphql`]: () => [200, { data: { enablePullRequestAutoMerge: { clientMutationId: null } } }],
    ...extra,
  };
  for (const [path, text] of Object.entries(files)) routes[`GET ${base}/${repo}/contents/${path}`] = () => [200, { content: b64(text) }];
  return routes;
}

function onePlan(repo: string, isPrivate = false) {
  const snap: RepoSnapshot = { name: repo, private: isPrivate, defaultBranch: "main", manifests: [{ path: "", manifest: { name: "demo", private: true } }], lockKind: "pnpm", resolved: {}, warnings: [] };
  return plan(buildGraph({ owner: OWNER, repos: [snap], npm: {}, now: new Date("2026-01-01T00:00:00Z") }));
}

const noUpdates: Updater = { update: async () => { throw new Error("no update in this test"); } };
const runFacts = (): RunFacts => {
  const { owner: _o, repo: _r, releaseInFlight: _f, ...rest } = facts();
  return { owner: OWNER, ...rest };
};

function syncer(results: ((job: SyncJob) => Partial<SyncPush>)[]): SyncUpdater & { jobs: SyncJob[] } {
  const jobs: SyncJob[] = [];
  return {
    jobs,
    async sync(job) {
      const make = results[jobs.length] ?? (() => ({}));
      jobs.push(job);
      const result = await syncRepo(mem({ ".github/workflows/ci.yml": ci(OLD), "package.json": rootPkg({ package: CLI_COPY_SCRIPT }) }), job.facts, job.rules, job.workflows);
      return { status: "pushed", sha: "s9", result, tool: "pnpm 12.0.0", error: null, ...make(job) };
    },
  };
}

describe("apply with the template sync", () => {
  it("lists the sync in a dry run and changes nothing", async () => {
    const { gh, calls } = server(repoRoutes("demo-repo"));
    const up = syncer([]);
    const r = await apply({ owner: OWNER, plan: onePlan("demo-repo"), gh, updater: noUpdates, dryRun: true, sync: { updater: up, facts: runFacts(), workflows: "no" } });
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(up.jobs).toEqual([]);
    expect(r.results).toHaveLength(1);
    expect(r.results[0]).toMatchObject({ kind: SYNC_KIND, state: "planned" });
    expect(r.results[0]?.detail).toContain("template-cli");
    expect(r.results[0]?.needs?.some((n) => n.includes(WORKFLOWS_WAIT))).toBe(true);
    expect(applySummary(r)).toContain("Template sync: 1 pull requests. Public: demo-repo.");
    expect(applySummary(r)).toContain("Needs a hand (template sync):");
  });

  it("keeps the open pull request when the run did not read the import policies, and closes it when the files are in sync", async () => {
    const run = async (importPolicies: RunFacts["importPolicies"]) => {
      const open = { number: 5, html_url: `https://github.com/${OWNER}/demo-repo/pull/5`, node_id: "PR_5", title: "", body: "", state: "open", head: { sha: "s5", ref: SYNC_BRANCH }, base: { ref: "main" }, labels: [] };
      const { gh, calls } = server(
        repoRoutes("demo-repo", {
          [`GET ${base}/demo-repo/git/trees/HEAD`]: () => [200, { tree: [{ path: ".dependency-cruiser.ts", type: "blob" }] }],
          [`GET ${base}/demo-repo/pulls`]: (_b, u) => [200, u.searchParams.get("state") === "closed" ? [] : [open]],
          [`PATCH ${base}/demo-repo/pulls/5`]: () => [200, {}],
          [`POST ${base}/demo-repo/issues/5/comments`]: () => [201, {}],
          [`DELETE ${base}/demo-repo/git/refs/heads/${SYNC_BRANCH}`]: () => [204, null],
        }),
      );
      const r = await apply({ owner: OWNER, plan: onePlan("demo-repo"), gh, updater: noUpdates, dryRun: false, sync: { updater: syncer([]), facts: { ...runFacts(), importPolicies }, workflows: "no" } });
      return { result: r.results.find((x) => x.kind === SYNC_KIND), closed: calls.some((c) => c.method === "PATCH" && c.body?.["state"] === "closed") };
    };
    expect(await run(null)).toMatchObject({ result: { state: "waiting", pr: { number: 5 }, detail: POLICIES_WAIT }, closed: false });
    expect(await run(new Map())).toMatchObject({ result: { state: "closed", pr: { number: 5 } }, closed: true });
  });

  it("waits when the collector skipped a repository, because the Renovate days need each repository", async () => {
    const { gh } = server(repoRoutes("demo-repo"));
    const lines: string[] = [];
    const r = await apply({ owner: OWNER, plan: onePlan("demo-repo"), gh, updater: noUpdates, dryRun: true, skipped: 1, log: (l) => lines.push(l), sync: { updater: syncer([]), facts: runFacts(), workflows: "no" } });
    expect(r.results).toEqual([]);
    expect(lines.join("\n")).toContain("the plan is not complete, so the sync waits");
  });

  it("holds the pins with the cause permissions when a called workflow that it reads from GitHub asks for more than its caller grants", async () => {
    const run = async (asksActions: boolean) => {
      const { gh, calls, f } = server(
        repoRoutes("demo-repo", {
          [`GET ${base}/demo-repo/git/trees/HEAD`]: () => [200, { tree: [{ path: ".github/workflows/release.yml", type: "blob" }] }],
          [`GET ${base}/demo-repo/contents/.github/workflows/release.yml`]: () => [200, { content: b64(releaseVersion(OLD)) }],
          [`GET ${base}/template/commits/main`]: () => [200, { sha: NEW }],
          [`GET ${base}/template/git/trees/${NEW}`]: () => [200, { tree: [{ path: ".github/workflows/reusable-release-version.yml" }, { path: ".github/workflows/reusable-ci.yml" }] }],
          [`GET ${base}/template/contents/.github/workflows/reusable-release-version.yml`]: (_b, u) => [200, { content: b64(u.searchParams.get("ref") === NEW ? calledVersion(asksActions) : "jobs: {}\n") }],
        }),
      );
      const facts0 = await syncFacts({ gh, owner: OWNER, fetch: f, registry: "https://registry.example" });
      if (!facts0) throw new Error("no facts");
      const up = syncer([]);
      const r = await apply({ owner: OWNER, plan: onePlan("demo-repo"), gh, updater: noUpdates, dryRun: false, sync: { updater: up, facts: facts0, workflows: "yes" } });
      return { r, up, calls };
    };
    const held = await run(true);
    expect(held.up.jobs).toEqual([]);
    expect(held.r.results).toHaveLength(1);
    expect(held.r.results[0]).toMatchObject({ kind: SYNC_KIND, state: "skipped", pr: null });
    expect(held.r.results[0]?.detail).toContain(PERMISSIONS_WAIT);
    expect(held.calls.some((c) => c.path === `${base}/template/contents/.github/workflows/reusable-release-version.yml?ref=${NEW}`)).toBe(true);
    expect(held.calls.some((c) => c.method !== "GET")).toBe(false);
    const summary = applySummary(held.r);
    expect(summary).toContain("Needs a hand (template sync):");
    expect(summary).toContain("- demo-repo: pins: .github/workflows/release.yml job version calls .github/workflows/reusable-release-version.yml at 3333333. Its job version asks for actions: write (the caller grants none).");
    // The template without the ask: the pins move, and the sync opens its pull request.
    const moved = await run(false);
    expect(moved.up.jobs).toHaveLength(1);
    expect(moved.r.results[0]).toMatchObject({ kind: SYNC_KIND, state: "opened" });
  });

  it("pushes again without the workflow changes when GitHub refuses them, and opens one labeled pull request", async () => {
    const { gh, calls } = server(repoRoutes("demo-repo"));
    const up = syncer([() => ({ status: "workflows-denied", sha: null, error: "without `workflows` permission" })]);
    const lines: string[] = [];
    const r = await apply({ owner: OWNER, plan: onePlan("demo-repo"), gh, updater: noUpdates, dryRun: false, log: (l) => lines.push(l), sync: { updater: up, facts: runFacts(), workflows: "auto" } });
    expect(up.jobs.map((j) => j.workflows)).toEqual([true, false]);
    expect(r.results[0]).toMatchObject({ kind: SYNC_KIND, state: "opened", pr: { number: 5 } });
    const made = calls.find((c) => c.method === "POST" && c.path === `${base}/demo-repo/pulls`);
    expect(made?.body).toMatchObject({ head: SYNC_BRANCH, base: "main" });
    const body = String(made?.body?.["body"]);
    expect(body).toContain("### `template-cli`");
    expect(body).toContain(WORKFLOWS_WAIT);
    expect(bodyFingerprint(body)).toMatch(/^[0-9a-f]{12}$/);
    expect(calls.some((c) => c.path === `${base}/demo-repo/issues/5/labels` && JSON.stringify(c.body).includes(TRAIN_LABEL))).toBe(true);
    expect(lines.some((l) => l.includes("no Workflows permission"))).toBe(true);
  });

  it("does not clone or push when the open pull request has the same fingerprint, and merges it on green", async () => {
    const files = mem({ ".github/workflows/ci.yml": ci(OLD), "package.json": rootPkg({ package: CLI_COPY_SCRIPT }), "packages/cli/package.json": JSON.stringify({ name: "@demo/cli", private: true }) });
    const fp = (await syncRepo(files, facts(), undefined, false)).fingerprint;
    const pr = { number: 6, html_url: "u6", node_id: "PR_6", title: "t", body: `x <!-- release-train:fingerprint=${fp} -->`, state: "open", auto_merge: null, head: { sha: "s6", ref: SYNC_BRANCH }, base: { ref: "main" }, labels: [{ name: TRAIN_LABEL }] };
    const { gh, calls } = server(
      repoRoutes("demo-repo", {
        [`GET ${base}/demo-repo/pulls`]: (_b, u) => [200, u.searchParams.get("head")?.endsWith(SYNC_BRANCH) && u.searchParams.get("state") === "open" ? [pr] : []],
        [`GET ${base}/demo-repo/pulls/6`]: () => [200, { ...pr, mergeable: true }],
        [`GET ${base}/demo-repo/commits/s6/check-runs`]: () => [200, { check_runs: [{ status: "completed", conclusion: "success" }] }],
        [`GET ${base}/demo-repo/commits/s6/status`]: () => [200, { state: "pending", total_count: 0 }],
        [`POST /graphql`]: () => [200, { errors: [{ message: "Auto merge is not allowed for this repository" }] }],
        [`GET ${base}/demo-repo/compare/main...s6`]: () => [200, { behind_by: 0 }],
        [`PATCH ${base}/demo-repo`]: () => [403, { message: "no" }],
        [`PUT ${base}/demo-repo/pulls/6/merge`]: () => [200, { merged: true }],
        [`DELETE ${base}/demo-repo/git/refs/heads/${SYNC_BRANCH}`]: () => [204, null],
      }),
    );
    const up = syncer([]);
    const r = await apply({ owner: OWNER, plan: onePlan("demo-repo"), gh, updater: noUpdates, dryRun: false, sync: { updater: up, facts: runFacts(), workflows: "no" } });
    expect(up.jobs).toEqual([]);
    expect(r.results[0]).toMatchObject({ state: "merged", ci: "green" });
    expect(calls.some((c) => c.method === "DELETE" && c.path.endsWith(`/refs/heads/${SYNC_BRANCH}`))).toBe(true);
  });

  it("does not push a new plan to a sync branch with a commit of a person, and merges the branch at green", async () => {
    const author = { name: "train-app[bot]", email: "1+train-app[bot]@users.noreply.github.com" };
    const pr = { number: 6, html_url: "u6", node_id: "PR_6", title: "t", body: "x <!-- release-train:fingerprint=0123456789ab -->", state: "open", auto_merge: null, head: { sha: "s6", ref: SYNC_BRANCH }, base: { ref: "main" }, labels: [{ name: TRAIN_LABEL }] };
    const commits = [
      { sha: "aaaaaaa1", commit: { author: { name: author.name, email: author.email } }, author: { login: author.name } },
      { sha: "bbbbbbb2", commit: { author: { name: "A Person", email: "a.person@example.com" } }, author: { login: "a-person" } },
    ];
    const { gh, calls } = server(
      repoRoutes("demo-repo", {
        [`GET ${base}/demo-repo/pulls`]: (_b, u) => [200, u.searchParams.get("head")?.endsWith(SYNC_BRANCH) && u.searchParams.get("state") === "open" ? [pr] : []],
        [`GET ${base}/demo-repo/pulls/6`]: () => [200, { ...pr, mergeable: true }],
        [`GET ${base}/demo-repo/commits/s6/check-runs`]: () => [200, { check_runs: [{ status: "completed", conclusion: "success" }] }],
        [`GET ${base}/demo-repo/commits/s6/status`]: () => [200, { state: "pending", total_count: 0 }],
        [`POST /graphql`]: () => [200, { errors: [{ message: "Auto merge is not allowed for this repository" }] }],
        [`GET ${base}/demo-repo/compare/main...s6`]: () => [200, { behind_by: 0, ahead_by: 2, commits }],
        [`GET ${base}/demo-repo/issues/6/comments`]: () => [200, []],
        [`POST ${base}/demo-repo/issues/6/comments`]: () => [201, {}],
        [`PATCH ${base}/demo-repo`]: () => [403, { message: "no" }],
        [`PUT ${base}/demo-repo/pulls/6/merge`]: () => [200, { merged: true }],
        [`DELETE ${base}/demo-repo/git/refs/heads/${SYNC_BRANCH}`]: () => [204, null],
      }),
    );
    const up = syncer([]);
    const r = await apply({ owner: OWNER, plan: onePlan("demo-repo"), gh, updater: noUpdates, dryRun: false, author, sync: { updater: up, facts: runFacts(), workflows: "no" } });
    expect(up.jobs).toEqual([]);
    expect(r.results[0]).toMatchObject({ kind: SYNC_KIND, state: "merged", ci: "green" });
    expect(r.results[0]?.detail).toContain("bbbbbbb by a-person");
    const posted = calls.filter((c) => c.method === "POST" && c.path === `${base}/demo-repo/issues/6/comments`);
    expect(String(posted[0]?.body?.["body"])).toContain("<!-- release-train:other-commits s6 -->");
    expect(posted).toHaveLength(1);
  });

  describe("a sync branch whose plan changed (RT32)", () => {
    // The pull request has the fingerprint of an older template commit, so the plan of this run is a change.
    const pr = { number: 6, html_url: "u6", node_id: "PR_6", title: "t", body: "x <!-- release-train:fingerprint=0123456789ab -->", state: "open", auto_merge: null, head: { sha: "s6", ref: SYNC_BRANCH }, base: { ref: "main" }, labels: [{ name: TRAIN_LABEL }] };
    const runs: Record<string, { status: string; conclusion: string | null }> = {
      green: { status: "completed", conclusion: "success" },
      running: { status: "in_progress", conclusion: null },
      red: { status: "completed", conclusion: "failure" },
    };
    const run = async (ci: keyof typeof runs, maxPushes?: number) => {
      const { gh, calls } = server(
        repoRoutes("demo-repo", {
          [`GET ${base}/demo-repo/pulls`]: (_b, u) => [200, u.searchParams.get("head")?.endsWith(SYNC_BRANCH) && u.searchParams.get("state") === "open" ? [pr] : []],
          [`GET ${base}/demo-repo/pulls/6`]: () => [200, { ...pr, mergeable: true }],
          [`GET ${base}/demo-repo/commits/s6/check-runs`]: () => [200, { check_runs: [runs[ci]] }],
          [`GET ${base}/demo-repo/commits/s6/status`]: () => [200, { state: "pending", total_count: 0 }],
          [`POST /graphql`]: () => [200, { errors: [{ message: "Auto merge is not allowed for this repository" }] }],
          [`GET ${base}/demo-repo/compare/main...s6`]: () => [200, { behind_by: 0, ahead_by: 1, commits: [] }],
          [`PATCH ${base}/demo-repo/pulls/6`]: () => [200, pr],
          [`POST ${base}/demo-repo/issues/6/labels`]: () => [200, []],
          [`PUT ${base}/demo-repo/pulls/6/merge`]: () => [200, { merged: true }],
          [`DELETE ${base}/demo-repo/git/refs/heads/${SYNC_BRANCH}`]: () => [204, null],
        }),
      );
      const up = syncer([]);
      const r = await apply({ owner: OWNER, plan: onePlan("demo-repo"), gh, updater: noUpdates, dryRun: false, sync: { updater: up, facts: runFacts(), workflows: "no" }, ...(maxPushes === undefined ? {} : { maxPushes }) });
      const merged = calls.some((c) => c.method === "PUT" && c.path === `${base}/demo-repo/pulls/6/merge`);
      return { result: r.results[0], pushed: up.jobs.map((j) => j.repo), merged };
    };

    it("merges a green branch before a push of the newer plan, also when the limit of the run holds the push", async () => {
      for (const limit of [undefined, 0]) {
        const { result, pushed, merged } = await run("green", limit);
        expect(pushed).toEqual([]);
        expect(merged).toBe(true);
        expect(result).toMatchObject({ kind: SYNC_KIND, state: "merged", ci: "green" });
        expect(result?.detail).toContain("A later run syncs the newer template commits.");
      }
    });

    it("keeps a build that runs, and pushes the newer plan to a red branch", async () => {
      const running = await run("running");
      expect(running.pushed).toEqual([]);
      expect(running.merged).toBe(false);
      expect(running.result).toMatchObject({ state: "unchanged", ci: "running" });
      expect(running.result?.detail).toContain("The newer template commits wait for this build");
      const red = await run("red");
      expect(red.pushed).toEqual(["demo-repo"]);
      expect(red.merged).toBe(false);
      expect(red.result).toMatchObject({ state: "updated" });
    });

    it("holds a red branch with no merge when the limit of the run holds its push", async () => {
      const { result, pushed, merged } = await run("red", 0);
      expect(pushed).toEqual([]);
      expect(merged).toBe(false);
      expect(result).toMatchObject({ state: "waiting", paced: true });
    });

    it("gives the rule of syncKeepsBuild for each state", () => {
      expect(syncKeepsBuild({ state: "merged", ci: "green" })).toBe(true);
      expect(syncKeepsBuild({ state: "unchanged", ci: "running" })).toBe(true);
      expect(syncKeepsBuild({ state: "unchanged", ci: "green" })).toBe(true);
      expect(syncKeepsBuild({ state: "unchanged", ci: "green", held: "release-run" })).toBe(true);
      expect(syncKeepsBuild({ state: "unchanged", ci: "green", held: "release-check" })).toBe(false);
      expect(syncKeepsBuild({ state: "unchanged", ci: "green", held: "merge-gate" })).toBe(false);
      expect(syncKeepsBuild({ state: "blocked", ci: "failed" })).toBe(false);
      expect(syncKeepsBuild({ state: "unchanged", ci: "none" })).toBe(false);
      expect(syncKeepsBuild({ state: "unchanged", ci: "unread" })).toBe(false);
    });
  });

  it("compares the candidate rules on the sync branch in the mode shadow, and merges a candidate that is behind in the mode one-candidate", async () => {
    const files = mem({ ".github/workflows/ci.yml": ci(OLD), "package.json": rootPkg({ package: CLI_COPY_SCRIPT }), "packages/cli/package.json": JSON.stringify({ name: "@demo/cli", private: true }) });
    const fp = (await syncRepo(files, facts(), undefined, false)).fingerprint;
    const pr = { number: 6, html_url: "u6", node_id: "PR_6", title: "t", body: `x <!-- release-train:fingerprint=${fp} -->`, state: "open", auto_merge: null, head: { sha: "s6", ref: SYNC_BRANCH }, base: { ref: "main" }, labels: [{ name: TRAIN_LABEL }] };
    const run = async (mode: "shadow" | "one-candidate", mainFile: string) => {
      const s = server(
        repoRoutes("demo-repo", {
          [`GET ${base}/demo-repo/pulls`]: (_b, u) => [200, u.searchParams.get("head")?.endsWith(SYNC_BRANCH) && u.searchParams.get("state") === "open" ? [pr] : []],
          [`GET ${base}/demo-repo/pulls/6`]: () => [200, { ...pr, mergeable: true, merge_commit_sha: "tm6" }],
          [`PATCH ${base}/demo-repo/pulls/6`]: (b) => [200, { ...pr, ...b }],
          [`GET ${base}/demo-repo/commits/s6/check-runs`]: () => [200, { check_runs: [{ status: "completed", conclusion: "success" }] }],
          [`GET ${base}/demo-repo/commits/s6/status`]: () => [200, { state: "pending", total_count: 0 }],
          [`GET ${base}/demo-repo/actions/runs`]: () => [200, { workflow_runs: [] }],
          [`GET ${base}/demo-repo/compare/main...s6`]: () => [200, { behind_by: 2, files: [{ filename: "package.json" }], merge_base_commit: { sha: "mb1", commit: { committer: { date: new Date().toISOString() } } }, base_commit: { sha: "main1" } }],
          [`GET ${base}/demo-repo/compare/mb1...main1`]: () => [200, { files: [{ filename: mainFile }] }],
          [`GET ${base}/demo-repo/commits/tm6`]: () => [200, { parents: [{ sha: "main1" }, { sha: "s6" }] }],
          [`GET ${base}/demo-repo/commits/main`]: () => [200, { sha: "head1" }],
          [`POST /graphql`]: () => [200, { errors: [{ message: "Auto merge is not allowed for this repository" }] }],
          [`PATCH ${base}/demo-repo`]: () => [403, { message: "no" }],
          [`PUT ${base}/demo-repo/pulls/6/merge`]: () => [200, { merged: true }],
          [`DELETE ${base}/demo-repo/git/refs/heads/${SYNC_BRANCH}`]: () => [204, null],
        }),
      );
      const up = syncer([]);
      const lines: string[] = [];
      const r = await apply({ owner: OWNER, plan: onePlan("demo-repo"), gh: s.gh, updater: noUpdates, dryRun: false, log: (l) => lines.push(l), candidatePolicy: { ...CANDIDATE_POLICY, mode, share: 1 }, sync: { updater: up, facts: runFacts(), workflows: "no" } });
      return { r, up, lines, calls: s.calls };
    };
    // Shadow: the commits behind change a workflow file. The strict rule and the candidate rules use one rule, so no rule merges it. The pace of R3 holds the push of the candidate rules.
    const shadow = await run("shadow", ".github/workflows/other.yml");
    expect(shadow.up.jobs).toHaveLength(1);
    expect(shadow.r.results[0]).toMatchObject({ kind: SYNC_KIND, state: "updated" });
    expect(shadow.r.candidates?.pairs).toEqual([{ today: "push", next: "wait", rule: "R3", code: "pace-wait", count: 1 }]);
    expect(shadow.lines.some((l) => l.startsWith("demo-repo: candidate rules (sync): strict push, candidate wait by R3 [pace-wait]: the candidate is behind, and it does not merge as it is: the commits behind change .github/workflows/other.yml"))).toBe(true);
    const body = String(shadow.calls.find((c) => c.method === "PATCH" && c.path === `${base}/demo-repo/pulls/6`)?.body?.["body"]);
    // CI was green before the push, so the attempt starts at 1 again.
    expect(body).toContain("<!-- release-train:attempt=1 -->");
    expect(body).not.toContain("release-train:items");
    // One candidate: the candidate merges with no clone and no push.
    const one = await run("one-candidate", "src/index.ts");
    expect(one.up.jobs).toEqual([]);
    expect(one.r.results[0]).toMatchObject({ kind: SYNC_KIND, state: "merged", ci: "green" });
    expect(one.calls.find((c) => c.method === "PUT")?.body).toMatchObject({ sha: "s6" });
    // The applied decision has a record on the sync branch too, and the pairs of the mode shadow stay empty.
    expect(one.r.candidates?.pairs).toEqual([]);
    expect(one.r.candidates?.acted).toEqual([{ action: "merge", rule: "R2", code: "green-behind-main-no-read", held: null, state: "merged", count: 1 }]);
    expect(one.lines.some((l) => l.startsWith("demo-repo: candidate rules (sync): acted merge by R2 [green-behind-main-no-read], result merged: green, and it is 2 commit(s) behind"))).toBe(true);
  });

  it("waits for the next run after maxPushes pushes, and while the runners are busy", async () => {
    const run = async (pace: { maxPushes?: number; runnersBusy?: () => Promise<number | null> }) => {
      const { gh } = server(repoRoutes("demo-repo"));
      const up = syncer([]);
      const r = await apply({ owner: OWNER, plan: onePlan("demo-repo"), gh, updater: noUpdates, dryRun: false, sync: { updater: up, facts: runFacts(), workflows: "no" }, ...pace });
      return { up, r };
    };
    const capped = await run({ maxPushes: 0 });
    expect(capped.up.jobs).toEqual([]);
    expect(capped.r.results[0]).toMatchObject({ kind: SYNC_KIND, state: "waiting", paced: true });
    expect(capped.r.results[0]?.detail).toContain("the most of one run");
    const busy = await run({ runnersBusy: async () => BUSY_LIMIT });
    expect(busy.up.jobs).toEqual([]);
    expect(busy.r.results[0]?.detail).toContain(`${String(BUSY_LIMIT)} jobs run`);
    for (const count of [BUSY_LIMIT - 1, null]) {
      const free = await run({ maxPushes: 1, runnersBusy: async () => count });
      expect(free.up.jobs).toHaveLength(1);
      expect(free.r.results[0]).toMatchObject({ state: "opened" });
    }
  });

  it("pushes the sync of a repository with no CI outside the limit and the busy runners, unless the sync writes a workflow", async () => {
    const run = async (workflows: "yes" | "no") => {
      const { gh } = server(repoRoutes("demo-repo"));
      const up = syncer([]);
      const p = onePlan("demo-repo");
      for (const r of p.repos) r.ci = false;
      const r = await apply({ owner: OWNER, plan: p, gh, updater: noUpdates, dryRun: false, sync: { updater: up, facts: runFacts(), workflows }, maxPushes: 0, runnersBusy: async () => BUSY_LIMIT });
      return { up, r };
    };
    const free = await run("no");
    expect(free.up.jobs).toHaveLength(1);
    expect(free.r.results[0]).toMatchObject({ kind: SYNC_KIND, state: "opened" });
    expect(free.r.results[0]?.detail).toContain(NO_CI_WAIT);
    // The sync writes a workflow file, so its push starts CI: the limit holds it.
    const pins = await run("yes");
    expect(pins.up.jobs).toEqual([]);
    expect(pins.r.results[0]).toMatchObject({ kind: SYNC_KIND, state: "waiting", paced: true });
  });

  it("shares one limit with the update pushes, and the longer wait goes first in each slot", async () => {
    const snap: RepoSnapshot = { name: "demo-repo", private: false, defaultBranch: "main", manifests: [{ path: "", manifest: { name: "demo", private: true, devDependencies: { "@ex/tool": "^1.0.0" } } }], lockKind: "pnpm", resolved: { "": { "@ex/tool": "1.0.0" } }, warnings: [] };
    const tool: RepoSnapshot = { name: "tool-repo", private: false, defaultBranch: "main", manifests: [{ path: "", manifest: { name: "@ex/tool", version: "1.1.0" } }], lockKind: "pnpm", resolved: {}, warnings: [] };
    const p = plan(buildGraph({ owner: OWNER, repos: [snap, tool], npm: { "@ex/tool": { exists: true, latest: "1.1.0" } }, now: new Date("2026-01-01T00:00:00Z") }));
    // The update waits from the start of its need, and the sync from the date of the template commit.
    const run = async (slot: number, maxPushes: number, need: string, template: string) => {
      const { gh } = server(repoRoutes("demo-repo", { [`GET ${base}/template/commits/${NEW}`]: () => [200, { commit: { committer: { date: template } } }] }));
      const up = syncer([]);
      const seen: string[] = [];
      const updater: Updater = { async update(u) { seen.push(u.repo); return { status: "pushed", sha: "s8", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null }; } };
      const r = await apply({ owner: OWNER, plan: p, gh, updater, dryRun: false, sync: { updater: up, facts: runFacts(), workflows: "no" }, maxPushes, needSince: () => need, now: new Date(slot * RUN_MS) });
      return { updates: seen.length, syncs: up.jobs.length, states: r.results.map((x) => `${x.kind === SYNC_KIND ? "sync" : "update"} ${x.state}`).sort() };
    };
    const older = "1969-12-30T00:00:00Z";
    const newer = "1969-12-31T00:00:00Z";
    for (const slot of [0, 1]) {
      expect(await run(slot, 1, older, newer)).toEqual({ updates: 1, syncs: 0, states: ["sync waiting", "update opened"] });
      expect(await run(slot, 1, newer, older)).toEqual({ updates: 0, syncs: 1, states: ["sync opened", "update waiting"] });
      expect(await run(slot, 2, newer, older)).toEqual({ updates: 1, syncs: 1, states: ["sync opened", "update opened"] });
    }
  });

  describe("on a busy account", () => {
    const pkg = (name: string, dep: boolean): RepoSnapshot => ({ name, private: false, defaultBranch: "main", manifests: [{ path: "", manifest: dep ? { name: "demo", private: true, devDependencies: { "@ex/tool": "^1.0.0" } } : { name: "@ex/tool", version: "1.1.0" } }], lockKind: "pnpm", resolved: dep ? { "": { "@ex/tool": "1.0.0" } } : {}, warnings: [] });
    const p = () => plan(buildGraph({ owner: OWNER, repos: [pkg("demo-repo", true), pkg("tool-repo", false)], npm: { "@ex/tool": { exists: true, latest: "1.1.0" } }, now: new Date("2026-01-01T00:00:00Z") }));
    // The update waits from 1969-12-30. The sync waits from the date of the template commit, or from the start of the run.
    const run = async (o: { slot: number; busy: number; urgent?: string[]; template?: string }) => {
      const { gh } = server(repoRoutes("demo-repo", o.template ? { [`GET ${base}/template/commits/${NEW}`]: () => [200, { commit: { committer: { date: o.template } } }] } : {}));
      const order: string[] = [];
      const inner = syncer([]);
      const up: SyncUpdater = { sync: async (job, ctx) => { order.push("sync"); return inner.sync(job, ctx); } };
      const updater: Updater = { async update() { order.push("update"); return { status: "pushed", sha: "s8", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null }; } };
      const r = await apply({ owner: OWNER, plan: p(), gh, updater, dryRun: false, sync: { updater: up, facts: runFacts(), workflows: "no" }, maxPushes: 5, runnersBusy: async () => o.busy, urgent: o.urgent ?? null, needSince: () => "1969-12-30T00:00:00Z", now: new Date(o.slot * RUN_MS) });
      return { order, sync: r.results.find((x) => x.kind === SYNC_KIND) };
    };

    it("stops a sync push and not an update push", async () => {
      for (const slot of [0, 1]) {
        const busy = await run({ slot, busy: BUSY_LIMIT });
        expect(busy.order).toEqual(["update"]);
        expect(busy.sync).toMatchObject({ state: "waiting", paced: true });
        expect(busy.sync?.detail).toContain("a sync push waits at 30 or more");
      }
    });

    it("gives the sync its turn when the account is not busy, by the longer wait", async () => {
      for (const slot of [0, 1]) {
        expect((await run({ slot, busy: BUSY_LIMIT - 1, template: "1969-12-29T00:00:00Z" })).order).toEqual(["sync", "update"]);
        expect((await run({ slot, busy: BUSY_LIMIT - 1, template: "1969-12-31T00:00:00Z" })).order).toEqual(["update", "sync"]);
      }
    });

    it("puts an urgent update before a sync that waited longer", async () => {
      for (const slot of [0, 1]) expect((await run({ slot, busy: 0, urgent: ["@ex/tool"], template: "1969-01-01T00:00:00Z" })).order).toEqual(["update", "sync"]);
    });
  });

  describe("one queue for the updates, the syncs and their waits", () => {
    // lib-repo needs @ex/tool 1.1.0, which npm published on 11-09 at 10:00Z. Each repository of `pushed` has a sync pull
    // request with a conflict and its last push at its time. The template commit of 11-09 20:20Z gives a new sync to
    // lib-repo, tool-repo and each repository of `news`. The first run starts at 20:30Z.
    const NEED = "2026-11-09T10:00:00Z";
    const tools: Record<string, NpmInfo> = { "@ex/tool": { exists: true, latest: "1.1.0", versions: ["1.0.0", "1.1.0"], times: { "1.0.0": "2026-10-01T00:00:00Z", "1.1.0": NEED } } };
    const first = Math.floor(Date.parse("2026-11-09T20:40:00Z") / RUN_MS);
    const snap = (name: string, manifest: Manifest, resolved: Resolved = {}): RepoSnapshot => ({ name, private: false, defaultBranch: "main", manifests: [{ path: "", manifest }], lockKind: "pnpm", resolved, warnings: [] });
    /**
     * This function makes run `k`. With `stable`, the update waits from the publish time (`needStarts`), else from the
     * start of the run. A pushed sync pull request gets the time of the run as its last push. With `done`, lib-repo has
     * its update already. The function gives the pushes in their order and the report.
     */
    const run = async (k: number, pushed: Record<string, string>, maxPushes: number, o: { stable: boolean; news?: string[]; done?: boolean }) => {
      const prs = Object.keys(pushed);
      const news = o.news ?? [];
      const routes: Record<string, Handler> = {};
      for (const repo of [...prs, ...news, "lib-repo", "tool-repo"]) Object.assign(routes, repoRoutes(repo));
      prs.forEach((repo, i) => {
        const n = 20 + i;
        const pr = { number: n, html_url: `u${n}`, node_id: `PR_${n}`, title: "t", body: "x <!-- release-train:fingerprint=000000000000 -->", state: "open", auto_merge: null, updated_at: "2026-11-09T20:30:00Z", head: { sha: `h${n}`, ref: SYNC_BRANCH }, base: { ref: "main" }, labels: [{ name: TRAIN_LABEL }] };
        routes[`GET ${base}/${repo}/pulls`] = (_b, u) => [200, u.searchParams.get("state") === "open" ? [pr] : []];
        routes[`GET ${base}/${repo}/pulls/${n}`] = () => [200, { ...pr, mergeable: false }];
        routes[`GET ${base}/${repo}/commits/h${n}`] = () => [200, { commit: { committer: { date: pushed[repo] } } }];
      });
      routes[`GET ${base}/template/commits/${NEW}`] = () => [200, { commit: { committer: { date: "2026-11-09T20:20:00Z" } } }];
      const order: string[] = [];
      const inner = syncer([]);
      const up: SyncUpdater = { sync: async (job, ctx) => { order.push(`sync ${job.repo}`); return inner.sync(job, ctx); } };
      const updater: Updater = { async update(u) { order.push(`update ${u.repo}`); return { status: "pushed", sha: "s8", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null }; } };
      const repos = [
        ...[...prs, ...news].map((name) => snap(name, { name, private: true })),
        snap("lib-repo", { name: "lib", private: true, devDependencies: { "@ex/tool": "^1.0.0" } }, { "": { "@ex/tool": o.done ? "1.1.0" : "1.0.0" } }),
        snap("tool-repo", { name: "@ex/tool", version: "1.1.0" }),
      ];
      const p = plan(buildGraph({ owner: OWNER, repos, npm: tools, now: new Date("2026-01-01T00:00:00Z") }));
      const now = new Date((first + k) * RUN_MS);
      const starts = needStarts(tools, {}, now.toISOString(), (key) => key);
      const { gh } = server(routes);
      const report = await apply({ owner: OWNER, plan: p, gh, updater, dryRun: false, sync: { updater: up, facts: runFacts(), workflows: "no" }, maxPushes, now, ...(o.stable ? { needSince: (u) => starts.since(u.repo, u.items) } : {}) });
      for (const job of inner.jobs) if (job.repo in pushed) pushed[job.repo] = now.toISOString();
      return { order, report };
    };
    const olds = (): Record<string, string> => ({ "old-a": "2026-11-08T11:38:00Z", "old-b": "2026-11-08T11:39:00Z", "old-c": "2026-11-08T11:40:00Z" });

    it("orders today's case by the start of each wait: old syncs, then the update, then the new syncs", async () => {
      // Keys: old-a, old-b and old-c 11-08, the update 11-09 10:00Z, the new syncs 20:20Z. The limit is 5.
      const { order, report } = await run(0, olds(), 5, { stable: true, news: ["new-1", "new-2"] });
      expect(order.slice(0, 4)).toEqual(["sync old-a", "sync old-b", "sync old-c", "update lib-repo"]);
      expect(order).toHaveLength(5);
      expect(["sync new-1", "sync new-2", "sync lib-repo", "sync tool-repo"]).toContain(order[4]);
      expect(report.startFallbacks).toBeUndefined();
      // With no start of the need, the update waits from the start of the run, so it is behind each sync.
      const fallback = await run(0, olds(), 5, { stable: false, news: ["new-1", "new-2"] });
      expect(fallback.order).not.toContain("update lib-repo");
      expect(fallback.report.startFallbacks).toBe(1);
      expect(applySummary(fallback.report)).toContain("Updates with no known start of their need, which wait from the start of this run: 1.");
    });

    it("gives a sync and an update each their push within 2 runs at a limit of 1, in both orders", async () => {
      // The bound is floor((Q - 1 + M) / L) + 1 runs, with Q = 2 (the two items), M = 0 (no later arrival with an older key) and L = 1.
      for (const syncPush of ["2026-11-09T12:00:00Z", "2026-11-08T12:00:00Z"]) {
        const pushed = { "old-a": syncPush };
        const firstPush = new Map<string, number>();
        for (let k = 0; k < 2; k++) {
          const { order } = await run(k, pushed, 1, { stable: true, done: firstPush.has("update lib-repo") });
          for (const x of order) if (!firstPush.has(x)) firstPush.set(x, k);
        }
        expect(firstPush.get("update lib-repo")).toBe(syncPush > NEED ? 0 : 1);
        expect(firstPush.get("sync old-a")).toBe(syncPush > NEED ? 1 : 0);
      }
    });

    it("lets an update with a stable key overtake newer sync rebuilds within the bound", async () => {
      // old-a waited longer than the need, old-b and old-c are newer, and each sync pushes again in each run (a conflict).
      // Q = 2 at the first run (old-a and the update) and M = 0, so the bound is floor((2 - 1 + 0) / 1) + 1 = 2 runs.
      const pushed = { "old-a": "2026-11-08T11:38:00Z", "old-b": "2026-11-09T12:00:00Z", "old-c": "2026-11-09T13:00:00Z" };
      let at = -1;
      for (let k = 0; k < 6 && at < 0; k++) if ((await run(k, pushed, 1, { stable: true })).order.includes("update lib-repo")) at = k;
      expect(at + 1).toBeLessThanOrEqual(Math.floor((2 - 1 + 0) / 1) + 1);
      expect(at).toBe(1);
      // With the start of the run as its key, the update is behind each rebuild in each run, and 6 runs do not push it.
      const again = { "old-a": "2026-11-08T11:38:00Z", "old-b": "2026-11-09T12:00:00Z", "old-c": "2026-11-09T13:00:00Z" };
      for (let k = 0; k < 6; k++) {
        const { order, report } = await run(k, again, 1, { stable: false });
        expect(order).not.toContain("update lib-repo");
        expect(report.startFallbacks).toBe(1);
      }
    });
  });

  describe("when a new template commit arrives while old sync pull requests wait", () => {
    // old-a, old-b and old-c have a sync pull request with its last push on 11-08 and a conflict. The template commit of
    // 11-09 20:00Z gives a sync to the five repositories with no pull request. The run starts at 20:40Z, in a sync slot.
    const olds = ["old-a", "old-b", "old-c"];
    const news = ["new-1", "new-2", "new-3", "new-4", "new-5"];
    const all = [...news, ...olds];
    const at = Date.parse("2026-11-09T20:40:00Z");
    const syncSlot = Math.floor(at / RUN_MS) % 2 === 1 ? Math.floor(at / RUN_MS) : Math.floor(at / RUN_MS) + 1;
    const snaps = (): RepoSnapshot[] => all.map((name) => ({ name, private: false, defaultBranch: "main", manifests: [{ path: "", manifest: { name, private: true } }], lockKind: "pnpm", resolved: {}, warnings: [] }));
    const run = async (pushed: Record<string, string>, maxPushes: number, templateDate: string | null) => {
      const routes: Record<string, Handler> = {};
      for (const repo of all) Object.assign(routes, repoRoutes(repo));
      olds.forEach((repo, i) => {
        const n = 20 + i;
        const pr = { number: n, html_url: `u${n}`, node_id: `PR_${n}`, title: "t", body: "x <!-- release-train:fingerprint=000000000000 -->", state: "open", auto_merge: null, updated_at: "2026-11-09T20:30:00Z", head: { sha: `h${n}`, ref: SYNC_BRANCH }, base: { ref: "main" }, labels: [{ name: TRAIN_LABEL }] };
        routes[`GET ${base}/${repo}/pulls`] = (_b, u) => [200, u.searchParams.get("state") === "open" ? [pr] : []];
        routes[`GET ${base}/${repo}/pulls/${n}`] = () => [200, { ...pr, mergeable: false }];
        routes[`GET ${base}/${repo}/commits/h${n}`] = () => [200, { commit: { committer: { date: pushed[repo] } } }];
      });
      if (templateDate) routes[`GET ${base}/template/commits/${NEW}`] = () => [200, { commit: { committer: { date: templateDate } } }];
      const { gh } = server(routes);
      const up = syncer([]);
      const p = plan(buildGraph({ owner: OWNER, repos: snaps(), npm: {}, now: new Date("2026-01-01T00:00:00Z") }));
      await apply({ owner: OWNER, plan: p, gh, updater: noUpdates, dryRun: false, sync: { updater: up, facts: runFacts(), workflows: "no" }, maxPushes, now: new Date(syncSlot * RUN_MS) });
      return up.jobs.map((j) => j.repo);
    };
    const old = "2026-11-08T11:38:00Z";

    it("pushes the old pull requests first, and the new repositories after them", async () => {
      const first = await run({ "old-a": old, "old-b": old, "old-c": old }, 5, "2026-11-09T20:00:00Z");
      expect(first.slice(0, 3).sort()).toEqual(olds);
      expect(first).toHaveLength(5);
      expect(first.slice(3).every((r) => news.includes(r))).toBe(true);
    });

    it("gives each old pull request its push within 2 runs, with 2 pushes in each run", async () => {
      const first = await run({ "old-a": old, "old-b": "2026-11-08T11:39:00Z", "old-c": "2026-11-08T11:40:00Z" }, 2, "2026-11-09T20:00:00Z");
      expect(first).toEqual(["old-a", "old-b"]);
      // The next run: old-a and old-b have the push of the first run. The five new repositories still have no pull request.
      const later = new Date((syncSlot + 2) * RUN_MS - RUN_MS).toISOString();
      const second = await run({ "old-a": later, "old-b": later, "old-c": "2026-11-08T11:40:00Z" }, 2, "2026-11-09T20:00:00Z");
      expect(second[0]).toBe("old-c");
    });

    it("puts a new repository after the old pull requests also when the template commit is not readable", async () => {
      const first = await run({ "old-a": old, "old-b": old, "old-c": old }, 3, null);
      expect(first.sort()).toEqual(olds);
    });
  });

  describe("when the template moves while a sync with no pull request waits", () => {
    // demo-repo needs a sync and an update of @ex/tool. The update waits from 11-09 12:00Z. The first run sees the sync
    // need at the template commit of 11-09 10:00Z. The second run has a template commit of 13:30Z, after the need of the update.
    const NEED = "2026-11-09T12:00:00Z";
    const snap: RepoSnapshot = { name: "demo-repo", private: false, defaultBranch: "main", manifests: [{ path: "", manifest: { name: "demo", private: true, devDependencies: { "@ex/tool": "^1.0.0" } } }], lockKind: "pnpm", resolved: { "": { "@ex/tool": "1.0.0" } }, warnings: [] };
    const tool: RepoSnapshot = { name: "tool-repo", private: false, defaultBranch: "main", manifests: [{ path: "", manifest: { name: "@ex/tool", version: "1.1.0" } }], lockKind: "pnpm", resolved: {}, warnings: [] };
    const p = () => plan(buildGraph({ owner: OWNER, repos: [snap, tool], npm: { "@ex/tool": { exists: true, latest: "1.1.0" } }, now: new Date("2026-01-01T00:00:00Z") }));
    /** This function makes one run. A prior of null gives a run with no state, as before the state kept the sync needs. */
    const run = async (template: string, now: string, maxPushes: number, prior: Record<string, string> | null) => {
      const { gh } = server(repoRoutes("demo-repo", { [`GET ${base}/template/commits/${NEW}`]: () => [200, { commit: { committer: { date: template } } }] }));
      const order: string[] = [];
      const inner = syncer([]);
      const up: SyncUpdater = { sync: async (job, ctx) => { order.push("sync"); return inner.sync(job, ctx); } };
      const updater: Updater = { async update() { order.push("update"); return { status: "pushed", sha: "s8", changes: [], unresolved: [], young: [], tool: "pnpm 12.0.0", error: null }; } };
      const starts = prior === null ? null : needStarts({}, prior, now, (k) => k);
      starts?.keepSync(["demo-repo", "tool-repo"]);
      await apply({ owner: OWNER, plan: p(), gh, updater, dryRun: false, sync: { updater: up, facts: runFacts(), workflows: "no", ...(starts ? { starts: starts.sync } : {}) }, maxPushes, needSince: () => NEED, now: new Date(now) });
      return { order, seen: starts?.seen() ?? null };
    };

    it("waits from the first run that saw the need, so a newer template commit does not put the sync behind the update", async () => {
      // The first run pushes nothing, and the state keeps the first sight of the sync need, also for a push that waits.
      const first = await run("2026-11-09T10:00:00Z", "2026-11-09T12:30:00Z", 0, {});
      expect(first.order).toEqual([]);
      expect(first.seen).toEqual({ "demo-repo\0sync": "2026-11-09T10:00:00Z" });
      const second = await run("2026-11-09T13:30:00Z", "2026-11-09T14:00:00Z", 1, first.seen);
      expect(second.order).toEqual(["sync"]);
      expect(second.seen).toEqual({ "demo-repo\0sync": "2026-11-09T10:00:00Z" });
      // With no state, the sync waits from the newest template commit, so the update goes first in each run.
      expect((await run("2026-11-09T13:30:00Z", "2026-11-09T14:00:00Z", 1, null)).order).toEqual(["update"]);
    });
  });

  it("gives the same waiting state in a dry run, and pushes nothing", async () => {
    const { gh, calls } = server(repoRoutes("demo-repo"));
    const up = syncer([]);
    const r = await apply({ owner: OWNER, plan: onePlan("demo-repo"), gh, updater: noUpdates, dryRun: true, sync: { updater: up, facts: runFacts(), workflows: "no" }, maxPushes: 0 });
    expect(r.results[0]).toMatchObject({ kind: SYNC_KIND, state: "waiting", paced: true });
    expect(up.jobs).toEqual([]);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("counts the jobs in progress of the runs in progress, and keeps the count for the time to live", async () => {
    let now = 0;
    const { gh, calls } = server({
      [`GET ${base}/a/actions/runs`]: (_b, u) => [200, { workflow_runs: u.searchParams.get("status") === "in_progress" ? [{ id: 1 }, { id: 2 }] : [] }],
      [`GET ${base}/a/actions/runs/1/jobs`]: () => [200, { jobs: [{ status: "in_progress" }, { status: "completed" }, { status: "queued" }] }],
      [`GET ${base}/a/actions/runs/2/jobs`]: () => [200, { jobs: [{ status: "in_progress" }] }],
      [`GET ${base}/b/actions/runs`]: () => [200, { workflow_runs: [] }],
    });
    const busy = busyRunners(gh, OWNER, ["a", "b"], 1000, () => now);
    expect(await busy()).toBe(2);
    const made = calls.length;
    now = 999;
    expect(await busy()).toBe(2);
    expect(calls.length).toBe(made);
    const { gh: broken } = server({});
    expect(await busyRunners(broken, OWNER, ["a"])()).toBeNull();
  });

  it("keeps the name and the problems of a private repository out of the public report", async () => {
    const { gh } = server(repoRoutes("hidden-repo"));
    const r = await apply({ owner: OWNER, plan: onePlan("hidden-repo", true), gh, updater: noUpdates, dryRun: true, sync: { updater: syncer([]), facts: runFacts(), workflows: "no" } });
    const pub = publicReport(r, "key");
    const text = `${applySummary(pub)}\n${JSON.stringify(pub)}`;
    expect(text).not.toContain("hidden");
    expect(text).not.toContain("@demo/cli");
    expect(text).toContain("Count of private repositories: 1.");
  });
});

describe("syncFacts", () => {
  it("reads the template commit, its files, the CLI version, and compares a pin with the change once", async () => {
    const { gh, calls, f } = server({
      [`GET ${base}/template/commits/main`]: () => [200, { sha: NEW }],
      [`GET ${base}/template/git/trees/${NEW}`]: () => [200, { tree: [{ path: ".github/workflows/reusable-ci.yml" }] }],
      [`GET ${base}/template/compare/29ea70d75aee6c1a170c7324509c21eead9f52a1...${MID}`]: () => [200, { status: "ahead" }],
      [`GET ${base}/template/compare/29ea70d75aee6c1a170c7324509c21eead9f52a1...${OLD}`]: () => [200, { status: "behind" }],
      [`GET /@example-owner%2ftemplate-cli`]: () => [200, { "dist-tags": { latest: "0.4.1" } }],
    });
    const r = await syncFacts({ gh, owner: OWNER, fetch: f, registry: "https://registry.example" });
    expect(r).toMatchObject({ templateSha: NEW, cliVersion: "0.4.1" });
    expect(r?.templatePaths?.has(".github/workflows/reusable-ci.yml")).toBe(true);
    expect(await r?.contains(MID)).toBe(true);
    expect(await r?.contains(MID)).toBe(true);
    expect(await r?.contains(OLD)).toBe(false);
    expect(calls.filter((c) => c.path.includes("/compare/")).length).toBe(2);
  });

  it("reads the import policies from the site of canon, and gives none when the site does not answer", async () => {
    const template: Record<string, Handler> = {
      [`GET ${base}/template/commits/main`]: () => [200, { sha: NEW }],
      [`GET ${base}/template/git/trees/${NEW}`]: () => [200, { tree: [] }],
    };
    const policy = { space: "core", guards: { core: ["ci"] }, packages: { stray: null }, vets: [] };
    const read = async (more: Record<string, Handler>) => {
      const { gh, f } = server({ ...template, ...more });
      return (await syncFacts({ gh, owner: OWNER, fetch: f, registry: "https://registry.example" }))?.importPolicies;
    };
    expect(await read({ "GET /canon/data/spaces.json": () => [200, { "example-owner/demo-repo": policy }] })).toEqual(new Map([["example-owner/demo-repo", policy]]));
    expect(await read({})).toBeNull();
    expect(await read({ "GET /canon/data/spaces.json": () => [200, "text"] })).toBeNull();
    expect(await read({ "GET /canon/data/spaces.json": () => { throw new Error("offline"); } })).toBeNull();
  });

  it("pins the oldest first-parent commit of main with the surface of the head, so a docs commit moves no target", async () => {
    const wf = ["jobs:", "  ci:", "    steps:", "      - with:", "          repository: ${{ job.workflow_repository }}", "          sparse-checkout: scripts/release", ""].join("\n");
    const { gh, f } = server({
      [`GET ${base}/template/commits/main`]: () => [200, { sha: NEW }],
      [`GET ${base}/template/git/trees/${NEW}`]: () => [200, { tree: [{ path: ".github/workflows/reusable-ci.yml" }, { path: "docs/ROADMAP.md" }] }],
      [`GET ${base}/template/git/trees/${MID}`]: () => [200, { tree: [{ path: ".github/workflows/reusable-ci.yml" }] }],
      [`GET ${base}/template/contents/.github/workflows/reusable-ci.yml`]: () => [200, { content: b64(wf) }],
      [`GET ${base}/template/commits/${NEW}`]: () => [200, { parents: [{ sha: MID }] }],
      [`GET ${base}/template/commits/${MID}`]: () => [200, { parents: [{ sha: OLD }] }],
      [`GET ${base}/template/compare/${MID}...${NEW}`]: () => [200, { status: "ahead", files: [{ filename: "docs/ROADMAP.md" }] }],
      [`GET ${base}/template/compare/${OLD}...${NEW}`]: () => [200, { status: "ahead", files: [{ filename: "docs/ROADMAP.md" }, { filename: "scripts/release/pack.ts" }] }],
    });
    const r = await syncFacts({ gh, owner: OWNER, fetch: f, registry: "https://registry.example" });
    expect(r?.templateSha).toBe(MID);
    expect(r?.templatePaths?.has("docs/ROADMAP.md")).toBe(false);
  });

  it("gives the files that changed since a pin once, and null for a cut or a diverged compare", async () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}` }));
    const { gh, calls, f } = server({
      [`GET ${base}/template/commits/main`]: () => [200, { sha: NEW }],
      [`GET ${base}/template/git/trees/${NEW}`]: () => [200, { tree: [] }],
      [`GET ${base}/template/compare/${OLD}...${NEW}`]: () => [200, { status: "ahead", files: [{ filename: "docs/a.md" }, { filename: "b.ts", previous_filename: "c.ts" }] }],
      [`GET ${base}/template/compare/${MID}...${NEW}`]: () => [200, { status: "ahead", files: many }],
      [`GET ${base}/template/contents/.github/workflows/reusable-ci.yml`]: (_b, u) => [200, { content: b64(`ref ${u.searchParams.get("ref")}`) }],
    });
    const r = await syncFacts({ gh, owner: OWNER, fetch: f, registry: "https://registry.example" });
    expect(await r?.changedSince?.(OLD)).toEqual(["docs/a.md", "b.ts", "c.ts"]);
    expect(await r?.changedSince?.(OLD)).toEqual(["docs/a.md", "b.ts", "c.ts"]);
    expect(await r?.changedSince?.(MID)).toBeNull();
    expect(await r?.changedSince?.("4".repeat(40))).toBeNull();
    expect(await r?.readTemplate?.(".github/workflows/reusable-ci.yml")).toBe(`ref ${NEW}`);
    expect(calls.filter((c) => c.path.includes(`/compare/${OLD}...`)).length).toBe(1);
  });
});

describe("gitUpdater sync", () => {
  function clone(cwd: string): void {
    const put = (p: string, t: string) => {
      mkdirSync(join(cwd, p, ".."), { recursive: true });
      writeFileSync(join(cwd, p), t);
    };
    put(".github/workflows/ci.yml", ci(OLD));
    put("package.json", rootPkg({ package: CLI_COPY_SCRIPT }));
    put("packages/cli/package.json", JSON.stringify({ name: "@demo/cli", private: true }));
    put("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  }
  const tracked = ".github/workflows/ci.yml\0package.json\0packages/cli/package.json\0pnpm-lock.yaml\0";

  it("applies the rules in the clone, updates the lockfile and pushes the sync branch", async () => {
    const cmds: string[] = [];
    const seen: { cli?: boolean; pkg?: string; ci?: string } = {};
    const run: RunFn = async (cmd, args, opts) => {
      cmds.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "git" && args[0] === "clone") clone(opts.cwd);
      if (cmd === "git" && args[0] === "fetch") return { code: 128, stdout: "", stderr: "no branch" };
      if (cmd === "git" && args[0] === "ls-files") return { code: 0, stdout: tracked, stderr: "" };
      if (cmd === "git" && args[0] === "status") {
        Object.assign(seen, { cli: existsSync(join(opts.cwd, "packages/cli")), pkg: readFileSync(join(opts.cwd, "package.json"), "utf8"), ci: readFileSync(join(opts.cwd, ".github/workflows/ci.yml"), "utf8") });
        return { code: 0, stdout: " M package.json\n", stderr: "" };
      }
      return { code: 0, stdout: cmd === "pnpm" ? "12.0.0\n" : "sha1\n", stderr: "" };
    };
    const up = gitUpdater({ owner: OWNER, token: "t", author: { name: "a", email: "a@b" }, run });
    const r = await up.sync({ repo: "demo-repo", facts: facts(), workflows: false }, { defaultBranch: "main", rebuild: false });
    expect(r.status).toBe("pushed");
    expect(seen).toMatchObject({ cli: false, ci: ci(OLD) });
    expect(seen.pkg).toContain('"package": "template package"');
    expect(cmds.filter((c) => c.startsWith("pnpm install"))).toEqual(["pnpm install --lockfile-only", "pnpm install --lockfile-only --frozen-lockfile"]);
    expect(cmds).toContain(`git push --quiet --force origin HEAD:refs/heads/${SYNC_BRANCH}`);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("gives the token only to git clone, fetch and push of a sync, and no secret to any command", async () => {
    vi.stubEnv("GH_TOKEN", "ghs_parent");
    vi.stubEnv("RELEASE_TRAIN_HASH_KEY", "label-key");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    const calls: { line: string; cmd: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
    const run: RunFn = async (cmd, args, opts) => {
      calls.push({ line: `${cmd} ${args.join(" ")}`, cmd, args, env: opts.env ?? {} });
      if (cmd === "git" && args[0] === "clone") clone(opts.cwd);
      if (cmd === "git" && args[0] === "fetch") return { code: 128, stdout: "", stderr: "no branch" };
      if (cmd === "git" && args[0] === "ls-files") return { code: 0, stdout: tracked, stderr: "" };
      if (cmd === "git" && args[0] === "status") return { code: 0, stdout: " M package.json\n", stderr: "" };
      return { code: 0, stdout: cmd === "pnpm" ? "12.0.0\n" : "sha1\n", stderr: "" };
    };
    const up = gitUpdater({ owner: OWNER, token: "t", author: { name: "a", email: "a@b" }, run });
    const r = await up.sync({ repo: "demo-repo", facts: facts(), workflows: false }, { defaultBranch: "main", rebuild: false });
    expect(r.status).toBe("pushed");
    expect(calls.map((c) => c.line)).toContain("pnpm install --lockfile-only");
    for (const c of calls) {
      expect(Object.keys(c.env).some((key) => key.startsWith("GIT_CONFIG_")), c.line).toBe(needsGitAuth(c.cmd, c.args));
      expect(Object.keys(c.env).filter((key) => CREDENTIAL_NAME.test(key)), c.line).toEqual([]);
      expect(Object.values(c.env).join("\n"), c.line).not.toContain("ghs_parent");
    }
    expect(calls.filter((c) => needsGitAuth(c.cmd, c.args)).map((c) => c.args[0]).sort()).toEqual(["clone", "fetch", "push"]);
  });

  it("gives workflows-denied when GitHub refuses the push of a workflow change", async () => {
    const run: RunFn = async (cmd, args, opts) => {
      if (cmd === "git" && args[0] === "clone") clone(opts.cwd);
      if (cmd === "git" && args[0] === "fetch") return { code: 128, stdout: "", stderr: "" };
      if (cmd === "git" && args[0] === "ls-files") return { code: 0, stdout: tracked, stderr: "" };
      if (cmd === "git" && args[0] === "status") return { code: 0, stdout: " M x\n", stderr: "" };
      if (cmd === "git" && args[0] === "push") return { code: 1, stdout: "", stderr: "refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const up = gitUpdater({ owner: OWNER, token: "t", author: { name: "a", email: "a@b" }, run });
    const r = await up.sync({ repo: "demo-repo", facts: facts(), workflows: true }, { defaultBranch: "main", rebuild: false });
    expect(r.status).toBe("workflows-denied");
  });
});
