/**
 * The security updates that the train finds by itself. In such an update, a published advisory covers the version that a
 * repository has, and it does not cover the new version. The update goes first in a run, as an
 * update with a name of `--urgent` does.
 *
 * Three sources give the advisories. The global list of GitHub has the advisories that GitHub reviewed, and one request
 * reads it for many packages. The list of a repository has each advisory from the time when a maintainer publishes it, so a
 * fix does not wait for the review. The database of OSV (osv.ts) also has the records of malicious packages. The requests
 * hold only the names of public packages and public repositories.
 *
 * Each range is a `vers` text, and `@mark1russell7/package-id` tells if a version is in it.
 */
import { isRecord, textOf } from "@mark1russell7/optional/read";
import { compareSemver, formatVers, parseVers, versContains, versEnd, type VersConstraint } from "@mark1russell7/package-id";
import semver from "semver";
import type { GitHub } from "./github.ts";
import { RateStop } from "./meter.ts";

/** The most package names in one request of the global list. The names are in the URL, so the count is low. */
export const AFFECTS_MAX = 50;

/** The most pages that the train reads of one list. A list with more pages counts as a failed read. */
export const ADVISORY_PAGES = 5;

/** The levels of an advisory, from the lowest to the highest. */
export const ADVISORY_LEVELS = ["low", "medium", "high", "critical"] as const;

/** The level of an advisory. */
export type AdvisoryLevel = (typeof ADVISORY_LEVELS)[number];

/** One range of versions of an npm package that an advisory covers. */
export interface AdvisoryRange {
  /** The id of the advisory, for example `GHSA-xxxx-xxxx-xxxx`. */
  id: string;
  package: string;
  /** The range as a `vers` text, for example `vers:npm/>=1.0.0|<1.0.1`. */
  range: string;
  /** The level that the source gives, or null when it gives none. The record of a malicious package has no level. */
  level: AdvisoryLevel | null;
  /** The first good version that the source names, or null. The end of the range gives it for the other advisories. */
  patched: string | null;
}

/** A public package that a ready update changes, and its public repository as `account/name`. */
export interface AdvisoryTarget {
  package: string;
  repo: string;
}

/** The result of one read of the advisories. */
export interface AdvisoryReading {
  ranges: AdvisoryRange[];
  /** The count of the lists that the train did not read to the end. */
  failed: number;
  /** The count of the ranges with a form that the train cannot read. */
  unreadable: number;
}

/** An advisory as the texts of the train tell it. */
export interface AdvisoryFact {
  id: string;
  level: AdvisoryLevel | null;
  /** The first version that the advisory does not cover, above the old version. Null: no source tells it. */
  firstGood: string | null;
}

/** A dependency change with the advisories that cover its old version. */
export interface SecurityFix {
  dep: string;
  from: string;
  to: string;
  /** The advisories, in the order of their ids. */
  advisories: AdvisoryFact[];
}

/** The two results of the dependency changes of an update. */
export interface SecurityChanges {
  /** The changes that go out of an advisory. They make the update urgent. */
  fixes: SecurityFix[];
  /** The changes whose new version is still in the advisory of the old version. They do not make the update urgent. */
  covered: SecurityFix[];
}

/** This function gives the level of a text of a source. OSV writes `MODERATE` where GitHub writes `medium`. */
export function advisoryLevel(text: string | undefined): AdvisoryLevel | null {
  const plain = text?.toLowerCase();
  return ADVISORY_LEVELS.find((level) => level === (plain === "moderate" ? "medium" : plain)) ?? null;
}

/** This function tells if a text is one full version. */
const isVersion = (text: string): boolean => compareSemver(text, text) !== undefined;

/** This function gives the `vers` text of one part of a range of npm, or null when the part has no clear meaning. */
function versOfPart(part: string): string | null {
  if (part === "*") return formatVers({ scheme: "npm", all: true, constraints: [] });
  const constraints: VersConstraint[] = [];
  for (const limit of part.split(" ")) {
    const [, comparator, version] = /^(>=|<=|>|<|)(\S+)$/.exec(limit) ?? [];
    if (comparator === undefined || version === undefined || !isVersion(version)) return null;
    constraints.push({ comparator: (comparator || "=") as VersConstraint["comparator"], version });
  }
  if (constraints.length === 2) {
    // A maintainer can write the two limits in each order.
    const low = constraints.find((c) => c.comparator.startsWith(">"));
    const high = constraints.find((c) => c.comparator.startsWith("<"));
    const order = low && high ? compareSemver(low.version, high.version) : undefined;
    // A `vers` range is a union. Thus the empty range `>=2.0.0 <1.0.0` covers almost each version as a `vers` range.
    if (low === undefined || high === undefined || order === undefined || order > 0) return null;
    if (order === 0) return low.comparator === ">=" && high.comparator === "<=" ? formatVers({ scheme: "npm", all: false, constraints: [{ comparator: "=", version: low.version }] }) : null;
  }
  return constraints.length > 2 ? null : formatVers({ scheme: "npm", all: false, constraints });
}

