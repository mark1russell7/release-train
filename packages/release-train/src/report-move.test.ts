import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lockedReports, moveReports, reportMoveSummary, rangeAction, REPORT_RANGE, setRange } from "./report-move.ts";
import type { ReportMove } from "./report-move.ts";
import { startCommand } from "./workspace.ts";
import type { RunFn } from "./workspace.ts";

const DEP = "@mark1russell7/api-report";
const REPORT = "test/api/public-api.txt";
const OLD = readFileSync(new URL("./report-form.old.txt", import.meta.url), "utf8");
const NEW = readFileSync(new URL("./report-form.new.txt", import.meta.url), "utf8");
/** The new report with no export `parse`. */
const REMOVED = NEW.replace("parse: a-parser#parse (external)\n", "");
/** The new report with one more export. */
const ADDED = NEW.replace("Alpha: .#Alpha\n", "Alpha: .#Alpha\nAlso: .#Alpha\n");

/** The lockfile. `more` is the folder of a second package that names api-report. */
const lock = (version: string, other = "1.0.0", more?: string): string => `lockfileVersion: '9.0'
importers:
  .:
    devDependencies:
      '${DEP}':
        specifier: ^${version}
        version: ${version}
      vitest:
        specifier: ^1.0.0
        version: ${other}
${more === undefined ? "" : `  ${more}:\n    dependencies:\n      '${DEP}':\n        specifier: ^${version}\n        version: ${version}\n`}`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "report-move-"));
});
afterEach(() => rmSync(dir, { recursive: true }));

