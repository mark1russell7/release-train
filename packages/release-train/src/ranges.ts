import { compareSemver } from "@mark1russell7/package-id";
import semver from "semver";
import { changeNotes, missedKind } from "./change-notes.ts";
import type { MissedKind, VersionNotes } from "./change-notes.ts";
import type { ChangelogRead } from "./collect.ts";
import { hashName } from "./apply.ts";
import { DAY_MS, endWarnings } from "./holds.ts";
import type { HoldReading, LagHold } from "./holds.ts";
import { isExactRange, keepOf } from "./keep.ts";
import { days } from "./lag.ts";
import { secondCopies } from "./plan.ts";
import { DEP_TYPES } from "./types.ts";
import type { DepType, Edge, Graph, Importer, NpmInfo, PackageNode } from "./types.ts";

/** The most days that a range can miss a repair. An older repair fails the gate, except with a valid hold. */
export const REPAIR_LIMIT_DAYS = 3;

/**
 * The part of the newest version that is outside a range.
 *
 * - `major`: the range accepts no version of the newest MAJOR.
 * - `minor`: the range accepts a version of the newest MAJOR, but no version of its newest MINOR.
 * - `patch`: the range accepts a version of the newest MINOR, but not its newest PATCH. An exact version is such a range.
 */
export type RangeStep = "major" | "minor" | "patch";

/**
 * One app of the app list. An app is not on npm, so the check reads its normal dependencies too: no user gets them through a
 * release of a package.
 */
export interface RangeApp {
  /** The name of the repository. The text `*` means each repository of the run. */
  repo: string;
  /** The folder of the `package.json`. Absent: each `package.json` of the repository that is not on npm. */
  path?: string;
}

/**
 * The oldest repair that a range misses. A repair is a version with a PATCH above 0, for example 0.75.1. A version 0.75.0 is a
 * repair only when its change notes have a patch entry. The age starts at the publish on npm.
 */
export interface MissedRepair {
  version: string;
  publishedAt: string;
  ageDays: number;
}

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
  /** What the missed versions hold, from the change notes of the package (change-notes.ts). */
  missing: MissedKind;
  /** True when the `package.json` is in the app list. */
  app: boolean;
  /** The oldest repair that the range misses, or null when it misses only features. */
  repair: MissedRepair | null;
  /** True when the repair is older than `REPAIR_LIMIT_DAYS`. */
  over: boolean;
  /** The hold with the reason of the range (holds.ts), or null. A held row does not fail the gate. */
  held: Pick<LagHold, "reason" | "ruling" | "until"> | null;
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
  /** The name of the package, of the app or of the `package.json`. */
  name: string;
  private: boolean;
  detail: string;
}

/** The result of `rangeReport`. */
export interface RangeReport {
  owner: string;
  generatedAt: string;
  /** The count of the `package.json` files whose ranges the run read. */
  manifests: number;
  /** The count of the `package.json` files of the app list. */
  apps: number;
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
  /** The faults of the file of the holds. A fault fails the gate. */
  faults: string[];
  /** The holds that end soon. A warning does not fail the gate. */
  warnings: string[];
}

/** The input of `rangeReport`. */
export interface RangeInput {
  graph: Graph;
  /** The time of the run. */
  now: Date;
  noRead?: readonly string[];
  skipped?: number;
  /** The `CHANGELOG.md` of each package with a row, by the npm name. A package that is not here has the kind `unknown`. */
  changelogs?: Readonly<Record<string, ChangelogRead>>;
  /** The `package.json` files that the run could not read. */
  unreadManifests?: readonly RangeUnread[];
  /** The app list. The default is no app. */
  apps?: readonly RangeApp[];
  /** The holds. Only a hold with the field `repo` holds a range. */
  holds?: HoldReading;
  /** This function gives the other name of a private repository in a hold: its hash. A public file can then hold its range. */
  label?: (repo: string) => string;
}

/** This function reads the value of the app list. A wrong list throws, because an empty list hides each app. */
export function readApps(value: unknown): RangeApp[] {
  const list = typeof value === "object" && value !== null ? (value as { apps?: unknown }).apps : undefined;
  if (!Array.isArray(list) || list.length === 0) throw new Error("The app list has no app in its list apps.");
  return (list as unknown[]).map((item, i) => {
    const { repo, path } = (typeof item === "object" && item !== null ? item : {}) as { repo?: unknown; path?: unknown };
    if (typeof repo !== "string" || repo.trim() === "") throw new Error(`App ${i + 1} of the app list has no repository.`);
    if (path === undefined) return { repo };
    if (typeof path !== "string") throw new Error(`App ${i + 1} of the app list has a path that is not a text.`);
    return { repo, path };
  });
}

