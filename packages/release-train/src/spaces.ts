/**
 * The import policies of the spaces, for the sync rule `spaces`. A space is a set of repositories with the same guards.
 * The site of `canon` gives the policy of each home as data. The option `spaces` of `@mark1russell7/boundaries` reads
 * one policy, and it refuses an import from a less strict space with no vet.
 *
 * This module imports nothing from `sync.ts`, so `sync.ts` can import it.
 */
import { lessStrictPackages, lockedVersions, type SpacePolicy, type SpaceVet } from "@mark1russell7/boundaries";
import { isRecord } from "@mark1russell7/optional/read";
import semver from "semver";

/** The address of the policies: an object with one policy for each repository, by its name `owner/name` in lower case. */
export const IMPORT_POLICIES_URL = "https://metrograph-labs.github.io/canon/data/spaces.json";

/** The config file of the import boundaries, at the root of a repository. */
export const BOUNDARIES_CONFIG = ".dependency-cruiser.ts";

/** The file of the policy of a repository, at its root. */
export const SPACES_PATH = "spaces.json";

/** The package of the import boundaries. */
export const BOUNDARIES = "@mark1russell7/boundaries";

/** The first version of `BOUNDARIES` with the option `spaces`. */
export const SPACES_BOUNDARIES = "0.4.2";

/** The text of the wait when the run did not read `IMPORT_POLICIES_URL`. An open pull request of the sync then stays open. */
export const POLICIES_WAIT: string = `The import policy waits, because the train did not read \`${IMPORT_POLICIES_URL}\`.`;

/** The text of the key `$comment` of `spaces.json`. */
export const SPACES_COMMENT = "The release train writes this file from the spaces of canon. Do not change it by hand.";

/** The line that gives the policy to the config. */
const SPACES_IMPORT = `import spaces from "./${SPACES_PATH}" with { type: "json" };`;

const isText = (value: unknown): value is string => typeof value === "string";
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

/** This function reads one vet, or gives null when a field has the wrong type. */
function vetOf(value: unknown): SpaceVet | null {
  if (!isRecord(value)) return null;
  const { package: name, version, integrity, guards } = value;
  return isText(name) && isText(version) && isText(integrity) && isTexts(guards) ? { package: name, version, integrity, guards } : null;
}

/** This function reads one policy, or gives null when `boundaries` cannot use it. */
function policyOf(value: unknown): SpacePolicy | null {
  if (!isRecord(value)) return null;
  const { space, guards, packages, vets = [] } = value;
  if (!isText(space) || !isRecord(guards) || !isRecord(packages) || !Array.isArray(vets)) return null;
  const read = vets.map(vetOf);
  const good = Object.values(guards).every(isTexts) && Object.values(packages).every((each) => each === null || isText(each)) && !read.includes(null);
  if (!good) return null;
  const policy = { space, guards, packages, vets: read } as SpacePolicy;
  try {
    // The function throws for a space with no list of guards. The check of a repository then fails on each run.
    lessStrictPackages(policy, []);
    return policy;
  } catch {
    return null;
  }
}

/** The policy of each repository. A null is a policy with a wrong form. */
export type ImportPolicies = ReadonlyMap<string, SpacePolicy | null>;

/** This function reads the policies of `IMPORT_POLICIES_URL`, or gives null when the value is not an object. */
export function importPoliciesFrom(value: unknown): ImportPolicies | null {
  return isRecord(value) ? new Map(Object.entries(value).map(([name, each]) => [name, policyOf(each)])) : null;
}

/** This function gives the lowest version of `BOUNDARIES` in a `pnpm-lock.yaml`, or null when the lockfile has none. */
export function lockedBoundaries(lockfile: string): string | null {
  const versions = lockedVersions(lockfile).filter(({ name, version }) => name === BOUNDARIES && semver.valid(version) !== null);
  return semver.sort(versions.map(({ version }) => version))[0] ?? null;
}

/** A manifest of a workspace package, with the fields that hold its run-time dependencies. */
export interface PackageNeeds {
  readonly name: string;
  readonly dependencies: readonly string[];
}

/**
 * This function gives the text `<package>` depends on `<dependency>` for each dependency that the policy refuses.
 * It leaves out the packages of the workspace, because `boundaries` does not examine an import of them.
 */
export function refusedDependencies(policy: SpacePolicy, packages: readonly PackageNeeds[], lockfile: string): string[] {
  const matches = (key: string, name: string): boolean => (key.endsWith("*") ? name.startsWith(key.slice(0, -1)) : name === key);
  const strict = lessStrictPackages(policy, lockedVersions(lockfile));
  const own = new Set(packages.map(({ name }) => name));
  const refused = (name: string): boolean => !own.has(name) && strict.some((each) => matches(each.key, name) && !each.except.some((other) => matches(other, name)) && !each.vetted.includes(name));
  return packages.flatMap(({ name, dependencies }) => dependencies.filter(refused).sort().map((each) => `\`${name}\` depends on \`${each}\``));
}

/**
 * This function gives the text of the boundaries config with the option `spaces`. It changes only the call of
 * `boundaries()` and adds one import. It gives the same text when the config reads `spaces.json`. It gives null for a
 * form that it cannot change safely. Such a form has no call or many calls, no import of `boundaries`, or its own `spaces`.
 */
export function withSpaces(text: string): string | null {
  if (text.includes(`"./${SPACES_PATH}"`) || text.includes(`'./${SPACES_PATH}'`)) return text;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const isCode = (line: string): boolean => !/^\s*(\/\/|\/?\*)/.test(line);
  const code = lines.filter(isCode).join("\n");
  if (/\bspaces\b/.test(code)) return null;
  const imported = lines.findIndex((line) => /^import\b.*\bfrom\s+["']@mark1russell7\/boundaries["'];?\s*$/.test(line));
  const calls = lines.flatMap((line, index) => (isCode(line) && /\bboundaries\(/.test(line) ? [index] : []));
  const [call] = calls;
  if (imported === -1 || call === undefined || calls.length > 1) return null;
  const line = lines[call] ?? "";
  const changed = line
    .replace(/\bboundaries\((import\.meta\.dirname|[A-Za-z_$][\w$]*)\)/, "boundaries($1, { spaces })")
    .replace(/\bboundaries\((import\.meta\.dirname|[A-Za-z_$][\w$]*), \{(?! spaces \})(\s*)(?=\S)/, "boundaries($1, { spaces,$2")
    .replace(/\bboundaries\((import\.meta\.dirname|[A-Za-z_$][\w$]*), \{\s*$/, `boundaries($1, {${eol}${indentAfter(lines, call)}spaces,`);
  if (changed === line) return null;
  lines[call] = changed;
  lines.splice(imported + 1, 0, SPACES_IMPORT);
  return lines.join(eol);
}

/** This function gives the indent of the line after the line at `index`. */
function indentAfter(lines: readonly string[], index: number): string {
  return /^\s*/.exec(lines[index + 1] ?? "")?.[0] ?? "";
}