/**
 * This function gives the range of a GitHub advisory as `vers` texts, or null when it cannot read the range. GitHub writes
 * a comma between two limits, for example `>= 1.0.0, < 1.0.1`. Each part of a range with `||` gives one text. An empty
 * range is not readable: npm takes it as each version, so an advisory with no range then covers each version.
 */
export function advisoryRange(text: string): string[] | null {
  const plain = text.replaceAll(",", " ").trim();
  // The function `validRange` only reads the grammar of npm. It compares no version with the range.
  const range = plain === "" ? null : semver.validRange(plain, { includePrerelease: true });
  const parts = range?.split("||").map((part) => versOfPart(part.trim())) ?? [null];
  return parts.every((part) => part !== null) ? parts : null;
}

/**
 * This function gives the ranges of one page of a list of advisories, and the ids of the withdrawn ones. The two lists of GitHub
 * have the same fields here. A package with one range that is not readable gets no range of that advisory. The other ranges
 * alone can show a version as good that the advisory covers.
 */
export function advisoryRanges(page: unknown): { ranges: AdvisoryRange[]; unreadable: number; withdrawn: string[] } {
  const ranges: AdvisoryRange[] = [];
  const withdrawn: string[] = [];
  let unreadable = 0;
  for (const advisory of Array.isArray(page) ? (page as unknown[]) : []) {
    if (!isRecord(advisory)) continue;
    // Only the list of a repository has a state. A draft is not public, so its id must not go into a public log.
    const state = textOf(advisory, "state");
    if (state !== undefined && state !== "published") continue;
    const id = textOf(advisory, "ghsa_id");
    const vulnerabilities = advisory["vulnerabilities"];
    if (id === undefined) continue;
    if (textOf(advisory, "withdrawn_at") !== undefined) {
      withdrawn.push(id);
      continue;
    }
    if (!Array.isArray(vulnerabilities)) continue;
    const own: AdvisoryRange[] = [];
    const partial = new Set<string | undefined>();
    const level = advisoryLevel(textOf(advisory, "severity"));
    for (const v of vulnerabilities as unknown[]) {
      const target = isRecord(v) ? v["package"] : undefined;
      if (!isRecord(v) || !isRecord(target) || textOf(target, "ecosystem")?.toLowerCase() !== "npm") continue;
      const name = textOf(target, "name");
      const range = advisoryRange(textOf(v, "vulnerable_version_range") ?? "");
      if (name === undefined || range === null) {
        unreadable += 1;
        partial.add(name);
        continue;
      }
      // The global list has the first field, and the list of a repository has the second one.
      const patched = [textOf(v, "first_patched_version"), textOf(v, "patched_versions")].find((version) => version !== undefined && isVersion(version)) ?? null;
      own.push(...range.map((part) => ({ id, package: name, range: part, level, patched })));
    }
    ranges.push(...own.filter((r) => !partial.has(r.package)));
  }
  return { ranges, unreadable, withdrawn };
}

/**
 * This function reads the advisories of the packages. It reads the global list, the list of each repository, and the source
 * `more` for the names of the packages. A failed read does not stop the run, because an update without this read still goes in its
 * usual order. Only the stop of the rate budget goes to the caller.
 */
export async function readAdvisories(gh: GitHub, targets: readonly AdvisoryTarget[], more?: (names: readonly string[]) => Promise<AdvisoryReading>): Promise<AdvisoryReading> {
  const names = [...new Set(targets.map((t) => t.package))].sort();
  const repos = [...new Set(targets.map((t) => t.repo))].sort();
  const lists: string[] = [];
  for (let i = 0; i < names.length; i += AFFECTS_MAX) {
    lists.push(`/advisories?ecosystem=npm&per_page=100&affects=${encodeURIComponent(names.slice(i, i + AFFECTS_MAX).join(","))}`);
  }
  for (const repo of repos) lists.push(`/repos/${repo}/security-advisories?state=published&per_page=100`);
  const known = new Set(names);
  const found = new Map<string, AdvisoryRange>();
  const gone = new Set<string>();
  const reading: AdvisoryReading = { ranges: [], failed: 0, unreadable: 0 };
  // One advisory can be in more than one source. Another package of the advisory is not a package of the owner.
  const keep = (ranges: readonly AdvisoryRange[]): void => {
    for (const r of ranges) if (known.has(r.package)) found.set(JSON.stringify([r.id, r.package, r.range, r.level, r.patched]), r);
  };
  for (const list of lists) {
    let path: string | null = list;
    try {
      for (let page = 0; path !== null && page < ADVISORY_PAGES; page++) {
        const answer: { ok: boolean; data: unknown; next?: string | null } = await gh.request<unknown>("GET", path);
        if (!answer.ok || !Array.isArray(answer.data)) break;
        const { ranges, unreadable, withdrawn } = advisoryRanges(answer.data);
        reading.unreadable += unreadable;
        for (const id of withdrawn) gone.add(id);
        keep(ranges);
        path = answer.next ?? null;
      }
    } catch (e) {
      if (e instanceof RateStop) throw e;
    }
    // The path is null only after the last page
    if (path !== null) reading.failed += 1;
  }
  if (more && names.length > 0) {
    try {
      const other = await more(names);
      // GitHub writes the advisories with an id of its own, and OSV copies them. A copy can be older or wider. Thus the copy
      // counts only when GitHub gave no range of that advisory for the package.
      const own = new Set([...found.values()].map((r) => `${r.id}|${r.package}`));
      keep(other.ranges.filter((r) => !own.has(`${r.id}|${r.package}`)));
      reading.failed += other.failed;
      reading.unreadable += other.unreadable;
    } catch (e) {
      if (e instanceof RateStop) throw e;
      reading.failed += 1;
    }
  }
  // Another list can have an older copy of a withdrawn advisory
  reading.ranges = [...found.values()].filter((r) => !gone.has(r.id));
  return reading;
}

