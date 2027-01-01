// The sync rule `private-names-secret`: the line that passes the private name list to the shared CI of the template.
// All repository names in these tests are made up, and no test has a value of a secret.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { declaresSecret, passSecret, PRIVATE_NAMES_SECRET, SHARED_CI } from "./caller-secret.ts";
import { PERMISSIONS_WAIT, syncBody, syncRepo, WORKFLOWS_WAIT, type RepoFiles, type SyncFacts } from "./sync.ts";

const OWNER = "example-owner";
/** The shared CI at OLD is older than the step. MID and NEW declare the secret. */
const OLD = "1".repeat(40);
const MID = "2".repeat(40);
const NEW = "3".repeat(40);
const SHARED = `.github/workflows/${SHARED_CI}`;
const CALL = `${OWNER}/template/${SHARED}@`;
const CI = ".github/workflows/ci.yml";
const LINE = `${PRIVATE_NAMES_SECRET}: \${{ secrets.${PRIVATE_NAMES_SECRET} }}`;

const called = (secrets: readonly string[]): string =>
  ["on:", "  workflow_call:", "    inputs:", "      scripts:", "        type: string", ...(secrets.length > 0 ? ["    secrets:", ...secrets.flatMap((s) => [`      ${s}:`, "        required: false"])] : []), "jobs:", "  checks:", "    runs-on: ubuntu-latest", ""].join("\n");
const SHARED_AT: Record<string, string> = { [OLD]: called(["OTHER"]), [MID]: called(["OTHER", PRIVATE_NAMES_SECRET]), [NEW]: called([PRIVATE_NAMES_SECRET]) };

const caller = (sha: string, ...after: string[]): string => ["name: CI", "jobs:", "  # The shared CI", "  ci:", `    uses: ${CALL}${sha} # main`, ...after, "", "  other:", "    runs-on: ubuntu-latest", "    steps:", "      - run: echo", ""].join("\n");
const pass = (text: string) => passSecret({ text, secret: PRIVATE_NAMES_SECRET, call: CALL, declares: async (ref) => (SHARED_AT[ref] === undefined ? null : declaresSecret(SHARED_AT[ref], PRIVATE_NAMES_SECRET)) });
const secretsOf = (text: string, job = "ci"): unknown => (parseYaml(text) as { jobs: Record<string, { secrets?: unknown }> }).jobs[job]?.secrets;
const PASSED = { [PRIVATE_NAMES_SECRET]: `\${{ secrets.${PRIVATE_NAMES_SECRET} }}` };

