// All package names in these tests are made up. The server of the tests listens on this machine only.
import { startScriptedServer, type ScriptedReply, type ScriptedRoute, type ScriptedServer } from "@mark1russell7/rigor-testkit/http";
import { afterEach, describe, expect, it } from "vitest";
import { osvBatch, osvBatchRequest, type OsvOptions, type OsvQuery, osvRecord, osvRecordRequest, readOsv } from "./osv.ts";
import { ADVISORY_PAGES, securityChanges } from "./security.ts";

const ID = "GHSA-aaaa-bbbb-cccc";
const first = (name: string): OsvQuery => ({ package: name, page: null });
/** This function gives a record of OSV that covers `fix` from 1.0.0 to the version before `fixed`. */
const record = (more: Record<string, unknown> = {}, fixed = "1.0.1"): Record<string, unknown> => ({
  id: ID,
  modified: "2026-01-01T00:00:00Z",
  database_specific: { severity: "MODERATE" },
  affected: [{ package: { ecosystem: "npm", name: "fix" }, ranges: [{ type: "SEMVER", events: [{ introduced: "1.0.0" }, { fixed }] }] }],
  ...more,
});
const RANGE = { id: ID, package: "fix", range: "vers:semver/>=1.0.0|<1.0.1", level: "medium", patched: null };

let server: ScriptedServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});
const json = (value: unknown): ScriptedReply => ({ fields: { "content-type": "application/json" }, body: JSON.stringify(value) });
const batchRoute = (...replies: ScriptedReply[]): ScriptedRoute => ({ method: "POST", path: "/v1/querybatch", replies });
const recordRoute = (reply: ScriptedReply, id = ID): ScriptedRoute => ({ path: `/v1/vulns/${id}`, replies: [reply] });
const ONE = json({ results: [{ vulns: [{ id: ID, modified: "2026-01-01T00:00:00Z" }] }] });

/** This function starts the server with the routes, and reads the advisories of `fix` from it. */
async function read(routes: ScriptedRoute[], o: OsvOptions = {}, names = ["fix"]) {
  server = await startScriptedServer({ routes });
  const lines: string[] = [];
  const reading = await readOsv(names, { api: server.url, intervalMs: 0, log: (line) => lines.push(line), ...o });
  return { reading, lines, requests: server.requests };
}

describe("the requests of OSV", () => {
  it("asks for the packages of npm in one batch, with no version", () => {
    const request = osvBatchRequest([first("@ex/fix"), { package: "two", page: "p2" }]);
    expect([request.method, request.url]).toEqual(["POST", "https://api.osv.dev/v1/querybatch"]);
    expect(JSON.parse(request.body ?? "")).toEqual({ queries: [{ package: { ecosystem: "npm", name: "@ex/fix" } }, { package: { ecosystem: "npm", name: "two" }, page_token: "p2" }] });
    expect(osvRecordRequest(ID)).toMatchObject({ method: "GET", url: `https://api.osv.dev/v1/vulns/${ID}`, body: null });
  });
});

describe("osvBatch", () => {
  const two = [first("one"), first("two")];

  it("gives each id one time, and the next pages", () => {
    const answer = { results: [{ vulns: [{ id: ID }, { id: "MAL-2026-1" }], next_page_token: "p2" }, { vulns: [{ id: ID }] }] };
    expect(osvBatch(answer, two)).toEqual({ ids: [ID, "MAL-2026-1"], next: [{ package: "one", page: "p2" }], bad: 0 });
    expect(osvBatch({ results: [{}, {}] }, two)).toEqual({ ids: [], next: [], bad: 0 });
  });

  it("gives null for an answer with another count of results", () => {
    for (const answer of [undefined, null, {}, { results: [] }, { results: [{}] }]) expect(osvBatch(answer, two)).toBeNull();
  });

  it("counts a result and an id that are not readable, and keeps the other ids", () => {
    for (const result of [null, { vulns: {} }, { vulns: [{}] }, { vulns: [{ id: "GHSA-a](http://x)" }] }]) {
      expect(osvBatch({ results: [result, { vulns: [{ id: ID }] }] }, two)).toEqual({ ids: [ID], next: [], bad: 1 });
    }
  });
});