/** This function tells if a range covers a version. The result is undefined when the range or the version is not readable. */
function covers(range: string, version: string): boolean | undefined {
  const vers = parseVers(range);
  // The range `*` contains each text, so the function examines the version first.
  return vers === undefined || !isVersion(version) ? undefined : versContains(vers, version);
}

/** This function gives the first good version of one advisory above an old version. No range of the advisory covers it. */
function firstGoodOf(ranges: readonly AdvisoryRange[], from: string): string | null {
  const ends = ranges.map((r) => {
    const vers = parseVers(r.range);
    // The end `2.0.0-0` comes from the range `<2`. The version of that range is 2.0.0.
    return vers === undefined ? undefined : versEnd(vers, from)?.replace(/-0$/, "");
  });
  const good = (version: string | null | undefined): version is string =>
    typeof version === "string" && (compareSemver(from, version) ?? 0) < 0 && ranges.every((r) => covers(r.range, version) === false);
  return [...ranges.map((r) => r.patched), ...ends].filter(good).sort((a, b) => compareSemver(a, b) ?? 0)[0] ?? null;
}

/**
 * This function examines each dependency change against the advisories. A change with no known version before it gives no
 * result, because the train cannot tell if an advisory covers it. An advisory that covers the old version gives a fix only
 * when none of its ranges covers the new version. One change can give both results, from two advisories.
 */
export function securityChanges(items: readonly { dep: string; from: string | null; to: string }[], ranges: readonly AdvisoryRange[]): SecurityChanges {
  const fixes = new Map<string, SecurityFix>();
  const covered = new Map<string, SecurityFix>();
  for (const { dep, from, to } of items) {
    if (from === null) continue;
    const own = ranges.filter((r) => r.package === dep);
    const ids = [...new Set(own.filter((r) => covers(r.range, from) === true).map((r) => r.id))].sort();
    const facts = ids.map((id) => {
      const all = own.filter((r) => r.id === id);
      // A version that is not readable is not out of the advisory
      const out = all.every((r) => covers(r.range, to) === false);
      return { out, fact: { id, level: all.find((r) => r.level !== null)?.level ?? null, firstGood: firstGoodOf(all, from) } };
    });
    for (const [out, into] of [[true, fixes], [false, covered]] as const) {
      const advisories = facts.filter((f) => f.out === out).map((f) => f.fact);
      if (advisories.length > 0) into.set(`${dep}|${from}|${to}`, { dep, from, to, advisories });
    }
  }
  return { fixes: [...fixes.values()], covered: [...covered.values()] };
}

/** This function gives the page of an advisory. The site of GitHub has only the ids of its own database. */
export function advisoryUrl(id: string): string {
  return id.startsWith("GHSA-") ? `https://github.com/advisories/${id}` : `https://osv.dev/vulnerability/${id}`;
}

/** This function gives the text of one advisory: its id, its level and its first good version. */
export function advisoryText({ id, level, firstGood }: AdvisoryFact, link: boolean): string {
  const facts = [level === null ? "no level" : `level ${level}`, firstGood === null ? "no known good version" : `first good version ${firstGood}`];
  return `${link ? `[${id}](${advisoryUrl(id)})` : id} (${facts.join(", ")})`;
}

/** This function gives the text of one change with its advisories. */
export function securityText(f: SecurityFix, link = false): string {
  return `\`${f.dep}\` ${f.from} -> ${f.to}: ${f.advisories.map((a) => advisoryText(a, link)).join(", ")}`;
}
