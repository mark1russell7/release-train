// All repository names in these tests are made up. No test uses the network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAccounts } from "./accounts.ts";
import { parseArgs, runWeek } from "./cli.ts";
import { captureSignals } from "./fixtures/telemetry.ts";
import type { Capture } from "./fixtures/telemetry.ts";
import { measureTrainWeek, searchTrainPrs, trainPrsSearch } from "./train-week-read.ts";
import type { MergedPrs, TrainPrTimes } from "./train-week.ts";
import { callWeek } from "./week-procedure.ts";

const NOW = "2026-12-22T12:00:00Z";
const at = (days: number): string => new Date(Date.parse(NOW) - days * 86_400_000).toISOString();
const pr = (repo: string, opened: number, merged: number | null = null): TrainPrTimes => ({
  createdAt: at(opened),
  mergedAt: merged === null ? null : at(merged),
  repository: { nameWithOwner: `example-owner/${repo}` },
});

/** One search that the false GitHub got. */
interface Search {
  q: string;
  after: string | null;
  token: string | null;
}

/** This function makes a false GitHub. `page` gives the pull requests of one search, or a text for an error. */
function gitHubOf(page: (search: Search) => { prs: TrainPrTimes[]; next?: string } | string, searches: Search[] = []) {
  return async (_url: unknown, init?: RequestInit): Promise<Response> => {
    const { variables } = JSON.parse(String(init?.body)) as { variables: { q: string; after: string | null } };
    const search = { ...variables, token: new Headers(init?.headers).get("authorization") };
    searches.push(search);
    const answer = page(search);
    if (typeof answer === "string") return new Response(JSON.stringify({ data: null, errors: [{ message: answer }] }));
    return new Response(JSON.stringify({ data: { search: { issueCount: answer.prs.length, pageInfo: { hasNextPage: answer.next !== undefined, endCursor: answer.next ?? null }, nodes: answer.prs } } }));
  };
}

const usual = gitHubOf(({ q }) => ({ prs: q.includes("is:open") ? [pr("hidden-a", 1), pr("hidden-b", 5)] : [pr("hidden-c", 3, 2)] }));
const WEEK = { at: NOW, open: 2, openComplete: true, ageMedianDays: 3, ageMaxDays: 5, overLimit: 1, reposBehind: 2, merged: 1, mergedComplete: true, mergeMedianHours: 24 };
const accounts = runAccounts("example-owner", "example-token");

let capture: Capture;
beforeEach(() => {
  capture = captureSignals();
});
afterEach(() => {
  capture.stop();
  vi.restoreAllMocks();
});

describe("measureTrainWeek", () => {
  const none: MergedPrs = { prs: [], complete: true };

  it("joins the reads of each account, and asks for the merges of the last seven days", async () => {
    const asked: string[] = [];
    const week = await measureTrainWeek(
      { accounts: ["one", "two"], now: Date.parse(NOW) },
      {
        open: async (account) => (asked.push(`open ${account}`), { prs: [pr(account, account === "one" ? 1 : 5)], complete: true }),
        merged: async (account, since) => (asked.push(`merged ${account} ${since}`), { prs: [pr(account, 3, 2)], complete: true }),
      },
    );
    expect(week).toEqual({ ...WEEK, merged: 2 });
    expect(asked).toEqual(["open one", "merged one 2026-12-15T12:00:00Z", "open two", "merged two 2026-12-15T12:00:00Z"]);
  });

  it("tells for each state that one account did not give each pull request", async () => {
    const part = (cut: string) => async (account: string): Promise<MergedPrs> => ({ prs: [], complete: account !== cut });
    const input = { accounts: ["one", "two"], now: Date.parse(NOW) };
    expect(await measureTrainWeek(input, { open: part("one"), merged: part("") })).toMatchObject({ openComplete: false, mergedComplete: true });
    expect(await measureTrainWeek(input, { open: part(""), merged: part("two") })).toMatchObject({ openComplete: true, mergedComplete: false });
  });

  it("gives no numbers when one read fails", async () => {
    const open = async (account: string): Promise<MergedPrs> => {
      if (account === "two") throw new Error("no read");
      return none;
    };
    await expect(measureTrainWeek({ accounts: ["one", "two"], now: Date.parse(NOW) }, { open, merged: async () => none })).rejects.toThrow("no read");
  });
});

