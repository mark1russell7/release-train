import semver from "semver";
import { hashName } from "./apply.ts";
import { isExactRange, keepOf } from "./keep.ts";
import { secondCopies } from "./plan.ts";
import type { DepType, Edge, Graph, Importer, PackageNode } from "./types.ts";

/**
 * The part of the newest version that is outside a range.
 *
 * - `major`: the range accepts no version of the newest MAJOR.
 * - `minor`: the range accepts a version of the newest MAJOR, but no version of its newest MINOR.
 * - `patch`: the range accepts a version of the newest MINOR, but not its newest PATCH. An exact version is such a range.
 */
export type RangeStep = "major" | "minor" | "patch";

/** One range that excludes the newest version of a package of the owner. */
export interface RangeRow {
  repo: string;
  /** True when the repository of the range or of the dependency is private. */
  private: boolean;
  /** The folder of the `package.json`. The root folder is the empty string. */
  path: string;
  /** The name of the `package.json`, or null. */
  name: string | null;
  /** The package whose newest version is outside the range. */
  dep: string;
  type: DepType;
  range: string;
  /**
   * The place of the range. `main` is the `package.json` on the default branch. `npm` is the published package: the default
   * branch has a `workspace:` specifier, and pnpm wrote the range at the last publish. Then a release makes the range new.
   */
  source: "main" | "npm";
  /** The newest version on npm. */
  latest: string;
  step: RangeStep;
}

/** A specifier with no range, for example a commit on GitHub or a dist-tag. The check cannot compare it with a version. */
export interface NoRange {
  repo: string;
  private: boolean;
  path: string;
  dep: string;
  spec: string;
}

/** An exact range that its repository keeps on purpose (`releaseTrain.keep`, keep.ts). */
export interface KeptMiss {
  repo: string;
  private: boolean;
  path: string;
  dep: string;
  range: string;
  latest: string;
  reason: string;
}

/** A part that the run could not read. The check does not pass with such a part. */
export interface RangeUnread {
  /** The name of the package. */
  name: string;
  private: boolean;
  detail: string;
}

/** The result of `rangeReport`. */
export interface RangeReport {
  owner: string;
  generatedAt: string;
  /** The count of the published packages whose ranges the run read. */
  packages: number;
  /** The count of the ranges that the run compared with a version. */
  ranges: number;
  rows: RangeRow[];
  kept: KeptMiss[];
  noRange: NoRange[];
  unread: RangeUnread[];
  /** The accounts that the run did not read, because they have no token. */
  noRead: string[];
  /** The count of the repositories that the collector skipped after a failed read. */
  skipped: number;
}

/** The input of `rangeReport`. */
export interface RangeInput {
  graph: Graph;
  /** The time of the run. */
  now: Date;
  noRead?: readonly string[];
  skipped?: number;
}

/** The sections of a published package that the check reads. */
export const PACKAGE_TYPES: readonly DepType[] = ["peerDependencies", "devDependencies"];

/**
 * This function tells if a range excludes a version that is not older than the range. The version can also be between two
 * parts of the range. A range that asks only for newer versions gives false, because the user of the range is ahead of npm.
 */
export const rangeMisses = (range: string, version: string): boolean => !semver.satisfies(version, range) && !semver.ltr(version, range);

/** This function gives the part of the newest version that is outside a range. The range excludes the version. */
export function rangeStep(range: string, latest: string): RangeStep {
  const major = semver.major(latest);
  const minor = semver.minor(latest);
  if (semver.intersects(range, `>=${major}.${minor}.0-0 <${major}.${minor + 1}.0-0`)) return "patch";
  return semver.intersects(range, `>=${major}.0.0-0 <${major + 1}.0.0-0`) ? "minor" : "major";
}

/** The range of an edge as a user of the package gets it. A text in `unread` is the reason that the run has no range. */
type EdgeRange = { range: string; source: "main" | "npm" } | { noRange: true } | { unread: string } | null;

