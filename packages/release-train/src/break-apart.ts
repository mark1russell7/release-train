/**
 * A breaking step goes apart. The train puts all updates of a repository into one pull request. When one breaking step
 * needs a code change, that pull request stays red, and each other update waits behind it.
 *
 * So after a red CI, the train splits the update. Each breaking step gets its own branch and pull request, and the other
 * updates stay on the update branch. A green combined update stays whole, because each branch costs one more CI run.
 *
 * The state is on GitHub, as for the rest of the train: a mark in the body, and the open pull requests of the branches.
 */
import { parseChangelog, sectionMarksBreak } from "@mark1russell7/site-pages";
import semver from "semver";
import { BLOCKED_LABEL, TRAIN_BRANCH, fingerprint, type ReleaseItem, type RepoUpdate, type UpdateItem } from "./apply.ts";

/** The start of the name of each branch with one breaking step. */
export const BREAK_BRANCH = "release-train/break-";

/** The mark in the body of an update whose breaking steps went apart. The next run then keeps them apart. */
export const APART_MARK = "<!-- release-train:apart -->";

/** The most characters of the break section of a changelog in a pull request. GitHub refuses a body of more than 65,536. */
export const BREAK_TEXT_MAX = 6000;

/** This function tells if a branch has a dependency update of the train: the update branch, or a branch of one breaking step. */
export function isUpdateBranch(branch: string): boolean {
  return branch === TRAIN_BRANCH || branch.startsWith(BREAK_BRANCH);
}

/** This function gives the branch of a breaking step from the name of its package. */
export function breakBranch(dep: string): string {
  const slug = dep
    .replace(/^@/, "")
    .replace("/", "__")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/\.(lock)?$/, "-$1");
  return `${BREAK_BRANCH}${slug}`;
}

/** The fields of `RepoUpdate` for an update that is one part of the update of a repository. */
export interface BreakPart {
  /** The branch of the breaking step. */
  branch: string;
  /** The packages of the step: the package with the break, and each package that must move with it. */
  deps: string[];
}

/**
 * This function gives the groups of the packages with a breaking step. Two packages of one move set go together, as in the
 * selection. The packages that change a published range go together too, because one release carries their ranges.
 */
function breakGroups(items: readonly UpdateItem[], carried: ReadonlySet<string>, sets: ReadonlyMap<string, number>): string[][] {
  const deps = [...new Set(items.map((i) => i.dep))].sort();
  const together = (a: string, b: string): boolean => (carried.has(a) && carried.has(b)) || (sets.get(a) !== undefined && sets.get(a) === sets.get(b));
  const breaking = new Set(items.filter((i) => i.newRange !== null).map((i) => i.dep));
  const seen = new Set<string>();
  const groups: string[][] = [];
  for (const start of deps) {
    if (!breaking.has(start) || seen.has(start)) continue;
    const group = [start];
    seen.add(start);
    // The list grows in the loop: each new package can bring the packages that move with it.
    for (const at of group) {
      for (const dep of deps) {
        if (seen.has(dep) || !together(at, dep)) continue;
        seen.add(dep);
        group.push(dep);
      }
    }
    groups.push(group.sort());
  }
  return groups;
}

/**
 * This function splits an update into its parts: the update with no breaking step first, then one update for each breaking
 * step. Each item is in one part. An update with one part only comes back as it is, because a split of it isolates nothing.
 * One case is different: `open` has the branch of the last breaking step. That step keeps its branch and its commits.
 */
export function splitBreaking(u: RepoUpdate, sets: ReadonlyMap<string, number>, open: ReadonlySet<string> = new Set()): RepoUpdate[] {
  const releases = u.releases ?? [];
  const carried = new Set(releases.flatMap((r) => r.changes.map((c) => c.dep)));
  const groups = breakGroups(u.items, carried, sets);
  // The releases of a repository are one step, so they go with the ranges that they carry.
  const releaseGroup = groups.find((g) => g.some((dep) => carried.has(dep))) ?? groups[0];
  const apart = new Set(groups.flat());
  const rest = u.items.filter((i) => !apart.has(i.dep));
  const leadOf = (deps: readonly string[]): string => u.items.filter((i) => i.newRange !== null && deps.includes(i.dep)).map((i) => i.dep).sort()[0] as string;
  if (groups.length + (rest.length > 0 ? 1 : 0) < 2 && !groups.some((g) => open.has(breakBranch(leadOf(g))))) return [u];
  const { releases: _releases, held: _held, breaking: _breaking, apart: _apart, ...common } = u;
  const scopes = u.ageScopes ?? null;
  const parts: RepoUpdate[] = [];
  if (rest.length > 0) {
    parts.push({ ...common, kind: "adopt-in-range", items: rest, ...(u.held ? { held: u.held } : {}), apart: groups.map((g) => g.join(" + ")), fingerprint: fingerprint(rest, scopes) });
  }
  for (const deps of groups) {
    const items = u.items.filter((i) => deps.includes(i.dep));
    const own: readonly ReleaseItem[] = deps === releaseGroup ? releases : [];
    parts.push({ ...common, kind: "adopt-breaking", items, breaking: { branch: breakBranch(leadOf(deps)), deps }, ...(own.length > 0 ? { releases: [...own] } : {}), fingerprint: fingerprint(items, scopes, own) });
  }
  return parts;
}

/** The facts of the pull requests of a repository for {@link goesApart}. */
export interface ApartFacts {
  /** The open pull request of the update branch, or null. */
  update: { body: string | null; labels?: { name: string }[] } | null;
  /** The count of the open pull requests of breaking steps. */
  breaking: number;
}

/**
 * This function tells if the breaking steps of a repository go apart in this run. They go apart when the CI of the update
 * failed. They stay apart while a pull request of a breaking step is open, or while the update has the mark.
 */
export function goesApart(f: ApartFacts): "red" | "apart" | null {
  if (f.breaking > 0 || (f.update?.body ?? "").includes(APART_MARK)) return "apart";
  return f.update?.labels?.some((l) => l.name === BLOCKED_LABEL) ? "red" : null;
}

/** This function gives the sections of a changelog between two versions, with a break mark of the shared mark rule. */
export function breakText(changelog: string, from: string | null, to: string): string | null {
  const wanted = new Set(
    parseChangelog(changelog)
      .map((s) => s.version)
      .filter((v) => semver.valid(v) && semver.lte(v, to) && (from === null ? v === to : semver.gt(v, from))),
  );
  const sections: string[][] = [];
  let open: string[] | null = null;
  for (const line of changelog.split(/\r?\n/)) {
    if (/^#{1,2}\s/.test(line)) {
      const version = /^##\s+\[?v?(\d+\.\d+\.\d+[^\s\]]*)/.exec(line)?.[1];
      open = version !== undefined && wanted.has(version) ? [`**${version}**`] : null;
      if (open) sections.push(open);
    } else open?.push(line);
  }
  const text = sections
    .map((lines) => lines.join("\n").trim())
    .filter(sectionMarksBreak)
    .join("\n\n");
  if (text === "") return null;
  return text.length <= BREAK_TEXT_MAX ? text : `${text.slice(0, BREAK_TEXT_MAX).trimEnd()}\n\nThe text is longer. Read the changelog for the rest.`;
}
