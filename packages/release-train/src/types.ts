import type { KeptRange } from "./keep.ts";
/** The four sections of a `package.json` that hold dependencies. */
export type DepType = "dependencies" | "peerDependencies" | "optionalDependencies" | "devDependencies";

/** This list holds each dependency section, in a fixed sequence. */
export const DEP_TYPES: readonly DepType[] = [
  "dependencies",
  "peerDependencies",
  "optionalDependencies",
  "devDependencies",
];

/** The kind of a dependency specifier. */
export type SpecKind = "registry" | "workspace" | "github" | "git" | "file" | "link" | "tarball" | "tag";

/** These specifier kinds stop the release of a published package when they are in a runtime section. */
export const BLOCKING_KINDS: readonly SpecKind[] = ["github", "git", "file", "link", "tarball"];

/** The part of a `package.json` that the graph uses. */
export interface Manifest {
  name?: string;
  version?: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
  packageManager?: string;
  /** The graph reads only the names of the scripts that the updater starts (`RepoHooks`). */
  scripts?: Record<string, unknown>;
  /** The settings of the train: `mergeGates` (merge-gates.ts) and `keep` (keep.ts). The graph reads only `keep`. */
  releaseTrain?: unknown;
}

/** The root script that the train starts after the install of each update. Its file changes go into the train commit. */
export const UPDATE_SCRIPT = "release-train:update";

/** This pattern matches a workflow file of GitHub Actions. */
export const WORKFLOW_FILE: RegExp = /^\.github\/workflows\/[^/]+\.ya?ml$/;

/**
 * This function tells if a repository has CI: a workflow file of GitHub Actions in the paths of its tree. A push to a
 * repository with no workflow file starts no CI run.
 */
export function hasCiWorkflow(paths: Iterable<string>): boolean {
  for (const p of paths) if (WORKFLOW_FILE.test(p)) return true;
  return false;
}

/** The scripts of a repository that the updater of the train starts, so a dry run can name them. */
export interface RepoHooks {
  /** This value is true when the root `package.json` has the script `release-train:update`. */
  update?: boolean;
  /** The folders of the `package.json` files with a `version` script. The root folder is the empty string. */
  version?: string[];
}

/** A `package.json` file and its folder in the repository. The root folder is the empty string. */
export interface ManifestFile {
  path: string;
  manifest: Manifest;
}

/** A `package.json` that the run could not read, with the reason. The folder `path` of the root is the empty string. */
export interface ManifestFault {
  path: string;
  reason: string;
}

/** The kind of the lockfile at the root of a repository. */
export type LockKind = "pnpm" | "npm" | "yarn" | "none";

/** The resolved versions of a lockfile: folder of the importer, then dependency name, then version. */
export type Resolved = Record<string, Record<string, string>>;

/** A version that an open pull request sets in one `package.json`. */
export interface PullVersion {
  /** The number of the pull request. */
  number: number;
  /** The folder of the `package.json` in the repository. The root folder is the empty string. */
  path: string;
  version: string;
}

/** The data of one repository that the graph builder reads. */
export interface RepoSnapshot {
  name: string;
  /** The GitHub account of the repository. Absent: the account is the owner of the graph. */
  account?: string;
  private: boolean;
  defaultBranch: string;
  manifests: ManifestFile[];
  lockKind: LockKind;
  resolved: Resolved;
  warnings: string[];
  /** The text of `pnpm-workspace.yaml`, or null when the repository has no such file. */
  pnpmWorkspace?: string | null;
  /** The `packageManager` field of the root `package.json`, for example `pnpm@12.0.0`. */
  packageManager?: string | null;
  /** The count of the changeset files on the default branch (`.changeset/*.md`, not the README). */
  pendingChangesets?: number;
  /** The parts of the manifests that the run could not read. Not set: the run read each `package.json` of the workspace. */
  unread?: ManifestFault[];
  /** The git submodules in the folders of the workspace. A clone of the train has no submodules, so their packages are missing. */
  submodules?: string[];
  /** True when the default branch has a workflow file of GitHub Actions. Not set: a snapshot from before the field. */
  ci?: boolean;
  /** The versions that the open pull requests set. Not set: a snapshot from before the field, or a failed read. */
  pulls?: PullVersion[];
}