/** The sections that the check reads in each `package.json`. In an app, it reads all sections. */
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

/** This function compares two versions of npm, with the order of the home of the package identities. The caller gives valid versions. */
const order = (a: string, b: string): number => compareSemver(a, b) ?? 0;

/**
 * This function gives the versions that a range misses: the versions above the newest version that the range accepts, up to the
 * latest one. A prerelease does not count. A text is the reason that npm did not give the answer.
 */
export function missedVersions(range: string, npm: Pick<NpmInfo, "latest" | "versions">): string[] | string {
  const latest = semver.valid(npm.latest);
  if (npm.versions === undefined || latest === null) return "npm gave no list of its versions.";
  const known = npm.versions.filter((v) => semver.valid(v) !== null && semver.prerelease(v) === null && order(v, latest) <= 0);
  // The parser of npm reads the range, and it tells if the range accepts a version. The home has no parser of npm ranges.
  const accepted = semver.maxSatisfying(known, range);
  return known.filter((v) => (accepted === null ? rangeMisses(range, v) : order(v, accepted) > 0)).sort(order);
}

/** The change notes of a package with no notes that the run could read. */
const NO_NOTES: ReadonlyMap<string, VersionNotes> = new Map();

/** This function finds the oldest repair that a range misses. A text is the reason that npm did not give the answer. */
export function missedRepair(range: string, npm: NpmInfo, now: Date, notes: ReadonlyMap<string, VersionNotes> = NO_NOTES): MissedRepair | null | string {
  const missed = missedVersions(range, npm);
  if (typeof missed === "string") return missed;
  const repairs = missed.filter((v) => semver.patch(v) > 0 || notes.get(v)?.repairs === true);
  let oldest: { version: string; time: number } | null = null;
  for (const version of repairs) {
    const time = Date.parse(npm.times?.[version] ?? "");
    if (Number.isNaN(time)) return `npm gave no publish time of the version ${version}.`;
    if (oldest === null || time < oldest.time) oldest = { version, time };
  }
  return oldest === null ? null : { version: oldest.version, publishedAt: new Date(oldest.time).toISOString(), ageDays: days(now.getTime() - oldest.time) };
}

/** The range of an edge as a user of the package gets it. A text in `unread` is the reason that the run has no range. */
type EdgeRange = { range: string; source: "main" | "npm" } | { noRange: string } | { unread: string } | null;

/** This function gives the range of an edge, or null when the edge has nothing to compare. */
function rangeOf(edge: Edge, own: PackageNode | undefined): EdgeRange {
  if (edge.spec.trim().startsWith("workspace:")) {
    // pnpm links the package, so only the published peer range can be old. No user installs the other sections of it.
    if (edge.type !== "peerDependencies" || own === undefined) return null;
    if (own.npm.latestDeps === undefined) return { unread: "npm gave no ranges of its latest version." };
    const range = own.npm.latestDeps.peerDependencies?.[edge.to];
    if (range === undefined) return null;
    // A publish with no pnpm can leave the `workspace:` text or a dist-tag in the published package.
    return semver.validRange(range) === null ? { noRange: `${range} (on npm)` } : { range, source: "npm" };
  }
  // The dist-tag latest always gives the newest version.
  if (edge.kind === "tag" && edge.range === "latest") return null;
  if (edge.range === null || semver.validRange(edge.range) === null) return { noRange: edge.spec };
  return { range: edge.range, source: "main" };
}

