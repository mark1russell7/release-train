import { createHash } from "node:crypto";
import semver from "semver";
import type { FetchFn } from "./collect.ts";
import type { GitHub } from "./github.ts";
import { matchWorkspaces, parsePnpmWorkspace } from "./parse.ts";
import { escapeRegExp as escapeRe } from "@mark1russell7/text";
import { addSummaryJob, hasSummaryJob, pinWorkflow, RETIRED_FILES, securityCallers, startsOnPullRequest, SUMMARY_GATES, withOneJob } from "@mark1russell7/conventions";
import { SITE_CONFIG_PATH } from "@mark1russell7/site-pages/config";
import { gapLine, workflowGaps, type ReadAt } from "@mark1russell7/conventions/permissions";
import { declaresSecret, passSecret, PRIVATE_NAMES_SECRET, SHARED_CI } from "./caller-secret.ts";
import { moveSetupPnpm, SETUP_PNPM_ACTION } from "./setup-pnpm.ts";
import { moveSiteConfig, type WorkflowText } from "./site-config.ts";
import { BOUNDARIES, BOUNDARIES_CONFIG, IMPORT_POLICIES_URL, importPoliciesFrom, lockedBoundaries, POLICIES_WAIT, refusedDependencies, SPACES_BOUNDARIES, SPACES_COMMENT, SPACES_PATH, withSpaces, type ImportPolicies, type PackageNeeds } from "./spaces.ts";
import { WORKFLOW_FILE } from "./types.ts";
import { assignDays, configDay, pullRequestJobs, PRESET_DAY, renovateSchedule, usesSharedPreset, withSchedule, type DayInput, type RenovateConfig, type RenovateDay } from "./renovate.ts";

/** The branch of each template sync pull request of the release train. */
export const SYNC_BRANCH = "release-train/template";
/** The title of each template sync pull request. */
export const SYNC_TITLE = "chore(template): keep the template files in sync";
/** The kind of a template sync result in the report of `apply`. */
export const SYNC_KIND = "template-sync";
/** The name of the template repository of the owner. The sync does not change it. */
export const TEMPLATE_REPO = "template";
/**
 * The merge commit of template pull request 50. From this commit, `reusable-release-build.yml` starts the release scripts
 * of its own template commit. Thus a repository that pins this commit or a later one does not use its own `scripts/release/`.
 */
export const RELEASE_SCRIPTS_COMMIT = "29ea70d75aee6c1a170c7324509c21eead9f52a1";
/** The text of a rule that waits because the GitHub App cannot change workflow files. */
export const WORKFLOWS_WAIT = "The change waits for the Workflows permission of the App.";
/**
 * The text of the rule `pins` when the permission gate holds the pins (`permissions.ts`). Then a called workflow at the new
 * commit asks for more permissions than its caller job grants.
 */
export const PERMISSIONS_WAIT = "The pins wait: a called workflow of the template at the new commit asks for more permissions than its caller job grants.";
/** The root script of a repository with a copy of the template CLI in `packages/cli/`. */
export const CLI_COPY_SCRIPT = "tsx packages/cli/src/index.ts package";

/** `yes`: the App can change workflow files. `no`: it cannot. `auto`: the first refused push tells. */
export type WorkflowsMode = "auto" | "yes" | "no";

/** The files of one repository: the paths of the tracked files and a reader. */
export interface RepoFiles {
  readonly paths: readonly string[];
  read(path: string): Promise<string | null>;
}

/** The facts of one run that each repository shares: the template commit, its files and the npm version of its CLI. */
export interface RunFacts {
  owner: string;
  /** The commit of the template on `main`. */
  templateSha: string;
  /** The files and folders of the template at `templateSha`, or null when GitHub did not give the full tree. */
  templatePaths: ReadonlySet<string> | null;
  /** The `latest` version of `@<owner>/template-cli` on npm, or null. */
  cliVersion: string | null;
  /** This function tells if a template commit contains `RELEASE_SCRIPTS_COMMIT`. */
  contains(sha: string): Promise<boolean>;
  /**
   * This function gives the paths of the template that changed from `sha` to `templateSha`, or null when GitHub does not
   * give them all. Without it, each old pin moves.
   */
  changedSince?(sha: string): Promise<string[] | null>;
  /** This function reads a file of the template at `templateSha`, or gives null. Without it, each old pin moves. */
  readTemplate?(path: string): Promise<string | null>;
  /**
   * This function reads a file of the template at a commit, or gives null. The permission gate reads the nested calls of a
   * shared workflow with it. Without it, the gate reads only the files at `templateSha`.
   */
  readTemplateAt?(path: string, sha: string): Promise<string | null>;
  /**
   * This function gives the Renovate day of a repository for this run, from `renovateDays`, or null. Without it, the rule
   * `renovate-day` changes nothing.
   */
  renovateDay?(repo: string): RenovateDay | null;
  /**
   * The import policy of each repository, by its name `owner/name` in lower case, from `IMPORT_POLICIES_URL`. Without it,
   * the rule `spaces` changes nothing. A null is a failed read: the rule waits.
   */
  importPolicies?: ImportPolicies | null | undefined;
}

/** The facts that the rules read for one repository. */
export interface SyncFacts extends RunFacts {
  repo: string;
  /** The account of the repository. Absent: the account is `owner`, the home account of the template. */
  account?: string | undefined;
  /** This value is true when a version of the repository is in flight (`releaseInFlight`). Then `release.yml` keeps its pins. */
  releaseInFlight: boolean;
  /** This value is true for a private repository. Absent: the visibility is not known, and a rule for public repositories only changes nothing. */
  private?: boolean | undefined;
}

/**
 * This function tells if a version of a repository is in flight. Then a `package.json` has a version that npm does not have
 * yet, and the next release run publishes it. A pending changeset is not in flight: it is a later version, and the new pins
 * apply to it. A busy repository has a changeset on most days, so a hold on changesets kept the pins of `release.yml` old.
 * On 12-01, alerts pinned the template 78 commits behind `ci.yml`, and the release fix of the template did not reach it.
 */
export function releaseInFlight(repo: string, pending: ReadonlyMap<string, unknown>): boolean {
  return pending.has(repo);
}

/** The file changes of one rule. A path in `remove` is a file or a folder. */
export interface SyncEdit {
  write?: Record<string, string>;
  remove?: string[];
  /** This value is true when the lockfile must change. The updater starts the install of the package manager. */
  install?: boolean;
}

/** The result of one rule for one repository. */
export interface RuleResult {
  /** One line for each change, for the pull request body and the fingerprint. */
  changes: string[];
  edit?: SyncEdit;
  /** The problems that a person must correct. The rule does not change them. */
  needs?: string[];
  /** The changes that wait for a later run. */
  waits?: string[];
  /** This value is true when the rule holds its changes for its needs or waits: the outcome is `held`, and no edit applies. */
  hold?: boolean;
}

/** One sync rule. A new rule is a new entry of `SYNC_RULES`: the engine has no code for a specific rule. */
export interface SyncRule {
  id: string;
  /** The reason of the rule, for the pull request body. */
  why: string;
  /** The repositories that the rule does not change. */
  except?: readonly string[];
  check(files: RepoFiles, facts: SyncFacts): Promise<RuleResult | null>;
}

/** `applied`: the changes go into the pull request. `held`: the changes wait. `report`: the rule only reports. */
export type RuleState = "applied" | "held" | "report";

/** The outcome of one rule for one repository. */
export interface RuleOutcome {
  rule: string;
  state: RuleState;
  changes: string[];
  needs: string[];
  waits: string[];
}

/** The result of the sync rules for one repository. */
export interface SyncResult {
  repo: string;
  outcomes: RuleOutcome[];
  /** The new text of each changed file. */
  writes: Record<string, string>;
  /** The files and folders to delete. */
  removes: string[];
  install: boolean;
  /** A short fingerprint of the applied changes. It is empty when no change applies. */
  fingerprint: string;
}


function isComment(line: string): boolean {
  return line.trimStart().startsWith("#");
}

/** This function makes the pattern of a pinned `uses:` line of the template. The groups: prefix, quote, path, sha, rest. */
export function pinPattern(owner: string): RegExp {
  return new RegExp(`^(\\s*(?:-\\s+)?uses:\\s*)(["']?)${escapeRe(owner)}/${TEMPLATE_REPO}/([^@\\s"']+)@([0-9a-f]{40})\\2(.*)$`);
}

/** This function moves each pin of the template in a workflow text to `sha`. It gives the new text, the count and the unknown paths. */
export function movePins(text: string, owner: string, sha: string, known: ReadonlySet<string> | null): { text: string; moved: number; missing: string[] } {
  const re = pinPattern(owner);
  let moved = 0;
  const missing = new Set<string>();
  const out = text.split("\n").map((raw) => {
    const cr = raw.endsWith("\r") ? "\r" : "";
    const line = cr ? raw.slice(0, -1) : raw;
    const m = re.exec(line);
    if (!m) return raw;
    const [, pre = "", quote = "", path = ""] = m;
    if (known && !known.has(path)) {
      missing.add(path);
      return raw;
    }
    const next = `${pre}${quote}${owner}/${TEMPLATE_REPO}/${path}@${sha}${quote} # main`;
    if (next === line) return raw;
    moved++;
    return `${next}${cr}`;
  });
  return { text: out.join("\n"), moved, missing: [...missing] };
}

