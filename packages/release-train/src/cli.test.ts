import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyHolding, hashKey, NO_RESULT, paceOptions, parseArgs } from "./cli.ts";

/** This function starts `exitWithResult` of cli.ts in a new Node process with a command result, and gives the answer. */
function exitOf(work: string): { status: number | null; stderr: string } {
  const cliUrl = JSON.stringify(new URL("./cli.ts", import.meta.url).href);
  const source = `import { exitWithResult } from ${cliUrl}; import { realClock } from "@mark1russell7/service";\nexitWithResult(${work});`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    timeout: 20_000,
  });
  return { status: r.status, stderr: r.stderr };
}

describe("the exit code of a command", () => {
  it("is the result of the command", () => {
    expect(exitOf("Promise.resolve(3)").status).toBe(3);
    expect(exitOf("Promise.resolve(0)").status).toBe(0);
  });

  it("is 1 with the message when the command throws", () => {
    const r = exitOf(`Promise.reject(new Error("the token is bad"))`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("the token is bad");
  });

  // Train run 43749025226: apply waited on a timer of realClock, Node ended in the wait, and the step was green with no report.
  it("is 1 when the process ends inside a wait that holds no timer", () => {
    const r = exitOf("new Promise((done) => realClock.after(60_000, () => done(0)))");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(NO_RESULT.trim());
  });
});

const workflow = readFileSync(new URL("../../../.github/workflows/train.yml", import.meta.url), "utf8");

/** This function starts the shell of the step "Plan and apply" with a fake `node`, and gives the arguments of the command. */
function argsOfStep(env: Record<string, string>): string[] {
  const block = /name: Plan and apply[\s\S]*?run: \|\n((?: {10}.*\n)+)/.exec(workflow)?.[1];
  if (!block) throw new Error("The workflow has no step Plan and apply.");
  const script = `node() { shift; printf '%s\\n' "$@"; }\n${block.replace(/^ {10}/gm, "")}`;
  const output = execFileSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, LIVE: "true", RELEASE_DISPATCH: "false", CASCADE: "all", SYNC: "true", OWNER: "ex", AUTHOR: "a <a@ex>", WORKFLOWS: "no", ONLY: "", URGENT: "", INPUT_CASCADE: "", INPUT_DRY: "", ...env },
  });
  return output.split("\n").filter(Boolean);
}

describe("parseArgs", () => {
  it("has no urgent names by default", () => {
    expect(parseArgs(["apply"]).urgent).toBeNull();
  });

  it("reads the urgent names, comma-separated and in each --urgent", () => {
    expect(parseArgs(["apply", "--urgent", "@ex/a, @ex/b,", "--urgent", "c"]).urgent).toEqual(["@ex/a", "@ex/b", "c"]);
  });
});

describe("the holds of the command apply", () => {
  const file = (value: unknown): string => {
    const folder = mkdtempSync(join(tmpdir(), "apply-holds-"));
    const path = join(folder, "holds.json");
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const hold = { package: "p", repo: "r", reason: "The owner holds it.", ruling: "https://example.test/r", until: "2026-11-07" };
  const now = new Date("2026-11-05T12:00:00Z");

  it("gets the file from the step of train.yml", () => {
    expect(parseArgs(argsOfStep({ EVENT: "workflow_dispatch", INPUT_DRY: "true" })).holds).toBe("lag-holds.json");
  });

  it("has no hold with no file", () => {
    expect(applyHolding({}, () => undefined)).toEqual([]);
  });

  it("gives the valid holds of the file", () => {
    const lines: string[] = [];
    expect(applyHolding({ holds: file({ holds: [hold] }), now }, (line) => lines.push(line))).toEqual([hold]);
    expect(lines).toEqual([]);
  });

  it("writes a fault, and an expired hold holds nothing", () => {
    const lines: string[] = [];
    expect(applyHolding({ holds: file({ holds: [{ ...hold, until: "2026-11-04" }] }), now }, (line) => lines.push(line))).toEqual([]);
    expect(lines).toEqual(["A fault of the holds: p in r: the date 2026-11-04 of the hold is in the past."]);
  });
});

describe("the urgent input of train.yml", () => {
  it("declares the input, and gives it to the step", () => {
    expect(workflow).toMatch(/workflow_dispatch:[\s\S]*\n {6}urgent:\n[\s\S]*\n {2}repository_dispatch:/);
    expect(workflow).toContain("URGENT: ${{ inputs.urgent }}");
  });

  it("brings the names of a manual start to the options of apply", () => {
    const o = parseArgs(argsOfStep({ EVENT: "workflow_dispatch", INPUT_DRY: "false", URGENT: "@ex/a,@ex/b" }));
    expect(paceOptions(o).urgent).toEqual(["@ex/a", "@ex/b"]);
    expect(o.dryRun).toBe(false);
  });

  it("keeps the default of a manual start: a dry run", () => {
    expect(parseArgs(argsOfStep({ EVENT: "workflow_dispatch", INPUT_DRY: "true", URGENT: "@ex/a" })).dryRun).toBe(true);
  });

  it("writes the names in the title of the run, because a replaced run has no other record of them", () => {
    expect(workflow).toContain("format('Train urgent {0}', inputs.urgent)");
    expect(workflow).toContain("inputs.dry-run && 'Train dry run'");
  });

  it("takes the names of a replaced run only in a live run", () => {
    expect(parseArgs(argsOfStep({ EVENT: "schedule" })).takeReplaced).toBe(true);
    expect(parseArgs(argsOfStep({ EVENT: "repository_dispatch" })).takeReplaced).toBe(true);
    expect(parseArgs(argsOfStep({ EVENT: "workflow_dispatch", INPUT_DRY: "false" })).takeReplaced).toBe(true);
    expect(parseArgs(argsOfStep({ EVENT: "workflow_dispatch", INPUT_DRY: "true" })).takeReplaced).toBe(false);
  });

  it("gives a run from the schedule or a released event no urgent names", () => {
    for (const EVENT of ["schedule", "repository_dispatch"]) expect(parseArgs(argsOfStep({ EVENT })).urgent).toBeNull();
  });
});

/** This function starts the shell of the step "Version fix" with a fake `node`, and gives the arguments of the command. */
function argsOfVersionFix(env: Record<string, string>): string[] {
  const block = /name: Version fix[\s\S]*?run: \|\n((?: {10}.*\n)+)/.exec(workflow)?.[1];
  if (!block) throw new Error("The workflow has no step Version fix.");
  const script = `node() { shift; printf '%s\\n' "$@"; }\n${block.replace(/^ {10}/gm, "")}`;
  const output = execFileSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, OWNER: "ex", AUTHOR: "a <a@ex>", ONLY: "", INPUT_DRY: "", ...env },
  });
  return output.split("\n").filter(Boolean);
}

