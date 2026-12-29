/**
 * The reader of the public database of OSV (`https://google.github.io/osv.dev/api/`). It gives the advisories of npm packages
 * as `AdvisoryRange` records, for security.ts. One batch query gives the ids of the records for all packages, and one
 * request for each id gives the record. The requests hold only the names of public packages, and no version and no key.
 *
 * The request builders and the extractors are pure functions. An extractor gives null for an answer that is not complete.
 * A failed read does not throw: the reading then counts one failed source.
 */
import { errorMessage } from "@mark1russell7/text";
import { isRecord, textOf } from "@mark1russell7/optional/read";
import { compareSemver, formatVers, osvRangeVers, type OsvEvent } from "@mark1russell7/package-id";
import { fetchTransport, send } from "polite-crawler/api";
import type { Exchange, Pace } from "polite-crawler/api";
import { HostScheduler, realClock } from "polite-crawler/politeness";
import type { FetchFn } from "./collect.ts";
import { ADVISORY_PAGES, advisoryLevel, type AdvisoryRange, type AdvisoryReading } from "./security.ts";

/** The address of the API of OSV. */
export const OSV_API = "https://api.osv.dev";

/** The most queries in one batch, from the documentation of the API. */
export const OSV_BATCH_MAX = 1000;

/** The most records that one run reads. More records count as a failed read. */
export const OSV_RECORDS_MAX = 200;

/** The most time of one request, in milliseconds. The requests of the tarballs have the same limit. */
export const OSV_REQUEST_LIMIT_MS = 10_000;

/** The most time of the full read, in milliseconds. After this time, the run goes on without the other records. */
export const OSV_READ_LIMIT_MS = 30_000;

/** The largest answer that the train reads, in bytes. */
const OSV_MAX_BYTES = 8 * 1024 * 1024;

/** The form of an id. The id goes into a URL and into Markdown, so it has no other character. */
const OSV_ID = /^[A-Za-z][A-Za-z0-9]*-[A-Za-z0-9._-]{1,120}$/;

/** One query of a batch: a package of npm, and the page of its answer. */
export interface OsvQuery {
  package: string;
  /** The token of a next page. Null: the first page. */
  page: string | null;
}

/** The answer of one batch: the ids of the records, and the queries of the next pages. */
export interface OsvBatch {
  ids: string[];
  next: OsvQuery[];
  /** The count of the results and the ids that are not readable. */
  bad: number;
}

/** The ranges of one record. `unreadable` counts the packages of the record with a range that the train cannot read. */
export interface OsvRecordRanges {
  ranges: AdvisoryRange[];
  unreadable: number;
}

/** The options of `readOsv`. A test gives its own address and its own limits. */
export interface OsvOptions {
  fetch?: FetchFn;
  api?: string;
  requestLimitMs?: number;
  readLimitMs?: number;
  /** The shortest time between two requests, in milliseconds. OSV documents no limit, so the default is short. */
  intervalMs?: number;
  /** This function gets the reason of a failed read. */
  log?: (line: string) => void;
}

/** This function makes the batch query of OSV for the packages. */
export function osvBatchRequest(queries: readonly OsvQuery[], api: string = OSV_API): Exchange {
  const body = { queries: queries.map((q) => ({ package: { ecosystem: "npm", name: q.package }, ...(q.page === null ? {} : { page_token: q.page }) })) };
  return { method: "POST", url: `${api}/v1/querybatch`, headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(body) };
}

/** This function makes the request of one record of OSV. */
export function osvRecordRequest(id: string, api: string = OSV_API): Exchange {
  return { method: "GET", url: `${api}/v1/vulns/${encodeURIComponent(id)}`, headers: { accept: "application/json" }, body: null };
}

/**
 * This function gives the ids of the answer of a batch. A complete answer has one result for each query, in the order of the
 * queries, and the function gives null for another count. A package with no record has the result `{}`. A result or an id
 * that is not readable counts in `bad`, and the other ids stay.
 */
