// All repository and package names in these tests are made up. No test uses the network.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAccounts } from "./accounts.ts";
import { parseArgs, runReportMove } from "./cli.ts";
import { REPORT_RANGE } from "./report-move.ts";
import { callReportList, callReportMove } from "./reports-procedure.ts";
import { captureSignals } from "./fixtures/telemetry.ts";
import type { Capture } from "./fixtures/telemetry.ts";
import type { RunFn } from "./workspace.ts";

const REPORT = "test/api/public-api.txt";
const OLD = readFileSync(new URL("./report-form.old.txt", import.meta.url), "utf8");
const NEW = readFileSync(new URL("./report-form.new.txt", import.meta.url), "utf8");
const REMOVED = NEW.replace("parse: a-parser#parse (external)\n", "");
const lock = (version: string): string => `importers:\n  .:\n    devDependencies:\n      '@mark1russell7/api-report':\n        specifier: x\n        version: ${version}\n`;

let dir: string;
let capture: Capture;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "reports-procedure-"));
  mkdirSync(join(dir, "test/api"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@ex/one", version: "0.4.2", packageManager: "pnpm@12.30.1", devDependencies: { "@mark1russell7/api-report": "^0.5.3" } }));
  writeFileSync(join(dir, "pnpm-lock.yaml"), lock("0.5.40"));
  writeFileSync(join(dir, REPORT), OLD);
  capture = captureSignals();
});
afterEach(() => {
  capture.stop();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true });
});

/** This function answers each command of the move. `after` is the report of the new version, or null for a failed build. */
const runner = (after: string | null): RunFn => async (cmd, args) => {
  const call = [cmd, ...args].join(" ");
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  if (call === "git ls-files") return ok(`package.json\npnpm-lock.yaml\n${REPORT}\n`);
  if (call === "git diff --name-only") return ok(`package.json\npnpm-lock.yaml\n${REPORT}\n`);
  if (call === "pnpm --version") return ok("12.30.1\n");
  if (call === "pnpm install --lockfile-only") writeFileSync(join(dir, "pnpm-lock.yaml"), lock("0.7.3"));
  if (call.endsWith("run build") && after === null) return { code: 2, stdout: "", stderr: "error: no type\n" };
  if (call === "pnpm exec api-report update" && after !== null) writeFileSync(join(dir, REPORT), after);
  return ok();
};
const move = (after: string | null) => callReportMove({ dir, range: REPORT_RANGE }, { run: runner(after) });
const texts = (): [unknown, unknown, string | null][] => capture.records.map(({ record, span }) => [record.severityText, record.body, span]);

describe("the telemetry of train.reports.move", () => {
  it("makes one span for the call and one for each command inside it, with the counts", async () => {
    expect(await move(NEW)).toMatchObject({ status: "moved", findings: [] });
    const [call, ...commands] = capture.spans;
    expect(call).toMatchObject({ parent: null, ended: true, attributes: { "release_train.move.status": "moved", "release_train.move.reports": 1, "release_train.move.lines.real": 0, "release_train.move.findings": 0 } });
    expect(call?.name).toContain("train.reports.move");
    expect(commands.length).toBeGreaterThan(7);
    expect(commands.every((span) => span.ended && span.parent === call?.name && span.attributes["process.exit.code"] === 0)).toBe(true);
    // A folder of the computer is not a part of a span
    expect(JSON.stringify(capture.spans)).not.toContain(dir);
    expect(capture.points.filter((point) => point.metric === "release_train.report_moves")).toEqual([{ metric: "release_train.report_moves", value: 1, attributes: { status: "moved" } }]);
    expect(capture.points.filter((point) => point.metric === "release_train.procedure.duration")).toMatchObject([{ attributes: { "rpc.method": "train.reports.move", outcome: "ok" } }]);
    expect(texts()).toEqual([["INFO", "The move of api-report ended.", call?.name]]);
  });

  it("gives a finding a count and a warning in the trace of the call", async () => {
    await move(REMOVED);
    expect(capture.points).toContainEqual({ metric: "release_train.report_findings", value: 1, attributes: {} });
    expect(capture.records[0]).toMatchObject({ span: capture.spans[0]?.name, record: { severityText: "WARN", attributes: { "release_train.package": "@ex/one", "release_train.package.version": "0.4.2", "release_train.bump.needed": "minor" } } });
  });

  it("gives a failed command an error span and an error record", async () => {
    expect(await move(null)).toMatchObject({ status: "failed" });
    expect(capture.spans.at(-1)).toMatchObject({ ended: true, status: { code: 2 }, attributes: { "process.exit.code": 2 } });
    expect(capture.records.at(-1)?.record).toMatchObject({ severityText: "ERROR", attributes: { "exception.message": "error: no type" } });
    expect(capture.points).toContainEqual({ metric: "release_train.report_moves", value: 1, attributes: { status: "failed" } });
  });
});

describe("the telemetry of train.reports.list", () => {
  const input = { owner: "example-owner", target: "0.7.0", publicOnly: false };
  const accounts = runAccounts("example-owner", "example-token");

  it("gives a value for each state and names no repository", async () => {
    const fetch = async (url: unknown): Promise<Response> =>
      new Response(JSON.stringify(String(url).endsWith("/graphql") ? { data: { repository: null } } : [{ name: "hidden-name", private: true, fork: false, archived: false, default_branch: "main", owner: { login: "example-owner" } }]));
    await callReportList(input, { accounts, fetch });
    expect(capture.points.filter((point) => point.metric === "release_train.report_repositories").map((point) => [point.attributes["state"], point.value])).toEqual([["open", 0], ["moved", 0], ["home", 0], ["none", 0], ["unread", 1]]);
    expect(capture.spans[0]).toMatchObject({ ended: true, attributes: { "release_train.reports.unread": 1 } });
    expect(texts()).toEqual([["WARN", "The list of the locked api-report versions ended.", capture.spans[0]?.name]]);
    expect(JSON.stringify([capture.spans, capture.points, capture.records])).not.toContain("hidden-name");
  });

  it("gives a failed call the outcome error", async () => {
    await expect(callReportList(input, { accounts, fetch: async () => new Response("{}", { status: 401 }) })).rejects.toThrow("401");
    expect(capture.spans[0]).toMatchObject({ ended: true, status: { code: 2 } });
    expect(capture.points).toMatchObject([{ metric: "release_train.procedure.duration", attributes: { "rpc.method": "train.reports.list", outcome: "error" } }]);
  });
});

describe("the command report-move", () => {
  const run = async (after: string | null, more: string[] = []): Promise<[number, string]> => {
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((text) => (out.push(String(text)), true));
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    return [await runReportMove(parseArgs(["report-move", "--dir", dir, ...more]), { run: runner(after) }), out.join("")];
  };

  it("gives 0 for a move with no finding, and writes the result as JSON", async () => {
    const [code, out] = await run(NEW, ["--json"]);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ status: "moved", locked: { from: ["0.5.40"], to: ["0.7.3"] } });
  });

  it("gives 1 for a finding and for a failed step, and names the reason", async () => {
    const [found, text] = await run(REMOVED);
    expect([found, text]).toEqual([1, expect.stringContaining("@ex/one 0.4.2 needs a MINOR bump")]);
  });

  it("gives 1 for a failed step", async () => {
    const [code, text] = await run(null);
    expect([code, text]).toEqual([1, expect.stringContaining("error: no type")]);
  });
});