/** This function gives each pin of the template in a workflow text: the path and the commit. */
export function pinsOf(text: string, owner: string): { path: string; sha: string }[] {
  const re = pinPattern(owner);
  const out: { path: string; sha: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = re.exec(line);
    if (m?.[3] && m[4]) out.push({ path: m[3], sha: m[4] });
  }
  return out;
}

/**
 * This function gives the surface of a pin: the paths of the template that the pinned workflow or action reads. A shared
 * workflow reads its own file and the `sparse-checkout` paths of each checkout of `job.workflow_repository`. An action
 * reads its folder. It gives null (the whole template) when a checkout has no `sparse-checkout`, or when the text of a
 * workflow is not known.
 */
export function pinSurface(path: string, text: string | null): string[] | null {
  if (path.startsWith(".github/actions/")) return [trimSlashes(path)];
  if (text === null) return null;
  const lines = text.split(/\r?\n/).filter((l) => !isComment(l));
  const checkouts = lines.filter((l) => l.replace(/\s/g, "").includes("repository:${{job.workflow_repository}}")).length;
  const sparse: string[] = [];
  let sparseKeys = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const key = line.trimStart();
    if (!key.startsWith("sparse-checkout:")) continue;
    sparseKeys++;
    const raw = key.slice("sparse-checkout:".length);
    const hash = raw.indexOf(" #");
    const value = (hash >= 0 ? raw.slice(0, hash) : raw).trim();
    if (value !== "|" && value !== ">" && value !== "") {
      sparse.push(value.replace(/^["']|["']$/g, ""));
      continue;
    }
    const indent = line.length - key.length;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j] ?? "";
      if (l.trim() === "") continue;
      if (l.length - l.trimStart().length <= indent) break;
      sparse.push(l.trim());
    }
  }
  if (sparseKeys < checkouts) return null;
  return [path, ...sparse.map(trimSlashes)];
}

/** This function removes the slashes at the start and at the end of a path. */
function trimSlashes(path: string): string {
  let a = 0;
  let b = path.length;
  while (a < b && path[a] === "/") a++;
  while (b > a && path[b - 1] === "/") b--;
  return path.slice(a, b);
}

/** This function tells if a changed path is in a surface: the path itself, or a file in a folder of the surface. */
export function inSurface(changed: string, surface: readonly string[]): boolean {
  return surface.some((s) => changed === s || changed.startsWith(`${s}/`));
}

/**
 * This function tells if the pins of a repository are old: a pin that is not `templateSha` and whose surface changed since
 * its commit. A docs change of the template thus moves no pin, and starts no CI in each repository. When a fact is not
 * known, the pins are old, as before.
 */
export async function pinsStale(pins: readonly { path: string; sha: string }[], f: RunFacts): Promise<boolean> {
  const old = pins.filter((p) => p.sha !== f.templateSha);
  if (old.length === 0) return false;
  if (!f.changedSince || !f.readTemplate) return true;
  for (const p of old) {
    const changed = await f.changedSince(p.sha);
    if (changed === null) return true;
    if (changed.length === 0) continue;
    const surface = pinSurface(p.path, p.path.startsWith(".github/actions/") ? null : await f.readTemplate(p.path));
    if (surface === null || changed.some((c) => inSurface(c, surface))) return true;
  }
  return false;
}

/** This function gives the template commit of a pinned shared workflow in a workflow text, or null. */
export function pinOf(text: string, owner: string, shared: string): string | null {
  const re = pinPattern(owner);
  for (const line of text.split(/\r?\n/)) {
    const m = re.exec(line);
    if (m && m[3] === `.github/workflows/${shared}`) return m[4] ?? null;
  }
  return null;
}

/** This function tells if a workflow text uses a shared workflow of the template, at any ref. */
export function callsShared(text: string, owner: string, shared: string): boolean {
  const needle = `${owner}/${TEMPLATE_REPO}/.github/workflows/${shared}@`;
  return text.split(/\r?\n/).some((l) => !isComment(l) && /^\s*(?:-\s+)?uses:/.test(l) && l.includes(needle));
}

/** The line width of Prettier when the repository does not set one. */
export const PRETTIER_PRINT_WIDTH = 80;

/** The files that Prettier formats with its parser `json-stringify`: each non-empty array and object open, as `JSON.stringify` does. */
export const JSON_STRINGIFY_FILES: ReadonlySet<string> = new Set(["package.json", "package-lock.json", "composer.json"]);

/**
 * This function gives the JSON text of a value in the format of the original text and of Prettier. It keeps the indent,
 * the line ends and the last line end of the original text. With `printWidth` null (the files of `JSON_STRINGIFY_FILES`),
 * the text is the text of `JSON.stringify`. Else a non-empty object has one key on each line: Prettier keeps an object open
 * when a line break follows its `{`. An array goes on one line only when three conditions are true. It has no non-empty
 * object. It is not a list of two or more lists. Its line is not longer than `printWidth`. Prettier puts such an array
 * on one line, so the check
 * `prettier --check` of the repository passes on the text.
 */