/** This function gives the range of an edge, or null when the edge has nothing to compare. */
function rangeOf(edge: Edge, own: PackageNode | undefined): EdgeRange {
  if (edge.spec.trim().startsWith("workspace:")) {
    // pnpm links the package, so only the published peer range can be old. No user installs the other sections of it.
    if (edge.type !== "peerDependencies" || own === undefined) return null;
    if (own.npm.latestDeps === undefined) return { unread: "npm gave no ranges of its latest version." };
    const range = own.npm.latestDeps.peerDependencies?.[edge.to];
    return range === undefined ? null : { range, source: "npm" };
  }
  // The dist-tag latest always gives the newest version.
  if (edge.kind === "tag" && edge.range === "latest") return null;
  if (edge.range === null || semver.validRange(edge.range) === null) return { noRange: true };
  return { range: edge.range, source: "main" };
}

/**
 * This function finds each range that excludes the newest npm version of a package of the owner. It reads the peer ranges
 * and the dev ranges of each published package. It has no I/O and it reads no clock.
 *
 * Before 1.0.0, a new MINOR is outside each caret range of the old MINOR, so `^0.11.1` does not accept 0.12.0. The range
 * `^0.11.1 || ^0.12.0` accepts it and gives no row. A range that asks for a version above the newest one gives no row.
 *
 * A package with no npm answer goes to `unread`, so a failed read does not look like a range with no fault.
 */
export function rangeReport(i: RangeInput): RangeReport {
  const g = i.graph;
  const targets = new Map(g.packages.map((p) => [p.name, p]));
  const importers = new Map(g.importers.map((x) => [x.id, x]));
  const keeps = new Map(g.repos.map((r) => [r.name, r.keeps]));
  const secondCopy = secondCopies(g.edges);
  const ownOf = (imp: Importer): PackageNode | undefined => {
    const own = imp.published && imp.name !== null ? targets.get(imp.name) : undefined;
    return own?.repo === imp.repo && own.path === imp.path && own.npm.exists ? own : undefined;
  };

  const rows: RangeRow[] = [];
  const kept: KeptMiss[] = [];
  const noRange: NoRange[] = [];
  const unread = new Map<string, RangeUnread>();
  let ranges = 0;
  for (const edge of g.edges) {
    const imp = importers.get(edge.from);
    const target = targets.get(edge.to);
    if (imp === undefined || target === undefined || secondCopy(edge)) continue;
    const own = ownOf(imp);
    if (own === undefined || !PACKAGE_TYPES.includes(edge.type)) continue;
    const secret = imp.repoPrivate || target.repoPrivate;
    const found = rangeOf(edge, own);
    if (found === null) continue;
    if ("unread" in found) {
      unread.set(own.name, { name: own.name, private: own.repoPrivate, detail: found.unread });
      continue;
    }
    if ("noRange" in found) {
      noRange.push({ repo: imp.repo, private: secret, path: imp.path, dep: edge.to, spec: edge.spec });
      continue;
    }
    if (!target.npm.exists) {
      // A new package has no version before its first publish, and its own repository links it.
      if (!edge.sameRepo) unread.set(target.name, { name: target.name, private: target.repoPrivate, detail: "npm has no package of this name." });
      continue;
    }
    const latest = semver.valid(target.npm.latest);
    if (latest === null) {
      unread.set(target.name, { name: target.name, private: target.repoPrivate, detail: "npm gave no latest version." });
      continue;
    }
    ranges += 1;
    if (!rangeMisses(found.range, latest)) continue;
    const place = { repo: imp.repo, private: secret, path: imp.path, dep: edge.to, range: found.range, latest };
    const keep = isExactRange(found.range) ? keepOf(keeps.get(imp.repo), imp.path, edge.to) : undefined;
    if (keep !== undefined) {
      kept.push({ ...place, reason: keep.reason });
      continue;
    }
    rows.push({ ...place, name: imp.name, type: edge.type, source: found.source, step: rangeStep(found.range, latest) });
  }
  const place = (a: { repo: string; path: string; dep: string }, b: { repo: string; path: string; dep: string }): number =>
    a.repo.localeCompare(b.repo) || a.path.localeCompare(b.path) || a.dep.localeCompare(b.dep);
  return {
    owner: g.owner,
    generatedAt: i.now.toISOString(),
    packages: g.importers.filter((x) => ownOf(x) !== undefined).length,
    ranges,
    rows: rows.sort(place),
    kept: kept.sort(place),
    noRange: noRange.sort(place),
    unread: [...unread.values()].sort((a, b) => a.name.localeCompare(b.name)),
    noRead: [...(i.noRead ?? [])],
    skipped: i.skipped ?? 0,
  };
}

