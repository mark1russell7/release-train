// The sync rule `spaces`: the import policy of each home, from the spaces of canon.
// All repository and package names in these tests are made up.
import { describe, expect, it } from "vitest";
import { importPoliciesFrom, POLICIES_WAIT, SPACES_COMMENT, withSpaces } from "./spaces.ts";
import { syncRepo, type RepoFiles, type SyncFacts } from "./sync.ts";

const OWNER = "example-owner";
const HASH = `sha512-${"A".repeat(86)}==`;

const policy = (extra: Record<string, unknown> = {}) => ({ space: "core", guards: { core: ["ci", "security"], lab: ["ci"] }, packages: { "@demo/lab": "lab", stray: null }, vets: [], ...extra });
const vet = (guards: string[]) => ({ package: "@demo/lab", version: "1.0.0", integrity: HASH, guards });

const config = (call: string): string => ['import { boundaries, type Config } from "@mark1russell7/boundaries";', "", `const config: Config = ${call};`, "export default config;", ""].join("\n");
const lock = (version: string): string => ["lockfileVersion: '9.0'", "", "packages:", "", `  '@mark1russell7/boundaries@${version}':`, `    resolution: {integrity: ${HASH}}`, "", "  '@demo/lab@1.0.0':", `    resolution: {integrity: ${HASH}}`, ""].join("\n");

const home = (more: Record<string, string> = {}): Record<string, string> => ({
  ".dependency-cruiser.ts": config("boundaries(import.meta.dirname)"),
  "package.json": JSON.stringify({ name: "demo", private: true, devDependencies: { "@demo/lab": "^1.0.0" } }),
  "packages/a/package.json": JSON.stringify({ name: "@demo/a", dependencies: { other: "^1.0.0" }, devDependencies: { "@demo/lab": "^1.0.0" } }),
  "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
  "pnpm-lock.yaml": lock("0.4.2"),
  ...more,
});

const mem = (files: Record<string, string>): RepoFiles => ({ paths: Object.keys(files).sort(), read: async (path) => files[path] ?? null });

/** The outcome of the rule for the repository `Demo-Repo`, and the changed files. */
async function run(files: Record<string, string>, policies: unknown = { "example-owner/demo-repo": policy() }, extra: Partial<SyncFacts> = {}) {
  const facts: SyncFacts = { owner: OWNER, repo: "Demo-Repo", templateSha: "3".repeat(40), templatePaths: null, cliVersion: null, releaseInFlight: false, contains: async () => false, importPolicies: importPoliciesFrom(policies), ...extra };
  const result = await syncRepo(mem(files), facts);
  return { writes: result.writes, outcome: result.outcomes.find((each) => each.rule === "spaces") };
}