/**
 * This function finds each range that excludes the newest npm version of a package of the owner. It reads the peer ranges
 * and the dev ranges of each `package.json`, and all ranges of each app. It has no I/O and it reads no clock.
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
  const repoHolds = i.holds?.holds.filter((h) => h.repo !== undefined) ?? [];
  const holdOf = (repo: string, dep: string): RangeRow["held"] => {
    const hold = repoHolds.find((h) => h.package === dep && (h.repo === repo || h.repo === i.label?.(repo)));
    return hold === undefined ? null : { reason: hold.reason, ruling: hold.ruling, until: hold.until };
  };
  const ownOf = (imp: Importer): PackageNode | undefined => {
    const own = imp.published && imp.name !== null ? targets.get(imp.name) : undefined;
    return own?.repo === imp.repo && own.path === imp.path && own.npm.exists ? own : undefined;
  };

  const rows: RangeRow[] = [];
  const kept: KeptMiss[] = [];
  const noRange: NoRange[] = [];
  const unread = new Map<string, RangeUnread>((i.unreadManifests ?? []).map((x) => [`manifest ${x.name}`, x]));
  const changes = new Map(Object.entries(i.changelogs ?? {}).map(([name, read]) => [name, read.text === null ? NO_NOTES : changeNotes(read.text)]));
  let ranges = 0;
  const apps = new Set<string>();
  for (const app of i.apps ?? []) {
    const found = g.importers.filter((x) => (app.repo === "*" || app.repo === x.repo) && (app.path === undefined ? ownOf(x) === undefined : app.path === x.path));
    for (const x of found) apps.add(x.id);
    // The run does not know if a repository that it did not find is private, so the name is private.
    const name = app.path ? `${app.repo}/${app.path}` : app.repo;
    if (found.length === 0) unread.set(`app ${name}`, { name, private: app.repo !== "*", detail: "The run found no package.json of this app." });
  }
  for (const edge of g.edges) {
    const imp = importers.get(edge.from);
    const target = targets.get(edge.to);
    if (imp === undefined || target === undefined || secondCopy(edge)) continue;
    const own = ownOf(imp);
    const app = apps.has(imp.id);
    if (!(app ? DEP_TYPES : PACKAGE_TYPES).includes(edge.type)) continue;
    const secret = imp.repoPrivate || target.repoPrivate;
    const found = rangeOf(edge, own);
    if (found === null) continue;
    if ("unread" in found) {
      unread.set(imp.id, { name: imp.name ?? imp.id, private: imp.repoPrivate, detail: found.unread });
      continue;
    }
    if ("noRange" in found) {
      noRange.push({ repo: imp.repo, private: secret, path: imp.path, dep: edge.to, spec: found.noRange });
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
    const notes = changes.get(target.name) ?? NO_NOTES;
    const versions = missedVersions(found.range, target.npm);
    const missing = typeof versions === "string" ? "unknown" : missedKind(versions, notes);
    // With no change notes, a version x.y.0 can hold a repair that the run does not see. So a lost read does not pass.
    if ((i.changelogs?.[target.name]?.fault ?? null) !== null) unread.set(`notes ${target.name}`, { name: target.name, private: target.repoPrivate, detail: "The read of its CHANGELOG.md failed." });
    const missed = missedRepair(found.range, target.npm, i.now, notes);
    if (typeof missed === "string") unread.set(target.name, { name: target.name, private: target.repoPrivate, detail: missed });
    const repair = typeof missed === "string" ? null : missed;
    const over = repair !== null && i.now.getTime() - Date.parse(repair.publishedAt) > REPAIR_LIMIT_DAYS * DAY_MS;
    rows.push({ ...place, name: imp.name, type: edge.type, source: found.source, step: rangeStep(found.range, latest), missing, app, repair, over, held: holdOf(imp.repo, edge.to) });
  }
  const place = (a: { repo: string; path: string; dep: string }, b: { repo: string; path: string; dep: string }): number =>
    a.repo.localeCompare(b.repo) || a.path.localeCompare(b.path) || a.dep.localeCompare(b.dep);
  return {
    owner: g.owner,
    generatedAt: i.now.toISOString(),
    manifests: g.importers.length,
    apps: apps.size,
    ranges,
    rows: rows.sort((a, b) => repairTime(a) - repairTime(b) || place(a, b)),
    kept: kept.sort(place),
    noRange: noRange.sort(place),
    unread: [...unread.values()].sort((a, b) => a.name.localeCompare(b.name)),
    noRead: [...(i.noRead ?? [])],
    skipped: i.skipped ?? 0,
    faults: [...(i.holds?.faults ?? [])],
    warnings: endWarnings(repoHolds, i.now),
  };
}

/** This function gives the publish time of the repair of a row, for the sort: the oldest repair first, and a row with no repair last. */
const repairTime = (x: RangeRow): number => (x.repair === null ? Number.MAX_SAFE_INTEGER : Date.parse(x.repair.publishedAt));