/** This function gives the count of the parts with no read: packages, accounts and repositories. A run with no range also counts. */
const missingReads = (r: RangeReport): number => r.unread.length + r.noRead.length + r.skipped + (r.ranges === 0 ? 1 : 0);

/** This function tells if the gate fails: a part of the run has no read, so the check does not know its ranges. */
export function rangesOver(r: RangeReport): boolean {
  return missingReads(r) > 0;
}

/**
 * This function gives the report for a public place. A private repository shows only as a hash, with no package name, no range
 * and no version. `key` is the key of the hash.
 */
export function publicRanges(r: RangeReport, key: string): RangeReport {
  const hidden = <T extends { repo: string; path: string; dep: string }>(x: T): T => ({ ...x, repo: hashName(x.repo, key), path: "", dep: "private" });
  return {
    ...r,
    rows: r.rows.map((x) => (x.private ? { ...hidden(x), name: null, range: "private", latest: "private" } : x)),
    kept: r.kept.map((x) => (x.private ? { ...hidden(x), range: "private", latest: "private", reason: "private" } : x)),
    noRange: r.noRange.map((x) => (x.private ? { ...hidden(x), spec: "private" } : x)),
    unread: r.unread.map((x) => (x.private ? { ...x, name: hashName(x.name, key) } : x)),
  };
}

/** This function gives a count with its noun. */
const count = (n: number, one: string, more: string): string => `${n} ${n === 1 ? one : more}`;

/** This function gives the sentence of the gate. */
function gateLine(r: RangeReport): string {
  const missing = missingReads(r);
  if (missing > 0) return `The gate fails: ${count(missing, "part has", "parts have")} no read.`;
  return "The gate passes.";
}

/** This function gives a text as one cell of a Markdown table. */
const cell = (text: string): string => text.replaceAll("|", "\\|");

/** This function gives the place of a range: the repository and the folder of the `package.json`. */
const placeOf = (x: { repo: string; path: string }): string => (x.path === "" ? x.repo : `${x.repo}/${x.path}`);

/** This function gives the report as Markdown. */
export function rangesSummary(r: RangeReport): string {
  const lines = [
    `# Ranges of ${r.owner} that exclude the newest version, at ${r.generatedAt}`,
    "",
    gateLine(r),
    "",
    `${count(r.ranges, "range", "ranges")} of ${count(r.packages, "published package", "published packages")}: ${count(r.rows.length, "range excludes", "ranges exclude")} the newest version.`,
  ];
  if (r.rows.length > 0) {
    lines.push("", "## Ranges that exclude the newest version", "", "| Package | Place | Dependency | Section | Range | Newest | Step |", "| --- | --- | --- | --- | --- | --- | --- |");
    for (const x of r.rows) {
      lines.push(`| ${x.name ?? "no name"} | ${placeOf(x)} | ${x.dep} | ${x.type} | ${cell(x.range)}${x.source === "npm" ? " (on npm)" : ""} | ${x.latest} | ${x.step} |`);
    }
  }
  if (r.kept.length > 0) lines.push("", "## Kept on purpose", "", ...r.kept.map((x) => `- ${placeOf(x)} keeps ${x.dep}@${x.range}, and npm has ${x.latest}. ${x.reason}`));
  if (r.noRange.length > 0) lines.push("", "## Specifiers with no range", "", ...r.noRange.map((x) => `- ${placeOf(x)}: ${x.dep} is "${x.spec}".`));
  if (missingReads(r) > 0) {
    lines.push("", "## No read", "");
    if (r.ranges === 0) lines.push("- The run found no range to compare.");
    if (r.noRead.length > 0) lines.push(`- The run has no token for the accounts ${r.noRead.join(", ")}.`);
    if (r.skipped > 0) lines.push(`- The reads of ${count(r.skipped, "repository", "repositories")} failed. The log names each one.`);
    for (const x of r.unread) lines.push(`- ${x.name}: ${x.detail}`);
  }
  return lines.join("\n");
}