describe("the rule spaces", () => {
  it("writes the policy of the repository, turns on the option, and changes nothing in the next run", async () => {
    const { writes, outcome } = await run(home());
    expect(outcome?.state).toBe("applied");
    expect(Object.keys(writes).sort()).toEqual([".dependency-cruiser.ts", "spaces.json"]);
    expect(JSON.parse(writes["spaces.json"] ?? "")).toEqual({ $comment: SPACES_COMMENT, ...policy() });
    expect(writes[".dependency-cruiser.ts"]).toBe(config("boundaries(import.meta.dirname, { spaces })").replace("boundaries\";\n", 'boundaries";\nimport spaces from "./spaces.json" with { type: "json" };\n'));
    expect(await run({ ...home(), ...writes })).toEqual({ writes: {}, outcome: undefined });
  });

  it("writes only the policy when the policy changes later", async () => {
    const first = await run(home());
    const next = { "example-owner/demo-repo": policy({ vets: [vet(["security"])] }) };
    const { writes } = await run({ ...home(), ...first.writes }, next);
    expect(Object.keys(writes)).toEqual(["spaces.json"]);
    expect(JSON.parse(writes["spaces.json"] ?? "")).toMatchObject({ vets: [vet(["security"])] });
  });

  it("reads the policy of the account of the repository", async () => {
    const policies = { "other-owner/demo-repo": policy() };
    expect((await run(home(), policies)).outcome).toBeUndefined();
    expect((await run(home(), policies, { account: "Other-Owner" })).outcome?.state).toBe("applied");
  });

  it("changes nothing with no policies, with no policy of the repository, and with no boundaries config", async () => {
    const { ".dependency-cruiser.ts": _config, ...bare } = home();
    expect((await run(home(), {}, { importPolicies: undefined })).outcome).toBeUndefined();
    expect((await run(home(), {})).outcome).toBeUndefined();
    expect((await run(bare)).outcome).toBeUndefined();
  });

  it("waits when the run did not read the policies, and only in a repository with a boundaries config", async () => {
    const { ".dependency-cruiser.ts": _config, ...bare } = home();
    const { writes, outcome } = await run(home(), {}, { importPolicies: null });
    expect(writes).toEqual({});
    expect(outcome).toMatchObject({ state: "report", waits: [POLICIES_WAIT] });
    expect((await run(bare, {}, { importPolicies: null })).outcome).toBeUndefined();
  });

  it("asks for a hand when the policy of the repository has a wrong form", async () => {
    const { writes, outcome } = await run(home(), { "example-owner/demo-repo": policy({ vets: [{ package: "@demo/lab", version: "1.0.0" }] }) });
    expect(writes).toEqual({});
    expect(outcome?.needs.join()).toContain("has a wrong form");
  });

  it("does not examine a package of the workspace, also when the policy examines each package", async () => {
    const each = { "example-owner/demo-repo": policy({ packages: { "*": null } }) };
    const files = (dependencies: Record<string, string>) =>
      home({ "packages/a/package.json": JSON.stringify({ name: "@demo/a", dependencies }), "packages/b/package.json": JSON.stringify({ name: "@demo/b" }) });
    expect((await run(files({ "@demo/b": "workspace:*" }), each)).outcome?.state).toBe("applied");
    expect((await run(files({ "@demo/b": "workspace:*", stray: "1.0.0" }), each)).outcome?.needs.join()).toContain("refuses a dependency: `@demo/a` depends on `stray`.");
  });

  it("waits for the first version of boundaries with the option", async () => {
    const { writes, outcome } = await run(home({ "pnpm-lock.yaml": lock("0.4.1") }));
    expect(writes).toEqual({});
    expect(outcome?.waits.join()).toContain("to 0.4.2 or later. The lockfile has 0.4.1");
    expect((await run(home({ "pnpm-lock.yaml": "" }))).outcome?.waits.join()).toContain("The lockfile has no version of it");
  });

  it.each(["dependencies", "peerDependencies", "optionalDependencies"])("holds for a less strict package in the %s of a workspace package", async (field) => {
    const files = home({ "packages/a/package.json": JSON.stringify({ name: "@demo/a", [field]: { "@demo/lab": "^1.0.0", stray: "1.0.0" } }) });
    const { writes, outcome } = await run(files);
    expect(writes).toEqual({});
    expect(outcome?.state).toBe("held");
    expect(outcome?.needs.join()).toContain("`@demo/a` depends on `@demo/lab`, `@demo/a` depends on `stray`");
  });

  it("applies when a vet permits the version, and holds when the vet misses a guard", async () => {
    const files = home({ "packages/a/package.json": JSON.stringify({ name: "@demo/a", dependencies: { "@demo/lab": "^1.0.0" } }) });
    const withVet = (guards: string[]) => ({ "example-owner/demo-repo": policy({ vets: [vet(guards)] }) });
    expect((await run(files, withVet(["security"]))).outcome?.state).toBe("applied");
    expect((await run(files, withVet(["ci"]))).outcome?.state).toBe("held");
  });

  it("asks for a hand when it cannot change the config", async () => {
    const { writes, outcome } = await run(home({ ".dependency-cruiser.ts": config('boundaries(import.meta.dirname, { spaces: { space: "own" } })') }));
    expect(writes).toEqual({});
    expect(outcome?.needs.join()).toContain("`.dependency-cruiser.ts`");
  });
});

describe("withSpaces", () => {
  const added = (call: string): string => config(call).replace('boundaries";\n', 'boundaries";\nimport spaces from "./spaces.json" with { type: "json" };\n');

  it.each([
    ["no options", "boundaries(root)", "boundaries(root, { spaces })"],
    ["options on one line", 'boundaries(import.meta.dirname, { cycles: "error" })', 'boundaries(import.meta.dirname, { spaces, cycles: "error" })'],
    ["options on many lines", 'boundaries(import.meta.dirname, {\n  // A comment.\n  cycles: "error",\n})', 'boundaries(import.meta.dirname, {\n  spaces,\n  // A comment.\n  cycles: "error",\n})'],
  ])("adds the option to a call with %s", (_name, before, after) => {
    expect(withSpaces(config(before))).toBe(added(after));
    expect(withSpaces(config(before).replaceAll("\n", "\r\n"))).toBe(added(after).replaceAll("\n", "\r\n"));
    expect(withSpaces(added(after))).toBe(added(after));
  });

  it("does not read a call in a comment", () => {
    const comment = "// `boundaries(root)` gives the rules of the spaces.\n";
    expect(withSpaces(comment + config("boundaries(root)"))).toBe(comment + added("boundaries(root, { spaces })"));
  });

  it.each([
    ["two calls", "[boundaries(root)];\nconst more = boundaries(root)"],
    ["no call", "{}"],
    ["options from a value", "boundaries(root, options)"],
  ])("gives null for %s", (_name, call) => {
    expect(withSpaces(config(call))).toBeNull();
  });
});

describe("importPoliciesFrom", () => {
  it("gives null for each policy that boundaries cannot use, and for a value that is not an object", () => {
    const bad = { list: [], space: { ...policy(), space: 1 }, guards: policy({ guards: { core: "ci" } }), unknown: policy({ space: "gone" }), packages: policy({ packages: { a: 1 } }), vet: policy({ vets: [{ package: "a" }] }) };
    const read = importPoliciesFrom({ ...bad, good: policy() });
    expect([...(read ?? [])].filter(([, each]) => each !== null)).toEqual([["good", policy()]]);
    expect([...(read?.keys() ?? [])]).toEqual([...Object.keys(bad), "good"]);
    expect(importPoliciesFrom("text")).toBeNull();
  });
});
