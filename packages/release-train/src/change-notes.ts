/**
 * The change notes of a package: what each version of its `CHANGELOG.md` holds. The command `ranges` uses them to tell a
 * range that misses only repairs from a range that misses a feature or a break. The functions have no I/O.
 */
import { parseChangelog, sectionMarksBreak } from "@mark1russell7/site-pages";
import semver from "semver";

/** The text of one version section of a changelog, without its heading. */
export interface ChangelogText {
  version: string;
  text: string;
}

/** This function gives the version sections of a changelog, in the order of the file. */
export function changelogTexts(changelog: string): ChangelogText[] {
  const sections: { version: string; lines: string[] }[] = [];
  let open: string[] | null = null;
  for (const line of changelog.split(/\r?\n/)) {
    if (/^#{1,2}\s/.test(line)) {
      const version = /^##\s+\[?v?(\d+\.\d+\.\d+[^\s\]]*)/.exec(line)?.[1];
      open = version === undefined ? null : [];
      if (version !== undefined && open !== null) sections.push({ version, lines: open });
    } else open?.push(line);
  }
  return sections.map(({ version, lines }) => ({ version, text: lines.join("\n") }));
}

/** What a version holds: only repairs, a feature or a break. */
export type ChangeKind = "repair" | "feature" | "break";

/** The change notes of one version. */
export interface VersionNotes {
  kind: ChangeKind;
  /** True when the notes have a patch entry that is not only a raise of a dependency. A version x.y.0 can have one too. */
  repairs: boolean;
}

/** This function gives the kind of a version from its number, for a section with no heading of Changesets. */
function kindOfNumber(version: string): ChangeKind {
  if (semver.patch(version) > 0) return "repair";
  return semver.major(version) > 0 && semver.minor(version) > 0 ? "feature" : "break";
}

/**
 * This function reads the section of one version.
 *
 * - A break mark of the shared rule (`sectionMarksBreak`) or a major entry is a break.
 * - Before 1.0.0, a minor entry is a break too: the version rule of the packages raises the MINOR only for a break there. A
 *   feature is then a patch entry, so the notes cannot tell it from a repair.
 * - Only patch entries are repairs.
 */
function readSection({ version, text }: ChangelogText): VersionNotes {
  const parts = new Map(text.split(/^(?=### )/m).map((part) => [/^### (Major|Minor|Patch) Changes\b/.exec(part)?.[1], part]));
  const patch = parts.get("Patch");
  // The parser of the shared changelog rule leaves out an entry that only raises a dependency.
  const repairs = patch !== undefined && (parseChangelog(`## ${version}\n\n${patch}`)[0]?.entries.length ?? 0) > 0;
  const kind = (): ChangeKind => {
    if (sectionMarksBreak(text) || parts.has("Major")) return "break";
    if (parts.has("Minor")) return semver.major(version) === 0 ? "break" : "feature";
    return patch === undefined ? kindOfNumber(version) : "repair";
  };
  return { kind: kind(), repairs };
}

/** This function gives the change notes of each version of a changelog. A heading that is no version gives nothing. */
export function changeNotes(changelog: string): Map<string, VersionNotes> {
  return new Map(changelogTexts(changelog).flatMap((section) => (semver.valid(section.version) === null ? [] : [[section.version, readSection(section)] as const])));
}

/** What a range misses. `unknown`: a missed version has no change notes that the run could read. */
export type MissedKind = ChangeKind | "unknown";

/** Each kind of `MissedKind`. */
export const MISSED_KINDS: readonly [MissedKind, ...MissedKind[]] = ["repair", "feature", "break", "unknown"];

/**
 * This function gives the kind of a list of missed versions. One break makes the list a break, also when another version has no
 * notes. Else a version with no notes makes it unknown, because that version can hold a break.
 */
export function missedKind(versions: readonly string[], notes: ReadonlyMap<string, VersionNotes>): MissedKind {
  const kinds = new Set<MissedKind>(versions.map((version) => notes.get(version)?.kind ?? "unknown"));
  return (["break", "unknown", "feature", "repair"] as const).find((kind) => kinds.has(kind)) ?? "unknown";
}