const put = (file: string, text: string): void => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
};
const read = (file: string): string => readFileSync(join(dir, file), "utf8");
const git = (...args: string[]): Promise<unknown> => startCommand("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, env: process.env });

/** The parts of a repository that a test changes. */
interface Shape {
  readonly range?: string;
  readonly version?: string;
  readonly manager?: string | null;
  readonly changesets?: Record<string, string> | null;
  readonly more?: Record<string, string>;
  /** The root script `release-train:update`, when the repository has one. */
  readonly update?: string;
}

/** This function makes a repository with one package and commits it. */
async function repository({ range = "^0.5.3", version = "0.4.2", manager = "pnpm@12.30.1+sha512.abc", changesets = {}, more = {}, update }: Shape = {}): Promise<void> {
  put("package.json", `${JSON.stringify({ name: "@ex/one", version, ...(manager === null ? {} : { packageManager: manager }), scripts: { build: "tsdown", "check:api": "api-report check .", ...(update === undefined ? {} : { "release-train:update": update }) }, devDependencies: { [DEP]: range, vitest: "^1.0.0" } }, null, 2)}\n`);
  put("pnpm-lock.yaml", lock("0.5.40"));
  put(REPORT, OLD);
  put("src/index.ts", "export {};\n");
  if (changesets !== null) for (const [file, text] of Object.entries({ "config.json": "{}\n", "README.md": "Changesets\n", ...changesets })) put(`.changeset/${file}`, text);
  for (const [file, text] of Object.entries(more)) put(file, text);
  await git("init", "-q");
  await git("add", "-A");
  await git("commit", "-q", "-m", "start");
}

/** This function gives a runner that starts git, and answers for the package manager. `after` is the report that `update` writes. */
function runner(after = NEW, answers: Record<string, () => { code: number; stdout: string; stderr: string } | void> = {}): { run: RunFn; calls: string[]; envs: NodeJS.ProcessEnv[] } {
  const calls: string[] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const run: RunFn = async (cmd, args, opts) => {
    if (cmd === "git") return startCommand(cmd, args, opts);
    const call = [cmd, ...args].join(" ");
    calls.push(call);
    envs.push(opts.env);
    const answer = answers[call]?.();
    if (answer !== undefined) return answer;
    if (call === "pnpm --version") return { code: 0, stdout: "12.30.1\n", stderr: "" };
    if (call === "pnpm install --lockfile-only" && answers[call] === undefined) put("pnpm-lock.yaml", lock("0.7.3"));
    if (call === "pnpm exec api-report update .") put(REPORT, after);
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls, envs };
}
const move = (run: RunFn, env: NodeJS.ProcessEnv = process.env): Promise<ReportMove> => moveReports({ dir, range: REPORT_RANGE }, { run, env });

describe("the move of one checkout", () => {
  it("writes the range, the lockfile, the report and an empty change note, and runs the check", async () => {
    await repository();
    const { run, calls } = runner();
    const result = await move(run);
    expect(result).toMatchObject({ status: "moved", manager: "pnpm@12.30.1", locked: { from: ["0.5.40"], to: ["0.7.3"] }, otherLocks: [], findings: [], restored: [], left: [], note: { kind: "empty" } });
    expect(result.reports).toMatchObject([{ file: REPORT, package: "@ex/one", version: "0.4.2", formMoved: true, realLines: [], changes: [], needed: "none" }]);
    expect(result.reports[0]?.formLines.length).toBeGreaterThan(5);
    expect(calls).toEqual(["pnpm --version", "pnpm install --lockfile-only", "pnpm install --frozen-lockfile --ignore-scripts", "pnpm run build", "pnpm exec api-report update .", "pnpm run check:api"]);
    expect(JSON.parse(read("package.json")).devDependencies).toEqual({ [DEP]: "^0.7.3", vitest: "^1.0.0" });
    expect(read(result.note?.file ?? "")).toMatch(/^---\n---\n\n.+\n$/);
    expect(reportMoveSummary(result)).toContain("No report has a real change");
  });

  it("gives a removed export that no release named as a finding, with the package, the version and a MINOR note", async () => {
    await repository();
    const result = await move(runner(REMOVED).run);
    expect(result.findings).toEqual([{ package: "@ex/one", version: "0.4.2", file: REPORT, needed: "minor", pending: "none", changes: [{ change: "removed", subpath: ".", name: "parse" }] }]);
    expect(result.note?.kind).toBe("named");
    expect(read(result.note?.file ?? "")).toMatch(/^---\n"@ex\/one": minor\n---\n/);
    expect(reportMoveSummary(result)).toContain("- @ex/one 0.4.2 needs a MINOR bump: removed `parse` of `.`.");
  });

  it("takes the bump of a pending changeset, and names a pending bump that is too small", async () => {
    await repository({ changesets: { "a.md": '---\n"@ex/one": minor\n---\n\nText\n' } });
    expect(await move(runner(REMOVED).run)).toMatchObject({ findings: [], note: { kind: "empty" }, reports: [{ pending: "minor", needed: "minor" }] });
    rmSync(dir, { recursive: true });
    mkdirSync(dir);
    await repository({ changesets: { "a.md": '---\n"@ex/one": patch\n---\n\nText\n' } });
    expect(await move(runner(REMOVED).run)).toMatchObject({ findings: [{ pending: "patch", needed: "minor" }] });
  });

  it("gives an added export a PATCH before 1.0.0 and a MINOR after it", async () => {
    await repository();
    expect(await move(runner(ADDED).run)).toMatchObject({ findings: [{ needed: "patch", changes: [{ change: "added", name: "Also" }] }] });
    rmSync(dir, { recursive: true });
    mkdirSync(dir);
    await repository({ version: "1.4.0" });
    expect(await move(runner(ADDED).run)).toMatchObject({ findings: [{ needed: "minor" }] });
  });

  it("writes no note in a repository with no Changesets", async () => {
    await repository({ changesets: null });
    expect(await move(runner().run)).toMatchObject({ status: "moved", note: null });
  });

  it("restores a file of code that the build changes, and names a new file", async () => {
    await repository();
    const { run } = runner(NEW, { "pnpm run build": () => (put("src/index.ts", "changed\n"), put("made.txt", "x"), undefined) });
    expect(await move(run)).toMatchObject({ status: "moved", restored: ["src/index.ts"], left: ["made.txt"] });
    expect(read("src/index.ts")).toBe("export {};\n");
  });

  it("starts the script release-train:update between the install and the build, and keeps the files that it writes", async () => {
    await repository({ update: "node wraps.ts", more: { "src/manifest.ts": "0.5.40\n" } });
    const { run, calls } = runner(NEW, {
      "pnpm run release-train:update": () => (put("src/manifest.ts", "0.7.3\n"), put("src/added.ts", "new\n"), undefined),
      "pnpm run build": () => (put("src/index.ts", "changed\n"), put("made.txt", "x"), undefined),
    });
    const result = await move(run);
    expect(calls.slice(1, 5)).toEqual(["pnpm install --lockfile-only", "pnpm install --frozen-lockfile --ignore-scripts", "pnpm run release-train:update", "pnpm run build"]);
    expect(result).toMatchObject({ status: "moved", updated: ["src/manifest.ts", "src/added.ts"], restored: ["src/index.ts"], left: ["made.txt"] });
    expect(read("src/manifest.ts")).toBe("0.7.3\n");
    expect(reportMoveSummary(result)).toContain("wrote these files: `src/manifest.ts`, `src/added.ts`");
  });

  it("gives a file of the script its text again after a build that changes, removes or makes it", async () => {
    await repository({ update: "node wraps.ts", more: { "src/a.ts": "0.5.40\n", "src/b.ts": "0.5.40\n", "src/old.ts": "old\n" } });
    const { run } = runner(NEW, {
      "pnpm run release-train:update": () => (put("src/a.ts", "0.7.3\n"), put("src/b.ts", "0.7.3\n"), rmSync(join(dir, "src/old.ts")), undefined),
      "pnpm run build": () => (put("src/a.ts", "0.5.40\n"), rmSync(join(dir, "src/b.ts")), put("src/old.ts", "old\n"), undefined),
    });
    expect(await move(run)).toMatchObject({ status: "moved", updated: ["src/a.ts", "src/b.ts", "src/old.ts"], restored: ["src/a.ts", "src/b.ts", "src/old.ts"] });
    expect([read("src/a.ts"), read("src/b.ts"), existsSync(join(dir, "src/old.ts"))]).toEqual(["0.7.3\n", "0.7.3\n", false]);
  });

  it("raises each package.json of a workspace that names it, and names another lock change", async () => {
    await repository({ more: { "pnpm-lock.yaml": lock("0.5.40", "1.0.0", "packages/a"), "test/broken/package.json": "{ no JSON", "packages/a/package.json": `{\n\t"name": "@ex/a",\n\t"dependencies": { "${DEP}" : "~0.6.1" }\n}\n` } });
    const { run } = runner(NEW, { "pnpm install --lockfile-only": () => put("pnpm-lock.yaml", lock("0.7.3", "1.2.0", "packages/a")) });
    const result = await move(run);
    expect(result.ranges.map((item) => item.file)).toEqual(["package.json", "packages/a/package.json"]);
    expect(read("packages/a/package.json")).toBe(`{\n\t"name": "@ex/a",\n\t"dependencies": { "${DEP}" : "^0.7.3" }\n}\n`);
    expect(result.otherLocks).toEqual([{ path: "", dep: "vitest", from: "1.0.0", to: "1.2.0" }]);
  });

  it("does not read the package.json of a test as a package, and names it", async () => {
    const files = Object.fromEntries(["workspace:*", "^0.5.3"].map((spec, at) => [`test/fixtures/${at}/package.json`, JSON.stringify({ dependencies: { [DEP]: spec } })]));
    await repository({ more: files });
    const result = await move(runner().run);
    expect(result).toMatchObject({ status: "moved", outside: Object.keys(files) });
    for (const [file, text] of Object.entries(files)) expect(read(file)).toBe(text);
    expect(reportMoveSummary(result)).toContain("`test/fixtures/0/package.json`");
  });

  it("starts the check itself when the repository has no script for it", async () => {
    await repository();
    put("package.json", read("package.json").replace('"check:api"', '"other"'));
    await git("commit", "-q", "-a", "-m", "no script");
    const { run, calls } = runner();
    await move(run);
    expect(calls.at(-1)).toBe("pnpm exec api-report check");
  });

  it("gives no token of the caller to a command of the checkout", async () => {
    await repository();
    const { run, envs } = runner();
    await move(run, { PATH: process.env["PATH"], GH_TOKEN: "example", NPM_TOKEN: "example", HOME: "/home/example" });
    expect(envs.length).toBeGreaterThan(3);
    for (const env of envs) {
      expect(Object.keys(env).filter((name) => /TOKEN/.test(name))).toEqual([]);
      expect(env).toMatchObject({ CI: "true", HOME: "/home/example" });
    }
  });
});

describe("a checkout that the tool does not move", () => {
  const unchanged = async (): Promise<string> => (await startCommand("git", ["status", "--porcelain"], { cwd: dir, env: process.env })).stdout;

  it.each<[string, Shape, string]>([
    ["the home of api-report", { range: "workspace:*" }, "holds api-report itself"],
    ["a catalog", { range: "catalog:" }, "is not a range"],
    ["no version of the package manager", { manager: null }, "names no version of pnpm"],
    ["another package manager", { manager: "yarn@4.0.0" }, "names no version of pnpm"],
  ])("gives the reason and changes nothing: %s", async (_name, shape, reason) => {
    await repository(shape);
    const { run } = runner();
    const result = await move(run);
    expect(result.status).toBe("unfit");
    expect(result.reason).toContain(reason);
    expect(await unchanged()).toBe("");
  });

  it("stops for a checkout with changes, with no lockfile and with no api-report", async () => {
    await repository();
    put("src/index.ts", "work\n");
    expect(await move(runner().run)).toMatchObject({ status: "unfit", reason: expect.stringContaining("has changes") });
    rmSync(join(dir, "pnpm-lock.yaml"));
    expect(await move(runner().run)).toMatchObject({ status: "unfit", reason: expect.stringContaining("no lockfile") });
    rmSync(join(dir, "package.json"));
    expect(await move(runner().run)).toMatchObject({ status: "unfit", reason: expect.stringContaining("no package.json") });
  });

  it("does not move a repository that uses api-report only as a library of one package", async () => {
    await repository({ more: { "pnpm-lock.yaml": lock("0.5.40", "1.0.0", "packages/site"), "packages/site/package.json": JSON.stringify({ name: "@ex/site", dependencies: { [DEP]: "^0.5.3" } }) } });
    put("package.json", read("package.json").replace(`"${DEP}": "^0.5.3",`, ""));
    await git("commit", "-q", "-a", "-m", "library");
    expect(await move(runner().run)).toMatchObject({ status: "unfit", reason: expect.stringContaining("the root package.json does not name api-report"), ranges: [] });
    expect(await unchanged()).toBe("");
  });

  it("tells that each range has the version", async () => {
    await repository({ range: "^0.7.3" });
    const { run, calls } = runner();
    expect(await move(run)).toMatchObject({ status: "already" });
    expect(calls).toEqual([]);
  });

  it("stops before a change when the computer starts another version of the package manager", async () => {
    await repository();
    const { run } = runner(NEW, { "pnpm --version": () => ({ code: 0, stdout: "11.0.0\n", stderr: "" }) });
    expect(await move(run)).toMatchObject({ status: "failed", step: "pnpm --version", reason: expect.stringContaining("12.30.1") });
    expect(await unchanged()).toBe("");
  });

  it.each(["pnpm run release-train:update", "pnpm run build", "pnpm run check:api"])("gives the failed command and its error lines: %s", async (step) => {
    await repository({ update: "node wraps.ts" });
    const { run } = runner(NEW, { [step]: () => ({ code: 1, stdout: "one\n", stderr: "error: the type is missing\n" }) });
    const result = await move(run);
    expect(result).toMatchObject({ status: "failed", step, reason: "error: the type is missing" });
    expect(reportMoveSummary(result)).toContain(step);
  });
});

describe("the text of a range", () => {
  it("changes only the range, for each format of the file", () => {
    const text = fc.record({
      indent: fc.constantFrom("", " ", "  ", "\t"),
      from: fc.constantFrom("^0.5.3", "0.5.40", "~0.6.0"),
      before: fc.dictionary(fc.stringMatching(/^[a-z]{1,6}$/), fc.constantFrom("^0.5.3", "^1.0.0", DEP), { maxKeys: 4 }),
      end: fc.constantFrom("", "\n"),
      types: fc.constantFrom(["devDependencies"] as const, ["dependencies", "devDependencies"] as const, ["devDependencies", "dependencies"] as const),
    });
    fc.assert(
      fc.property(text, ({ indent, from, before, end, types }) => {
        const manifest = { description: DEP, ...Object.fromEntries(types.map((type) => [type, { ...before, [DEP]: from }])) };
        const source = `${JSON.stringify(manifest, null, indent)}${end}`;
        const result = setRange(source, types.map((type) => ({ type, from, to: "^0.7.3" })));
        const wanted = { description: DEP, ...Object.fromEntries(types.map((type) => [type, { ...before, [DEP]: "^0.7.3" }])) };
        expect(result).toBe(`${JSON.stringify(wanted, null, indent)}${end}`);
      }),
      { seed: seedOf("release-train report-move range"), numRuns: 300 },
    );
  });

  it("gives null when the file does not hold the range", () => {
    expect(setRange(`{"devDependencies":{"${DEP}":"^0.6.0"}}`, [{ type: "devDependencies", from: "^0.5.3", to: "^0.7.3" }])).toBeNull();
  });

  it("keeps a range at or over the version, and moves a lower one", () => {
    expect(["^0.5.3", "0.7.2", ">=0.5"].map((spec) => rangeAction(spec, "^0.7.3"))).toEqual(["move", "move", "move"]);
    expect(["^0.7.3", "0.7.4", "^1.0.0"].map((spec) => rangeAction(spec, "^0.7.3"))).toEqual(["keep", "keep", "keep"]);
  });

  it("gives the locked versions in the order of the versions", () => {
    expect(lockedReports({ "": { [DEP]: "0.7.3" }, a: { [DEP]: "0.5.40" }, b: { [DEP]: "0.5.40" }, c: { vitest: "1.0.0" } })).toEqual(["0.5.40", "0.7.3"]);
  });
});