export function formatJson(original: string, value: unknown, printWidth: number | null = null): string {
  const indent = /^[ \t]+(?=")/m.exec(original)?.[0] ?? "  ";
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const end = (text: string): string => (eol === "\r\n" ? text.replace(/\n/g, "\r\n") : text) + (original.endsWith("\n") ? eol : "");
  if (printWidth === null) return end(JSON.stringify(value, null, indent));
  const limit = printWidth;
  // Prettier counts a tab as `tabWidth` columns, 2 by default.
  const width = (s: string): number => s.replace(/\t/g, "  ").length;
  const flat = (v: unknown): string | null => {
    if (Array.isArray(v)) {
      if (v.length > 1 && v.every((e) => Array.isArray(e) && e.length > 1)) return null;
      const parts = v.map((e) => flat(e));
      return parts.some((p) => p === null) ? null : `[${parts.join(", ")}]`;
    }
    if (v !== null && typeof v === "object") return Object.keys(v).length === 0 ? "{}" : null;
    return JSON.stringify(v) ?? "null";
  };
  // `head` is the text before the value on its line, `tail` the text after it (a comma or nothing).
  const print = (v: unknown, depth: number, head: string, tail: string): string => {
    const pad = indent.repeat(depth);
    const inner = indent.repeat(depth + 1);
    if (Array.isArray(v)) {
      const one = flat(v);
      if (one !== null && width(pad + head + one + tail) <= limit) return one;
      if (v.length === 0) return "[]";
      const lines = v.map((e, i) => inner + print(e, depth + 1, "", i < v.length - 1 ? "," : "") + (i < v.length - 1 ? "," : ""));
      return `[\n${lines.join("\n")}\n${pad}]`;
    }
    if (v !== null && typeof v === "object") {
      const entries = Object.entries(v).filter(([, e]) => e !== undefined && typeof e !== "function");
      if (entries.length === 0) return "{}";
      const lines = entries.map(([k, e], i) => {
        const key = `${JSON.stringify(k)}: `;
        const comma = i < entries.length - 1 ? "," : "";
        return inner + key + print(e, depth + 1, key, comma) + comma;
      });
      return `{\n${lines.join("\n")}\n${pad}}`;
    }
    return JSON.stringify(v) ?? "null";
  };
  return end(print(value, 0, "", ""));
}

/** The Prettier config files of a repository root, in the order of the search of Prettier after the key `prettier` of `package.json`. */
export const PRETTIER_CONFIGS = [
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.yaml",
  ".prettierrc.yml",
  ".prettierrc.json5",
  ".prettierrc.js",
  "prettier.config.js",
  ".prettierrc.ts",
  "prettier.config.ts",
  ".prettierrc.mjs",
  "prettier.config.mjs",
  ".prettierrc.mts",
  "prettier.config.mts",
  ".prettierrc.cjs",
  "prettier.config.cjs",
  ".prettierrc.cts",
  "prettier.config.cts",
  ".prettierrc.toml",
] as const;

const PRINT_WIDTH = /\bprintWidth\b["']?\s*[:=]\s*(\d+)/;

/**
 * This function reads the `printWidth` of Prettier in the root of a repository. It reads the key `prettier` of
 * `package.json`, else the first config file of `PRETTIER_CONFIGS`. It reads the value as text, so a config in JSON, YAML, TOML or
 * JavaScript gives it. It gives `PRETTIER_PRINT_WIDTH` when the config does not set it.
 */
export async function printWidthOf(files: RepoFiles): Promise<number> {
  const widthIn = (text: string): number => {
    const w = Number(PRINT_WIDTH.exec(text)?.[1]);
    return Number.isInteger(w) && w > 0 ? w : PRETTIER_PRINT_WIDTH;
  };
  const manifest = files.paths.includes("package.json") ? await files.read("package.json") : null;
  if (manifest !== null) {
    try {
      const prettier = (JSON.parse(manifest) as { prettier?: unknown }).prettier;
      if (prettier !== undefined) return typeof prettier === "object" && prettier !== null ? widthIn(JSON.stringify(prettier)) : PRETTIER_PRINT_WIDTH;
    } catch {
      // A package.json that is not JSON has no config.
    }
  }
  for (const path of PRETTIER_CONFIGS) {
    if (!files.paths.includes(path)) continue;
    const text = await files.read(path);
    if (text !== null) return widthIn(text);
  }
  return PRETTIER_PRINT_WIDTH;
}

/** This function gives the `printWidth` argument of `formatJson` for a JSON file of a repository: null for a file of `JSON_STRINGIFY_FILES`. */
export async function jsonWidthOf(files: RepoFiles, path: string): Promise<number | null> {
  return JSON_STRINGIFY_FILES.has(path.split("/").pop() ?? path) ? null : printWidthOf(files);
}

interface RootManifest {
  name?: string;
  private?: boolean;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

async function readJson(files: RepoFiles, path: string): Promise<{ text: string; value: RootManifest } | null> {
  const text = await files.read(path);
  if (text === null) return null;
  try {
    return { text, value: JSON.parse(text) as RootManifest };
  } catch {
    return null;
  }
}

/**
 * This function lists the places that refer to a text. These are the workflow lines that are not comments, and the scripts
 * of the root `package.json`. The manifest argument replaces the root `package.json` of the files.
 */
async function references(files: RepoFiles, needles: readonly string[], manifest?: RootManifest): Promise<string[]> {
  const out: string[] = [];
  const hit = (s: string): boolean => needles.some((n) => s.includes(n));
  for (const path of files.paths.filter((p) => WORKFLOW_FILE.test(p))) {
    const text = (await files.read(path)) ?? "";
    if (text.split(/\r?\n/).some((l) => !isComment(l) && hit(l))) out.push(`\`${path}\``);
  }
  const root = manifest ?? (await readJson(files, "package.json"))?.value;
  for (const [name, script] of Object.entries(root?.scripts ?? {})) {
    if (hit(script)) out.push(`the script \`${name}\` of \`package.json\``);
  }
  return out;
}

/** The release workflows of a repository: their pins wait while a version is in flight. */
const RELEASE_FILES = new Set([".github/workflows/release.yml", ".github/workflows/release.yaml"]);

/**
 * This function gives the reader of the permission gate: the files of the template at a commit. It gives null when the run
 * cannot read the template, as `pinsStale` does. Then the gate examines nothing.
 */
function templateReader(f: RunFacts): ReadAt | null {
  const at = f.readTemplateAt;
  if (at) return (path, sha) => at(path, sha);
  const read = f.readTemplate;
  if (!read) return null;
  return (path, sha) => (sha === f.templateSha ? read(path) : Promise.resolve(null));
}

/**
 * Rule 1: each pin of the template moves to the commit of the template on `main`. Before a move, the permission gate reads
 * each called workflow at the new commit. A called job can ask for a permission that its caller job does not grant.
 * Then no pin of the repository moves, and the rule is `held`. Each gap is a need with the caller job, the workflow and the scopes.
 */
const pinsRule: SyncRule = {
  id: "pins",
  why: "Each workflow uses the shared workflows and actions of the template commit on `main`.",
  except: [TEMPLATE_REPO],
  async check(files, f) {
    const changes: string[] = [];
    const write: Record<string, string> = {};
    const needs: string[] = [];
    const waits: string[] = [];
    const texts = new Map<string, string>();
    for (const path of files.paths.filter((p) => WORKFLOW_FILE.test(p))) {
      const text = await files.read(path);
      if (text !== null) texts.set(path, text);
    }
    // All pins move together or none moves, so that the pins of one repository stay one commit.
    const stale = await pinsStale([...texts.values()].flatMap((t) => pinsOf(t, f.owner)), f);
    const gaps: string[] = [];
    const read = templateReader(f);
    for (const [path, text] of texts) {
      const r = movePins(text, f.owner, f.templateSha, f.templatePaths);
      for (const m of r.missing) needs.push(`\`${path}\` uses \`${m}\` of the template, but the template on \`main\` does not have it.`);
      if (r.moved === 0 || !stale) continue;
      if (f.releaseInFlight && RELEASE_FILES.has(path)) {
        waits.push(`\`${path}\` keeps its pins while a version is in flight.`);
        continue;
      }
      write[path] = r.text;
      changes.push(`\`${path}\`: ${r.moved} ${r.moved === 1 ? "pin moves" : "pins move"} to \`${f.templateSha.slice(0, 7)}\` (\`main\`).`);
      // The permission gate: each called workflow at the new commit asks only for permissions that its caller job grants.
      if (read) for (const g of await workflowGaps(r.text, f.owner, read, TEMPLATE_REPO)) gaps.push(gapLine(path, g));
    }
    if (gaps.length > 0) return { changes, needs: [...needs, ...gaps], waits: [...waits, PERMISSIONS_WAIT], hold: true };
    if (changes.length === 0 && needs.length === 0 && waits.length === 0) return null;
    return { changes, edit: { write }, needs, waits };
  },
};

/** The files of a composite action of a repository. */
const ACTION_FILE = /^\.github\/actions\/.+\/action\.ya?ml$/;

/**
 * The rule `setup-pnpm`: each step `pnpm/action-setup` of a workflow becomes the shared action `setup-pnpm` of the
 * template, at `templateSha`. The rule `pins` moves the new pin later, with the others. A step with an input that the
 * shared action does not have stays, and the rule asks for a hand. A step in a composite action of the repository stays
 * too, because the rule `pins` moves no pin there. While a version is in flight, `release.yml` waits, as in `pins`.
 */
const setupPnpmRule: SyncRule = {
  id: "setup-pnpm",
  why: "The shared action `setup-pnpm` starts the pnpm that it installs and tries one more time, so one stalled fetch of pnpm does not fail a job.",
  except: [TEMPLATE_REPO],
  async check(files, f) {
    if (f.templatePaths?.has(SETUP_PNPM_ACTION) !== true) return null;
    const changes: string[] = [];
    const needs: string[] = [];
    const waits: string[] = [];
    const write: Record<string, string> = {};
    const uses = `${f.owner}/${TEMPLATE_REPO}/${SETUP_PNPM_ACTION}@${f.templateSha}`;
    for (const path of files.paths) {
      if (ACTION_FILE.test(path)) {
        const lines = ((await files.read(path)) ?? "").split("\n");
        if (lines.some((l) => /^\s*(?:-\s+)?uses:\s*["']?pnpm\/action-setup@/.test(l))) needs.push(`\`${path}\` uses \`pnpm/action-setup\`. A person must move it to the shared action, because the rule \`pins\` moves no pin in a composite action.`);
        continue;
      }
      if (!WORKFLOW_FILE.test(path)) continue;
      const text = await files.read(path);
      if (text === null) continue;
      const move = await moveSetupPnpm({ text, uses, read: (p) => files.read(p) });
      for (const stay of move.stays) needs.push(`\`${path}\` line ${stay.line} keeps \`pnpm/action-setup\`, because ${stay.reason}.`);
      if (move.moved === 0) continue;
      if (f.releaseInFlight && RELEASE_FILES.has(path)) {
        waits.push(`\`${path}\` keeps \`pnpm/action-setup\` while a version is in flight.`);
        continue;
      }
      write[path] = move.text;
      changes.push(`\`${path}\`: ${move.moved} ${move.moved === 1 ? "step uses" : "steps use"} the shared action \`setup-pnpm\` in place of \`pnpm/action-setup\`.`);
    }
    if (changes.length === 0 && needs.length === 0 && waits.length === 0) return null;
    return { changes, ...(changes.length > 0 ? { edit: { write } } : {}), needs, waits };
  },
};

/**
 * The rule `private-names-secret`: each call of the shared CI in a public repository passes the secret with the private
 * name list. The rule comes after `pins`, so it reads the new pin when the pins move in the same run. A call whose pinned
 * shared CI does not declare the secret gets no line, because GitHub refuses such a call. Then the line waits for the pin.
 *
 * The rule leaves a private repository: the step protects the text that is public.
 */
const privateNamesSecretRule: SyncRule = {
  id: "private-names-secret",
  why: "The shared CI reads the private name list only when its caller passes the secret. Without the line, the step `Private names of the change` examines nothing.",
  except: [TEMPLATE_REPO],
  async check(files, f) {
    const read = templateReader(f);
    if (f.private !== false || read === null) return null;
    const changes: string[] = [];
    const needs: string[] = [];
    const waits: string[] = [];
    const write: Record<string, string> = {};
    const shared = `.github/workflows/${SHARED_CI}`;
    const declares = async (ref: string): Promise<boolean | null> => {
      const text = await read(shared, ref);
      return text === null ? null : declaresSecret(text, PRIVATE_NAMES_SECRET);
    };
    for (const path of files.paths.filter((p) => WORKFLOW_FILE.test(p))) {
      const text = await files.read(path);
      if (text === null) continue;
      const move = await passSecret({ text, secret: PRIVATE_NAMES_SECRET, call: `${f.owner}/${TEMPLATE_REPO}/${shared}@`, declares });
      for (const s of move.stays) {
        const job = s.job === "" ? `\`${path}\`` : `The job \`${s.job}\` of \`${path}\``;
        if (s.kind === "form") needs.push(`${job} does not pass \`${PRIVATE_NAMES_SECRET}\` to \`${SHARED_CI}\`. A person must add the line, because ${s.reason}.`);
        else if (s.kind === "old-pin") waits.push(`${job} has an old pin: \`${SHARED_CI}\` at \`${s.ref.slice(0, 7)}\` does not declare \`${PRIVATE_NAMES_SECRET}\`. The line comes with the move of the pin.`);
        else waits.push(`${job} gets no line, because the train did not read \`${SHARED_CI}\` at \`${s.ref.slice(0, 7)}\`.`);
      }
      if (move.added.length === 0) continue;
      write[path] = move.text;
      changes.push(`\`${path}\`: the ${move.added.length === 1 ? "job" : "jobs"} ${move.added.map((j) => `\`${j}\``).join(", ")} ${move.added.length === 1 ? "passes" : "pass"} the secret \`${PRIVATE_NAMES_SECRET}\` to \`${SHARED_CI}\`.`);
    }
    if (changes.length === 0 && needs.length === 0 && waits.length === 0) return null;
    return { changes, ...(changes.length > 0 ? { edit: { write } } : {}), needs, waits };
  },
};

/**
 * Rule 0: a repository keeps no retired file of the template (`RETIRED_FILES` of conventions). The template gives these
 * files to no new repository, and the rule `retired-files` of conventions breaks on each one. The conventions check has
 * no fix for it, so this rule deletes the files. A retired file that a workflow line or a script of `package.json` names
 * stays, and the rule asks for a hand. The rule comes first, so that no later rule changes a file that it deletes.
 */
const retiredRule: SyncRule = {
  id: "retired",
  why: "The template gives a retired file to no repository, and the rule `retired-files` of conventions breaks on each one that a repository keeps.",
  except: [TEMPLATE_REPO],
  async check(files) {
    const present = new Set(files.paths);
    const found = RETIRED_FILES.filter((file) => present.has(file.path));
    if (found.length === 0) return null;
    const gone = new Set(found.map((file) => file.path));
    // A retired file can name another retired file, so the references come from the files that stay.
    const rest: RepoFiles = { paths: files.paths.filter((p) => !gone.has(p)), read: (p) => files.read(p) };
    const changes: string[] = [];
    const needs: string[] = [];
    const remove: string[] = [];
    for (const file of found) {
      const refs = await references(rest, [file.path]);
      if (refs.length > 0) {
        for (const r of refs) needs.push(`\`${file.path}\` stays, because ${r} refers to it.`);
        continue;
      }
      remove.push(file.path);
      changes.push(`\`${file.path}\` is deleted: the template retired it on ${file.since}.`);
    }
    return { changes, ...(remove.length > 0 ? { edit: { remove } } : {}), ...(needs.length > 0 ? { needs } : {}) };
  },
};

/** Rule 2: a repository whose release build starts the scripts of its template commit does not need `scripts/release/`. */
const releaseScriptsRule: SyncRule = {
  id: "release-scripts",
  why: "The release build of the template runs the release scripts of its own template commit, so the copy in `scripts/release/` is dead code.",
  except: [TEMPLATE_REPO],
  async check(files, f) {
    const copy = files.paths.filter((p) => p.startsWith("scripts/release/"));
    if (copy.length === 0) return null;
    let sha: string | null = null;
    for (const path of RELEASE_FILES) {
      const text = await files.read(path);
      if (text !== null) sha = pinOf(text, f.owner, "reusable-release-build.yml");
      if (sha) break;
    }
    if (!sha || !(await f.contains(sha))) return null;
    const refs = await references(files, ["scripts/release"]);
    if (refs.length > 0) return { changes: [], needs: refs.map((r) => `\`scripts/release/\` stays, because ${r} refers to it.`) };
    return { changes: [`\`scripts/release/\` is deleted (${copy.length} ${copy.length === 1 ? "file" : "files"}).`], edit: { remove: ["scripts/release"] } };
  },
};

/** Rule 3: a repository with a copy of the template CLI in `packages/cli/` uses the published CLI. */
const templateCliRule: SyncRule = {
  id: "template-cli",
  why: "The CLI of the template is on npm, so the copy in `packages/cli/` is not necessary.",
  except: [TEMPLATE_REPO],
  async check(files, f) {
    const root = await readJson(files, "package.json");
    if (!root || root.value.scripts?.["package"] !== CLI_COPY_SCRIPT) return null;
    const cli = `@${f.owner}/template-cli`;
    if (!f.cliVersion) return { changes: [], needs: [`npm has no version of \`${cli}\`, so \`packages/cli/\` stays.`] };
    const copy = await readJson(files, "packages/cli/package.json");
    if (copy && copy.value.private !== true) return { changes: [], needs: ["`packages/cli/` stays, because its package is not private."] };
    const m = structuredClone(root.value);
    const scripts = (m.scripts ??= {});
    scripts["package"] = "template package";
    const hasTemplate = Object.hasOwn(scripts, "template");
    if (hasTemplate) scripts["template"] = "template repo";
    const dev = m.devDependencies ?? {};
    if (!dev[cli]) {
      const keys = Object.keys(dev);
      const sorted = keys.every((k, i) => i === 0 || (keys[i - 1] as string).localeCompare(k) <= 0);
      dev[cli] = `^${f.cliVersion}`;
      m.devDependencies = sorted ? Object.fromEntries(Object.entries(dev).sort(([a], [b]) => a.localeCompare(b))) : dev;
    }
    const needles = ["packages/cli", ...(copy?.value.name ? [copy.value.name] : [])];
    const refs = await references(files, needles, m);
    if (refs.length > 0) return { changes: [], needs: refs.map((r) => `\`packages/cli/\` stays, because ${r} refers to it.`) };
    const scriptsText = hasTemplate ? "The scripts `package` and `template` start" : "The script `package` starts";
    return {
      changes: ["`packages/cli/` is deleted.", `${scriptsText} \`template\` of \`${cli}@${dev[cli] ?? `^${f.cliVersion}`}\`. The lockfile changes.`],
      edit: { remove: ["packages/cli"], write: { "package.json": formatJson(root.text, m) }, install: true },
    };
  },
};

/** The coverage provider of Vitest that the action `coverage` of the template needs. */
export const COVERAGE_PROVIDER = "@vitest/coverage-v8";

/**
 * Rule 4: a pnpm repository can have a package with a test script that starts Vitest. Then the root `devDependencies`
 * get the coverage provider, at the range of its Vitest. The action `coverage` of the template finds the provider in the package
 * or in the root. Without it, the action skips each package, and main has no coverage report (atlas CA19, 11-09).
 */
const coverageRule: SyncRule = {
  id: "coverage",
  why: "The action `coverage` of the shared CI measures a package only when `@vitest/coverage-v8` is installed.",
  except: [TEMPLATE_REPO],
  async check(files) {
    if (!files.paths.includes("pnpm-lock.yaml")) return null;
    const root = await readJson(files, "package.json");
    if (!root) return null;
    const has = (m: RootManifest): boolean => Boolean(m.devDependencies?.[COVERAGE_PROVIDER] ?? m.dependencies?.[COVERAGE_PROVIDER]);
    if (has(root.value)) return null;
    const vitestOf = (m: RootManifest): string | undefined => m.devDependencies?.["vitest"] ?? m.dependencies?.["vitest"];
    const ws = await files.read("pnpm-workspace.yaml");
    const dirs = files.paths.filter((p) => p.endsWith("/package.json")).map((p) => p.slice(0, -"/package.json".length));
    const manifests = ["package.json", ...matchWorkspaces(ws === null ? [] : parsePnpmWorkspace(ws), dirs).map((d) => `${d}/package.json`)];
    const users: { path: string; vitest: string | undefined; has: boolean }[] = [];
    for (const path of manifests) {
      const m = path === "package.json" ? root : await readJson(files, path);
      if (m && /\bvitest\b/.test(m.value.scripts?.["test"] ?? "")) users.push({ path, vitest: vitestOf(m.value), has: has(m.value) });
    }
    if (users.length === 0 || users.every((u) => u.has)) return null;
    const ranges = [...new Set([vitestOf(root.value), ...users.map((u) => u.vitest)].filter((r): r is string => typeof r === "string"))];
    const range = vitestOf(root.value) ?? (ranges.length === 1 ? ranges[0] : undefined);
    if (range === undefined) {
      const why = ranges.length === 0 ? "no package.json names a range of `vitest`" : `the packages name ${ranges.length} ranges of \`vitest\` (${ranges.join(", ")})`;
      return { changes: [], needs: [`\`${COVERAGE_PROVIDER}\` is not added, because ${why}. Add it at the range of Vitest.`] };
    }
    if (!/^[\^~]?\d/.test(range)) return { changes: [], needs: [`\`${COVERAGE_PROVIDER}\` is not added, because the range of \`vitest\` is \`${range}\`, not a version range.`] };
    const m = structuredClone(root.value);
    const dev = m.devDependencies ?? {};
    const keys = Object.keys(dev);
    const sorted = keys.every((k, i) => i === 0 || (keys[i - 1] as string).localeCompare(k) <= 0);
    dev[COVERAGE_PROVIDER] = range;
    m.devDependencies = sorted ? Object.fromEntries(Object.entries(dev).sort(([a], [b]) => a.localeCompare(b))) : dev;
    const count = users.filter((u) => !u.has).length;
    return {
      changes: [`The root \`devDependencies\` get \`${COVERAGE_PROVIDER}@${range}\`, the range of Vitest, for ${count} ${count === 1 ? "package" : "packages"} with Vitest tests. The lockfile changes.`],
      edit: { write: { "package.json": formatJson(root.text, m) }, install: true },
    };
  },
};

/** The callers of the shared workflows that each repository must have. Rule 5 reports each one that is not correct. */
export const CALLERS: readonly { file: string; shared: string }[] = [
  { file: "release.yml", shared: "reusable-release-build.yml" },
  { file: "ci.yml", shared: "reusable-ci.yml" },
  { file: "lockfile.yml", shared: "reusable-lockfile.yml" },
];

/** The caller of the shared lockfile workflow (`reusable-lockfile.yml`) in a repository and in the template. */
export const LOCKFILE_CALLER = ".github/workflows/lockfile.yml";

/**
 * The rule `lockfile-caller`: a public pnpm repository with no lockfile workflow gets the caller `lockfile.yml` of the template. The caller
 * makes the `pnpm-lock.yaml` of a branch again on a runner, so a dependency change needs no install on a local computer.
 * The stamp gives the caller to each new repository, and this rule gives it to the older ones. The text is the
 * `lockfile.yml` of the template at `templateSha`, pinned by `pinWorkflow` of conventions, as the stamp pins it.
 *
 * The rule leaves a private repository: the new file starts its sync pull request, and a run there uses paid minutes.
 * A repository with its own `lockfile.yml` or `lockfile.yaml` keeps it, and the rule `callers` reports a file that does
 * not use the shared workflow.
 */
const lockfileCallerRule: SyncRule = {
  id: "lockfile-caller",
  why: "A runner makes the `pnpm-lock.yaml` of a branch again (`reusable-lockfile.yml` of the template), so a dependency change needs no install on a local computer.",
  except: [TEMPLATE_REPO],
  async check(files, f) {
    if (f.private !== false || !files.paths.includes("pnpm-lock.yaml")) return null;
    if (files.paths.some((p) => p === LOCKFILE_CALLER || p === ".github/workflows/lockfile.yaml")) return null;
    const text = f.readTemplate ? await f.readTemplate(LOCKFILE_CALLER) : null;
    if (text === null) return null;
    return {
      changes: [`\`${LOCKFILE_CALLER}\` is added. It uses \`reusable-lockfile.yml\` of the template at \`${f.templateSha.slice(0, 7)}\` (\`main\`).`],
      edit: { write: { [LOCKFILE_CALLER]: pinWorkflow(text, f.templateSha, f.owner) } },
    };
  },
};

/** Rule 5: a report of each workflow of `CALLERS` that does not use its shared workflow. It changes no file. */
const callersRule: SyncRule = {
  id: "callers",
  why: "The standard workflows call the shared workflows of the template (`CI.md` of the template).",
  except: [TEMPLATE_REPO],
  async check(files, f) {
    const needs: string[] = [];
    for (const c of CALLERS) {
      const path = `.github/workflows/${c.file}`;
      const text = await files.read(path);
      if (text !== null && !callsShared(text, f.owner, c.shared)) needs.push(`\`${path}\` does not call \`${c.shared}\` of the template.`);
    }
    return needs.length > 0 ? { changes: [], needs } : null;
  },
};

/**
 * The first config files that Renovate looks for, in its order. Renovate reads only the first file that is there.
 * The rule `renovate-day` changes only a `.json` file. A `.json5` file that comes first stops the rule.
 */
export const RENOVATE_FILES: readonly string[] = ["renovate.json", "renovate.json5", ".github/renovate.json"];

/** This function reads the Renovate config of a repository. It gives null for no file, a JSON5 file, and a file that is not a JSON object. */
async function readRenovate(files: RepoFiles): Promise<{ path: string; text: string; value: RenovateConfig } | null> {
  const path = RENOVATE_FILES.find((file) => files.paths.includes(file));
  if (path === undefined || !path.endsWith(".json")) return null;
  const text = await files.read(path);
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? { path, text, value: value as RenovateConfig } : null;
  } catch {
    return null;
  }
}

/**
 * Rule 6: a repository with the shared Renovate preset gets the day of `RunFacts.renovateDay` in its Renovate config (`RENOVATE_FILES`).
 * The shared preset gives each repository the same morning. Then the pull requests of all repositories wait for the same runners.
 * A schedule of another form stays.
 */
const renovateDayRule: SyncRule = {
  id: "renovate-day",
  why: "Each repository opens its weekly Renovate pull requests on its own day, so the pull requests of all repositories do not wait for the same runners.",
  except: [TEMPLATE_REPO],
  async check(files, f) {
    const day = f.renovateDay?.(f.repo) ?? null;
    if (day === null) return null;
    const config = await readRenovate(files);
    if (!config || !usesSharedPreset(config.value, f.owner, TEMPLATE_REPO)) return null;
    const now = configDay(config.value);
    if (now === "own" || now === day) return null;
    return {
      changes: [`\`${config.path}\` gets the schedule \`${renovateSchedule(day)}\`. The weekly Renovate pull requests of this repository start on that day.`],
      edit: { write: { [config.path]: formatJson(config.text, withSchedule(config.value, day), await jsonWidthOf(files, config.path)) } },
    };
  },
};

/** The text of the key `$comment` of a new `.github/site.json`. */
export const SITE_CONFIG_COMMENT =
  'The site config of this repository (CI.md of the template, "The site config"). The Pages workflow deploys this site from main, and a job of ci.yml checks it on each pull request.';

/** The package of the conventions check. */
const CONVENTIONS = "@mark1russell7/conventions";

/** The first version of the conventions check whose rule `roadmap-parses` reads the roadmap in `.github/site.json`. */
export const SITE_CONFIG_CONVENTIONS = "0.42.0";

/**
 * This function gives the range of the conventions check in the root `package.json` when the range has a version before
 * `SITE_CONFIG_CONVENTIONS`. It gives null for no range, a newer range, or a value that is not a SemVer range (for
 * example `workspace:*`).
 */
async function conventionsBeforeSiteConfig(files: RepoFiles): Promise<string | null> {
  const root = (await readJson(files, "package.json"))?.value;
  const range = root?.devDependencies?.[CONVENTIONS] ?? root?.dependencies?.[CONVENTIONS];
  if (range === undefined || semver.validRange(range) === null) return null;
  const lowest = semver.minVersion(range);
  return lowest !== null && semver.lt(lowest, SITE_CONFIG_CONVENTIONS) ? range : null;
}

/**
 * Rule 7: a repository that deploys a site with `reusable-pages.yml` gets the form of the rule `site-check-in-ci` of
 * conventions. The site values go into `.github/site.json`, no pull request starts the deploy, and a new job of
 * `ci.yml` checks the site. The job `CI OK` needs it. The new job is `site`, or `site-check` when `site` is in use.
 * A form that the rule cannot change safely is a need.
 *
 * The move waits while the root `package.json` gives a conventions
 * check before `SITE_CONFIG_CONVENTIONS`. That check reads the roadmap only in the Pages workflow, so after the move it
 * fails each pull request. The update of the conventions check ends the wait.
 */
const siteConfigRule: SyncRule = {
  id: "site-config",
  why: "The deploy and the check of each pull request build the same site from one file, and a failed check of the site stops a merge.",
  except: [TEMPLATE_REPO],
  async check(files, f) {
    const workflows: WorkflowText[] = [];
    for (const path of files.paths.filter((p) => WORKFLOW_FILE.test(p))) {
      const text = await files.read(path);
      if (text !== null) workflows.push({ path, text });
    }
    const config = files.paths.includes(SITE_CONFIG_PATH) ? await files.read(SITE_CONFIG_PATH) : null;
    const move = moveSiteConfig({ owner: f.owner, account: f.account, repo: f.repo, templateSha: f.templateSha, workflows, config });
    if (move === null) return null;
    if (move.needs.length > 0) return { changes: [], needs: move.needs };
    if (move.config !== null) {
      const range = await conventionsBeforeSiteConfig(files);
      if (range !== null) {
        const wait = `The site values move into \`${SITE_CONFIG_PATH}\` after the update of \`${CONVENTIONS}\` to ${SITE_CONFIG_CONVENTIONS} or later. The root \`package.json\` gives \`${range}\`, and the rule \`roadmap-parses\` of that version reads the roadmap only in the Pages workflow.`;
        return { changes: [], waits: [wait] };
      }
    }
    const write = { ...move.writes };
    if (move.config !== null) write[SITE_CONFIG_PATH] = formatJson("{\n}\n", { $comment: SITE_CONFIG_COMMENT, ...move.config }, await jsonWidthOf(files, SITE_CONFIG_PATH));
    return { changes: move.changes, edit: { write } };
  },
};

/** This function tells if the root `package.json` gives the conventions check, with any range. */
async function hasConventions(files: RepoFiles): Promise<boolean> {
  const root = (await readJson(files, "package.json"))?.value;
  return root?.devDependencies?.[CONVENTIONS] !== undefined || root?.dependencies?.[CONVENTIONS] !== undefined;
}

/**
 * Rule 8: a public repository with no conventions check gets the summary checks of the rules `summary-job` and
 * `security-one-job` of conventions. The rule uses the functions of those rules. A workflow that calls the deprecated
 * `reusable-security.yml` gets one job `Security OK` in its place. A gate workflow (`SUMMARY_GATES`) that starts on a
 * pull request gets a summary job `<Name> OK` that needs each of its jobs. Then the ruleset of `main` can name only the
 * summary checks.
 *
 * A repository with the conventions check gets the same changes from `conventions fix` at each update of the train. Its
 * own version of the rules applies there, so this rule leaves it. A private repository has no ruleset that needs the
 * summary checks. There, each new job adds one more paid minute to each run, so this rule leaves it too.
 */
const summaryJobRule: SyncRule = {
  id: "summary-job",
  why: "The ruleset of `main` needs only the summary checks (`CI OK`, `Security OK`), so a new job of a gate workflow stops a merge when it fails, with no change to the ruleset.",
  except: [TEMPLATE_REPO],
  async check(files, f) {
    if (f.private !== false || (await hasConventions(files))) return null;
    const write: Record<string, string> = {};
    const changes: string[] = [];
    const needs: string[] = [];
    for (const path of files.paths.filter((p) => WORKFLOW_FILE.test(p)).sort()) {
      const text = await files.read(path);
      if (text === null) continue;
      if (securityCallers(text).length > 0) {
        const one = withOneJob(text);
        if ("text" in one) {
          write[path] = one.text;
          changes.push(`\`${path}\` gets one job \`Security OK\` in place of its caller of \`reusable-security.yml\` and its summary job.`);
        } else needs.push(`\`${path}\` calls \`reusable-security.yml\`. A person must change it to one job \`Security OK\`, because ${one.reason}.`);
        continue;
      }
      if (!SUMMARY_GATES.includes(path.slice(path.lastIndexOf("/") + 1)) || !startsOnPullRequest(text) || hasSummaryJob(text)) continue;
      const added = addSummaryJob(text, path);
      if ("text" in added) {
        write[path] = added.text;
        changes.push(`\`${path}\` gets a summary job \`<Name> OK\` that needs each of its jobs.`);
      } else needs.push(`\`${path}\` has no summary job. A person must add one, because ${added.reason}.`);
    }
    if (changes.length === 0 && needs.length === 0) return null;
    return { changes, ...(changes.length > 0 ? { edit: { write } } : {}), ...(needs.length > 0 ? { needs } : {}) };
  },
};

/** This function gives the workspace packages of a pnpm repository with their run-time dependencies. The root is not one of them. */
async function packageNeeds(files: RepoFiles): Promise<PackageNeeds[]> {
  const globs = parsePnpmWorkspace((await files.read("pnpm-workspace.yaml")) ?? "");
  const folders = files.paths.filter((path) => path.endsWith("/package.json")).map((path) => path.slice(0, -"/package.json".length));
  const found: PackageNeeds[] = [];
  for (const folder of matchWorkspaces(globs, folders)) {
    const manifest = (await readJson(files, `${folder}/package.json`))?.value;
    if (manifest === undefined) continue;
    const dependencies = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies });
    found.push({ name: manifest.name ?? folder, dependencies });
  }
  return found;
}

/**
 * Rule 9: a repository with a boundaries config gets its import policy from the spaces of canon. The policy goes into
 * `spaces.json` at the root, and the config gives it to the option `spaces` of `boundaries`. The check of the boundaries
 * then refuses an import from a less strict space with no vet.
 *
 * The rule waits while the lockfile has a version of `boundaries` before `SPACES_BOUNDARIES`. It holds while a workspace
 * package has a run-time dependency that the policy refuses. Else its own pull request has a red check.
 *
 * A refused dev dependency does not hold the rule. Most of them are tools that no source file imports, and the rule does
 * not read the source files. When a source file imports one, the check of the pull request is red and names the import.
 */
const spacesRule: SyncRule = {
  id: "spaces",
  why: "The check of the import boundaries refuses an import from a space with fewer guards, unless a vet permits the exact version.",
  except: [TEMPLATE_REPO],
  async check(files, f) {
    if (f.importPolicies === undefined || !files.paths.includes(BOUNDARIES_CONFIG)) return null;
    if (f.importPolicies === null) return { changes: [], waits: [POLICIES_WAIT] };
    const policy = f.importPolicies.get(`${f.account ?? f.owner}/${f.repo}`.toLowerCase());
    if (policy === undefined) return null;
    if (policy === null) return { changes: [], needs: [`The import policy of this repository has a wrong form in \`${IMPORT_POLICIES_URL}\`. Correct it in canon.`] };
    const config = await files.read(BOUNDARIES_CONFIG);
    if (config === null) return null;
    const next = withSpaces(config);
    if (next === null) return { changes: [], needs: [`The option \`spaces\` of \`boundaries()\` in \`${BOUNDARIES_CONFIG}\` needs a hand: give it the data of \`${SPACES_PATH}\`.`] };
    const old = files.paths.includes(SPACES_PATH) ? await files.read(SPACES_PATH) : null;
    const text = formatJson(old ?? "{\n}\n", { $comment: SPACES_COMMENT, ...policy }, await jsonWidthOf(files, SPACES_PATH));
    const write: Record<string, string> = {};
    const changes: string[] = [];
    if (text !== old) {
      write[SPACES_PATH] = text;
      changes.push(`\`${SPACES_PATH}\` gets the import policy of the space \`${policy.space}\`.`);
    }
    if (next !== config) {
      write[BOUNDARIES_CONFIG] = next;
      changes.push(`\`${BOUNDARIES_CONFIG}\` gives \`${SPACES_PATH}\` to the option \`spaces\` of \`boundaries()\`.`);
    }
    if (changes.length === 0) return null;
    const lockfile = (await files.read("pnpm-lock.yaml")) ?? "";
    const version = lockedBoundaries(lockfile);
    if (version === null || semver.lt(version, SPACES_BOUNDARIES)) {
      return { changes: [], waits: [`The import policy waits for the update of \`${BOUNDARIES}\` to ${SPACES_BOUNDARIES} or later. The lockfile has ${version ?? "no version of it"}.`] };
    }
    const refused = refusedDependencies(policy, await packageNeeds(files), lockfile);
    if (refused.length === 0) return { changes, edit: { write } };
    return { changes, edit: { write }, hold: true, needs: [`The import policy refuses a dependency: ${refused.join(", ")}. Add a vet of the version to canon, or remove the dependency.`] };
  },
};

/** The sync rules, in the sequence of their application. A later rule reads the files after the changes of the earlier rules. */
export const SYNC_RULES: readonly SyncRule[] = [retiredRule, pinsRule, privateNamesSecretRule, setupPnpmRule, releaseScriptsRule, templateCliRule, coverageRule, lockfileCallerRule, callersRule, renovateDayRule, siteConfigRule, summaryJobRule, spacesRule];

/** This function gives the file of a `uses:` value for the job count. The file is a local workflow or a shared workflow of the template. */
function usesReader(files: RepoFiles, f: RunFacts): (uses: string) => Promise<string | null> {
  const shared = new RegExp(`^${escapeRe(f.owner)}/${TEMPLATE_REPO}/(\\.github/workflows/[^@]+)@`, "i");
  return async (uses) => {
    if (uses.startsWith("./")) return files.read(uses.slice(2));
    const m = shared.exec(uses);
    if (m?.[1] && f.readTemplate) return f.readTemplate(m[1]);
    return null;
  };
}

/**
 * This function gives the facts of one repository for `assignDays`, or null when the rule `renovate-day` does not manage it.
 * The weight is the count of the jobs that one pull request starts. The template keeps the day of the preset.
 */
export async function renovateInput(repo: string, files: RepoFiles, f: RunFacts): Promise<DayInput | null> {
  const config = await readRenovate(files);
  if (!config || !usesSharedPreset(config.value, f.owner, TEMPLATE_REPO)) return null;
  const current = configDay(config.value);
  if (current === "own") return null;
  const weight = await pullRequestJobs(files.paths, (p) => files.read(p), usesReader(files, f));
  if (repo === TEMPLATE_REPO) return { repo, weight, current: current ?? PRESET_DAY, fixed: true };
  return { repo, weight, current };
}

/**
 * This function gives the Renovate day of each repository of a run, for `RunFacts.renovateDay`. It reads the files of all
 * repositories, so the assignment sees the load of each day. A repository that is not readable is not in the assignment.
 */
export async function renovateDays(repos: readonly { repo: string; files: RepoFiles | null }[], f: RunFacts): Promise<(repo: string) => RenovateDay | null> {
  const inputs: DayInput[] = [];
  for (const r of repos) {
    if (!r.files) continue;
    const input = await renovateInput(r.repo, r.files, f).catch(() => null);
    if (input) inputs.push(input);
  }
  const days = assignDays(inputs);
  return (repo) => days.get(repo) ?? null;
}

function isWorkflowPath(p: string): boolean {
  return p === ".github" || p === ".github/workflows" || p.startsWith(".github/workflows/");
}

function editPaths(e: SyncEdit | undefined): string[] {
  return [...Object.keys(e?.write ?? {}), ...(e?.remove ?? [])];
}

/** The files of a repository after the changes of the applied rules. */
class Overlay implements RepoFiles {
  readonly writes = new Map<string, string>();
  readonly removes: string[] = [];
  private readonly base: RepoFiles;
  constructor(base: RepoFiles) {
    this.base = base;
  }
  private gone(p: string): boolean {
    return this.removes.some((r) => p === r || p.startsWith(`${r}/`));
  }
  get paths(): string[] {
    return [...new Set([...this.base.paths.filter((p) => !this.gone(p)), ...this.writes.keys()])].sort();
  }
  async read(p: string): Promise<string | null> {
    const w = this.writes.get(p);
    if (w !== undefined) return w;
    return this.gone(p) ? null : this.base.read(p);
  }
  apply(e: SyncEdit): void {
    for (const r of e.remove ?? []) {
      this.removes.push(r);
      for (const k of [...this.writes.keys()]) if (k === r || k.startsWith(`${r}/`)) this.writes.delete(k);
    }
    for (const [k, v] of Object.entries(e.write ?? {})) this.writes.set(k, v);
  }
}

async function evaluate(files: RepoFiles, facts: SyncFacts, rules: readonly SyncRule[], workflows: boolean): Promise<{ overlay: Overlay; install: boolean; outcomes: RuleOutcome[] }> {
  const overlay = new Overlay(files);
  const outcomes: RuleOutcome[] = [];
  let install = false;
  for (const rule of rules) {
    if (rule.except?.includes(facts.repo)) continue;
    const r = await rule.check(overlay, facts);
    if (!r) continue;
    const hasEdit = r.hold !== true && r.changes.length > 0 && editPaths(r.edit).length > 0;
    const waits = [...(r.waits ?? [])];
    const holds = r.hold === true && r.changes.length > 0;
    let state: RuleState = hasEdit ? "applied" : holds ? "held" : "report";
    if (hasEdit && !workflows && editPaths(r.edit).some(isWorkflowPath)) {
      state = "held";
      waits.push(WORKFLOWS_WAIT);
    } else if (hasEdit && r.edit) {
      overlay.apply(r.edit);
      install ||= r.edit.install === true;
    }
    const needs = r.needs ?? [];
    if (state === "report" && needs.length === 0 && waits.length === 0) continue;
    outcomes.push({ rule: rule.id, state, changes: hasEdit || holds ? r.changes : [], needs, waits });
  }
  return { overlay, install, outcomes };
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * This function gives a short fingerprint of the applied changes of a sync. It covers the text of each applied change, the
 * install, the content of each written file and each removed path. So a new content of a written file gives a new
 * fingerprint, also when the change texts stay the same. An example is a fix of the train that writes `renovate.json` in
 * another layout. The train then pushes a new build of the open pull request. Before, the train kept a red build with the
 * old content until the default branch moved.
 */
export function syncFingerprint(outcomes: readonly RuleOutcome[], install: boolean, writes: Readonly<Record<string, string>> = {}, removes: readonly string[] = []): string {
  const keys = outcomes.filter((o) => o.state === "applied").flatMap((o) => o.changes.map((c) => `${o.rule}|${c}`)).sort();
  if (keys.length === 0) return "";
  if (install) keys.push("install");
  const paths = Object.keys(writes).sort();
  for (const p of paths) keys.push(`write|${p}|${sha256(writes[p] ?? "")}`);
  for (const r of [...removes].sort()) keys.push(`remove|${r}`);
  return sha256(keys.join("\n")).slice(0, 12);
}

/**
 * This function applies the sync rules to the files of one repository. When the App cannot change workflow files, a rule
 * that changes them waits. A rule that needs the change of a waiting rule (for example `release-scripts` after `pins`) waits too.
 */
export async function syncRepo(files: RepoFiles, facts: SyncFacts, rules: readonly SyncRule[] = SYNC_RULES, workflows = true): Promise<SyncResult> {
  const real = await evaluate(files, facts, rules, workflows);
  let outcomes = real.outcomes;
  if (!workflows) {
    const full = await evaluate(files, facts, rules, true);
    outcomes = [];
    for (const rule of rules) {
      const a = real.outcomes.find((x) => x.rule === rule.id);
      const b = full.outcomes.find((x) => x.rule === rule.id);
      if (b?.state === "applied" && (!a || a.state === "report")) {
        outcomes.push({ ...b, state: "held", needs: a?.needs ?? b.needs, waits: [...(a?.waits ?? b.waits), WORKFLOWS_WAIT] });
      } else if (a) outcomes.push(a);
      // A problem that shows only after a waiting change is a problem for later too (for example a script that refers to `scripts/release/`).
      else if (b) outcomes.push(b);
    }
  }
  const writes = Object.fromEntries(real.overlay.writes);
  const removes = [...real.overlay.removes];
  return {
    repo: facts.repo,
    outcomes,
    writes,
    removes,
    install: real.install,
    fingerprint: syncFingerprint(outcomes, real.install, writes, removes),
  };
}

/** This function gives the problems of a sync result that a person must correct, and the waits, one line each. */
export function syncNeeds(r: SyncResult): string[] {
  return r.outcomes.flatMap((o) => [...o.needs.map((n) => `${o.rule}: ${n}`), ...o.waits.map((w) => `${o.rule} waits: ${w}`)]);
}

/** This function gives the body of a template sync pull request, without the last lines. `apply` adds the fingerprint and the last lines. */
export function syncBody(r: SyncResult, rules: readonly SyncRule[] = SYNC_RULES): string {
  const why = new Map(rules.map((x) => [x.id, x.why]));
  const lines = ["The release train keeps the files of the template in sync in this repository.", "", "## What changes", ""];
  for (const o of r.outcomes.filter((x) => x.state === "applied")) {
    lines.push(`### \`${o.rule}\``, "", why.get(o.rule) ?? "", "", ...o.changes.map((c) => `- ${c}`), "");
  }
  const waits = r.outcomes.filter((o) => o.waits.length > 0);
  if (waits.length > 0) {
    lines.push("## Changes that wait", "");
    for (const o of waits) {
      const what = o.state === "held" && o.changes.length > 0 ? ` (${o.changes.join(" ")})` : "";
      for (const w of o.waits) lines.push(`- \`${o.rule}\`: ${w}${what}`);
    }
    lines.push("");
  }
  const needs = r.outcomes.filter((o) => o.needs.length > 0);
  lines.push("## Needs a hand", "");
  if (needs.length === 0) lines.push("None.");
  else for (const o of needs) for (const n of o.needs) lines.push(`- \`${o.rule}\`: ${n}`);
  return lines.join("\n");
}

/** This function gives the commit message of a template sync. */
export function syncCommitMessage(r: SyncResult): string {
  const lines = r.outcomes.filter((o) => o.state === "applied").flatMap((o) => o.changes.map((c) => `- ${o.rule}: ${c.replaceAll("`", "")}`));
  return [SYNC_TITLE, "", ...lines].join("\n");
}

/** This function reads the files of a repository on its default branch from the GitHub API. It gives null for an empty repository. */
export async function apiFiles(gh: GitHub, owner: string, repo: string): Promise<RepoFiles | null> {
  const tree = await gh.request<{ tree: { path: string; type: string }[] }>("GET", `/repos/${owner}/${repo}/git/trees/HEAD?recursive=1`);
  if (!tree.data) return null;
  const paths = tree.data.tree.filter((t) => t.type === "blob").map((t) => t.path);
  const known = new Set(paths);
  const cache = new Map<string, Promise<string | null>>();
  return {
    paths,
    read(path) {
      if (!known.has(path)) return Promise.resolve(null);
      let p = cache.get(path);
      if (!p) {
        p = gh
          .request<{ content?: string }>("GET", `/repos/${owner}/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`)
          .then((res) => (res.data?.content !== undefined ? Buffer.from(res.data.content, "base64").toString("utf8") : null));
        cache.set(path, p);
      }
      return p;
    },
  };
}

/** The most first-parent steps back from the head of `main` that `syncFacts` examines for the commit of the pins. */
export const SURFACE_WALK = 30;

/**
 * This function reads the facts of a run: the template commit of the pins, its files and the npm version of the template
 * CLI. It gives null when the template is not readable.
 *
 * The commit of the pins is the oldest first-parent commit of `main` with the surface of the head. The surface is the
 * shared workflows (`.github/workflows/reusable-*.yml`), their `sparse-checkout` paths and `.github/actions`. Thus a
 * change of the docs of the template moves no target. An open sync pull request then gets no new push and no new CI.
 * When the surface is not known, the commit of the pins is the head.
 *
 * It also reads the import policies of the spaces from the site of canon. When the site does not answer, the rule `spaces`
 * changes nothing in this run.
 */
export async function syncFacts(o: { gh: GitHub; owner: string; fetch?: FetchFn; registry?: string }): Promise<RunFacts | null> {
  const f: FetchFn = o.fetch ?? ((u, i) => fetch(u, i));
  const base = `/repos/${o.owner}/${TEMPLATE_REPO}`;
  const head = await o.gh.request<{ sha: string }>("GET", `${base}/commits/main`);
  const headSha = head.data?.sha;
  if (!headSha || !/^[0-9a-f]{40}$/.test(headSha)) return null;

  const compares = new Map<string, Promise<string[] | null>>();
  const changed = (from: string, to: string): Promise<string[] | null> => {
    const key = `${from}...${to}`;
    let p = compares.get(key);
    if (!p) {
      // GitHub gives at most 300 files in a compare. A longer list may be cut, so it is not known.
      p = o.gh
        .request<{ status: string; files?: { filename: string; previous_filename?: string }[] }>("GET", `${base}/compare/${key}`)
        .then((res) => {
          const d = res.data;
          if (!d || (d.status !== "ahead" && d.status !== "identical") || !d.files || d.files.length >= 300) return null;
          return d.files.flatMap((x) => (x.previous_filename ? [x.filename, x.previous_filename] : [x.filename]));
        })
        .catch(() => null);
      compares.set(key, p);
    }
    return p;
  };
  const texts = new Map<string, Promise<string | null>>();
  const readAt = (path: string, ref: string): Promise<string | null> => {
    const key = `${ref}:${path}`;
    let p = texts.get(key);
    if (!p) {
      p = o.gh
        .request<{ content?: string }>("GET", `${base}/contents/${path}?ref=${ref}`)
        .then((res) => (res.data?.content !== undefined ? Buffer.from(res.data.content, "base64").toString("utf8") : null))
        .catch(() => null);
      texts.set(key, p);
    }
    return p;
  };
  const treeOf = async (sha: string): Promise<string[] | null> => {
    const tree = await o.gh.request<{ tree: { path: string }[]; truncated?: boolean }>("GET", `${base}/git/trees/${sha}?recursive=1`);
    return tree.data && !tree.data.truncated ? tree.data.tree.map((x) => x.path) : null;
  };

  const headPaths = await treeOf(headSha);
  let surface: string[] | null = null;
  if (headPaths) {
    surface = [".github/actions"];
    for (const w of headPaths.filter((x) => /^\.github\/workflows\/reusable-[^/]+\.ya?ml$/.test(x))) {
      const s = pinSurface(w, await readAt(w, headSha));
      if (s === null) {
        surface = null;
        break;
      }
      surface.push(...s);
    }
  }
  let templateSha = headSha;
  if (surface) {
    const s = surface;
    for (let i = 0; i < SURFACE_WALK; i++) {
      const c = await o.gh.request<{ parents?: { sha: string }[] }>("GET", `${base}/commits/${templateSha}`).catch(() => null);
      const parent = c?.data?.parents?.[0]?.sha;
      if (!parent) break;
      const diff = await changed(parent, headSha);
      if (diff === null || diff.some((x) => inSurface(x, s))) break;
      templateSha = parent;
    }
  }
  const paths = templateSha === headSha ? headPaths : await treeOf(templateSha);
  const templatePaths = paths ? new Set(paths) : null;
  let cliVersion: string | null = null;
  try {
    const name = `@${o.owner}/template-cli`;
    const res = await f(`${o.registry ?? "https://registry.npmjs.org"}/${name.replaceAll("/", "%2f")}`, { headers: { accept: "application/vnd.npm.install-v1+json" } });
    if (res.ok) cliVersion = ((await res.json()) as { "dist-tags"?: Record<string, string> })["dist-tags"]?.["latest"] ?? null;
  } catch {
    cliVersion = null;
  }
  let importPolicies: ImportPolicies | null = null;
  try {
    const res = await f(IMPORT_POLICIES_URL, { headers: { accept: "application/json" } });
    if (res.ok) importPolicies = importPoliciesFrom(await res.json());
  } catch {
    importPolicies = null;
  }
  const known = new Map<string, Promise<boolean>>();
  const contains = (sha: string): Promise<boolean> => {
    let p = known.get(sha);
    if (!p) {
      p = o.gh
        .request<{ status: string }>("GET", `${base}/compare/${RELEASE_SCRIPTS_COMMIT}...${sha}`)
        .then((res) => res.data?.status === "ahead" || res.data?.status === "identical");
      known.set(sha, p);
    }
    return p;
  };
  const changedSince = (sha: string): Promise<string[] | null> => changed(sha, templateSha);
  const readTemplate = (path: string): Promise<string | null> => readAt(path, templateSha);
  const readTemplateAt = (path: string, sha: string): Promise<string | null> => readAt(path, sha);
  return { owner: o.owner, templateSha, templatePaths, cliVersion, contains, changedSince, readTemplate, readTemplateAt, importPolicies };
}

/** The work of one template sync in a clone of a repository. */
export interface SyncJob {
  repo: string;
  facts: SyncFacts;
  /** This value is false when the App cannot change workflow files. */
  workflows: boolean;
  rules?: readonly SyncRule[];
}

/**
 * The result of a template sync in a clone. `pushed`: the branch has a new commit. `same`: the branch already has these
 * changes. `no-change`: no file changes. `workflows-denied`: GitHub refused the push because the App cannot change workflow files.
 */
export interface SyncPush {
  status: "pushed" | "same" | "no-change" | "workflows-denied" | "failed";
  sha: string | null;
  /** The result of the rules on the files of the clone. */
  result: SyncResult | null;
  tool: string | null;
  error: string | null;
}

/** The part of the train that changes the files of a template sync: a clone, the rules, the lockfile update and the push. */
export interface SyncUpdater {
  sync(job: SyncJob, ctx: { defaultBranch: string; rebuild: boolean }): Promise<SyncPush>;
}

/** This function tells if the error of a push is the refusal of a workflow change for a GitHub App without the Workflows permission. */
export function workflowsRefused(error: string | null | undefined): boolean {
  return /without `?workflows`? permission/i.test(error ?? "");
}

/** The sync result of one repository in the dry run of `plan`. */
export interface SyncPlanItem {
  repo: string;
  private: boolean;
  result: SyncResult;
}

/** This function gives a text summary of the sync results: the count of repositories of each rule and state, then each repository. */
export function syncSummary(items: readonly SyncPlanItem[], rules: readonly SyncRule[] = SYNC_RULES): string {
  const lines = ["", "Template sync:"];
  for (const rule of rules) {
    const of = (s: RuleState): number => items.filter((i) => i.result.outcomes.some((o) => o.rule === rule.id && o.state === s)).length;
    const needs = items.filter((i) => i.result.outcomes.some((o) => o.rule === rule.id && o.needs.length > 0)).length;
    lines.push(`  ${rule.id.padEnd(16)} ${of("applied")} change, ${of("held")} wait, ${needs} need a hand`);
  }
  for (const i of items) {
    if (i.result.outcomes.length === 0) continue;
    const parts = i.result.outcomes.map((o) => `${o.rule}=${o.state}`);
    lines.push(`  - ${i.repo}: ${parts.join(", ")}`);
    for (const c of i.result.outcomes.flatMap((o) => (o.state === "report" ? [] : o.changes.map((x) => `${o.rule}: ${x}`)))) lines.push(`      ${c.replaceAll("`", "")}`);
    for (const n of syncNeeds(i.result)) lines.push(`      needs a hand or waits: ${n.replaceAll("`", "")}`);
  }
  return lines.join("\n");
}