export function osvBatch(answer: unknown, queries: readonly OsvQuery[]): OsvBatch | null {
  const results = isRecord(answer) ? answer["results"] : undefined;
  if (!Array.isArray(results) || results.length !== queries.length) return null;
  const ids = new Set<string>();
  const next: OsvQuery[] = [];
  let bad = 0;
  for (const [index, result] of (results as unknown[]).entries()) {
    const vulns = isRecord(result) ? (result["vulns"] ?? []) : null;
    if (!isRecord(result) || !Array.isArray(vulns)) {
      bad += 1;
      continue;
    }
    for (const vuln of vulns as unknown[]) {
      const id = isRecord(vuln) ? textOf(vuln, "id") : undefined;
      if (id !== undefined && OSV_ID.test(id)) ids.add(id);
      else bad += 1;
    }
    const page = textOf(result, "next_page_token");
    if (page !== undefined && page !== "") next.push({ package: queries[index]!.package, page });
  }
  return { ids: [...ids], next, bad };
}

/**
 * This function gives the end of a range whose events have no end. An advisory of GitHub with no good version has its end only
 * in the field `last_known_affected_version_range`, for example `<= 1.3.0`. Without it, the range covers each later version.
 */
function lastKnown(affected: Record<string, unknown>, events: readonly OsvEvent[]): OsvEvent[] {
  const last = events[events.length - 1];
  const special = affected["database_specific"];
  const [, comparator, version] = /^\s*(<=?)\s*(\S+)\s*$/.exec((isRecord(special) ? textOf(special, "last_known_affected_version_range") : undefined) ?? "") ?? [];
  if (last?.introduced === undefined || version === undefined || compareSemver(version, version) === undefined) return [];
  return [comparator === "<" ? { fixed: version } : { last_affected: version }];
}

/** This function gives the `vers` texts of one affected package of a record, or null when it cannot read one of them. */
function affectedRanges(affected: Record<string, unknown>): string[] | null {
  const ranges = affected["ranges"] ?? [];
  const versions = affected["versions"] ?? [];
  if (!Array.isArray(ranges) || !Array.isArray(versions)) return null;
  const texts: string[] = [];
  for (const range of ranges as unknown[]) {
    const type = isRecord(range) ? textOf(range, "type") : undefined;
    const events = isRecord(range) ? range["events"] : undefined;
    if (type === undefined || !Array.isArray(events) || events.length === 0 || !events.every(isRecord)) return null;
    // A range of commits has no versions. The other ranges or the list of the versions then tell the versions.
    if (type === "GIT") continue;
    const vers = osvRangeVers("npm", { type, events: [...(events as OsvEvent[]), ...lastKnown(affected, events as OsvEvent[])] });
    if (vers === undefined) return null;
    texts.push(formatVers(vers));
  }
  if (!versions.every((version) => typeof version === "string")) return null;
  if (versions.length > 0) {
    texts.push(formatVers({ scheme: "npm", all: false, constraints: [...new Set(versions as string[])].map((version) => ({ comparator: "=", version })) }));
  }
  return texts.length === 0 ? null : texts;
}

/**
 * This function gives the ranges of one record of OSV, or null when the answer is not the full record of the id. A withdrawn
 * record gives no range. A package with one range that is not readable gives no range too. One part of an advisory can show
 * a version as good, and the other part can cover it.
 */
export function osvRecord(answer: unknown, id: string): OsvRecordRanges | null {
  if (!isRecord(answer) || textOf(answer, "id") !== id) return null;
  if (textOf(answer, "withdrawn") !== undefined) return { ranges: [], unreadable: 0 };
  const list = answer["affected"];
  if (!Array.isArray(list)) return null;
  const special = answer["database_specific"];
  const level = advisoryLevel(isRecord(special) ? textOf(special, "severity") : undefined);
  const byPackage = new Map<string, string[] | null>();
  for (const affected of list as unknown[]) {
    if (!isRecord(affected)) return null;
    const pkg = affected["package"];
    const name = isRecord(pkg) && textOf(pkg, "ecosystem") === "npm" ? textOf(pkg, "name") : undefined;
    if (name === undefined) continue;
    const before = byPackage.get(name);
    const ranges = affectedRanges(affected);
    byPackage.set(name, before === null || ranges === null ? null : [...(before ?? []), ...ranges]);
  }
  const found: OsvRecordRanges = { ranges: [], unreadable: 0 };
  for (const [name, ranges] of byPackage) {
    if (ranges === null) found.unreadable += 1;
    else found.ranges.push(...ranges.map((range) => ({ id, package: name, range, level, patched: null })));
  }
  return found;
}