/** This function tells if a row fails the gate: its repair is too old, and no hold gives the reason. */
const overNow = (x: RangeRow): boolean => x.over && x.held === null;

/** This function gives the count of the parts with no read: packages, accounts and repositories. A run with no range also counts. */
const missingReads = (r: RangeReport): number => r.unread.length + r.noRead.length + r.skipped + (r.ranges === 0 ? 1 : 0);

/**
 * This function tells if the gate fails. It fails when a range with no hold misses a repair that is too old. It also fails when
 * a part of the run has no read, or when the file of the holds has a fault.
 */
export function rangesOver(r: RangeReport): boolean {
  return missingReads(r) > 0 || r.faults.length > 0 || r.rows.some(overNow);
}

/**
 * This function gives the report for a public place. A private repository shows only as a hash, with no package name, no range
 * and no version. The age of a missed repair stays. `key` is the key of the hash.
 */
export function publicRanges(r: RangeReport, key: string): RangeReport {
  const hidden = <T extends { repo: string; path: string; dep: string }>(x: T): T => ({ ...x, repo: hashName(x.repo, key), path: "", dep: "private" });
  return {
    ...r,
    rows: r.rows.map((x) => (x.private ? { ...hidden(x), name: null, range: "private", latest: "private", repair: x.repair && { ...x.repair, version: "private", publishedAt: "private" }, held: x.held && { ...x.held, reason: "private", ruling: "private" } } : x)),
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
  const over = r.rows.filter(overNow).length;
  const causes = [
    ...(over > 0 ? [`${count(over, "range misses", "ranges miss")} a repair that is older than ${REPAIR_LIMIT_DAYS} days`] : []),
    ...(missing > 0 ? [`${count(missing, "part has", "parts have")} no read`] : []),
    ...(r.faults.length > 0 ? [`the holds have ${count(r.faults.length, "fault", "faults")}`] : []),
  ];
  return causes.length > 0 ? `The gate fails: ${causes.join(", ")}.` : "The gate passes.";
}

/** This function gives a text as one cell of a Markdown table. */
const cell = (text: string): string => text.replaceAll("|", "\\|");

/** This function gives the state of a row in words. */
const stateOf = (x: RangeRow): string => (x.held !== null ? `held until ${x.held.until}` : x.over ? "over" : x.repair !== null ? "in time" : "no repair");

/** The words of the report for what a range misses. */
const MISSING_WORDS: Readonly<Record<MissedKind, string>> = { repair: "only repairs", feature: "a feature", break: "a break", unknown: "unknown" };

/** This function gives the place of a range: the repository and the folder of the `package.json`. */
const placeOf = (x: { repo: string; path: string }): string => (x.path === "" ? x.repo : `${x.repo}/${x.path}`);

/** This function gives the report as Markdown. */
export function rangesSummary(r: RangeReport): string {
  const lines = [
    `# Ranges of ${r.owner} that exclude the newest version, at ${r.generatedAt}`,
    "",
    gateLine(r),
    "",
    `${count(r.ranges, "range", "ranges")} in ${count(r.manifests, "package.json file", "package.json files")}, with ${count(r.apps, "app", "apps")}: ${count(r.rows.length, "range excludes", "ranges exclude")} the newest version.`,
  ];
  if (r.rows.length > 0) {
    lines.push("", "## Ranges that exclude the newest version", "", "| Package | Place | Dependency | Section | Range | Newest | Step | It misses | Oldest missed repair | State |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const x of r.rows) {
      lines.push(`| ${x.name ?? "no name"} | ${placeOf(x)} | ${x.dep} | ${x.type} | ${cell(x.range)}${x.source === "npm" ? " (on npm)" : ""} | ${x.latest} | ${x.step} | ${MISSING_WORDS[x.missing]} | ${x.repair === null ? "none" : `${x.repair.version}, ${x.repair.ageDays} days`} | ${stateOf(x)} |`);
    }
  }
  const held = r.rows.filter((x) => x.held !== null);
  if (held.length > 0) lines.push("", "## Held", "", ...held.map((x) => `- ${placeOf(x)}: ${x.dep} until ${x.held?.until}. ${x.held?.reason} ${x.held?.ruling}`));
  if (r.faults.length > 0) lines.push("", "## Faults of the holds", "", ...r.faults.map((x) => `- ${x}`));
  if (r.warnings.length > 0) lines.push("", "## Holds that end soon", "", ...r.warnings.map((x) => `- ${x}`));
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
