// All package names and repository names in these tests are made up. No test uses the network.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callAdvisories } from "./advisories-procedure.ts";
import { captureSignals, type Capture } from "./fixtures/telemetry.ts";
import type { GitHub } from "./github.ts";
import { RateStop } from "./meter.ts";

const ID = "GHSA-aaaa-bbbb-cccc";
const targets = [{ package: "@ex/fix", repo: "example-owner/fix-repo" }];
const github = (request: () => Promise<unknown>): GitHub => ({ request: request as GitHub["request"], graphql: async () => ({ data: null, errors: [] }) });
const empty = github(async () => ({ status: 200, ok: true, data: [], message: null }));
/** This false OSV has one record, which covers `@ex/fix` before 1.0.1. */
const osv = async (url: string): Promise<Response> =>
  Response.json(
    url.endsWith("/querybatch")
      ? { results: [{ vulns: [{ id: ID }] }] }
      : { id: ID, affected: [{ package: { ecosystem: "npm", name: "@ex/fix" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }] }] },
  );
const RANGE = { id: ID, package: "@ex/fix", range: "vers:semver/<1.0.1", level: null, patched: null };

let capture: Capture;
beforeEach(() => {
  capture = captureSignals();
});
afterEach(() => capture.stop());

/** This function gives the values of the gauge of the reading, by state. */
const gauge = (): Record<string, number> => Object.fromEntries(capture.points.filter((p) => p.metric === "release_train.advisories").map((p) => [String(p.attributes["state"]), p.value]));

describe("train.advisories", () => {
  it("joins GitHub and OSV, and sends a span, the counts, the duration and a log record", async () => {
    expect(await callAdvisories(targets, { gh: empty, osv: { fetch: osv, intervalMs: 0 } })).toEqual({ ranges: [RANGE], failed: 0, unreadable: 0 });
    const call = capture.spans.find((s) => s.attributes["release_train.advisories.ranges"] === 1);
    expect(call).toMatchObject({ ended: true });
    // The two requests of OSV are spans in the call, so the trace shows a slow answer.
    expect(capture.spans.filter((s) => s.parent === call?.name)).toHaveLength(2);
    expect(gauge()).toEqual({ packages: 1, ranges: 1, failed: 0, unreadable: 0 });
    expect(capture.points.filter((p) => p.metric === "release_train.procedure.duration")).toHaveLength(1);
    expect(capture.records.map((r) => r.record.body)).toEqual(["The read of the advisories ended."]);
    expect(capture.records[0]?.span).toBe(call?.name);
  });

  it("gives a warning record for a read that is not complete", async () => {
    const down = async (): Promise<Response> => Promise.reject(new Error("no network"));
    expect(await callAdvisories(targets, { gh: empty, osv: { fetch: down } })).toEqual({ ranges: [], failed: 1, unreadable: 0 });
    expect(gauge()).toMatchObject({ failed: 1 });
    expect(capture.records.map((r) => r.record.body)).toEqual(["The read of the advisories is not complete."]);
  });

  it("gives the stop of the rate budget to the caller as it is, with an error record", async () => {
    const stop = new RateStop("stop", "2026-01-01T00:00:00Z");
    const gh = github(async () => Promise.reject(stop));
    await expect(callAdvisories(targets, { gh, osv: { fetch: osv } })).rejects.toBe(stop);
    expect(capture.records.map((r) => r.record.body)).toEqual(["The read of the advisories stopped."]);
  });
});