/** The state of one package on the npm registry. */
export interface NpmInfo {
  exists: boolean;
  latest: string | null;
  /** This value is true when another person publishes the npm package of this name, for example for a copied package. */
  foreign?: boolean;
  /**
   * The build of the latest version, from its SLSA provenance on npm. It has the GitHub repository and the workflow file.
   * npm checks the signed provenance when it takes the publish. null: the version has no provenance.
   * Not set: collect did not read it (a snapshot from before the field).
   */
  provenance?: Provenance | null;
  /** Each version of the package on npm, under each dist-tag. Not set: a snapshot from before the field. */
  versions?: string[];
  /**
   * The runtime ranges of the latest version on npm. Each section maps the name of a dependency to its range.
   * pnpm writes a real range in place of `workspace:` at the publish. Not set: a snapshot from before the field.
   */
  latestDeps?: Partial<Record<DepType, Record<string, string>>>;
  /** The publish time of each version on npm, by version. Not set: npm gave no times, or a snapshot from before the field. */
  times?: Record<string, string>;
}

/** The repository and the workflow file that built a version, from its provenance. */
export interface Provenance {
  repository: string;
  workflow: string;
}

/** A package of the owner: a `package.json` with a name and without `"private": true`. */
export interface PackageNode {
  name: string;
  repo: string;
  path: string;
  version: string | null;
  repoPrivate: boolean;
  npm: NpmInfo;
}

/** An importer is a `package.json` in a repository. It can depend on the packages of the owner. */
export interface Importer {
  id: string;
  repo: string;
  path: string;
  name: string | null;
  version: string | null;
  published: boolean;
  repoPrivate: boolean;
}

/**
 * This function gives the key of a change in the manifest and in the lockfile.
 * The key is the field `key` of an npm alias. Without it, the key is the name of the dependency.
 */
export function manifestKey(item: { dep: string; key?: string | undefined }): string {
  return item.key ?? item.dep;
}

/** A dependency of an importer on a package of the owner. */
export interface Edge {
  from: string;
  fromName: string | null;
  /**
   * The key of the dependency in the manifest. It is the name of the target. For an npm alias it is the alias, as in
   * "core-alias": "npm:@ex/core@^1.0.0". The edit of the manifest and the lockfile use this key.
   */
  key: string;
  to: string;
  type: DepType;
  spec: string;
  kind: SpecKind;
  range: string | null;
  resolved: string | null;
  sameRepo: boolean;
  blocking: boolean;
}

/** A summary of one repository. */
export interface RepoInfo {
  name: string;
  /** The GitHub account of the repository. Absent: the account is the owner of the graph. */
  account?: string;
  private: boolean;
  lockKind: LockKind;
  packages: string[];
  importers: number;
  warnings: string[];
  /** True when the release train must put the scopes of the owner into `minimumReleaseAgeExclude` of pnpm. */
  needsAgeRule?: boolean;
  /** The count of the changeset files on the default branch. */
  pendingChangesets?: number;
  /** The git submodules in the folders of the workspace. */
  submodules?: string[];
  /**
   * False when the default branch has no workflow file of GitHub Actions. Then a push starts no CI run and is outside the
   * limit of a run, and a pull request gets no check. Not set: not known, and a push counts.
   */
  ci?: boolean;
  /** The scripts of the repository that the updater starts. Absent: the repository has none of them. */
  hooks?: RepoHooks;
  /** The ranges that the repository keeps on purpose (`releaseTrain.keep` of its root package.json, keep.ts). Absent: none. */
  keeps?: KeptRange[];
}

/** The dependency graph of the packages of one owner. */
export interface Graph {
  /** The home account: it owns the template and the npm scope. A repository can be in a different account (`RepoInfo.account`). */
  owner: string;
  generatedAt: string;
  repos: RepoInfo[];
  packages: PackageNode[];
  importers: Importer[];
  edges: Edge[];
  warnings: string[];
  /** The versions that the open pull requests set, with the repository of each pull request. */
  pulls?: (PullVersion & { repo: string })[];
}