describe("osvRecord", () => {
  it("reads the ranges and the level", () => {
    expect(osvRecord(record(), ID)).toEqual({ ranges: [RANGE], unreadable: 0 });
  });

  it("gives no range for a withdrawn record", () => {
    expect(osvRecord(record({ withdrawn: "2026-01-02T00:00:00Z" }), ID)).toEqual({ ranges: [], unreadable: 0 });
  });

  it("reads the list of versions of a malicious package, and a range with no end", () => {
    const pkg = { ecosystem: "npm", name: "fix" };
    const listed = osvRecord(record({ affected: [{ package: pkg, versions: ["1.0.0", "1.0.2"] }] }), ID)?.ranges ?? [];
    expect(securityChanges([{ dep: "fix", from: "1.0.0", to: "1.0.1" }], listed).fixes).toHaveLength(1);
    expect(securityChanges([{ dep: "fix", from: "1.0.0", to: "1.0.2" }], listed).covered).toHaveLength(1);
    const open = osvRecord(record({ affected: [{ package: pkg, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }] }] }), ID)?.ranges ?? [];
    expect(securityChanges([{ dep: "fix", from: "1.0.0", to: "9.0.0" }], open)).toMatchObject({ fixes: [], covered: [{ dep: "fix" }] });
  });

  it("reads the last known version of a range with no end", () => {
    const of = (events: unknown[], text: string) =>
      osvRecord(record({ affected: [{ package: { ecosystem: "npm", name: "fix" }, ranges: [{ type: "SEMVER", events }], database_specific: { last_known_affected_version_range: text } }] }), ID)?.ranges.map((r) => r.range);
    expect(of([{ introduced: "0" }], "<= 1.3.0")).toEqual(["vers:semver/<=1.3.0"]);
    expect(of([{ introduced: "1.0.0" }], "< 1.3.0")).toEqual(["vers:semver/>=1.0.0|<1.3.0"]);
    // A range with an end keeps it, and a text that is not one limit has no effect.
    expect(of([{ introduced: "0" }, { fixed: "1.0.1" }], "<= 1.3.0")).toEqual(["vers:semver/<1.0.1"]);
    expect(of([{ introduced: "0" }], "none")).toEqual(["vers:semver/*"]);
  });

  it("leaves out another ecosystem, and counts a package with a range that is not readable", () => {
    const fix = { ecosystem: "npm", name: "fix" };
    const good = { type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] };
    expect(osvRecord(record({ affected: [{ package: { ecosystem: "PyPI", name: "fix" }, ranges: [good] }] }), ID)).toEqual({ ranges: [], unreadable: 0 });
    // A good range next to a range with no events: the train does not know the full advisory, so it uses no part of it.
    expect(osvRecord(record({ affected: [{ package: fix, ranges: [good, { type: "SEMVER", events: [] }] }] }), ID)).toEqual({ ranges: [], unreadable: 1 });
    expect(osvRecord(record({ affected: [{ package: fix, ranges: [good] }, { package: fix }] }), ID)).toEqual({ ranges: [], unreadable: 1 });
    expect(osvRecord(record({ affected: [{ package: fix, ranges: [{ type: "GIT", events: [{ introduced: "0" }] }, good] }] }), ID)).toMatchObject({ ranges: [{ range: "vers:semver/<1.0.1" }], unreadable: 0 });
  });

  it("gives null for another id and for an answer that is not complete", () => {
    for (const answer of [undefined, {}, record({ id: "GHSA-other" }), record({ affected: undefined }), record({ affected: [null] })]) expect(osvRecord(answer, ID)).toBeNull();
  });
});