describe("passSecret", () => {
  it("gives a caller with no secrets block the block after its uses line, and changes no other line", async () => {
    const text = caller(NEW, "    # The inputs", "    with:", "      scripts: test");
    const r = await pass(text);
    expect(r).toMatchObject({ added: ["ci"], stays: [] });
    expect(r.text).toBe(caller(NEW, "    secrets:", `      ${LINE}`, "    # The inputs", "    with:", "      scripts: test"));
    expect(secretsOf(r.text)).toEqual(PASSED);
  });

  it("adds one line at the end of a block of a caller, and keeps the other secrets", async () => {
    const block = ["    secrets:", "      # The token of the tests", "      OTHER: ${{ secrets.OTHER }} # a comment"];
    const r = await pass(caller(NEW, ...block, "    with:", "      scripts: test"));
    expect(r.text).toBe(caller(NEW, ...block, `      ${LINE}`, "    with:", "      scripts: test"));
    expect(secretsOf(r.text)).toEqual({ OTHER: "${{ secrets.OTHER }}", ...PASSED });
  });

  it("changes nothing in a caller that has the line, and in a caller with secrets: inherit", async () => {
    for (const text of [caller(NEW, "    secrets:", `      ${LINE}`), caller(NEW, "    secrets: inherit"), caller(OLD, "    secrets: inherit"), caller(NEW, `    secrets: { ${PRIVATE_NAMES_SECRET}: x }`)]) {
      expect(await pass(text)).toEqual({ text, added: [], stays: [] });
    }
  });

  it("adds no line for a pin that is older than the step, or that is not known", async () => {
    const old = caller(OLD);
    expect(await pass(old)).toEqual({ text: old, added: [], stays: [{ job: "ci", kind: "old-pin", ref: OLD, reason: "the called workflow does not declare the secret" }] });
    const unknown = caller("9".repeat(40));
    expect(await pass(unknown)).toMatchObject({ text: unknown, added: [], stays: [{ job: "ci", kind: "no-read" }] });
  });

  it("gives each call of a file its line, and leaves the other jobs and the comments", async () => {
    const text = [`# ${CALL}${NEW} is the shared CI`, "jobs:", "  a:", `    uses: "${CALL}${NEW}"`, "  b:", `    uses: ${OWNER}/template/.github/workflows/reusable-pages-check.yml@${NEW}`, "  c:", "    needs: a", `    uses: ${CALL}${MID}`, "    if: always()"].join("\n");
    const r = await pass(text);
    expect(r.added).toEqual(["a", "c"]);
    expect(secretsOf(r.text, "a")).toEqual(PASSED);
    expect(secretsOf(r.text, "b")).toBeUndefined();
    expect(secretsOf(r.text, "c")).toEqual(PASSED);
    expect(await pass(r.text)).toEqual({ text: r.text, added: [], stays: [] });
  });

  it("puts the line after an empty key secrets, and after a value of more than one line", async () => {
    expect((await pass(caller(NEW, "    secrets: # none"))).text).toBe(caller(NEW, "    secrets: # none", `      ${LINE}`));
    const folded = ["    secrets:", "      OTHER: >-", "        ${{ secrets.OTHER }}"];
    expect((await pass(caller(NEW, ...folded, "    with:", "      scripts: test"))).text).toBe(caller(NEW, ...folded, `      ${LINE}`, "    with:", "      scripts: test"));
  });

  it("asks for a hand for a form that it cannot change safely", async () => {
    for (const text of [caller(NEW, "    secrets: {}"), caller(NEW, "    secrets: { OTHER: x }"), caller(NEW, "    secrets: other"), caller(NEW, "    secrets: ~"), caller(NEW, "    secrets: null"), `jobs:\n  ci: { uses: "${CALL}${NEW}" }\n`]) {
      expect(await pass(text)).toMatchObject({ text, added: [], stays: [{ job: "ci", kind: "form" }] });
    }
    const broken = `jobs:\n  ci:\n    uses: ${CALL}${NEW}\n   x: [\n`;
    expect(await pass(broken)).toMatchObject({ text: broken, added: [], stays: [{ kind: "form", reason: "the file does not parse as YAML" }] });
  });

  it("asks for a hand in a file that starts only as a called workflow, because its own caller must pass the secret too", async () => {
    for (const on of ["on: workflow_call", "on: [workflow_call]", "on:\n  workflow_call:\n    inputs: {}"]) {
      const text = `${on}\n${caller(NEW)}`;
      expect(await pass(text)).toMatchObject({ text, added: [], stays: [{ job: "ci", kind: "form", reason: expect.stringContaining("its own caller") }] });
    }
    // The ci.yml of a repository also starts on a pull request, and release.yml starts it as a called workflow
    expect((await pass(`on:\n  pull_request:\n  workflow_call:\n${caller(NEW)}`)).added).toEqual(["ci"]);
  });

  it("only inserts lines, one time, for each indent, line end and block (property)", async () => {
    const shape = fc.record({
      step: fc.integer({ min: 1, max: 4 }),
      crlf: fc.boolean(),
      finalBreak: fc.boolean(),
      others: fc.uniqueArray(fc.constantFrom("ALPHA", "BETA", "GAMMA"), { maxLength: 3 }),
      before: fc.boolean(),
      after: fc.boolean(),
      comment: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(shape, async (s) => {
        const pad = (n: number): string => " ".repeat(s.step * n);
        const block = s.others.length > 0 ? [`${pad(2)}secrets:`, ...s.others.map((o) => `${pad(3)}${o}: \${{ secrets.${o} }}`)] : [];
        const lines = ["jobs:", `${pad(1)}ci:`, ...(s.before ? block : []), `${pad(2)}uses: ${CALL}${NEW}`, ...(s.comment ? [`${pad(2)}# a comment`] : []), ...(s.before ? [] : block), ...(s.after ? [`${pad(2)}with:`, `${pad(3)}scripts: test`] : [])];
        const eol = s.crlf ? "\r\n" : "\n";
        const text = lines.join(eol) + (s.finalBreak ? eol : "");
        const r = await pass(text);
        const count = s.others.length > 0 ? 1 : 2;
        const out = r.text.split(eol);
        const at = out.findIndex((l) => l.trim() === LINE);
        expect(at).toBeGreaterThan(0);
        out.splice(at - count + 1, count);
        expect(out.join(eol)).toBe(text);
        expect(secretsOf(r.text)).toEqual({ ...Object.fromEntries(s.others.map((o) => [o, `\${{ secrets.${o} }}`])), ...PASSED });
        expect((await pass(r.text)).text).toBe(r.text);
      }),
      { seed: 1228, numRuns: 200 },
    );
  });
});

describe("the sync rule private-names-secret", () => {
  const mem = (files: Record<string, string>): RepoFiles => ({ paths: Object.keys(files).sort(), read: async (p) => files[p] ?? null });
  const facts = (extra: Partial<SyncFacts> = {}): SyncFacts => ({
    owner: OWNER,
    repo: "demo-repo",
    private: false,
    templateSha: NEW,
    templatePaths: new Set([SHARED]),
    cliVersion: null,
    releaseInFlight: false,
    contains: async () => true,
    readTemplate: async (p) => (p === SHARED ? (SHARED_AT[NEW] ?? null) : null),
    readTemplateAt: async (p, sha) => (p === SHARED ? (SHARED_AT[sha] ?? null) : null),
    ...extra,
  });
  const sync = async (text: string, extra: Partial<SyncFacts> = {}, workflows = true) => {
    const r = await syncRepo(mem({ [CI]: text }), facts(extra), undefined, workflows);
    return { r, rule: r.outcomes.find((o) => o.rule === "private-names-secret"), pins: r.outcomes.find((o) => o.rule === "pins") };
  };

  it("writes the line with a good pin, and a second run changes nothing", async () => {
    const { r, rule } = await sync(caller(NEW));
    expect(rule).toEqual({ rule: "private-names-secret", state: "applied", changes: [`\`${CI}\`: the job \`ci\` passes the secret \`${PRIVATE_NAMES_SECRET}\` to \`${SHARED_CI}\`.`], needs: [], waits: [] });
    expect(r.writes).toEqual({ [CI]: caller(NEW, "    secrets:", `      ${LINE}`) });
    expect(syncBody(r)).toContain("### `private-names-secret`");
    const again = await sync(r.writes[CI] ?? "");
    expect(again.r).toMatchObject({ outcomes: [], writes: {}, fingerprint: "" });
  });

  it("moves an old pin and writes the line in the same change", async () => {
    const { r, rule, pins } = await sync(caller(OLD));
    expect(pins?.state).toBe("applied");
    expect(rule).toMatchObject({ state: "applied", waits: [] });
    expect(r.writes[CI]).toBe(caller(NEW, "    secrets:", `      ${LINE}`));
  });

  it("leaves the pin and the line when the permission gate holds the old pin, and names the old pin", async () => {
    const asks = `${SHARED_AT[NEW] ?? ""}    permissions:\n      actions: write\n`;
    const text = `permissions:\n  contents: read\n${caller(OLD)}`;
    const { r, rule, pins } = await sync(text, { readTemplateAt: async (p, sha) => (p !== SHARED ? null : sha === NEW ? asks : (SHARED_AT[sha] ?? null)) });
    expect(pins).toMatchObject({ state: "held", waits: [PERMISSIONS_WAIT] });
    expect(rule).toMatchObject({ state: "report", changes: [] });
    expect(rule?.waits).toEqual([`The job \`ci\` of \`${CI}\` has an old pin: \`${SHARED_CI}\` at \`1111111\` does not declare \`${PRIVATE_NAMES_SECRET}\`. The line comes with the move of the pin.`]);
    expect(r.writes).toEqual({});
    expect(r.fingerprint).toBe("");
  });

  it("waits with the pin when the App cannot change workflow files", async () => {
    for (const sha of [OLD, NEW]) {
      const { r, rule } = await sync(caller(sha), {}, false);
      expect(rule?.state).toBe("held");
      expect(rule?.waits).toContain(WORKFLOWS_WAIT);
      expect(r.writes).toEqual({});
    }
  });

  it("waits when the train did not read the shared CI, and asks for a hand for a form that it cannot change", async () => {
    const unread = await sync(caller(NEW), { readTemplateAt: async () => null });
    expect(unread.rule).toMatchObject({ state: "report", needs: [] });
    expect(unread.rule?.waits[0]).toContain("the train did not read");
    const form = await sync(caller(NEW, "    secrets: {}"));
    expect(form.rule).toMatchObject({ state: "report", waits: [] });
    expect(form.rule?.needs[0]).toContain(`does not pass \`${PRIVATE_NAMES_SECRET}\``);
    expect(form.r.writes).toEqual({});
  });

  it("leaves a private repository, a repository of unknown visibility, the template, and a run with no reader", async () => {
    const none: Partial<SyncFacts>[] = [{ private: true }, { private: undefined }, { repo: "template" }];
    for (const extra of none) {
      const { r, rule } = await sync(caller(NEW), extra);
      expect(rule).toBeUndefined();
      expect(r.writes).toEqual({});
    }
    const bare = facts();
    delete bare.readTemplate;
    delete bare.readTemplateAt;
    expect((await syncRepo(mem({ [CI]: caller(NEW) }), bare)).writes).toEqual({});
  });
});