describe("searchTrainPrs", () => {
  const client = (pages: { prs: TrainPrTimes[]; next: boolean }[], asked: unknown[] = [], issueCount = pages.length) => ({
    graphql: async <T>(_query: string, variables: Record<string, unknown>): Promise<{ data: T | null; errors: string[] }> => {
      const page = pages[asked.length % pages.length]!;
      asked.push(variables["after"]);
      return { data: { search: { issueCount, pageInfo: { hasNextPage: page.next, endCursor: `c${asked.length}` }, nodes: page.prs } } as T, errors: [] };
    },
  });

  it("reads each page from the end of the page before", async () => {
    const asked: unknown[] = [];
    const pages = [{ prs: [pr("a", 1)], next: true }, { prs: [pr("b", 1)], next: false }];
    const found = await searchTrainPrs(client(pages, asked), { account: "o", state: "open" });
    expect([found.complete, found.prs, asked]).toEqual([true, [pr("a", 1), pr("b", 1)], [null, "c1"]]);
  });

  it("stops after ten pages and tells that there are more", async () => {
    const asked: unknown[] = [];
    const found = await searchTrainPrs(client([{ prs: [pr("a", 1)], next: true }], asked), { account: "o", state: "open" });
    expect([found.complete, found.prs.length, asked.length]).toEqual([false, 10, 10]);
  });

  it("tells that there are more when the search counts more results than its pages hold", async () => {
    // The search of GitHub ends at 1000 results. Its last page has no next page, also when more pull requests match.
    const pages = Array.from({ length: 10 }, (_, page) => ({ prs: Array.from({ length: 100 }, () => pr("a", 1)), next: page < 9 }));
    const search = { account: "o", state: "merged" } as const;
    expect(await searchTrainPrs(client(pages, [], 1300), search)).toMatchObject({ complete: false, prs: { length: 1000 } });
    expect(await searchTrainPrs(client(pages, [], 1000), search)).toMatchObject({ complete: true, prs: { length: 1000 } });
  });

  it("puts the state, the account, the label, the time and the public limit into the search", () => {
    expect(trainPrsSearch({ account: "o", state: "open" })).toBe("is:pr is:open user:o label:release-train");
    expect(trainPrsSearch({ account: "o", state: "merged", since: "2026-12-15T12:00:00Z", publicOnly: true })).toBe(
      "is:pr is:merged user:o label:release-train is:public merged:>=2026-12-15T12:00:00Z",
    );
  });
});