describe("readOsv", () => {
  it("reads the batch and then each record, one time each", async () => {
    const { reading, requests, lines } = await read([batchRoute(ONE), recordRoute(json(record()))], {}, ["fix", "fix"]);
    expect(reading).toEqual({ ranges: [RANGE], failed: 0, unreadable: 0 });
    expect(requests.map((r) => `${r.method} ${r.target}`)).toEqual(["POST /v1/querybatch", `GET /v1/vulns/${ID}`]);
    expect(JSON.parse(requests[0]!.body)).toEqual({ queries: [{ package: { ecosystem: "npm", name: "fix" } }] });
    expect(requests.every((r) => r.fields["authorization"] === undefined)).toBe(true);
    expect(lines).toEqual([]);
  });

  it("sends no request with no package", async () => {
    expect((await read([], {}, [])).requests).toEqual([]);
  });

  it("follows the pages, and counts too many pages as a failed read", async () => {
    const more = json({ results: [{ next_page_token: "p2" }] });
    const pages = await read([batchRoute(more, ONE), recordRoute(json(record()))]);
    expect(pages.reading).toMatchObject({ ranges: [RANGE], failed: 0 });
    expect(pages.requests[1]?.body).toContain('"page_token":"p2"');
    await server?.close();
    const endless = await read([batchRoute(more)]);
    expect(endless.reading.failed).toBe(1);
    expect(endless.requests).toHaveLength(ADVISORY_PAGES);
  });

  it("reads the records of the first page when the second page fails", async () => {
    const page = json({ results: [{ vulns: [{ id: ID }], next_page_token: "p2" }] });
    const { reading, lines } = await read([batchRoute(page, { status: 404, body: "{}" }), recordRoute(json(record()))]);
    expect(reading).toEqual({ ranges: [RANGE], failed: 1, unreadable: 0 });
    expect(lines).toEqual(["OSV: HTTP 404 for the batch query"]);
  });

  it("names no advisory in the line of a late record", async () => {
    const { reading, lines } = await read([batchRoute(ONE), recordRoute({ ...json(record()), delayMs: 5000 })], { requestLimitMs: 100 });
    expect(reading.failed).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("GHSA");
  });

  /** Each fault of the batch query gives the plan with no OSV: no range and one failed source. */
  const text = JSON.stringify({ results: [{ vulns: [{ id: ID }] }] });
  const faults: [string, ScriptedReply, OsvOptions][] = [
    ["a cut reply with a connection that closes", { body: text.slice(0, 30), framing: "close" }, {}],
    ["a cut reply with a connection that stays open", { body: [text.slice(0, 30), text.slice(30)], framing: "chunked", stopAfter: 1 }, { requestLimitMs: 100 }],
    ["a reply that comes after the limit of a request", { ...ONE, delayMs: 5000 }, { requestLimitMs: 100 }],
    ["a reply that comes after the limit of the full read", { ...ONE, delayMs: 5000 }, { readLimitMs: 100 }],
    ["an error of the server", { status: 500, body: "no" }, {}],
    ["fewer results than queries", json({ results: [] }), {}],
  ];
  it.each(faults)("goes on after %s", async (_name, reply, o) => {
    const { reading, lines } = await read([batchRoute(reply), recordRoute(json(record()))], o);
    expect(reading).toEqual({ ranges: [], failed: 1, unreadable: 0 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^OSV: /);
  });

  it("goes on when no server answers", async () => {
    const { url } = (server = await startScriptedServer({ routes: [] }));
    await server.close();
    server = null;
    expect(await readOsv(["fix"], { api: url })).toEqual({ ranges: [], failed: 1, unreadable: 0 });
  });

  it("keeps the full records when one record is cut", async () => {
    const both = json({ results: [{ vulns: [{ id: ID }, { id: "MAL-2026-1" }] }] });
    const cut: ScriptedReply = { body: JSON.stringify(record({ id: "MAL-2026-1" })).slice(0, 60), framing: "close" };
    const { reading, lines } = await read([batchRoute(both), recordRoute(json(record())), recordRoute(cut, "MAL-2026-1")]);
    expect(reading).toEqual({ ranges: [RANGE], failed: 1, unreadable: 0 });
    expect(lines).toEqual(["OSV: a record is not complete"]);
  });

  it("reads the later records after records that fail", async () => {
    const ids = ["GHSA-0000-0000-0001", "GHSA-0000-0000-0002", ID];
    const bad: ScriptedReply[] = [{ status: 404, body: "{}" }, json({ id: ids[1] })];
    const routes = bad.map((reply, i) => recordRoute(reply, ids[i]));
    const { reading, lines } = await read([batchRoute(json({ results: [{ vulns: ids.map((id) => ({ id })) }] })), ...routes, recordRoute(json(record()))]);
    expect(reading).toEqual({ ranges: [RANGE], failed: 1, unreadable: 0 });
    expect(lines).toEqual(["OSV: HTTP 404 for a record. Count of the other faults: 1"]);
  });
});
