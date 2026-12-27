import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import semver from "semver";
import { addChangelogSection, changesetText, decideBump, decisionBreaks, setManifestVersion, typedFiles } from "./release.ts";
import { ageExcludeAdd, ageRuleEdit, globMatch, ownScopes } from "./settings.ts";
import type { LockChange, ReleaseDone, RepoUpdate, UpdateResult, Updater, YoungItem } from "./apply.ts";
import type { FetchFn } from "./collect.ts";
import type { Clock } from "@mark1russell7/service";
import { tarballWait } from "./tarballs.ts";
import type { AccountOf, Accounts } from "./accounts.ts";
import { TRAIN_BRANCH } from "./apply.ts";

/**
 * This function gives the name of the changeset file of an update. The name holds the fingerprint of the update, so a
 * rebuild of the branch writes the same file. A name that the default branch has already (an unreleased changeset of an
 * earlier run) gets a number: the Changesets check of the pull request needs a new file.
 */
export function changesetName(exists: (name: string) => boolean, fingerprint: string): string {
  const base = `release-train-${fingerprint.slice(0, 8)}`;
  let name = `${base}.md`;
  for (let n = 2; exists(name); n++) name = `${base}-${n}.md`;
  return name;
}
import { parseNpmLock, parsePnpmLock } from "./parse.ts";
import { SYNC_BRANCH, syncCommitMessage, syncRepo, workflowsRefused } from "./sync.ts";
import type { RepoFiles, SyncJob, SyncPush, SyncResult, SyncUpdater } from "./sync.ts";
import { UPDATE_SCRIPT, manifestKey, type LockKind, type Resolved } from "./types.ts";
import { FIX_TEXT, REPORT_LEFT, fixCommitMessage, fixFingerprint, fixTrailer, parseFixMarks, patchTarget, onlyGeneratedNames } from "./version-fix.ts";
import type { FixDone, FixJob, FixMark, FixResult, VersionFixer } from "./version-fix.ts";

/** The result of one command. */
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The function that starts one command. Tests give a mock. */
export type RunFn = (cmd: string, args: readonly string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<RunResult>;

const runCommand: RunFn = (cmd, args, opts) =>
  new Promise((resolve) => {
    execFile(
      cmd,
      [...args],
      { cwd: opts.cwd, env: opts.env, maxBuffer: 64 * 1024 * 1024, shell: process.platform === "win32", timeout: 15 * 60 * 1000 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

/** This function replaces the range in a dependency specifier, also in an `npm:` alias. It gives null when it cannot. */
export function replaceRange(spec: string, range: string, newRange: string): string | null {
  const s = spec.trim();
  if (s === range) return newRange;
  if (s.startsWith("npm:") && s.endsWith(`@${range}`)) return `${s.slice(0, s.length - range.length)}${newRange}`;
  return null;
}

/** The keys that an assignment must not write: they name the prototype of an object, not a dependency. */
const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/**
 * This function changes the ranges of the breaking items in the `package.json` text of one folder. It keeps the indent.
 * The field `dep` of an edit is the key of the dependency in the manifest: for an npm alias it is the alias.
 */
export function editManifest(text: string, edits: readonly { type: string; dep: string; range: string; newRange: string }[]): { text: string; failed: string[] } {
  const m = JSON.parse(text) as Record<string, Record<string, string> | undefined>;
  const failed: string[] = [];
  for (const e of edits) {
    // Only an own key of the manifest is a section or a dependency: a name such as "__proto__" names no dependency, and an
    // assignment to it would change Object.prototype (CodeQL js/prototype-polluting-assignment).
    const section = Object.hasOwn(m, e.type) ? m[e.type] : undefined;
    const spec = section !== undefined && Object.hasOwn(section, e.dep) ? section[e.dep] : undefined;
    const next = spec === undefined ? null : replaceRange(spec, e.range, e.newRange);
    if (!section || next === null || UNSAFE_KEYS.has(e.dep)) {
      failed.push(e.dep);
      continue;
    }
    section[e.dep] = next;
  }
  const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? "  ";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let out = JSON.stringify(m, null, indent);
  if (eol === "\r\n") out = out.replace(/\n/g, "\r\n");
  if (text.endsWith("\n")) out += eol;
  return { text: out, failed };
}

/** This function lists the changes of the resolved versions between two lockfile states. */
export function lockChanges(before: Resolved, after: Resolved, intended: ReadonlySet<string>): LockChange[] {
  const out: LockChange[] = [];
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const path of paths) {
    const b = before[path] ?? {};
    const a = after[path] ?? {};
    for (const dep of [...new Set([...Object.keys(b), ...Object.keys(a)])].sort()) {
      if (b[dep] === a[dep]) continue;
      out.push({ path, dep, from: b[dep] ?? null, to: a[dep] ?? null, intended: intended.has(`${path}|${dep}`) });
    }
  }
  return out;
}

/** The minimumReleaseAge policy of pnpm in one repository. */
export interface ReleaseAgePolicy {
  /** The minimum age of a version in minutes. 0 means no policy. */
  minutes: number;
  /** The patterns of `minimumReleaseAgeExclude`, for example `@scope/*` or `name@1.2.3`. */
  exclude: string[];
}

/**
 * This function reads the minimumReleaseAge policy from `pnpm-workspace.yaml` and `.npmrc`.
 * When the files do not set it, pnpm 11 and later use 1440 minutes (1 day), and older versions use 0.
 */
export function releaseAgePolicy(workspaceYaml: string, npmrc: string, pnpmVersion: string): ReleaseAgePolicy {
  const lines = workspaceYaml.split(/\r?\n/);
  const fromYaml = settingOf(lines, "minimumReleaseAge", ":");
  const fromRc = settingOf(npmrc.split(/\r?\n/), "minimum-release-age", "=");
  const major = semver.coerce(pnpmVersion)?.major ?? 0;
  const number = (v: string | null): number | null => (v !== null && /^\d+$/.test(v) ? Number(v) : null);
  const minutes = number(fromYaml) ?? number(fromRc) ?? (major >= 11 ? 1440 : 0);
  const exclude: string[] = [];
  const list = settingOf(lines, "minimumReleaseAgeExclude", ":");
  if (list !== null && list.startsWith("[") && list.endsWith("]")) exclude.push(...list.slice(1, -1).split(","));
  else if (list === "") {
    const start = lines.findIndex((l) => l.trim().startsWith("minimumReleaseAgeExclude"));
    for (const l of lines.slice(start + 1)) {
      const t = l.trim();
      if (t === "" || t.startsWith("#")) continue;
      if (!t.startsWith("-") || (l === l.trimStart() && !t.startsWith("-"))) break;
      const hash = t.indexOf(" #");
      exclude.push(hash >= 0 ? t.slice(1, hash) : t.slice(1));
    }
  }
  return { minutes, exclude: exclude.map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean) };
}

/** This function gives the value of a "key: value" or "key=value" line, or null. */
function settingOf(lines: readonly string[], key: string, sep: string): string | null {
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith(key)) continue;
    const rest = line.slice(key.length).trimStart();
    if (rest.startsWith(sep)) return rest.slice(sep.length).trim();
  }
  return null;
}

/** This function tells if a pattern of `minimumReleaseAgeExclude` matches a version of a package. */
export function ageExcluded(patterns: readonly string[], name: string, version: string): boolean {
  return patterns.some((p) => {
    const at = p.indexOf("@", 1);
    const namePart = at > 0 ? p.slice(0, at) : p;
    const versions = at > 0 ? p.slice(at + 1).split("||").map((s) => s.trim()) : null;
    return globMatch(namePart, name) && (versions === null || versions.includes(version));
  });
}

/** The options of the updater that uses git and the package manager of the repository. */
export interface GitUpdaterOptions {
  /** The home account. It owns the npm scope. */
  owner: string;
  /** The token of the home account. */
  token: string;
  /** This function gives the account of each repository. The default is the home account for each repository. */
  accountOf?: AccountOf;
  /** The accounts of the run. A repository takes the token of its account. The default is `token` for each repository. */
  accounts?: Accounts;
  author: { name: string; email: string };
  run?: RunFn;
  tmpRoot?: string;
  /** The function that reads the publish times from the npm registry. Tests give a mock. */
  fetch?: FetchFn;
  registry?: string;
  now?: () => number;
  /** This clock waits between the requests for a tarball that is not ready. Tests give a clock that does not wait. */
  clock?: Clock;
  /** This function gets the lines of the wait for the tarballs. */
  log?: (line: string) => void;
}

function readText(file: string): string {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

/** The package of the shared conventions, and its first version with `conventions fix`. */
export const CONVENTIONS = "@mark1russell7/conventions";
export const FIX_SINCE = "0.8.2";

/** The root script that checks the API reports, and the report of a package when the repository names no other file. */
export const API_SCRIPT = "check:api";

export { UPDATE_SCRIPT } from "./types.ts";

/** The names of the environment variables that no child command gets: tokens, secrets, keys and the settings of the train. */
export const CREDENTIAL_NAME: RegExp = /TOKEN|SECRET|_KEY$|^RELEASE_TRAIN_/i;

/** The commit, the branch and the folder of a clone, for the environment of the scripts of the clone. */
export interface CloneIdentity {
  /** The full name of the repository, `owner/name`. */
  readonly repository: string;
  /** The folder of the clone. */
  readonly workspace: string;
  /** The branch of the clone. */
  readonly branch: string;
  /** The commit of the clone. When it is undefined or empty, the environment has no `GITHUB_SHA`, so a tool reads `HEAD`. */
  readonly sha?: string | undefined;
  /** The event file of the clone (`cloneEvent`). When it is undefined, the environment has no `GITHUB_EVENT_PATH`. */
  readonly event?: string | undefined;
}

/**
 * The variables of GitHub Actions that no script of a clone gets. Each one names a part of the run of the train that the
 * clone does not have. These parts are the id or a ref of the repository of the train, its workflow file and the files of its job. A script that
 * writes `GITHUB_ENV`, `GITHUB_PATH` or `GITHUB_OUTPUT` changes the next steps of the job of the train, so these go too.
 */
export const TRAIN_ONLY_VARIABLES: readonly string[] = [
  "GITHUB_REPOSITORY_ID",
  "GITHUB_REF_PROTECTED",
  "GITHUB_HEAD_REF",
  "GITHUB_BASE_REF",
  "GITHUB_WORKFLOW_REF",
  "GITHUB_WORKFLOW_SHA",
  "GITHUB_ENV",
  "GITHUB_PATH",
  "GITHUB_OUTPUT",
  "GITHUB_STATE",
  "GITHUB_STEP_SUMMARY",
  // The event of the train names the repository of the train and its visibility. A rule of conventions reads the
  // visibility there, so a private clone was public to it. The clone gets its own event file (`cloneEvent`).
  "GITHUB_EVENT_PATH",
];

/** The event file of a clone, in its `.git` folder: git lists no file there, and the folder of the clone goes after the update. */
export const CLONE_EVENT_FILE: string = ".git/release-train-event.json";

/**
 * This function gives the text of the event file of a clone. The scripts read two fields of the event of a run in that
 * repository: the full name and the visibility of the repository.
 */
export function cloneEvent(repository: string, isPrivate: boolean): string {
  return `${JSON.stringify({ repository: { full_name: repository, private: isPrivate } })}\n`;
}

/**
 * This function gives the environment of a script of a clone. The repository, the commit, the ref and the folder are those of
 * the clone, as in CI of its branch. The variables of `TRAIN_ONLY_VARIABLES` go. Before 0.3.19, a build read the commit of the
 * train in `GITHUB_SHA`, and the plugin of site-pages stopped: "git cannot read the commit".
 */
export function cloneEnv(env: Readonly<NodeJS.ProcessEnv>, clone: CloneIdentity): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...env };
  for (const name of [...TRAIN_ONLY_VARIABLES, "GITHUB_SHA"]) delete e[name];
  Object.assign(e, {
    GITHUB_REPOSITORY: clone.repository,
    GITHUB_WORKSPACE: clone.workspace,
    GITHUB_REF: `refs/heads/${clone.branch}`,
    GITHUB_REF_NAME: clone.branch,
    GITHUB_REF_TYPE: "branch",
  });
  if (clone.sha !== undefined && clone.sha !== "") e["GITHUB_SHA"] = clone.sha;
  if (clone.event !== undefined && clone.event !== "") e["GITHUB_EVENT_PATH"] = clone.event;
  return e;
}