describe("the step Version fix of train.yml", () => {
  it("changes pull requests from the schedule only when LIVE and VERSION_FIX_LIVE are both true", () => {
    expect(argsOfVersionFix({ EVENT: "schedule", LIVE: "true", VERSION_FIX_LIVE: "false" })).toContain("--dry-run");
    expect(argsOfVersionFix({ EVENT: "schedule", LIVE: "false", VERSION_FIX_LIVE: "true" })).toContain("--dry-run");
    expect(argsOfVersionFix({ EVENT: "schedule", LIVE: "true", VERSION_FIX_LIVE: "true" })).not.toContain("--dry-run");
  });

  it("follows the dry-run input in a start by hand", () => {
    expect(argsOfVersionFix({ EVENT: "workflow_dispatch", INPUT_DRY: "true", LIVE: "true", VERSION_FIX_LIVE: "false" })).toContain("--dry-run");
    expect(argsOfVersionFix({ EVENT: "workflow_dispatch", INPUT_DRY: "false", LIVE: "true", VERSION_FIX_LIVE: "false" })).not.toContain("--dry-run");
  });

  it("does not change the step Plan and apply", () => {
    expect(parseArgs(argsOfStep({ EVENT: "schedule", VERSION_FIX_LIVE: "false" })).takeReplaced).toBe(true);
  });
});

describe("the key of the private-name hashes", () => {
  it("comes from its own secret, not from the private key of the app", () => {
    expect(workflow).toContain("RELEASE_TRAIN_HASH_KEY: ${{ secrets.RELEASE_TRAIN_HASH_KEY }}");
    expect(workflow).not.toContain("RELEASE_TRAIN_HASH_KEY: ${{ secrets.RELEASE_TRAIN_APP_KEY }}");
  });

  it("refuses an empty key in GitHub Actions and a PEM key everywhere", () => {
    expect(hashKey({ RELEASE_TRAIN_HASH_KEY: "a-random-key", GITHUB_ACTIONS: "true" })).toBe("a-random-key");
    // A local run can hash with no key: its output stays on the machine
    expect(hashKey({})).toBe("");
    expect(() => hashKey({ GITHUB_ACTIONS: "true" })).toThrow("RELEASE_TRAIN_HASH_KEY is empty");
    expect(() => hashKey({ GITHUB_ACTIONS: "true", RELEASE_TRAIN_HASH_KEY: "" })).toThrow("RELEASE_TRAIN_HASH_KEY is empty");
    const pem = ["-----BEGIN RSA PRIVATE KEY-----", "MIIE", "-----END RSA PRIVATE KEY-----"].join("\n");
    expect(() => hashKey({ RELEASE_TRAIN_HASH_KEY: pem })).toThrow("PEM private key");
    expect(() => hashKey({ RELEASE_TRAIN_HASH_KEY: pem.replace(" RSA", "") })).toThrow("PEM private key");
  });
});