/** This function gives the JSON value of a text, or undefined when the text is not JSON, for example after a cut. */
function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * This function reads the advisories of the packages from OSV. It does not throw, and it ends after `readLimitMs`. An answer that is
 * late, cut or not complete makes `failed` 1, and the reading keeps the records that the function read to the end. One bad
 * answer does not stop the other reads. The function `log` gets one line for all the faults. The line names no advisory, because
 * the log is public and an advisory can show the update of a private repository.
 */
export async function readOsv(names: readonly string[], o: OsvOptions = {}): Promise<AdvisoryReading> {
  const reading: AdvisoryReading = { ranges: [], failed: 0, unreadable: 0 };
  const api = o.api ?? OSV_API;
  const faults: string[] = [];
  const fail = (reason: string): void => void faults.push(reason);
  const doFetch = o.fetch ?? ((url, init) => fetch(url, init));
  const transport = fetchTransport({ userAgent: "release-train", timeoutMs: o.requestLimitMs ?? OSV_REQUEST_LIMIT_MS, maxBytes: OSV_MAX_BYTES, fetch: (url, init) => doFetch(url, init) });
  const pace: Pace = { scheduler: new HostScheduler(realClock, 1), now: realClock.now };
  const signal = AbortSignal.timeout(o.readLimitMs ?? OSV_READ_LIMIT_MS);
  const ask = async (what: string, exchange: Exchange): Promise<unknown> => {
    const { reply } = await send(pace, transport, { source: "OSV", host: new URL(api).host, what, minIntervalMs: o.intervalMs ?? 100, exchange }, signal);
    if (reply.status !== 200) throw new Error(`HTTP ${reply.status} for ${what}`);
    return jsonOf(reply.body);
  };
  /** This function does one read. A fault of it does not stop the next one, but the end of the full read does. */
  const attempt = async (step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (error) {
      signal.throwIfAborted();
      fail(errorMessage(error));
    }
  };
  try {
    const ids = new Set<string>();
    let queries: OsvQuery[] = [...new Set(names)].sort().map((name) => ({ package: name, page: null }));
    for (let page = 0; queries.length > 0 && page < ADVISORY_PAGES; page++) {
      const next: OsvQuery[] = [];
      for (let i = 0; i < queries.length; i += OSV_BATCH_MAX) {
        const part = queries.slice(i, i + OSV_BATCH_MAX);
        await attempt(async () => {
          const batch = osvBatch(await ask("the batch query", osvBatchRequest(part, api)), part);
          if (batch === null || batch.bad > 0) fail("the answer of the batch query is not complete");
          for (const id of batch?.ids ?? []) ids.add(id);
          next.push(...(batch?.next ?? []));
        });
      }
      queries = next;
    }
    if (queries.length > 0) fail(`the batch query has more than ${ADVISORY_PAGES} pages`);
    if (ids.size > OSV_RECORDS_MAX) fail(`${ids.size} records are more than the limit of ${OSV_RECORDS_MAX}`);
    for (const id of [...ids].sort().slice(0, OSV_RECORDS_MAX)) {
      await attempt(async () => {
        const record = osvRecord(await ask("a record", osvRecordRequest(id, api)), id);
        if (record === null) throw new Error("a record is not complete");
        reading.ranges.push(...record.ranges);
        reading.unreadable += record.unreadable;
      });
    }
  } catch (error) {
    fail(errorMessage(error));
  }
  if (faults.length > 0) {
    reading.failed = 1;
    o.log?.(`OSV: ${faults[0]}${faults.length > 1 ? `. Count of the other faults: ${faults.length - 1}` : ""}`);
  }
  return reading;
}
