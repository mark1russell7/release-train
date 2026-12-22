/**
 * The security updates that the train finds by itself. In such an update, a published advisory covers the version that a
 * repository has, and it does not cover the new version. The update goes first in a run, as an
 * update with a name of `--urgent` does.
 *
 * Two lists of GitHub give the advisories. The global list has the advisories that GitHub reviewed, and one request reads
 * it for many packages. The list of a repository has each advisory from the time when a maintainer publishes it, so a fix
 * does not wait for the review. The requests hold only the names of public packages and public repositories.
 */
import { isRecord, textOf } from "@mark1russell7/optional/read";
import semver from "semver";
import type { GitHub } from "./github.ts";
import { RateStop } from "./meter.ts";

/** The most package names in one request of the global list. The names are in the URL, so the count is low. */
export const AFFECTS_MAX = 50;

/** The most pages that the train reads of one list. A list with more pages counts as a failed read. */
export const ADVISORY_PAGES = 5;

/** One range of versions of an npm package that an advisory covers. */
export interface AdvisoryRange {
  /** The id of the advisory, for example `GHSA-xxxx-xxxx-xxxx`. */
  id: string;
  package: string;
  /** The range in the form of `semver`, for example `>=1.0.0 <1.0.1`. */
  range: string;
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

/** A dependency change that takes a repository out of an advisory. */
export interface SecurityFix {
  dep: string;
  from: string;
  to: string;
  /** The ids of the advisories, in the order of the alphabet. */
  advisories: string[];
}

/**
 * This function gives the range of an advisory in the form of `semver`, or null when it cannot read the range. GitHub
 * writes a comma between two limits, for example `>= 1.0.0, < 1.0.1`. An empty range is not readable: `semver` takes it as
 * each version, so an advisory with no range then makes each update urgent.
 */
export function advisoryRange(text: string): string | null {
  const plain = text.replaceAll(",", " ").trim();
  return plain === "" ? null : semver.validRange(plain, { includePrerelease: true });
}

/** This function gives the ranges of one page of a list of advisories. The two lists of GitHub have the same fields here. */
export function advisoryRanges(page: unknown): { ranges: AdvisoryRange[]; unreadable: number } {
  const ranges: AdvisoryRange[] = [];
  let unreadable = 0;
  for (const advisory of Array.isArray(page) ? (page as unknown[]) : []) {
    if (!isRecord(advisory) || textOf(advisory, "withdrawn_at") !== undefined) continue;
    // Only the list of a repository has a state. A draft is not public, so its id must not go into a public log.
    const state = textOf(advisory, "state");
    if (state !== undefined && state !== "published") continue;
    const id = textOf(advisory, "ghsa_id");
    const vulnerabilities = advisory["vulnerabilities"];
    if (id === undefined || !Array.isArray(vulnerabilities)) continue;
    for (const v of vulnerabilities as unknown[]) {
      const target = isRecord(v) ? v["package"] : undefined;
      if (!isRecord(v) || !isRecord(target) || textOf(target, "ecosystem")?.toLowerCase() !== "npm") continue;
      const name = textOf(target, "name");
      const range = advisoryRange(textOf(v, "vulnerable_version_range") ?? "");
      if (name === undefined || range === null) unreadable += 1;
      else ranges.push({ id, package: name, range });
    }
  }
  return { ranges, unreadable };
}

/**
 * This function reads the advisories of the packages: the global list, and the list of each repository. A failed read does
 * not stop the run, because an update without this read still goes in its usual order. Only the stop of the rate budget
 * goes to the caller.
 */
export async function readAdvisories(gh: GitHub, targets: readonly AdvisoryTarget[]): Promise<AdvisoryReading> {
  const names = [...new Set(targets.map((t) => t.package))].sort();
  const repos = [...new Set(targets.map((t) => t.repo))].sort();
  const lists: string[] = [];
  for (let i = 0; i < names.length; i += AFFECTS_MAX) {
    lists.push(`/advisories?ecosystem=npm&per_page=100&affects=${encodeURIComponent(names.slice(i, i + AFFECTS_MAX).join(","))}`);
  }
  for (const repo of repos) lists.push(`/repos/${repo}/security-advisories?state=published&per_page=100`);
  const known = new Set(names);
  const found = new Map<string, AdvisoryRange>();
  const reading: AdvisoryReading = { ranges: [], failed: 0, unreadable: 0 };
  for (const list of lists) {
    let path: string | null = list;
    try {
      for (let page = 0; path !== null && page < ADVISORY_PAGES; page++) {
        const answer: { ok: boolean; data: unknown; next?: string | null } = await gh.request<unknown>("GET", path);
        if (!answer.ok || !Array.isArray(answer.data)) break;
        const { ranges, unreadable } = advisoryRanges(answer.data);
        reading.unreadable += unreadable;
        // One advisory can be in the two lists. Another package of the advisory is not a package of the owner.
        for (const r of ranges) if (known.has(r.package)) found.set(JSON.stringify([r.id, r.package, r.range]), r);
        path = answer.next ?? null;
      }
    } catch (e) {
      if (e instanceof RateStop) throw e;
    }
    // The path is null only after the last page
    if (path !== null) reading.failed += 1;
  }
  reading.ranges = [...found.values()];
  return reading;
}

/**
 * This function gives the security fixes of a list of dependency changes. A change with no known version before it is not a
 * fix, because the train cannot tell if an advisory covers it. An advisory that also covers the new version gives no fix.
 */
export function securityFixes(items: readonly { dep: string; from: string | null; to: string }[], ranges: readonly AdvisoryRange[]): SecurityFix[] {
  const covers = (range: string, version: string): boolean => semver.satisfies(version, range, { includePrerelease: true });
  const fixes = new Map<string, SecurityFix>();
  for (const { dep, from, to } of items) {
    if (from === null) continue;
    const ids = ranges.filter((r) => r.package === dep && covers(r.range, from) && !ranges.some((other) => other.id === r.id && other.package === dep && covers(other.range, to))).map((r) => r.id);
    if (ids.length > 0) fixes.set(`${dep}|${from}|${to}`, { dep, from, to, advisories: [...new Set(ids)].sort() });
  }
  return [...fixes.values()];
}