/**
 * This function gives the arguments of `pnpm` that build the packages of the API reports and the packages that they depend
 * on. A package with no report does not build. An example is a site: its build can read the history of git, and the clone of
 * the train has one commit. With no report file, or with a report of the root package, each package builds.
 * @param files - The files of the reports on the default branch, relative to the root of the clone, with `/`.
 * @param report - The path of the report in a package folder, for example `test/api/public-api.txt`.
 */
export function reportBuildArgs(files: readonly string[], report: string): string[] {
  const each = ["-r", "--if-present", "run", "build"];
  const folders = new Set<string>();
  for (const file of files) {
    if (!file.endsWith(`/${report}`)) return each;
    folders.add(file.slice(0, -report.length - 1));
  }
  if (folders.size === 0) return each;
  return ["-r", "--if-present", ...[...folders].sort().flatMap((folder) => ["--filter", `{${folder}}...`]), "run", "build"];
}

/**
 * This function tells if a child command gets the token of the train. Only `git clone`, `git fetch` and `git push` get it.
 * They start no code of the repository. Each other command, and each package manager, gets no token.
 */
export function needsGitAuth(cmd: string, args: readonly string[]): boolean {
  return cmd === "git" && (args[0] === "clone" || args[0] === "fetch" || args[0] === "push");
}

/**
 * This function gives the arguments of `api-report` that write the reports that the script `check:api` compares.
 * A script `api-report check <folders and options>` gives `update` with the same folders and options. With no
 * folder, `api-report` reads the globs of the workspace, and these can leave out the root package. Logger names only
 * `site` in its workspace, and its script is `api-report check .`. For any other form, the function gives `update`.
 */
export function apiReportUpdateArgs(script: string | undefined): string[] {
  const match = /^\s*api-report\s+check((?:\s+[\w./@:=*!-]+)*)\s*$/.exec(script ?? "");
  if (match === null) return ["update"];
  return ["update", ...(match[1] ?? "").trim().split(/\s+/).filter((part) => part !== "")];
}
export const API_REPORT = "test/api/public-api.txt";
/** The package of the reports. A new version can change the form of each report. */
export const API_REPORT_PACKAGE = "@mark1russell7/api-report";

function tail(s: string, n = 800): string {
  const t = s.trim();
  return t.length > n ? `...${t.slice(-n)}` : t;
}

/**
 * This function gives the lines of a tool output that tell a failure. A line that names an error stays. When that
 * line ends with a colon, the indented lines below it stay too, because they hold the reason (`api-report` prints so).
 */
function errorLines(text: string): string[] {
  const kept: string[] = [];
  let heading = false;
  for (const line of text.split("\n")) {
    const named = /error/i.test(line);
    heading = (heading && /^\s+\S/.test(line)) || (named && line.trimEnd().endsWith(":"));
    if (named || heading) kept.push(line);
  }
  return kept;
}

/** This function reads the scripts of a package.json. It gives undefined when the file has none or does not parse. */
function readScripts(file: string): Record<string, unknown> | undefined {
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as { scripts?: Record<string, unknown> }).scripts;
  } catch {
    return undefined;
  }
}

/** The options of an install of npm that starts no install script and prints no advice. */
const QUIET_INSTALL = ["--ignore-scripts", "--no-audit", "--no-fund"] as const;

/** The lockfiles: the package manager writes them, so the formatter of the repository does not change them. */
const LOCKFILES = new Set(["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock"]);

/** The result of `conventions fix` in a clone: the files that it changed, and the fix that the train removed because it broke the typecheck. */
interface FixOutcome {
  fixed: string[];
  reverted: string[];
  error: string | null;
  /** The step that failed with the fix, when it is not `typecheck`. */
  step?: string;
}

/**
 * This function makes the updater that works in a shallow clone of each repository. For pnpm, it first sets each range to the
 * exact target version and starts `pnpm install --lockfile-only`. Then it sets each range to its final value and starts the install
 * again and a frozen check. For npm, it uses the npm equivalents. Then it checks the lockfile and pushes one commit to the branch
 * of the train. The token goes to git in the environment, not in a URL.
 */
