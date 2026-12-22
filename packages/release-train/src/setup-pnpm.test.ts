// The sync rule `setup-pnpm`: the move of a step `pnpm/action-setup` to the shared action of the template.
// All repository names in these tests are made up.
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { moveSetupPnpm, SETUP_PNPM_ACTION } from "./setup-pnpm.ts";
import { syncRepo, WORKFLOWS_WAIT, type RepoFiles, type SyncFacts } from "./sync.ts";

const OWNER = "example-owner";
const SHA = "3".repeat(40);
const USES = `${OWNER}/template/${SETUP_PNPM_ACTION}@${SHA}`;
const OLD = `pnpm/action-setup@${"a".repeat(40)}`;
const ROOT = JSON.stringify({ packageManager: "pnpm@12.29.0+sha512.abc" });

const job = (...steps: string[]): string => ["name: CI", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", ...steps, ""].join("\n");
const checkout = "      - uses: actions/checkout@v6";
const move = (text: string, files: Record<string, string> = { "package.json": ROOT }) => moveSetupPnpm({ text, uses: USES, read: async (path) => files[path] ?? null });
const stepsOf = (text: string): Record<string, unknown>[] => (parseYaml(text) as { jobs: { test: { steps: Record<string, unknown>[] } } }).jobs.test.steps;

describe("moveSetupPnpm", () => {
  it("changes the uses line only, and keeps each other line, the comments, the keys of the step and the line ends", async () => {
    const text = job(checkout, `      - uses: ${OLD} # v6.1.1`, "      # a comment", "      - name: pnpm", "        if: github.event_name == 'push'", `        uses: "${OLD}"`, "        env:", "          A: b", "      - run: pnpm install").replaceAll("\n", "\r\n");
    const r = await move(text);
    expect(r).toMatchObject({ moved: 2, stays: [] });
    expect(r.text).toBe(text.replace(`${OLD} # v6.1.1`, `${USES} # main`).replace(`"${OLD}"`, `${USES} # main`));
    expect(await move(r.text)).toEqual({ text: r.text, moved: 0, stays: [] });
  });

  it("drops the inputs that the shared action does not need, and the empty with", async () => {
    const r = await move(job(checkout, `      - uses: ${OLD}`, "        with:", "          # the version of the root", "          version: 12", "          run_install: false", "        timeout-minutes: 5", "      - run: echo"));
    expect(r.text).toBe(job(checkout, `      - uses: ${USES} # main`, "        timeout-minutes: 5", "      - run: echo"));
  });

  it("renames package_json_file, and reads the version from that file", async () => {
    const text = job(checkout, `      - uses: ${OLD}`, "        with:", "          package_json_file: app/package.json", "          version: 11.2.0");
    const r = await move(text, { "package.json": ROOT, "app/package.json": JSON.stringify({ packageManager: "pnpm@11.2.0" }) });
    expect(stepsOf(r.text)[1]).toEqual({ uses: USES, with: { "package-json-file": "app/package.json" } });
  });

  it.each([
    ["another version", ["        with:", "          version: 9"], "its `version` is `9`, and `packageManager` of `package.json` gives `12.29.0`"],
    ["a version from the matrix", ["        with:", "          version: ${{ matrix.pnpm }}"], "its `version` is `${{ matrix.pnpm }}`"],
    ["an install", ["        with:", "          run_install: true"], "the shared action has no input for its `run_install: true`"],
    ["an install with arguments", ["        with:", "          run_install: |", "            - args: [--frozen-lockfile]"], "its input `run_install` has more than one line"],
    ["another folder", ["        with:", "          dest: ~/x"], "the shared action has no input for its `dest: ~/x`"],
    ["a flow map", ["        with: { version: 12 }"], "its `with` is not a block of one input on each line"],
  ])("keeps a step with %s, with the reason", async (_, inputs, reason) => {
    const text = job(checkout, `      - uses: ${OLD}`, ...inputs);
    const r = await move(text);
    expect(r.text).toBe(text);
    expect(r.stays).toEqual([{ line: 7, reason: expect.stringContaining(reason) as string }]);
  });

  it("keeps a step whose version the shared action cannot read", async () => {
    const step = [`      - uses: ${OLD}`, "        with:", "          version: 12"];
    expect((await move(job(...step, checkout))).stays[0]?.reason).toContain("no step before it checks out the repository");
    expect((await move(job("      - uses: actions/checkout@v6", "        with:", "          path: sub", ...step))).stays[0]?.reason).toContain("no step before it checks out");
    for (const files of [{}, { "package.json": "{}" }, { "package.json": "{" }]) expect((await move(job(checkout, ...step), files)).stays[0]?.reason).toContain("has no field `packageManager`");
  });

  it("keeps a step whose outputs the workflow reads, a step in a flow map and a step that starts with its inputs", async () => {
    expect((await move(job(checkout, `      - uses: ${OLD}`, "        id: pnpm", "      - run: echo ${{ steps.pnpm.outputs.dest }}"))).stays[0]?.reason).toBe("the workflow reads the outputs of the step `pnpm`");
    expect((await move(job(checkout, `      - { uses: ${OLD} }`))).stays).toHaveLength(1);
    expect((await move(job(checkout, "      - with:", "          version: 12", `        uses: ${OLD}`))).stays[0]?.reason).toBe("its first key is `with`");
  });

  it("does not change the text of a script or a comment, and does not change a file that is not YAML", async () => {
    const script = job(checkout, "      - run: |", `          echo "- uses: ${OLD}"`, `          - uses: ${OLD}`, `      # - uses: ${OLD}`);
    expect(await move(script)).toEqual({ text: script, moved: 0, stays: [] });
    const broken = `jobs: [\n  uses: ${OLD}\n`;
    expect(await move(broken)).toEqual({ text: broken, moved: 0, stays: [{ line: 1, reason: "the file does not parse as YAML" }] });
  });
});

describe("the sync rule setup-pnpm", () => {
  const CI = ".github/workflows/ci.yml";
  const RELEASE = ".github/workflows/release.yml";
  const text = job(checkout, `      - uses: ${OLD} # v6.1.1`);
  const mem = (files: Record<string, string>): RepoFiles => ({ paths: Object.keys(files).sort(), read: async (p) => files[p] ?? null });
  const facts = (extra: Partial<SyncFacts> = {}): SyncFacts => ({ owner: OWNER, repo: "demo-repo", templateSha: SHA, templatePaths: new Set([SETUP_PNPM_ACTION]), cliVersion: null, releaseInFlight: false, contains: async () => false, ...extra });
  const run = async (files: Record<string, string>, extra?: Partial<SyncFacts>, workflows = true) => {
    const r = await syncRepo(mem(files), facts(extra), undefined, workflows);
    return { writes: r.writes, outcome: r.outcomes.find((o) => o.rule === "setup-pnpm") };
  };

  it("moves the steps of each workflow to the template commit, and a second run changes nothing", async () => {
    const first = await run({ [CI]: text, ".github/workflows/x.yaml": text });
    expect(first.outcome).toMatchObject({ state: "applied", needs: [], waits: [] });
    expect(first.outcome?.changes).toHaveLength(2);
    expect(first.writes[CI]).toBe(job(checkout, `      - uses: ${USES} # main`));
    expect((await run(first.writes)).outcome).toBeUndefined();
  });

  it("changes nothing in the template, or when the template has no such action", async () => {
    for (const extra of [{ repo: "template" }, { templatePaths: new Set<string>() }, { templatePaths: null }]) expect(await run({ [CI]: text }, extra)).toEqual({ writes: {}, outcome: undefined });
  });

  it("keeps release.yml while a version is in flight, and moves the other workflows", async () => {
    const r = await run({ [CI]: text, [RELEASE]: text }, { releaseInFlight: true });
    expect(Object.keys(r.writes)).toEqual([CI]);
    expect(r.outcome?.waits).toEqual(["`.github/workflows/release.yml` keeps `pnpm/action-setup` while a version is in flight."]);
  });

  it("asks for a hand for a step that stays and for a composite action", async () => {
    const action = ["runs:", "  using: composite", "  steps:", `    - uses: ${OLD}`, ""].join("\n");
    const r = await run({ [CI]: job(checkout, `      - uses: ${OLD}`, "        with:", "          standalone: true"), ".github/actions/setup/action.yml": action });
    expect(r.writes).toEqual({});
    expect(r.outcome).toMatchObject({ state: "report", changes: [] });
    expect(r.outcome?.needs).toEqual([expect.stringContaining("`.github/actions/setup/action.yml` uses `pnpm/action-setup`"), expect.stringContaining("`.github/workflows/ci.yml` line 7 keeps `pnpm/action-setup`")]);
  });

  it("waits for the Workflows permission of the App", async () => {
    expect(await run({ [CI]: text }, {}, false)).toMatchObject({ writes: {}, outcome: { state: "held", waits: [WORKFLOWS_WAIT] } });
  });
});