describe("train.week", () => {
  const input = { publicOnly: false };
  const now = (): number => Date.parse(NOW);

  it("reads each account with its own token", async () => {
    const searches: Search[] = [];
    const two = runAccounts("example-owner", "home-token", ["example-other"], { "example-other": "other-token" });
    await callWeek(input, { accounts: two, now, fetch: gitHubOf(() => ({ prs: [] }), searches) });
    const tokens = searches.map(({ q, token }) => [/user:(\S+)/.exec(q)?.[1], token?.includes("home-token"), token?.includes("other-token")]);
    expect(tokens).toEqual([
      ["example-owner", true, false],
      ["example-owner", true, false],
      ["example-other", false, true],
      ["example-other", false, true],
    ]);
  });

  it("asks for the open pull requests of all time, and for the merges of the last seven days", async () => {
    const searches: Search[] = [];
    await callWeek(input, { accounts, now, fetch: gitHubOf(() => ({ prs: [] }), searches) });
    expect(searches.map(({ q }) => q)).toEqual([
      "is:pr is:open user:example-owner label:release-train",
      "is:pr is:merged user:example-owner label:release-train merged:>=2026-12-15T12:00:00Z",
    ]);
  });

  it("takes no time as input, because a search gives no past state", async () => {
    await expect(callWeek({ ...input, now: "2026-12-01T00:00:00Z" } as typeof input, { accounts, now, fetch: usual })).rejects.toThrow();
    expect(capture.spans.filter((span) => span.name === "train.week search")).toEqual([]);
  });

  it("does not measure when an account has no token, except in a public run", async () => {
    const searches: Search[] = [];
    const deps = { accounts: runAccounts("example-owner", "home-token", ["example-other"], {}), now, fetch: gitHubOf(() => ({ prs: [] }), searches) };
    await expect(callWeek(input, deps)).rejects.toThrow("no token is 1");
    expect(searches).toEqual([]);
    await callWeek({ ...input, publicOnly: true }, deps);
    expect(searches.map(({ q }) => q.includes("is:public"))).toEqual([true, true, true, true]);
  });

  it("gives a span for the call and for each read, the gauges and one log record, and names no repository", async () => {
    expect(await callWeek(input, { accounts, now, fetch: usual })).toEqual(WEEK);
    const [call, ...reads] = capture.spans;
    expect(call).toMatchObject({ parent: null, ended: true, attributes: { "release_train.week.open": 2, "release_train.week.over_limit": 1, "release_train.week.complete": true } });
    expect(reads.map((span) => [span.name, span.parent, span.ended, span.attributes["release_train.week.state"], span.attributes["release_train.week.count"]])).toEqual([
      ["train.week search", call?.name, true, "open", 2],
      ["train.week search", call?.name, true, "merged", 1],
    ]);
    const week = capture.points.filter((point) => point.metric.startsWith("release_train.week.")).map((point) => [point.metric, Object.values(point.attributes)[0], point.value]);
    expect(week).toEqual([
      ["release_train.week.pull_requests", "open", 2],
      ["release_train.week.pull_requests", "over_limit", 1],
      ["release_train.week.pull_requests", "merged", 1],
      ["release_train.week.repositories_behind", undefined, 2],
      ["release_train.week.age", "median", 3],
      ["release_train.week.age", "max", 5],
      ["release_train.week.merge_time", undefined, 24],
    ]);
    expect(capture.points.filter((point) => point.metric === "release_train.procedure.duration").map((point) => point.attributes["rpc.method"])).toEqual(["train.week"]);
    expect(capture.records.map(({ record, span }) => [record.severityText, span])).toEqual([["INFO", call?.name]]);
    expect(JSON.stringify([capture.spans, capture.points, capture.records])).not.toContain("hidden-");
  });

  it("gives no value for an age that is null, and a warning for a search that is cut", async () => {
    await callWeek(input, { accounts, now, fetch: gitHubOf(({ q }) => (q.includes("is:open") ? { prs: [] } : { prs: [], next: "more" })) });
    expect(capture.points.map((point) => point.metric)).not.toContain("release_train.week.age");
    expect(capture.records.map(({ record }) => record.severityText)).toEqual(["WARN"]);
  });

  it("gives a failed read an error span, an error record and the outcome error", async () => {
    await expect(callWeek(input, { accounts, now, fetch: gitHubOf(() => "the search is down") })).rejects.toThrow("the search is down");
    expect(capture.spans.map((span) => [span.ended, (span.status as { code: number }).code])).toEqual([[true, 2], [true, 2]]);
    expect(capture.records.map(({ record }) => [record.severityText, record.attributes?.["exception.message"]])).toEqual([["ERROR", expect.stringContaining("the search is down")]]);
    expect(capture.points).toMatchObject([{ metric: "release_train.procedure.duration", attributes: { "rpc.method": "train.week", outcome: "error" } }]);
  });
});

describe("the command week", () => {
  const run = async (more: string[], fetch = usual): Promise<[number, string, string]> => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((text) => (out.push(String(text)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((text) => (err.push(String(text)), true));
    return [await runWeek(parseArgs(["week", "--owner", "example-owner", ...more]), { fetch, token: "example-token", now: () => Date.parse(NOW) }), out.join(""), err.join("")];
  };

  it("writes the measure as JSON", async () => {
    const [code, json] = await run(["--json"]);
    expect([code, JSON.parse(json)]).toEqual([0, WEEK]);
  });

  it("writes the measure as text", async () => {
    expect((await run([]))[1].split("\n")).toEqual([
      "The week of the train up to 2026-12-22T12:00:00Z",
      "Open pull requests: 2, older than 2 days: 1, repositories behind: 2",
      "Age of the open pull requests: median 3 days, maximum 5 days",
      "Merged pull requests: 1, median time to a merge: 24 hours",
      "",
    ]);
  });

  it("gives 1 and no numbers for a past time", async () => {
    expect(await run(["--now", "2026-12-01T00:00:00Z"])).toEqual([1, "", expect.stringContaining("no --now")]);
  });

  it("gives 1 and no numbers for a failed read", async () => {
    expect(await run(["--json"], gitHubOf(() => "the search is down"))).toEqual([1, "", expect.stringContaining("the search is down")]);
  });
});