export function gitUpdater(o: GitUpdaterOptions): Updater & SyncUpdater & VersionFixer {
  const run = o.run ?? runCommand;
  const f: FetchFn = o.fetch ?? ((u, i) => fetch(u, i));
  const registry = o.registry ?? "https://registry.npmjs.org";
  const now = o.now ?? Date.now;
  interface Packument {
    time?: Record<string, string>;
    "dist-tags"?: Record<string, string>;
    versions?: Record<string, { dist?: { tarball?: string } }>;
  }
  const packuments = new Map<string, Promise<Packument>>();
  /** This function reads the document of a package from the npm registry. It gives an empty document on an error. */
  const packument = (dep: string): Promise<Packument> => {
    const known = packuments.get(dep);
    if (known) return known;
    const p = (async (): Promise<Packument> => {
      try {
        const res = await f(`${registry}/${dep.replaceAll("/", "%2f")}`, { headers: { accept: "application/json" } });
        return res.ok ? ((await res.json()) as Packument) : {};
      } catch {
        return {};
      }
    })();
    packuments.set(dep, p);
    return p;
  };
  const missingTarballs = tarballWait({
    fetch: f,
    registry,
    tarballOf: async (dep, version) => (await packument(dep)).versions?.[version]?.dist?.tarball,
    ...(o.log ? { log: o.log } : {}),
    ...(o.clock ? { clock: o.clock } : {}),
  });
  const publishTimes = async (dep: string): Promise<Record<string, string>> => (await packument(dep)).time ?? {};
  /** This function reads the typed files of a published version. It gives null when npm does not give them. */
  const publishedTypes = async (name: string, version: string): Promise<Map<string, string> | null> => {
    const url = (await packument(name)).versions?.[version]?.dist?.tarball;
    if (!url) return null;
    try {
      const res = await f(url, {});
      return res.ok ? typedFiles(new Uint8Array(await res.arrayBuffer())) : null;
    } catch {
      return null;
    }
  };
  const accountOf = o.accountOf ?? ((): string => o.owner);
  const slug = (repo: string): string => `${accountOf(repo)}/${repo}`;
  // Each child command gets the environment of the train with no token, secret or key. The package managers and the
  // scripts start code of the repository (a pnpmfile, a version script, a build), so they never get the token.
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (CREDENTIAL_NAME.test(k) || k.startsWith("GIT_CONFIG_")) continue;
    env[k] = v;
  }
  Object.assign(env, { CI: "true", GIT_TERMINAL_PROMPT: "0" });
  /**
   * Only `git clone`, `git fetch` and `git push` get a token, in the git config of their own environment. Each repository
   * gets only the token of its account.
   */
  const gitAuthEnv = (repo: string): NodeJS.ProcessEnv => {
    const token = o.accounts?.token(accountOf(repo)) ?? o.token;
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    return {
      ...env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    };
  };
  const envFor = (cmd: string, args: readonly string[], repo: string): NodeJS.ProcessEnv => (needsGitAuth(cmd, args) ? gitAuthEnv(repo) : env);

  type Sh = (cmd: string, args: string[], what: string) => Promise<RunResult>;
  /** This function gives the command helper of the clone folder of a repository. It throws on an exit code that is not 0. */
  const shell = (dir: string, repo: string): Sh => async (cmd, args, what) => {
    const r = await run(cmd, args, { cwd: dir, env: envFor(cmd, args, repo) });
    if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${tail(r.stderr || r.stdout)}`);
    return r;
  };
  /** This function clones the default branch and fetches a branch of the train. It gives the remote ref and if the branch exists. */
  const checkout = async (dir: string, sh: Sh, repo: string, branch: string, defaultBranch: string): Promise<{ remoteRef: string; hasRemote: boolean }> => {
    await sh("git", ["clone", "--quiet", "--depth", "1", "--no-tags", "--branch", defaultBranch, `https://github.com/${slug(repo)}.git`, "."], "git clone");
    const remoteRef = `refs/remotes/origin/${branch}`;
    const fetchArgs = ["fetch", "--quiet", "--depth", "2", "origin", `+refs/heads/${branch}:${remoteRef}`];
    const fetched = await run("git", fetchArgs, { cwd: dir, env: envFor("git", fetchArgs, repo) });
    return { remoteRef, hasRemote: fetched.code === 0 };
  };
  /** This function pushes the commit to a branch. When the branch already has the same content in the changed files, it does not push. */
  const pushHead = async (dir: string, sh: Sh, branch: string, remote: { remoteRef: string; hasRemote: boolean }, rebuild: boolean): Promise<{ status: "same" | "pushed"; sha: string }> => {
    const { remoteRef, hasRemote } = remote;
    const head = (await sh("git", ["rev-parse", "HEAD"], "git rev-parse")).stdout.trim();
    if (hasRemote && !rebuild) {
      const ours = (await sh("git", ["diff", "--name-only", "HEAD~1", "HEAD"], "git diff")).stdout.split("\n");
      const theirs = (await run("git", ["diff", "--name-only", `${remoteRef}~1`, remoteRef], { cwd: dir, env })).stdout.split("\n");
      const files = [...new Set([...ours, ...theirs].map((f) => f.trim()).filter(Boolean))];
      const same = await run("git", ["diff", "--quiet", remoteRef, "HEAD", "--", ...files], { cwd: dir, env });
      if (same.code === 0) return { status: "same", sha: (await sh("git", ["rev-parse", remoteRef], "git rev-parse")).stdout.trim() };
    }
    await sh("git", ["push", "--quiet", "--force", "origin", `HEAD:refs/heads/${branch}`], "git push");
    return { status: "pushed", sha: head };
  };

  /**
   * This function starts `conventions fix` of the target version, when the update moves the repository to a version that
   * has the command. It gives the changed files. A break that stays does not stop the update: CI of the pull request shows it.
   * The rules read the repository from GITHUB_REPOSITORY, so it names the repository of the clone, not the train (`cloneEnv`).
   * The rule typed-files reads the tsconfig files with the typescript of the repository, so the packages are installed
   * first, with no install scripts. The install and the fix get no git credentials: they need none.
   *
   * A fix can break the build of a repository that its tests did not know (conventions 0.12.0: TS6059 and TS9037). So
   * when the repository has a `typecheck` script, the function starts it after the fix. When it fails, the function
   * starts it again without the fix. When it then passes, the fix caused the failure: the function removes the fix and
   * gives the files in `reverted`, with the first error lines. Else the failure is not from the fix, and the fix stays.
   *
   * A fix can add the script `check:api`. That script fails until the repository has its reports.
   * So the function writes the first reports in the same commit. It updates the lockfile, builds and starts `api-report update`. When a step
   * fails, the root `package.json` and the lockfile go back. Thus an update cannot add the script without its reports.
   * The build follows CI: the root script when the repository has one, else the script of each package.
   *
   * An update that moves `api-report` builds only the packages with a report and their dependencies (`reportBuildArgs`).
   */
  /**
   * This function gives the steps that write the API reports: the lockfile, the install, the build as CI does it, and `api-report update`.
   * With the files of the reports on the default branch, a pnpm build with no root script builds only their packages.
   */
  const reportSteps = (dir: string, u: Pick<RepoUpdate, "lockKind">, reports: readonly string[] = []): readonly (readonly [string, readonly string[]])[] => [
    u.lockKind === "npm" ? ["npm", ["install", "--package-lock-only", ...QUIET_INSTALL]] : ["pnpm", ["install", "--lockfile-only"]],
    ...reportBuildSteps(dir, u, reports),
  ];

  /** This function gives the steps of `reportSteps` that do not change the lockfile: the install, the build and `api-report update`. */
  const reportBuildSteps = (dir: string, u: Pick<RepoUpdate, "lockKind">, reports: readonly string[] = []): readonly (readonly [string, readonly string[]])[] => {
    const manifest = join(dir, "package.json");
    const npm = u.lockKind === "npm";
    const workspaces = (JSON.parse(readFileSync(manifest, "utf8")) as { workspaces?: unknown }).workspaces !== undefined;
    const eachBuild: readonly (readonly [string, readonly string[]])[] = npm ? (workspaces ? [["npm", ["run", "build", "--workspaces", "--if-present"]]] : []) : [["pnpm", reportBuildArgs(reports, reportFile(manifest))]];
    const scripts = readScripts(manifest);
    const check = scripts?.[API_SCRIPT];
    const update = apiReportUpdateArgs(typeof check === "string" ? check : undefined);
    return [
      npm ? ["npm", ["ci", ...QUIET_INSTALL]] : ["pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"]],
      ...(typeof scripts?.["build"] === "string" ? [[npm ? "npm" : "pnpm", ["run", "build"]] as const] : eachBuild),
      npm ? ["npm", ["exec", "--", "api-report", ...update]] : ["pnpm", ["exec", "api-report", ...update]],
    ];
  };

  /** This function gives the path of a report inside a package: the file that the repository names, or the default. */
  const reportFile = (manifest: string): string => {
    const config = (JSON.parse(readFileSync(manifest, "utf8")) as { apiReport?: { report?: unknown } }).apiReport?.report;
    return typeof config === "string" ? config.replace(/^\.\//, "") : API_REPORT;
  };

  /**
   * A new version of `api-report` can change the form of each report, and then `check:api` fails with no change to the API.
   * So an update that moves the tool in a repository with the script writes the reports in the same commit. The default branch
   * passed `check:api` with the old tool, so a difference in the commit comes from the tool. When a step fails, the update
   * stays and the function gives the reason. Then `check:api` is red on the pull request, and its body tells the step.
   */
  const reportUpdate = async (dir: string, u: RepoUpdate, fixEnv: NodeJS.ProcessEnv, fixed: readonly string[]): Promise<{ reports: string[]; error: string | null; step?: string }> => {
    const manifest = join(dir, "package.json");
    if (!u.items.some((i) => i.dep === API_REPORT_PACKAGE) || typeof readScripts(manifest)?.[API_SCRIPT] !== "string") return { reports: [], error: null };
    const report = reportFile(manifest);
    const isReport = (file: string): boolean => file === report || file.endsWith(`/${report}`);
    // The fix wrote the first reports after the lockfile moved, so they have the new form.
    if (fixed.some(isReport)) return { reports: [], error: null };
    // The default branch passed `check:api`, so each package that `api-report` reads has its report there.
    const tracked = await run("git", ["ls-files"], { cwd: dir, env: fixEnv });
    const committed = tracked.code === 0 ? tracked.stdout.split("\n").filter(isReport) : [];
    for (const [cmd, args] of reportSteps(dir, u, committed)) {
      const result = await run(cmd, [...args], { cwd: dir, env: fixEnv });
      if (result.code !== 0) {
        const error = errorLines(`${result.stdout}\n${result.stderr}`).slice(0, 5).join("\n");
        return { reports: [], error: error === "" ? tail(result.stdout || result.stderr, 500) : error, step: `${cmd} ${args.join(" ")}` };
      }
    }
    const listed = await run("git", ["ls-files", "--modified", "--others", "--exclude-standard"], { cwd: dir, env: fixEnv });
    return { reports: listed.stdout.split("\n").filter(isReport), error: null };
  };

  /** This function gives the reference pages that `api-report update` writes from the reports, from the root `package.json`. */
  const referencePages = (manifest: string): Set<string> => {
    const pages = (JSON.parse(readFileSync(manifest, "utf8")) as { apiReport?: { pages?: unknown } }).apiReport?.pages;
    const files = (Array.isArray(pages) ? pages : []).map((page) => (page as { reference?: unknown } | null)?.reference);
    return new Set(files.filter((file): file is string => typeof file === "string").map((file) => file.replace(/^\.\//, "")));
  };

  /**
   * This function writes the API reports of a clone again, for a version fix. It gives the new text of each report that
   * changed, and the clone keeps its old files. A report that differs in more than generated names is an API change.
   * Then the function gives a reason and no text, so the check stays red and a person decides. A reference page comes from
   * a report, so it goes with the reports.
   */
  const renamedReports = async (dir: string, lockKind: LockKind, e: NodeJS.ProcessEnv): Promise<{ texts: Map<string, string>; reason: string | null; error: string | null }> => {
    const none = { texts: new Map<string, string>(), reason: null, error: null };
    const manifest = join(dir, "package.json");
    if (typeof readScripts(manifest)?.[API_SCRIPT] !== "string") return { ...none, reason: `the root package.json has no script ${API_SCRIPT}` };
    const report = reportFile(manifest);
    const isReport = (file: string): boolean => file === report || file.endsWith(`/${report}`);
    const pages = referencePages(manifest);
    const inGit = await run("git", ["ls-files"], { cwd: dir, env: e });
    if (inGit.code !== 0) return { ...none, error: `git ls-files failed (exit ${inGit.code}): ${tail(inGit.stderr || inGit.stdout)}` };
    const tracked = inGit.stdout.split("\n").filter((file) => isReport(file) && existsSync(join(dir, file)));
    const before = new Map(tracked.map((file) => [file, readFileSync(join(dir, file), "utf8")]));
    for (const [step, [cmd, args]] of reportBuildSteps(dir, { lockKind }, tracked).entries()) {
      const result = await run(cmd, [...args], { cwd: dir, env: e });
      // The install reads npm, so it can pass in a next run. The build and the report give the same result for one head.
      if (result.code !== 0) return { ...none, [step === 0 ? "error" : "reason"]: `${cmd} ${args.join(" ")} failed (exit ${result.code}): ${tail(errorLines(`${result.stdout}\n${result.stderr}`).slice(0, 5).join("\n") || result.stderr || result.stdout, 500)}` };
    }
    const listed = await run("git", ["ls-files", "--modified", "--others", "--exclude-standard"], { cwd: dir, env: e });
    if (listed.code !== 0) return { ...none, error: `git ls-files --modified failed (exit ${listed.code}): ${tail(listed.stderr || listed.stdout)}` };
    const changed = new Set(listed.stdout.split("\n"));
    const texts = new Map<string, string>();
    for (const file of [...changed].filter(isReport)) {
      const old = before.get(file);
      const text = existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : null;
      if (old === undefined || text === null || !onlyGeneratedNames(old, text)) return { ...none, reason: `${file} differs in more than generated names, so a person decides` };
      texts.set(file, text);
    }
    if (texts.size === 0) return { ...none, reason: `api-report update changes no report, so ${API_SCRIPT} fails for another reason` };
    for (const file of pages) if (changed.has(file) && existsSync(join(dir, file))) texts.set(file, readFileSync(join(dir, file), "utf8"));
    // The build can change other files of git. Only the reports go into the commit.
    const back = await run("git", ["checkout", "--quiet", "--", "."], { cwd: dir, env: e });
    if (back.code !== 0) return { ...none, error: `git checkout failed (exit ${back.code}): ${tail(back.stderr || back.stdout)}` };
    return { ...none, texts };
  };

  const conventionsFix = async (dir: string, u: RepoUpdate, fixEnv: NodeJS.ProcessEnv, install: () => Promise<void>): Promise<FixOutcome> => {
    const none: FixOutcome = { fixed: [], reverted: [], error: null };
    const to = u.items.find((i) => i.dep === CONVENTIONS)?.to;
    if (to === undefined || semver.valid(to) === null || semver.lt(to, FIX_SINCE)) return none;
    const manifest = join(dir, "package.json");
    const hadApiCheck = typeof readScripts(manifest)?.[API_SCRIPT] === "string";
    await install();
    // The tree of the files before the fix, from a separate index, so the index of the clone does not change
    const snapshot = async (): Promise<string | null> => {
      const index = join(dir, ".git", "rt-fix-index");
      rmSync(index, { force: true });
      const indexEnv = { ...fixEnv, GIT_INDEX_FILE: index };
      const added = await run("git", ["add", "-A"], { cwd: dir, env: indexEnv });
      const tree = added.code === 0 ? await run("git", ["write-tree"], { cwd: dir, env: indexEnv }) : added;
      rmSync(index, { force: true });
      return tree.code === 0 ? tree.stdout.trim() : null;
    };
    const restore = async (tree: string, files: readonly string[]): Promise<void> => {
      for (const file of files) {
        const shown = await run("git", ["show", `${tree}:${file}`], { cwd: dir, env: fixEnv });
        if (shown.code === 0) writeFileSync(join(dir, file), shown.stdout);
        else rmSync(join(dir, file), { force: true });
      }
    };
    const before = await snapshot();
    const args = [`${CONVENTIONS}@${to}`, "fix", "--json"];
    const r = u.lockKind === "npm" ? await run("npx", ["--yes", ...args], { cwd: dir, env: fixEnv }) : await run("pnpm", ["dlx", ...args], { cwd: dir, env: fixEnv });
    let fixed: string[];
    try {
      const changed = (JSON.parse(r.stdout) as { changed?: unknown }).changed;
      fixed = Array.isArray(changed) ? changed.filter((file): file is string => typeof file === "string") : [];
    } catch {
      return none;
    }
    const firstLines = (result: RunResult): string => {
      const error = errorLines(`${result.stdout}\n${result.stderr}`).slice(0, 5).join("\n");
      return error === "" ? tail(result.stdout || result.stderr, 500) : error;
    };
    const scripts = readScripts(manifest);
    /** This function keeps the fix when the typecheck passes, or when the fix is not the cause. */
    const typechecked = async (): Promise<FixOutcome> => {
      if (fixed.length === 0 || before === null || typeof scripts?.["typecheck"] !== "string") return { ...none, fixed };
      const typecheck = (): Promise<RunResult> => run(u.lockKind === "npm" ? "npm" : "pnpm", ["run", "typecheck"], { cwd: dir, env: fixEnv });
      const withFix = await typecheck();
      if (withFix.code === 0) return { ...none, fixed };
      const after = await snapshot();
      await restore(before, fixed);
      if ((await typecheck()).code !== 0 && after !== null) {
        await restore(after, fixed);
        return { ...none, fixed };
      }
      return { fixed: [], reverted: fixed, error: firstLines(withFix) };
    };
    const outcome = await typechecked();
    if (hadApiCheck || before === null || typeof readScripts(manifest)?.[API_SCRIPT] !== "string") return outcome;
    const npm = u.lockKind === "npm";
    const steps = reportSteps(dir, u);
    const untracked = async (): Promise<string[]> => {
      const listed = await run("git", ["ls-files", "--others", "--exclude-standard"], { cwd: dir, env: fixEnv });
      return listed.stdout.split("\n").filter((file) => file !== "");
    };
    const known = new Set(await untracked());
    const failed = async (name: string, result: RunResult): Promise<FixOutcome> => {
      const lockfile = npm ? "package-lock.json" : "pnpm-lock.yaml";
      await restore(before, ["package.json", lockfile]);
      for (const file of await untracked()) if (!known.has(file)) rmSync(join(dir, file), { force: true });
      return { fixed: outcome.fixed.filter((file) => file !== "package.json"), reverted: ["package.json"], error: firstLines(result), step: name };
    };
    for (const [cmd, args] of steps) {
      const result = await run(cmd, [...args], { cwd: dir, env: fixEnv });
      if (result.code !== 0) return failed(`the first API report (${cmd} ${args.join(" ")})`, result);
    }
    const report = reportFile(manifest);
    const reports = (await untracked()).filter((file) => !known.has(file) && (file === report || file.endsWith(`/${report}`)));
    return { ...outcome, fixed: [...new Set([...outcome.fixed, ...reports])] };
  };

  /** The environment of a script of the repository has no token. It names the repository, the commit, the branch and the folder of the clone (`cloneEnv`). */
  // With `isPrivate`, the clone gets an event file with its visibility. Without it, the scripts get no event file, and a
  // rule that needs the visibility has no read.
  const scriptEnv = async (dir: string, repo: string, branch: string, isPrivate?: boolean): Promise<NodeJS.ProcessEnv> => {
    const head = await run("git", ["rev-parse", "HEAD"], { cwd: dir, env });
    let event: string | undefined;
    if (isPrivate !== undefined && existsSync(join(dir, ".git", "HEAD"))) {
      event = join(dir, CLONE_EVENT_FILE);
      writeFileSync(event, cloneEvent(slug(repo), isPrivate));
    }
    return cloneEnv(env, { repository: slug(repo), workspace: dir, branch, sha: head.code === 0 ? head.stdout.trim() : undefined, event });
  };

  /** This function gives the install of one clone: the packages with no install scripts, at most one time. */
  const installer = (dir: string, u: Pick<RepoUpdate, "lockKind">, e: NodeJS.ProcessEnv): (() => Promise<void>) => {
    let done: Promise<void> | null = null;
    return () =>
      (done ??= (async () => {
        if (u.lockKind === "npm") await run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir, env: e });
        else await run("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], { cwd: dir, env: e });
      })());
  };

  /**
   * This function starts the `version` script of each package that got a new version, as `npm version` does. There a
   * repository keeps the other copies of its version in step. Examples are a `VERSION` constant, an API report, a registry
   * entry and the version of a package that releases with it. In crawler (11-02), a test compared the constant with package.json, and the
   * train changed only package.json. The function gives the folders of the scripts that ran, or the first error.
   */
  const versionScripts = async (dir: string, u: Pick<RepoUpdate, "lockKind">, paths: readonly string[], e: NodeJS.ProcessEnv, install: () => Promise<void>): Promise<{ ran: string[]; error: string | null }> => {
    const ran: string[] = [];
    for (const path of paths) {
      if (typeof readScripts(join(dir, path, "package.json"))?.["version"] !== "string") continue;
      await install();
      const r = await run(u.lockKind === "npm" ? "npm" : "pnpm", ["run", "version"], { cwd: join(dir, path), env: e });
      if (r.code !== 0) return { ran, error: `The version script of ${path || "."}/package.json failed (exit ${r.code}): ${tail(r.stderr || r.stdout)}` };
      ran.push(path || ".");
    }
    return { ran, error: null };
  };

  /**
   * This function starts the root script `release-train:update` of the repository, after the install of the update. There a
   * repository writes again the files that come from its installed dependencies. The version script starts only for a package
   * with a new version, so an update inside the range wrote no such file (layout-contract #280, 11-09: a committed data file of
   * the packing engine). The function gives the new files of the script, or the first error.
   */
  const updateScript = async (dir: string, u: RepoUpdate, e: NodeJS.ProcessEnv, install: () => Promise<void>): Promise<{ ran: boolean; added: string[]; error: string | null }> => {
    if (typeof readScripts(join(dir, "package.json"))?.[UPDATE_SCRIPT] !== "string") return { ran: false, added: [], error: null };
    const untracked = async (): Promise<string[]> =>
      (await run("git", ["ls-files", "--others", "--exclude-standard"], { cwd: dir, env: e })).stdout.split("\n").filter((file) => file !== "");
    const known = new Set(await untracked());
    await install();
    const r = await run(u.lockKind === "npm" ? "npm" : "pnpm", ["run", UPDATE_SCRIPT], { cwd: dir, env: e });
    if (r.code !== 0) return { ran: true, added: [], error: `The script ${UPDATE_SCRIPT} of package.json failed (exit ${r.code}): ${tail(r.stderr || r.stdout)}` };
    return { ran: true, added: (await untracked()).filter((file) => !known.has(file)), error: null };
  };

  /**
   * This function gives each file that the train changed the format of the repository, when the repository uses Prettier, so
   * its format check passes (crawler, 11-02: a line that conventions fix wrote was longer than the print width). Prettier reads
   * the configuration and the ignore file of the repository. The lockfiles do not change.
   */
  const formatChanged = async (dir: string, u: Pick<RepoUpdate, "lockKind">, extra: readonly string[], e: NodeJS.ProcessEnv, install: () => Promise<void>): Promise<void> => {
    let manifest: { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
    try {
      manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as typeof manifest;
    } catch {
      return;
    }
    if (manifest.devDependencies?.["prettier"] === undefined && manifest.dependencies?.["prettier"] === undefined) return;
    const changed = (await run("git", ["diff", "--name-only"], { cwd: dir, env: e })).stdout.split("\n");
    const files = [...new Set([...changed, ...extra].map((f) => f.trim()))].filter((f) => f !== "" && !LOCKFILES.has(basename(f)) && existsSync(join(dir, f)));
    if (files.length === 0) return;
    await install();
    const args = ["prettier", "--write", "--ignore-unknown", "--", ...files];
    await run(u.lockKind === "npm" ? "npx" : "pnpm", u.lockKind === "npm" ? ["--no-install", ...args] : ["exec", ...args], { cwd: dir, env: e });
  };

  /** This function maps the name of each package of a clone to its folder. A package nearer the root wins. */
  const packageFolders = async (sh: Sh, dir: string): Promise<Map<string, string>> => {
    const files = (await sh("git", ["ls-files", "-z"], "git ls-files")).stdout
      .split("\0")
      .filter((f) => f === "package.json" || f.endsWith("/package.json"))
      .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
    const folders = new Map<string, string>();
    for (const file of files) {
      try {
        const name = (JSON.parse(readFileSync(join(dir, file), "utf8")) as { name?: unknown }).name;
        if (typeof name === "string" && !folders.has(name)) folders.set(name, file === "package.json" ? "" : file.slice(0, -"/package.json".length));
      } catch {
        // A file that is not JSON names no package.
      }
    }
    return folders;
  };
  /** This function reads the SemVer version in the package.json of a folder, or null. */
  const versionAt = (dir: string, path: string): string | null => {
    try {
      const v = (JSON.parse(readFileSync(join(dir, path, "package.json"), "utf8")) as { version?: unknown }).version;
      return typeof v === "string" && semver.valid(v) !== null ? v : null;
    } catch {
      return null;
    }
  };
  /** One version fix to write: a new version from `from` to `to`, or a patch changeset when they are null. */
  interface FixPlan {
    name: string;
    path: string;
    from: string | null;
    to: string | null;
  }
  /**
   * This function writes the version fixes into a clone. A repository with Changesets gets one patch changeset for the
   * packages. Another repository gets the new version in each package.json and a section in each CHANGELOG.md. The function
   * gives the fixes, the folders with a new version and the new files.
   */
  const writeFixes = (dir: string, plans: readonly FixPlan[], viaChangeset: boolean): { done: FixDone[]; bumped: string[]; added: string[] } => {
    const done: FixDone[] = [];
    const bumped: string[] = [];
    const added: string[] = [];
    if (plans.length === 0) return { done, bumped, added };
    if (viaChangeset) {
      const names = [...new Set(plans.map((p) => p.name))].sort();
      const name = changesetName((n) => existsSync(join(dir, ".changeset", n)), fixFingerprint(names));
      writeFileSync(join(dir, ".changeset", name), changesetText(names.map((n) => ({ name: n, type: "patch" as const })), FIX_TEXT));
      added.push(`.changeset/${name}`);
      for (const p of plans) done.push({ name: p.name, path: p.path, via: "changeset", from: null, to: null });
      return { done, bumped, added };
    }
    for (const p of plans) {
      if (p.to === null) continue;
      const file = join(dir, p.path, "package.json");
      const text = setManifestVersion(readFileSync(file, "utf8"), p.to);
      if (text === null) continue;
      writeFileSync(file, text);
      bumped.push(p.path);
      const log = join(dir, p.path, "CHANGELOG.md");
      if (existsSync(log)) {
        const section = addChangelogSection(readFileSync(log, "utf8"), p.to, FIX_TEXT);
        if (section !== null) writeFileSync(log, section);
      }
      done.push({ name: p.name, path: p.path, via: "version", from: p.from, to: p.to });
    }
    return { done, bumped, added };
  };
  /**
   * This function keeps the version fixes of a branch of the train when the train builds the branch again. The head commit
   * of the branch names each fix in a trailer line. A new version stays only while the default branch has the old version
   * and npm does not have the new one. Else the default branch holds the change already. The packages in `skip` get their
   * version from the cascade.
   */
  const carryFixes = async (dir: string, sh: Sh, remoteRef: string, skip: ReadonlySet<string>): Promise<{ done: FixDone[]; bumped: string[]; added: string[]; marks: FixMark[] }> => {
    const none = { done: [], bumped: [], added: [], marks: [] };
    const head = await run("git", ["log", "-1", "--format=%B", remoteRef], { cwd: dir, env });
    if (head.code !== 0) return none;
    const marks = parseFixMarks([head.stdout]).filter((m) => !skip.has(m.name));
    if (marks.length === 0) return none;
    // A build with no change of its own keeps no fix: a fix alone is not an update.
    if ((await sh("git", ["status", "--porcelain"], "git status")).stdout.trim() === "") return none;
    const folders = await packageFolders(sh, dir);
    const viaChangeset = existsSync(join(dir, ".changeset", "config.json"));
    const plans: FixPlan[] = [];
    for (const m of marks) {
      const path = folders.get(m.name);
      if (path === undefined) continue;
      if (viaChangeset) {
        if (m.from === null) plans.push({ name: m.name, path, from: null, to: null });
        continue;
      }
      if (m.from === null || m.to === null || versionAt(dir, path) !== m.from) continue;
      if ((await packument(m.name)).versions?.[m.to] !== undefined) continue;
      plans.push({ name: m.name, path, from: m.from, to: m.to });
    }
    const w = writeFixes(dir, plans, viaChangeset);
    return { ...w, marks: w.done.map((d) => ({ name: d.name, from: d.from, to: d.to })) };
  };

  return {
    async update(u0: RepoUpdate, ctx: { defaultBranch: string; rebuild: boolean }): Promise<UpdateResult> {
      const dir = mkdtempSync(join(o.tmpRoot ?? tmpdir(), "rt-"));
      const fail = (error: string): UpdateResult => ({ status: "failed", sha: null, changes: [], unresolved: [], young: [], tool: null, error });
      const sh = shell(dir, u0.repo);
      try {
        const remote = await checkout(dir, sh, u0.repo, u0.breaking?.branch ?? TRAIN_BRANCH, ctx.defaultBranch);

        // 0. The minimumReleaseAge of pnpm: CI refuses a lockfile with a younger version. Such an item waits.
        let tool: string | null = null;
        const youngBy = new Map<string, YoungItem>();
        const urgentAge = new Set<string>();
        // The scopes of the owner go into minimumReleaseAgeExclude first, so the check below reads the new settings.
        let settingsChanged = false;
        let newSettingsFile = false;
        const wsFile = join(dir, "pnpm-workspace.yaml");
        if (u0.lockKind === "pnpm" && u0.ageScopes && u0.ageScopes.length > 0) {
          const existed = existsSync(wsFile);
          const e = ageRuleEdit(existed ? readFileSync(wsFile, "utf8") : null, u0.ageScopes);
          if (e.changed) {
            writeFileSync(wsFile, e.text);
            settingsChanged = true;
            newSettingsFile = !existed;
          }
        }
        if (u0.lockKind === "pnpm") {
          const v = (await run("pnpm", ["--version"], { cwd: dir, env })).stdout.trim();
          tool = `pnpm ${v || "?"}`;
          const policy = releaseAgePolicy(readText(join(dir, "pnpm-workspace.yaml")), readText(join(dir, ".npmrc")), v);
          if (policy.minutes > 0) {
            for (const dep of [...new Set(u0.items.map((i) => i.dep))]) {
              const times = await publishTimes(dep);
              for (const i of u0.items.filter((x) => x.dep === dep)) {
                const t = Date.parse(times[i.to] ?? "");
                if (Number.isNaN(t) || ageExcluded(policy.exclude, dep, i.to)) continue;
                const readyAt = t + policy.minutes * 60_000;
                if (readyAt <= now()) continue;
                if (u0.urgentDeps?.includes(dep)) urgentAge.add(`${dep}@${i.to}`);
                else youngBy.set(dep, { dep, version: i.to, readyAt: new Date(readyAt).toISOString() });
              }
            }
          }
        }
        // A person named these versions as urgent. Only the exact version passes the age rule, in this repository.
        if (urgentAge.size > 0) {
          const existed = existsSync(wsFile);
          writeFileSync(wsFile, ageExcludeAdd(existed ? readFileSync(wsFile, "utf8") : null, ownScopes(o.owner), [...urgentAge].sort()));
          settingsChanged = true;
          newSettingsFile ||= !existed;
        }
        const young = [...youngBy.values()];
        const u: RepoUpdate = { ...u0, items: u0.items.filter((i) => !youngBy.has(i.dep)) };
        if (u.items.length === 0 && !settingsChanged) return { status: "young", sha: null, changes: [], unresolved: [], young, tool, error: null };

        // The registry can list a version before its tarball is ready, and then CI cannot install it. The whole update waits:
        // an update with a part of its items keeps the fingerprint of the plan, so a later run does not add the other items.
        const notReady = await missingTarballs(u.items.map((i) => ({ dep: i.dep, version: i.to })));
        if (notReady.length > 0) return { status: "tarball", sha: null, changes: [], unresolved: [], young, tarballs: notReady, tool, error: null };

        // The cascade: each published package with a breaking range change gets its version bump in the same commit.
        // The public types decide the release type. A repository with changesets gets a changeset, else a new version.
        const added: string[] = newSettingsFile ? ["pnpm-workspace.yaml"] : [];
        const releases: ReleaseDone[] = [];
        const bumped: string[] = [];
        const rels = (u.releases ?? [])
          .map((r) => ({ ...r, changes: r.changes.filter((c) => u.items.some((i) => i.dep === c.dep)) }))
          .filter((r) => r.changes.length > 0);
        if (rels.length > 0) {
          const viaChangeset = existsSync(join(dir, ".changeset", "config.json"));
          for (const r of rels) {
            const d = decideBump({ from: r.from, files: await publishedTypes(r.name, r.from), changes: r.changes });
            const file = join(dir, r.path, "package.json");
            // A version on main that is already as high as the new version stays: it holds the change already.
            const current = viaChangeset ? null : ((JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }).version ?? null);
            const keep = typeof current === "string" && semver.valid(current) !== null && semver.gte(current, d.to);
            releases.push({ name: r.name, from: r.from, to: keep ? (current as string) : d.to, type: d.type, why: d.why, via: viaChangeset ? "changeset" : "version" });
            if (!viaChangeset && !keep) {
              const text = setManifestVersion(readFileSync(file, "utf8"), d.to);
              if (text === null) return fail(`${r.path || "."}/package.json has no version field.`);
              writeFileSync(file, text);
              bumped.push(r.path);
              // Each version has its section. The owner can add text to the section before the merge.
              const log = join(dir, r.path, "CHANGELOG.md");
              if (existsSync(log)) {
                const ranges = r.changes.map((c) => `\`${c.dep}\``).join(", ");
                // A break of the API gets the mark of a break, with one line for each range.
                const breaks = !decisionBreaks(d)
                  ? []
                  : r.changes.map((c) => {
                      const item = u.items.find((i) => i.dep === c.dep && i.type === c.type && i.path === r.path) ?? u.items.find((i) => i.dep === c.dep);
                      return item === undefined ? `The range of \`${c.dep}\` in \`${c.type}\` changes.` : `The range \`${item.range}\` of \`${c.dep}\` in \`${c.type}\` does not hold \`${item.to}\`, so it changes.`;
                    });
                const section = addChangelogSection(readFileSync(log, "utf8"), d.to, `The release train changes the range of ${ranges} to a version outside the old range. ${d.why}`, breaks);
                if (section !== null) writeFileSync(log, section);
              }
            }
          }
          if (viaChangeset) {
            const deps = [...new Set(rels.flatMap((r) => r.changes.map((c) => c.dep)))];
            const summary = `The release train: the ranges of ${deps.join(", ")} change to a version outside the old range.`;
            // A changeset gives its text to each of its packages. So a break and a patch go in two files, and only the break has the mark.
            const groups = [releases.filter((r) => decisionBreaks(r)), releases.filter((r) => !decisionBreaks(r))];
            for (const [at, group] of groups.entries()) {
              if (group.length === 0) continue;
              const name = changesetName((n) => existsSync(join(dir, ".changeset", n)), u.fingerprint);
              writeFileSync(join(dir, ".changeset", name), changesetText(group, at === 0 ? `${summary} This release has breaking changes.` : summary));
              added.push(`.changeset/${name}`);
            }
          }
        }

        // 1. The lockfile and the ranges. The package manager of the repository makes the lockfile.
        const lockFile = u.lockKind === "pnpm" ? "pnpm-lock.yaml" : u.lockKind === "npm" ? "package-lock.json" : null;
        const paths = [...new Set(u.items.map((i) => i.path))];
        const names = [...new Set(u.items.map((i) => i.dep))];
        const keys = [...new Set(u.items.map((i) => manifestKey(i)))];
        const read = (): Resolved => {
          if (!lockFile || !existsSync(join(dir, lockFile))) return {};
          const text = readFileSync(join(dir, lockFile), "utf8");
          return u.lockKind === "pnpm" ? parsePnpmLock(text) : parseNpmLock(text, paths, keys);
        };
        const before = read();
        /** This function changes ranges in the manifests. It gives the "path|dep" keys that it could not change. */
        const editAll = (edits: readonly { path: string; type: string; dep: string; range: string; newRange: string }[]): Set<string> => {
          const failed = new Set<string>();
          for (const path of [...new Set(edits.map((e) => e.path))]) {
            const file = join(dir, path, "package.json");
            const r = editManifest(readFileSync(file, "utf8"), edits.filter((e) => e.path === path));
            for (const d of r.failed) failed.add(`${path}|${d}`);
            writeFileSync(file, r.text);
          }
          return failed;
        };
        const notPlanRange = (keys: Iterable<string>): string =>
          `The range of ${[...keys].map((k) => `${k.split("|")[1]} in ${k.split("|")[0] || "."}/package.json`).join(", ")} is not the range of the plan.`;
        const breaking = u.items.filter((i) => i.newRange);
        const inRange = [...new Set(u.items.filter((i) => !i.newRange).map((i) => manifestKey(i)))];
        if (u.lockKind === "pnpm") {
          // First each range gets the exact target version, so pnpm resolves only these packages, to the version of the plan.
          // Then each range gets its final value, and pnpm keeps the locked version. `pnpm update` also updates the
          // dependencies of each package, so the train uses it only for a range that it cannot change (for example `catalog:`).
          const failed = editAll(u.items.map((i) => ({ path: i.path, type: i.type, dep: manifestKey(i), range: i.range, newRange: i.to })));
          const failedBreaking = breaking.filter((i) => failed.has(`${i.path}|${manifestKey(i)}`)).map((i) => `${i.path}|${manifestKey(i)}`);
          if (failedBreaking.length > 0) return fail(notPlanRange(failedBreaking));
          await sh("pnpm", ["install", "--lockfile-only"], "pnpm install --lockfile-only");
          const done = u.items.filter((i) => !failed.has(`${i.path}|${manifestKey(i)}`));
          editAll(done.map((i) => ({ path: i.path, type: i.type, dep: manifestKey(i), range: i.to, newRange: i.newRange ?? i.range })));
          const rest = [...new Set(u.items.filter((i) => failed.has(`${i.path}|${manifestKey(i)}`)).map((i) => `${i.dep}@${i.to}`))];
          if (rest.length > 0) {
            const recursive = existsSync(join(dir, "pnpm-workspace.yaml")) ? ["-r"] : [];
            await sh("pnpm", ["update", ...recursive, "--lockfile-only", "--no-save", ...rest], "pnpm update --lockfile-only");
          }
          await sh("pnpm", ["install", "--lockfile-only"], "pnpm install --lockfile-only");
          // The frozen check must pass, as in CI.
          await sh("pnpm", ["install", "--lockfile-only", "--frozen-lockfile"], "pnpm install --frozen-lockfile");
        } else if (u.lockKind === "npm") {
          const v = await run("npm", ["--version"], { cwd: dir, env });
          tool = `npm ${v.stdout.trim() || "?"}`;
          const failed = editAll(breaking.map((i) => ({ path: i.path, type: i.type, dep: manifestKey(i), range: i.range, newRange: i.newRange ?? i.range })));
          if (failed.size > 0) return fail(notPlanRange(failed));
          const quiet = ["--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"];
          if (breaking.length > 0) await sh("npm", ["install", ...quiet], "npm install --package-lock-only");
          if (inRange.length > 0) await sh("npm", ["update", ...quiet, ...inRange], "npm update --package-lock-only");
        } else {
          const failed = editAll(breaking.map((i) => ({ path: i.path, type: i.type, dep: manifestKey(i), range: i.range, newRange: i.newRange ?? i.range })));
          if (failed.size > 0) return fail(notPlanRange(failed));
        }
        // 1b. The version fix of the train (version-fix.ts) can add a PATCH to the branch. A new build of the branch keeps
        // it, so the next run does not push the branch back without it.
        const carried: Awaited<ReturnType<typeof carryFixes>> = remote.hasRemote ? await carryFixes(dir, sh, remote.remoteRef, new Set(releases.map((r) => r.name))) : { done: [], bumped: [], added: [], marks: [] };
        bumped.push(...carried.bumped);
        added.push(...carried.added);

        // 2. The version script of each package with a new version. A script can change the version of another package of
        // the workspace, so the lockfile gets the new versions.
        const fixEnv = await scriptEnv(dir, u.repo, ctx.defaultBranch, u.private);
        const install = installer(dir, u, fixEnv);
        const hooks = await versionScripts(dir, u, bumped, fixEnv, install);
        if (hooks.error !== null) return fail(hooks.error);
        if (hooks.ran.length > 0 && u.lockKind === "pnpm") await sh("pnpm", ["install", "--lockfile-only"], "pnpm install --lockfile-only");
        if (hooks.ran.length > 0 && u.lockKind === "npm") await sh("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], "npm install --package-lock-only");
        // The root script release-train:update writes again the files that come from the installed dependencies.
        const own = await updateScript(dir, u, fixEnv, install);
        if (own.error !== null) return fail(own.error);
        added.push(...own.added);

        // 3. A new version of conventions brings the fixes of its rules. The train writes them in the same commit, so a new
        // rule does not block the update for a break that a script can fix. CI of the pull request checks the result.
        const { fixed, reverted, error: fixError, step: fixStep } = await conventionsFix(dir, u, fixEnv, install);
        const { reports: apiReports, error: apiReportError, step: apiReportStep } = await reportUpdate(dir, u, fixEnv, fixed);
        // 4. The files that the train wrote get the format of the repository.
        await formatChanged(dir, u, added, fixEnv, install);
        const after = read();

        // 5. The check: each item must have its target version in the lockfile.
        const unresolved = lockFile
          ? [...new Set(u.items.filter((i) => {
              const v = after[i.path]?.[manifestKey(i)];
              return !(v && semver.valid(v) && semver.gte(v, i.to));
            }).map((i) => i.dep))]
          : [];
        const changes = lockChanges(before, after, new Set(u.items.map((i) => `${i.path}|${manifestKey(i)}`)));
        const status = await sh("git", ["status", "--porcelain"], "git status");
        if (status.stdout.trim() === "" && unresolved.length === 0) return { status: "no-change", sha: null, changes, unresolved, young, tool, error: null, releases };
        if (status.stdout.trim() === "" || (lockFile && names.length > 0 && unresolved.length === names.length)) return { status: "unresolved", sha: null, changes, unresolved, young, tool, error: null, releases };

        // 6. One commit on the newest default branch.
        const subject = names.length === 0
          ? "chore(pnpm): no release age wait for the packages of the owner"
          : `chore(deps): release train update of ${names.length === 1 ? names[0] : `${names.length} packages`}`;
        const msg = [
          subject,
          "",
          ...u.items.map((i) => `- ${i.dep} in ${i.path || "."}: ${i.newRange ? `${i.range} -> ${i.newRange}` : i.range}, lockfile -> ${after[i.path]?.[manifestKey(i)] ?? i.to}`),
          ...releases.map((r) => `- release ${r.name}: ${r.from} -> ${r.to} (${r.type}, ${r.via === "changeset" ? "changeset" : "package.json"})`),
          ...(hooks.ran.length > 0 ? [`- version script: ${hooks.ran.map((p) => `${p}/package.json`).join(", ")}`] : []),
          ...(own.ran ? [`- script ${UPDATE_SCRIPT} of package.json${own.added.length > 0 ? `, new files: ${own.added.join(", ")}` : ""}`] : []),
          ...(settingsChanged ? [`- pnpm-workspace.yaml: ${[...(u.ageScopes ?? []), ...urgentAge].join(", ")} in minimumReleaseAgeExclude`] : []),
          ...(fixed.length > 0 ? [`- conventions fix: ${fixed.join(", ")}`] : []),
          ...(reverted.length > 0 ? [`- conventions fix removed, it broke ${fixStep ?? "typecheck"}: ${reverted.join(", ")}`] : []),
          ...(apiReports.length > 0 ? [`- api-report update: ${apiReports.length} ${apiReports.length === 1 ? "report" : "reports"}`] : []),
          ...(apiReportError !== null ? [`- api-report update did not finish, it failed at ${apiReportStep ?? "a step"}`] : []),
          ...carried.done.map((d) => (d.via === "changeset" ? `- version fix ${d.name}: a patch changeset` : `- version fix ${d.name}: ${d.from ?? "?"} -> ${d.to ?? "?"} (package.json)`)),
          ...(carried.marks.length > 0 ? ["", ...carried.marks.map(fixTrailer)] : []),
        ].join("\n");
        await sh("git", ["add", "-u"], "git add");
        if (added.length > 0) await sh("git", ["add", "--", ...added], "git add");
        // A fix can write a new file (license-file writes LICENSE). `git add -u` does not see a new file, so the train
        // stages each file of the fix by name. With -A, a file that the fix removed is staged as removed (packing #232, 11-03).
        if (fixed.length > 0) await sh("git", ["add", "-A", "--", ...fixed], "git add");
        if (apiReports.length > 0) await sh("git", ["add", "-A", "--", ...apiReports], "git add");
        await sh("git", ["-c", `user.name=${o.author.name}`, "-c", `user.email=${o.author.email}`, "commit", "--quiet", "--no-verify", "-m", msg], "git commit");

        // 7. No push when the branch already has the same content in the files of the train.
        const pushed = await pushHead(dir, sh, u0.breaking?.branch ?? TRAIN_BRANCH, remote, ctx.rebuild);
        return { status: pushed.status, sha: pushed.sha, changes, unresolved, young, tool, error: null, releases, ...(urgentAge.size > 0 ? { urgentAge: [...urgentAge].sort() } : {}), ...(fixed.length > 0 ? { fixed } : {}), ...(reverted.length > 0 ? { reverted, fixError, ...(fixStep === undefined ? {} : { fixStep }) } : {}), ...(apiReports.length > 0 ? { apiReports } : {}), ...(apiReportError !== null ? { apiReportError, ...(apiReportStep === undefined ? {} : { apiReportStep }) } : {}), ...(carried.done.length > 0 ? { versionFixes: carried.done } : {}), ...(own.added.length > 0 ? { updateFiles: own.added } : {}) };
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },

    /**
     * The template sync: this function applies the sync rules to the files of a clone. When a rule asks for it, the package
     * manager of the repository updates the lockfile. Then the function pushes one commit to the sync branch.
     */
    async sync(job: SyncJob, ctx: { defaultBranch: string; rebuild: boolean }): Promise<SyncPush> {
      const dir = mkdtempSync(join(o.tmpRoot ?? tmpdir(), "rt-"));
      const sh = shell(dir, job.repo);
      let result: SyncResult | null = null;
      let tool: string | null = null;
      try {
        const remote = await checkout(dir, sh, job.repo, SYNC_BRANCH, ctx.defaultBranch);
        const paths = (await sh("git", ["ls-files", "-z"], "git ls-files")).stdout.split("\0").filter(Boolean);
        const files: RepoFiles = { paths, read: async (p) => (existsSync(join(dir, p)) ? readFileSync(join(dir, p), "utf8") : null) };
        result = await syncRepo(files, job.facts, job.rules, job.workflows);
        for (const r of result.removes) rmSync(join(dir, r), { recursive: true, force: true });
        for (const [p, text] of Object.entries(result.writes)) {
          mkdirSync(dirname(join(dir, p)), { recursive: true });
          writeFileSync(join(dir, p), text);
        }
        if (result.install && existsSync(join(dir, "pnpm-lock.yaml"))) {
          tool = `pnpm ${(await run("pnpm", ["--version"], { cwd: dir, env })).stdout.trim() || "?"}`;
          await sh("pnpm", ["install", "--lockfile-only"], "pnpm install --lockfile-only");
          await sh("pnpm", ["install", "--lockfile-only", "--frozen-lockfile"], "pnpm install --frozen-lockfile");
        } else if (result.install && existsSync(join(dir, "package-lock.json"))) {
          tool = `npm ${(await run("npm", ["--version"], { cwd: dir, env })).stdout.trim() || "?"}`;
          await sh("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], "npm install --package-lock-only");
        }
        const status = await sh("git", ["status", "--porcelain"], "git status");
        if (status.stdout.trim() === "") return { status: "no-change", sha: null, result, tool, error: null };
        await sh("git", ["add", "-A"], "git add");
        await sh("git", ["-c", `user.name=${o.author.name}`, "-c", `user.email=${o.author.email}`, "commit", "--quiet", "--no-verify", "-m", syncCommitMessage(result)], "git commit");
        const pushed = await pushHead(dir, sh, SYNC_BRANCH, remote, ctx.rebuild);
        return { status: pushed.status, sha: pushed.sha, result, tool, error: null };
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        return { status: workflowsRefused(error) ? "workflows-denied" : "failed", sha: null, result, tool, error };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },

    /**
     * The version fix: this function clones the head branch of a pull request and adds the PATCH of each package that the
     * failed check names. A repository with Changesets gets one patch changeset. Another repository gets the PATCH of the
     * version on npm in package.json, and a CHANGELOG section. The function pushes one commit with no force, so a new head of
     * the branch wins. A head with another commit than the CI result gets no change.
     *
     * With `report`, the commit also has each API report that differs only in generated names. When a report has another
     * difference, the function changes nothing: the PATCH alone can be too small for a change of the API.
     */
    async versionFix(job: FixJob): Promise<FixResult> {
      const dir = mkdtempSync(join(o.tmpRoot ?? tmpdir(), "rt-"));
      const sh = shell(dir, job.repo);
      const left: { name: string; reason: string }[] = [];
      try {
        await sh("git", ["clone", "--quiet", "--depth", "1", "--no-tags", "--branch", job.branch, `https://github.com/${slug(job.repo)}.git`, "."], "git clone");
        const head = (await sh("git", ["rev-parse", "HEAD"], "git rev-parse")).stdout.trim();
        if (head !== job.sha) return { status: "moved", sha: head, done: [], left, error: null };
        const folders = await packageFolders(sh, dir);
        const viaChangeset = existsSync(join(dir, ".changeset", "config.json"));
        const plans: FixPlan[] = [];
        for (const need of job.needs) {
          const path = folders.get(need.name);
          if (path === undefined) {
            left.push({ name: need.name, reason: "no package.json of the branch has this name" });
            continue;
          }
          if (viaChangeset) {
            plans.push({ name: need.name, path, from: null, to: null });
            continue;
          }
          if (need.version === null) {
            left.push({ name: need.name, reason: "the check names no version on npm, and the repository has no Changesets" });
            continue;
          }
          const current = versionAt(dir, path);
          if (current === null) {
            left.push({ name: need.name, reason: "package.json has no SemVer version" });
            continue;
          }
          // A greater version on the branch holds the fix already: a second run does nothing.
          if (semver.gt(current, need.version)) {
            left.push({ name: need.name, reason: `the branch has ${current} already, greater than ${need.version} on npm` });
            continue;
          }
          if (current !== need.version) {
            left.push({ name: need.name, reason: `the branch has ${current}, not the version ${need.version} of the check` });
            continue;
          }
          const doc = await packument(need.name);
          const target = patchTarget(need.version, doc.versions ? { versions: Object.keys(doc.versions), latest: doc["dist-tags"]?.["latest"] ?? null } : null);
          if ("reason" in target) {
            left.push({ name: need.name, reason: target.reason });
            continue;
          }
          plans.push({ name: need.name, path, from: need.version, to: target.to });
        }
        // A pull request can need only the report. A need with no plan stays for a person, also with a report.
        if (plans.length === 0 && (job.report !== true || job.needs.length > 0)) return { status: "no-change", sha: head, done: [], left, error: null };
        const lockKind: LockKind = existsSync(join(dir, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(dir, "package-lock.json")) ? "npm" : "none";
        const e = await scriptEnv(dir, job.repo, job.branch);
        const again = job.report === true ? await renamedReports(dir, lockKind, e) : null;
        if (again !== null && again.error !== null) return { status: "failed", sha: null, done: [], left, error: again.error };
        if (again !== null && again.reason !== null) return { status: "no-change", sha: head, done: [], left: [...left, { name: REPORT_LEFT, reason: again.reason }], error: null };
        // The reports are in the clone before the version scripts, because such a script can write its version into a report.
        const reports = [...(again?.texts ?? [])].map(([file, text]) => {
          writeFileSync(join(dir, file), text);
          return file;
        }).sort();
        const w = writeFixes(dir, plans, viaChangeset);
        const install = installer(dir, { lockKind }, e);
        const hooks = await versionScripts(dir, { lockKind }, w.bumped, e, install);
        if (hooks.error !== null) return { status: "failed", sha: null, done: [], left, error: hooks.error };
        if (hooks.ran.length > 0 && lockKind === "pnpm") await sh("pnpm", ["install", "--lockfile-only"], "pnpm install --lockfile-only");
        if (hooks.ran.length > 0 && lockKind === "npm") await sh("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], "npm install --package-lock-only");
        // A formatter can change a report, and then the check of the report fails. So the reports keep their text.
        const written = reports.map((file) => [file, readFileSync(join(dir, file), "utf8")] as const);
        await formatChanged(dir, { lockKind }, w.added, e, install);
        for (const [file, text] of written) writeFileSync(join(dir, file), text);
        if ((await sh("git", ["status", "--porcelain"], "git status")).stdout.trim() === "") return { status: "no-change", sha: head, done: [], left, error: null };
        await sh("git", ["add", "-u"], "git add");
        if (w.added.length > 0) await sh("git", ["add", "--", ...w.added], "git add");
        const marks = w.done.map((d) => ({ name: d.name, from: d.from, to: d.to }));
        await sh("git", ["-c", `user.name=${o.author.name}`, "-c", `user.email=${o.author.email}`, "commit", "--quiet", "--no-verify", "-m", fixCommitMessage(marks, reports)], "git commit");
        const sha = (await sh("git", ["rev-parse", "HEAD"], "git rev-parse")).stdout.trim();
        const pushArgs = ["push", "--quiet", "--no-verify", "origin", `HEAD:refs/heads/${job.branch}`];
        const pushed = await run("git", pushArgs, { cwd: dir, env: envFor("git", pushArgs, job.repo) });
        if (pushed.code !== 0) {
          // A push with no force fails when the branch has a new head. Then the next run reads the CI of that head.
          if (/\[rejected\]|non-fast-forward|fetch first/.test(`${pushed.stderr}\n${pushed.stdout}`)) return { status: "moved", sha: null, done: [], left, error: null };
          return { status: "failed", sha: null, done: [], left, error: `git push failed (exit ${pushed.code}): ${tail(pushed.stderr || pushed.stdout)}` };
        }
        return { status: "pushed", sha, done: w.done, ...(reports.length > 0 ? { reports } : {}), left, error: null };
      } catch (e) {
        return { status: "failed", sha: null, done: [], left, error: e instanceof Error ? e.message : String(e) };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
