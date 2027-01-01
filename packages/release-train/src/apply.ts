import { createHash, createHmac } from "node:crypto";
import semver from "semver";
import { accountFn, accountOfRepos, type AccountOf } from "./accounts.ts";
import { candidateReader, stuckCi } from "./candidate-facts.ts";
import type { CandidateTarget } from "./candidate-facts.ts";
import { CANDIDATE_POLICY, bodyAttempt, bodyFiles, bodyItems, candidateItems, decide, decideWith, markLines, modeFor, nextAttempt, syncItems } from "./candidate-policy.ts";
import type { CandidateCode, CandidateDecision, CandidateFacts, CandidateItem, CandidateKind, CandidateMode, CandidatePolicy, CandidateRule, DecideResult } from "./candidate-policy.ts";
import { guardLine } from "./budget.ts";
import { BACKSTOP_KIND, BEHIND_LABEL, BEHIND_MERGE_POLICY, REVERTED_LABEL, backstopAction, baseAgeHours, behindMergeNoRead, readBehindMerge } from "./behind-merge.ts";
import type { BehindMergePolicy, BehindMergeVerdict, CommitCi } from "./behind-merge.ts";
import { gateReasons, gatesFor, readMergeGates } from "./merge-gates.ts";
import type { CommitStatus, GateReading } from "./merge-gates.ts";
import { pool } from "./collect.ts";
import { rateLimitLine } from "./github.ts";
import type { GitHub, RateLimitReport } from "./github.ts";
import { holdsUpdate } from "./holds.ts";
import { outsideLine, RateStop, readsOutside, refusalLine, routeLines } from "./meter.ts";
import type { LagHold } from "./holds.ts";
import { adoptWhy, moveSets } from "./plan.ts";
import type { Action, ActionItem, Plan } from "./plan.ts";
import { UPDATE_SCRIPT, hasCiWorkflow, manifestKey, type DepType, type LockKind, type RepoHooks } from "./types.ts";
import { securityChanges, securityText } from "./security.ts";
import type { AdvisoryReading, AdvisoryTarget, SecurityFix } from "./security.ts";
import { ownScopes } from "./settings.ts";
import type { FixDone } from "./version-fix.ts";
import { APART_MARK, BREAK_BRANCH, breakText, goesApart, isUpdateBranch, splitBreaking, type BreakPart } from "./break-apart.ts";
import { POLICIES_WAIT } from "./spaces.ts";
import { PERMISSIONS_WAIT, SYNC_BRANCH, SYNC_KIND, SYNC_RULES, SYNC_TITLE, TEMPLATE_REPO, apiFiles, releaseInFlight, renovateDays, syncBody, syncNeeds, syncRepo } from "./sync.ts";
import type { RepoFiles, RunFacts, SyncFacts, SyncPush, SyncResult, SyncRule, SyncUpdater, WorkflowsMode } from "./sync.ts";
import type { SyncStarts } from "./state.ts";

/** The branch of each pull request of the release train. */
export const TRAIN_BRANCH = "release-train/update";
/** The most pages of open pull requests that one run reads from a repository. */
const OPEN_PAGES_MAX = 5;
/** The label of each pull request of the release train. */
export const TRAIN_LABEL = "release-train";
/** The label of a pull request of the release train with a failed CI. */
export const BLOCKED_LABEL = "release-train:blocked";
/**
 * The label of a pull request of another author that only the train merges, for example a Renovate pin of a workflow action.
 * The train merges it on green CI with the holds of its own pull requests. A branch that is behind the default branch
 * waits for a rebase. A change of a workflow file waits while a release run of the default branch is not done.
 */
export const MERGE_LABEL = "train-merge";
/** The kind of the result of a pull request with the label `MERGE_LABEL`. */
export const MERGE_KIND = "train-merge";
/** The unchecked rebase box of a Renovate pull request body. A tick asks Renovate to rebase the branch. */
export const RENOVATE_REBASE_BOX = "- [ ] <!-- rebase-check -->";
/** The last line of each pull request body of the release train. */
export const CLAUDE_LINE = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";

const MARK = "<!-- release-train:fingerprint=";
/** The train adds this mark to the body of a pull request that it closes itself, so a closed train pull request is not "declined". */
const CLOSED_MARK = "<!-- release-train:closed-by-train -->";

/**
 * The longest time that a green pull request of the train waits for the workflow runs of other branches, in hours.
 * After it, the train merges, so a repository whose CI is always busy still gets its updates.
 */
export const YIELD_MAX_HOURS = 24;

/** The folder of the workflow files. A merge that changes a file in it waits while a release run of the repository is not done. */
export const WORKFLOWS_DIR = ".github/workflows/";

/** The most files that the compare API of GitHub lists. A list of this length can leave out files. */
export const COMPARE_FILES_MAX = 300;

/** One dependency change of an update. */
export interface UpdateItem {
  path: string;
  dependent: string | null;
  dep: string;
  /** The key of the dependency in the manifest. Not set: it is `dep`. It is set for an npm alias, where it is the alias. */
  key?: string;
  type: DepType;
  range: string;
  /** The new range of a breaking adoption. It is null for a lockfile update. */
  newRange: string | null;
  /** The version in the lockfile before the update. */
  from: string | null;
  to: string;
  why: string;
}

/** The items of an adoption that stay for a later run. The names are only in the pull request of the repository. */
export interface HeldItems {
  /** The count of the items. */
  items: number;
  /** The packages of the items. */
  deps: string[];
}

/** The combined update of one repository: one branch and one pull request. */
export interface RepoUpdate {
  repo: string;
  private: boolean;
  actionId: string;
  /** "settings" is an update of the pnpm settings only, with no items. */
  kind: "adopt-in-range" | "adopt-breaking" | "settings";
  wave: number;
  why: string;
  lockKind: LockKind;
  /** The git submodules in the folders of the workspace. The train cannot install such a workspace from its clone. */
  submodules?: string[];
  items: UpdateItem[];
  /** The items of the action that stay for a later run. Not set: the update has all items of the action. */
  held?: HeldItems;
  /** The published packages of the repository that release with this update: the train adds their version bump. */
  releases?: ReleaseItem[];
  /** The scopes that the update puts into `minimumReleaseAgeExclude` of pnpm, or null when the settings need no change. */
  ageScopes?: string[] | null;
  /** The packages of the update that a person named as urgent. A young version of such a package does not wait. */
  urgentDeps?: string[];
  /** The breaking step of this update, when the breaking steps of the repository go apart (break-apart.ts). Not set: the update branch. */
  breaking?: BreakPart;
  /** The breaking steps that have their own pull requests. Only the update branch of a repository with a split has them. */
  apart?: string[];
  /** The security fixes that the train found in the items (security.ts). The pull request tells them. */
  security?: SecurityFix[];
  fingerprint: string;
}

/** A published package that must release because a dependency range changes in a breaking way. */
export interface ReleaseItem {
  name: string;
  path: string;
  /** The version on npm. */
  from: string;
  /** The changed dependencies of the package and the section of each range. */
  changes: { dep: string; type: string }[];
}

/** A version bump that the updater added: a changeset, or a new version in `package.json`. */
export interface ReleaseDone {
  name: string;
  from: string;
  to: string;
  type: "patch" | "minor" | "major";
  why: string;
  via: "changeset" | "version";
}

/** An adoption with no item that can go. */
export interface WaitingUpdate {
  repo: string;
  private: boolean;
  actionId: string;
  wave: number;
  dependsOn: string[];
  /** When true, an open pull request of the train in this repository does not merge. A release in flight holds its ranges, or a hold names this repository. */
  holdsOpen?: boolean;
}

/** The adoptions of a plan: an adoption with an item that can go is ready, each other adoption waits. */
export interface Selection {
  ready: RepoUpdate[];
  waiting: WaitingUpdate[];
  /** The repositories that have an adoption in the plan. */
  needed: Set<string>;
}

/** The sections of the dependencies that the users of a published package install. */
const RUNTIME = new Set(["dependencies", "peerDependencies", "optionalDependencies"]);

/** This function gives a short fingerprint of the changes of an update. */
export function fingerprint(items: readonly UpdateItem[], ageScopes: readonly string[] | null = null, releases: readonly ReleaseItem[] = []): string {
  const keys = items.map((i) => [i.path, i.type, i.dep, ...(i.key !== undefined ? [i.key] : []), i.newRange ?? "", i.to].join("|")).sort();
  for (const r of releases) keys.push(`release|${r.name}|${r.from}`);
  if (ageScopes && ageScopes.length > 0) keys.push(`settings|minimumReleaseAgeExclude|${ageScopes.join(",")}`);
  return createHash("sha256").update(keys.join("\n")).digest("hex").slice(0, 12);
}

function isAdopt(a: Action): a is Action & { kind: "adopt-in-range" | "adopt-breaking" } {
  return a.kind === "adopt-in-range" || a.kind === "adopt-breaking";
}

/**
 * This function gives the packages of an adoption that stay for a later run. These are the packages in `late`, and each
 * package that must move with one of them. `carried` holds the packages that change a published range. They move together.
 */
function heldDeps(items: readonly ActionItem[], late: readonly string[], carried: readonly string[], sets: ReadonlyMap<string, number>): Set<string> {
  const held = new Set(late);
  for (let size = -1; size !== held.size; ) {
    size = held.size;
    const setsOfHeld = new Set([...held].map((d) => sets.get(d)));
    for (const i of items) if (setsOfHeld.has(sets.get(i.dep))) held.add(i.dep);
    if (carried.some((d) => held.has(d))) for (const d of carried) held.add(d);
  }
  return held;
}

/**
 * This function selects the items that the train applies in this run. An item is ready when npm has its target version and
 * nothing holds it (`heldDeps`). The ready items of a repository go, and a later run sends the other items.
 * The plan does not change: its action stays one action with all its items, so the wave order of its waits stays.
 *
 * The set `flying` names the repositories with a release in flight. Main has a new version, and npm does not have it yet.
 * A run publishes the commit that it started on, so a range that changes at this time does not go into that version.
 * The next run of the plan then sees no need for a release. So the item waits, and after the release the cascade raises the version.
 *
 * The list `holds` can name a package and a dependent repository. That package does not go to that repository, and each
 * package that must move with it stays too. The same package goes to each other repository.
 */
export function selectUpdates(p: Plan, only: readonly string[] | null = null, cascade: readonly string[] | "all" = "all", flying: ReadonlySet<string> = new Set(), holds: readonly LagHold[] = []): Selection {
  const latest = new Map(p.nodes.filter((n) => n.kind === "package").map((n) => [n.name, n.npmLatest]));
  const lock = new Map(p.repos.map((r) => [r.name, r.lockKind]));
  const links = new Map(p.repos.filter((r) => r.submodules?.length).map((r) => [r.name, r.submodules ?? []]));
  const scopes = ownScopes(p.owner);
  const ageRule = new Set(p.repos.filter((r) => r.needsAgeRule).map((r) => r.name));
  const ageScopes = (repo: string): string[] | null => (ageRule.has(repo) ? scopes : null);
  const sets = moveSets([...latest.keys()], p.edges);
  // A breaking adoption of a public repository with a cascade release carries the version bump in the same pull request:
  // after the merge, the plan no longer sees the need for the release. A release that waits for something else holds the
  // items that change a published range. A release is one action of a repository, and a repository can fix the versions of
  // its packages together, so these items of all its packages go together or wait together.
  const releaseOf = new Map(p.actions.filter((a) => a.kind === "release" && !a.repoPrivate).map((a) => [a.repo, a]));
  const pick = (repo: string): boolean => !only || only.includes(repo);
  const ready: RepoUpdate[] = [];
  const waiting: WaitingUpdate[] = [];
  const needed = new Set<string>();
  for (const a of p.actions) {
    if (!isAdopt(a)) continue;
    needed.add(a.repo);
    if (!pick(a.repo)) continue;
    const onNpm = (i: ActionItem): boolean => {
      const l = latest.get(i.dep);
      return Boolean(l && semver.valid(l) && semver.valid(i.to) && semver.gte(l, i.to));
    };
    const rel = a.kind === "adopt-breaking" ? releaseOf.get(a.repo) : undefined;
    const cascades = rel?.packages.some((x) => x.bump !== null) ? rel : undefined;
    // A cascade that is not on for the repository (option --cascade) holds the published ranges too.
    const off = cascades && cascade !== "all" && !cascade.includes(a.repo);
    const inFlight = new Set(flying.has(a.repo) ? rel?.packages.filter((x) => x.bump === null).map((x) => x.name) : []);
    const holdsOpen = rel !== undefined && a.items.some((i) => i.dependent !== null && inFlight.has(i.dependent) && i.newRange !== null && RUNTIME.has(i.type));
    const relWaits = [
      ...(cascades ? (off ? [`cascade-off:${cascades.id}`] : cascades.blocked ? [`blocked:${cascades.id}`] : cascades.dependsOn.filter((d) => d !== a.id)) : []),
      ...(holdsOpen ? [`release-in-flight:${rel.id}`] : []),
    ];
    const releasing = new Set(rel?.packages.map((x) => x.name));
    const carried = a.items.filter((i) => i.dependent !== null && releasing.has(i.dependent) && i.newRange && RUNTIME.has(i.type)).map((i) => i.dep);
    const late = a.items.filter((i) => !onNpm(i)).map((i) => i.dep);
    const ruled = [...new Set(a.items.map((i) => i.dep).filter((dep) => holdsUpdate(holds, a.repo, dep)))];
    const held = heldDeps(a.items, [...(relWaits.length > 0 ? [...late, ...carried] : late), ...ruled], carried, sets);
    const going = a.items.filter((i) => !held.has(i.dep));
    if (going.length === 0) {
      waiting.push({ repo: a.repo, private: a.repoPrivate, actionId: a.id, wave: a.wave, dependsOn: [...a.dependsOn, ...relWaits, ...ruled.map((dep) => `hold:${dep}`)], ...(holdsOpen || ruled.length > 0 ? { holdsOpen: true } : {}) });
      continue;
    }
    const carries = relWaits.length === 0 && !carried.some((d) => held.has(d));
    const releases: ReleaseItem[] = (carries ? (cascades?.packages ?? []) : [])
      .filter((x) => x.bump !== null && x.from !== null)
      .map((x) => ({
        name: x.name,
        path: x.path,
        from: x.from as string,
        changes: a.items.filter((i) => i.dependent === x.name && i.newRange && RUNTIME.has(i.type)).map((i) => ({ dep: i.dep, type: i.type })),
      }));
    const items: UpdateItem[] = going.map((i) => ({
      path: i.path,
      dependent: i.dependent,
      dep: i.dep,
      ...(i.key !== undefined ? { key: i.key } : {}),
      type: i.type,
      range: i.range,
      newRange: i.newRange,
      from: i.resolved,
      to: i.to,
      why: i.why,
    }));
    ready.push({
      repo: a.repo,
      private: a.repoPrivate,
      actionId: a.id,
      kind: items.some((i) => i.newRange) ? "adopt-breaking" : "adopt-in-range",
      // Each item that goes waits for no action, so the update is in wave 0, also when the action is in a later wave.
      wave: 0,
      why: adoptWhy(a.repo, items),
      lockKind: lock.get(a.repo) ?? "none",
      ...(links.has(a.repo) ? { submodules: links.get(a.repo) ?? [] } : {}),
      items,
      ...(held.size > 0 ? { held: { items: a.items.length - items.length, deps: [...held].sort() } } : {}),
      ageScopes: ageScopes(a.repo),
      ...(releases.length > 0 ? { releases } : {}),
      fingerprint: fingerprint(items, ageScopes(a.repo), releases),
    });
  }
  // A repository whose pnpm settings need the scopes of the owner gets them in its pull request. When it has no ready adoption,
  // the train sends the settings alone. Its waiting adoption comes in a later run, with no wait for the release age of pnpm.
  for (const r of p.repos) {
    if (!r.needsAgeRule || !pick(r.name) || ready.some((u) => u.repo === r.name)) continue;
    needed.add(r.name);
    for (let i = waiting.length - 1; i >= 0; i--) if (waiting[i]?.repo === r.name) waiting.splice(i, 1);
    ready.push({
      repo: r.name,
      private: r.private,
      actionId: `settings:${r.name}`,
      kind: "settings",
      wave: 0,
      why: "The release train updates the packages of the owner, so the release age check of pnpm must not make them wait",
      lockKind: r.lockKind,
      ...(r.submodules?.length ? { submodules: r.submodules } : {}),
      items: [],
      ageScopes: scopes,
      fingerprint: fingerprint([], scopes),
    });
  }
  return { ready, waiting, needed };
}

/** One change of a resolved version in the lockfile. */
export interface LockChange {
  path: string;
  dep: string;
  from: string | null;
  to: string | null;
  /** This value is true when an item of the update asks for this change. */
  intended: boolean;
}

/** A target version that is younger than the minimumReleaseAge of pnpm in the repository. CI refuses it until readyAt. */
export interface YoungItem {
  dep: string;
  version: string;
  readyAt: string;
}

/** The result of the work in a clone of the repository. */
export interface UpdateResult {
  /**
   * `pushed`: the branch has a new commit. `same`: the branch already has these changes.
   * `no-change`: the update changes no file. `unresolved`: the lockfile holds no target version.
   * `young`: each target version is younger than the minimumReleaseAge of pnpm. `failed`: an error.
   * `tarball`: the registry does not give the tarball of a target version yet, so the update changed nothing.
   */
  status: "pushed" | "same" | "no-change" | "unresolved" | "young" | "tarball" | "failed";
  sha: string | null;
  changes: LockChange[];
  /** The packages that do not have their target version in the lockfile after the update. */
  unresolved: string[];
  /** The packages that wait for the minimumReleaseAge of pnpm. The update leaves them out. */
  young: YoungItem[];
  /** The versions with no tarball on the registry yet, as `name@version`. Only the status `tarball` has them. */
  tarballs?: string[];
  /** The exact versions that the update puts into `minimumReleaseAgeExclude`, because a person named them as urgent. */
  urgentAge?: string[];
  tool: string | null;
  error: string | null;
  /** The version bumps of the cascade that the update added. */
  releases?: ReleaseDone[];
  /** The files that `conventions fix` of the new version of conventions changed in the same commit. */
  fixed?: string[];
  /** The files of a fix that the train removed, because the typecheck failed with it and passed without it. */
  reverted?: string[];
  /** The first error lines of the typecheck with the removed fix. */
  fixError?: string | null;
  /** The step that failed with the fix, when it is not `typecheck`. */
  fixStep?: string;
  /** The reports that `api-report update` changed, when the update moved that tool. */
  apiReports?: string[];
  /** The first error lines, when a step of that update failed. */
  apiReportError?: string;
  /** The version fixes of the branch that the update keeps (version-fix.ts). */
  versionFixes?: FixDone[];
  /** The step that failed. */
  apiReportStep?: string;
  /** The new files that the root script `release-train:update` wrote. The train stages each one by name. */
  updateFiles?: string[];
}

/** The part of the train that changes the files: a clone, the range changes, the lockfile update and the push. */
export interface Updater {
  update(u: RepoUpdate, ctx: { defaultBranch: string; rebuild: boolean }): Promise<UpdateResult>;
}

/** The state of one repository after a run. */
export type RepoState =
  | "planned"
  | "opened"
  | "updated"
  | "unchanged"
  | "merged"
  | "blocked"
  | "closed"
  | "declined"
  | "waiting"
  | "skipped"
  | "error";

/**
 * The CI state of a pull request. `unread`: a read of the check runs or of the commit status failed, and the reads that
 * worked show no failure. The train cannot decide, so it waits: a check that cannot read gives no pass.
 */
export type CiState = "none" | "running" | "failed" | "green" | "unread";

/** The result of one repository. */
export interface RepoResult {
  repo: string;
  private: boolean;
  actionId: string | null;
  kind: string | null;
  wave: number | null;
  state: RepoState;
  items: number;
  pr: { number: number; url: string } | null;
  /** `train`: only the train merges, on green and on the current default branch. The native auto-merge of GitHub stays off. */
  autoMerge: "train" | null;
  ci: CiState | null;
  detail: string;
  /** The problems that a person must correct, and the changes that wait. Only the template sync gives them. */
  needs?: string[];
  /** This value is true when a push waits for a later run: for the limit of pushes, or a sync push for the busy runners. */
  paced?: boolean;
  /** This value is true when the update changes a package of `urgent`, or when the train found a security fix in it. */
  urgent?: boolean;
  /** The count of the items of the repository that stay for a later run. A private repository gives only this count. */
  held?: number;
  /**
   * A merge: the count of the commits of the default branch that were not in the branch at the merge. Null when the train
   * has no read. A count has no name, so the report keeps it also for a private repository.
   */
  mergedBehind?: number | null;
}

/** This function gives the line of the accounts with no read. A run with no token for an account does not pass for it. */
export function noReadLine(accounts: readonly string[]): string {
  return `No read: the run has no token for the accounts ${accounts.join(", ")}, so it did not read or change their repositories.`;
}

/**
 * This function gives the summary line of the repositories that the collector skipped after a failed read. It has only the
 * count, so it stays public. The log of the run names each one.
 */
export function skippedLine(count: number): string {
  return `No read: the reads of ${count} ${count === 1 ? "repository" : "repositories"} failed, so the run did not read or change ${count === 1 ? "it" : "them"}. The log names each one.`;
}

/** The security updates of a run. It names no repository, so the report stays public. */
export interface SecurityReport {
  /** The count of the public packages whose advisories the run asked for. */
  packages: number;
  /** The count of the ready updates with a security fix. */
  updates: number;
  /**
   * The ids of the published advisories that the updates of public repositories correct. The list has no advisory that
   * only a private repository is open to, because the report is public.
   */
  advisories: string[];
  /** The changes of public repositories that correct these advisories, each one time. They are the reason of the first place. */
  reasons: SecurityFix[];
  /** The count of the ready updates with a new version that an advisory of the old version still covers. */
  coveredUpdates: number;
  /** These changes of public repositories, each one time. Such a change does not make its update urgent. */
  covered: SecurityFix[];
  /** The count of the lists of advisories that the run did not read to the end. The database of OSV is one list. */
  failed: number;
  /** The count of the ranges with a form that the train cannot read. */
  unreadable: number;
}

/** The result of one run of the train. */
export interface ApplyReport {
  owner: string;
  at: string;
  dryRun: boolean;
  results: RepoResult[];
  /**
   * The accounts that the run did not read, because they have no token. Their repositories are not in the results. The
   * names are of accounts, not of repositories, so the report stays public. The command `apply` adds them.
   */
  noRead?: string[];
  /** The count of the repositories that the collector skipped after a failed read. The report has only the count, so it stays public. */
  skipped?: number;
  /** The public packages whose version on main is not on npm yet. The release workflow of each repository publishes them. */
  inFlight?: { name: string; version: string }[];
  /** The security updates that the train found by itself. Absent: the run read no advisories. */
  security?: SecurityReport;
  /** The count of the names of `urgent` that change no ready update. The report has only the count, so it stays public. */
  urgentUnused?: number;
  /** The count of the updates whose need had no known start, so their wait started at the start of the run. */
  startFallbacks?: number;
  /** The decisions of the candidate rules, as counts. Absent in the mode `strict`. The report has no names, so it stays public. */
  candidates?: CandidateReport;
  /** The reads of the rate limit of the token at the start and at the end of the run. The command `apply` adds them. */
  rateLimit?: RateLimitReport;
}

/** An action of a train branch: a push, a merge or a wait. */
export type CandidateAction = CandidateDecision["action"];

/** One pair of the mode `shadow`: the action of the strict rule, the action of the candidate rules, their rule, code and count. */
export interface CandidatePair {
  today: CandidateAction;
  next: CandidateAction;
  rule: CandidateRule;
  code: CandidateCode;
  count: number;
}

/**
 * A cause outside the candidate rules that stops a push or a merge. In the mode `shadow`, it stops the action of the strict
 * rule. The mode `one-candidate` has the same causes, so a decision that such a cause holds is not a difference between the rules.
 * In the mode `one-candidate`, it stops the applied decision of the rules.
 * `limit`: the limit of pushes of the run. `busy`: the busy runners stop a sync push. `young`: the target versions are
 * younger than the minimumReleaseAge of pnpm. `tarball`: the registry does not give the tarball of a target version yet. `release-run`: a merge that changes workflow files waits for the release
 * runs. `skip`: the update or the sync changes no file. `error`: the work in the clone failed.
 * `release-check`: the repository publishes, and no release check passed on the head commit (see `releaseCheckLets`).
 * `merge-failed`: GitHub refused the merge of a candidate, and no push follows. Only the mode `one-candidate` gives it.
 * `other-commits`: the branch of the open pull request has a commit that the train did not write, or GitHub did not list its commits. Refer to `otherCommits`.
 * `merge-gate`: the change covers a merge gate of the repository, and its commit status is missing, not `success` or old (see `merge-gates.ts`).
 * `permissions`: the permission gate holds the pins of the template sync. A called workflow at the new commit asks for more permissions than its caller job grants (see the entry /permissions of @mark1russell7/conventions).
 */
export type HeldCause = "limit" | "busy" | "young" | "tarball" | "release-run" | "release-check" | "skip" | "error" | "merge-failed" | "other-commits" | "merge-gate" | "permissions";

/**
 * A decision of the candidate rules in a count. `not read`: the run read no fact for the branch. In a held pair, the branch
 * had no candidate. In an applied decision, the read of the facts failed.
 */
export type HeldNext = CandidateAction | "not read";

/** One count of the decisions that a cause outside the candidate rules held, in the mode `shadow`. */
export interface CandidateHeld {
  cause: HeldCause;
  next: HeldNext;
  count: number;
}

/**
 * One count of the decisions that the train applied in the mode `one-candidate`. The key of a count is the five values
 * before `count`.
 */
export interface CandidateActed {
  /** The decision that the run applied. `not read`: the run did not read the facts, so no decision exists. */
  action: HeldNext;
  /** The rule of the decision. Null for `not read`. */
  rule: CandidateRule | null;
  /** The code of the decision. Null for `not read`. */
  code: CandidateCode | null;
  /** The cause outside the candidate rules that stopped the applied decision, or null. */
  held: HeldCause | null;
  /** The state of the result of the repository for the branch in this run. */
  state: RepoState;
  count: number;
}

/**
 * The candidate rules in one run: the mode and the share of the policy, and the GitHub requests of their reads. The report
 * also has the pairs of the mode `shadow` and the applied decisions of the mode `one-candidate`.
 */
export interface CandidateReport {
  mode: CandidateMode;
  /** The share of the policy: the part of the repositories that gets the mode `one-candidate`. */
  share: number;
  /** The pairs where the candidate rules can decide differently from the strict rule. Only the mode `shadow` gives them. */
  pairs: CandidatePair[];
  /** The decisions that a cause outside the candidate rules held in the mode `shadow`. They are not in `pairs`. */
  held: CandidateHeld[];
  /** The decisions that the train applied in the mode `one-candidate`, from the largest count. The list can be empty. */
  acted: CandidateActed[];
  /** The count of the GitHub requests that the readers of the candidate facts made. */
  requests: number;
}

/** The record of one decision of a train branch, in the mode `shadow` or `one-candidate`. */
interface DecisionRecord {
  /** The mode of the candidate rules for the branch. Null until the run reads the decision. */
  mode: CandidateMode | null;
  /**
   * The decision of the candidate rules. In the mode `one-candidate`, it is the last decision that the run applied.
   * `not read`: the run read no fact. In the mode `shadow`, an outside cause held a branch with no candidate. In the mode
   * `one-candidate`, the read of the facts failed.
   */
  d: CandidateDecision | "not read" | null;
  /** The facts of the decision. Null when the run read no fact. */
  facts: CandidateFacts | null;
  /**
   * The cause outside the candidate rules that stopped a push or a merge, or null. In the mode `shadow`, it stopped the
   * action of the strict rule. In the mode `one-candidate`, it stopped the applied decision.
   */
  cause: HeldCause | null;
  /** True when settle merged the default branch into the branch. This is a push of the strict rule. */
  caughtUp: boolean;
}

/**
 * This function tells if a sync branch keeps its build when the plan of the template changed (RT32). Three branches
 * get no push of the newer plan: a merged branch, a green branch with a short hold, and a branch whose CI runs. The
 * other branches get the push, so the newer template commits can correct them. They are a red CI, no CI, no read, and
 * a green branch with a hold of the release check or of a merge gate.
 */
export function syncKeepsBuild(s: { readonly state: RepoState; readonly ci: CiState; readonly held?: HeldCause }): boolean {
  if (s.state === "merged") return true;
  if (s.ci === "running") return true;
  return s.ci === "green" && s.held !== "release-check" && s.held !== "merge-gate";
}

/** This function gives an empty record of a decision. */
function decisionRecord(): DecisionRecord {
  return { mode: null, d: null, facts: null, cause: null, caughtUp: false };
}

/** The options of `apply`. */
export interface ApplyOptions {
  owner: string;
  plan: Plan;
  gh: GitHub;
  updater: Updater;
  dryRun: boolean;
  /**
   * The count of the repositories that the collector skipped after a failed read. The plan does not have their packages, so it
   * cannot tell that an update is not necessary. With a count of more than 0, the run closes no pull request for that reason.
   */
  skipped?: number;
  only?: readonly string[] | null;
  log?: (line: string) => void;
  /** This function gives the name of a repository for the log. The default hides each private name. */
  label?: (repo: string, isPrivate: boolean) => string;
  concurrency?: number;
  now?: Date;
  /** Start the release workflows that start only by hand, and merge each green version pull request. */
  releaseDispatch?: boolean;
  /** The repositories whose breaking adoptions carry a cascade release, or "all". The adoptions of other repositories with a release wait. Default: "all". */
  cascade?: readonly string[] | "all";
  /** The valid holds of the file of the holds. A hold with a repository stops the update of its package in that repository. */
  holds?: readonly LagHold[];
  /** The template sync. Absent or null: the run does not sync the template files. */
  sync?: SyncOptions | null;
  /**
   * The most branches that one run pushes. The update branches and the sync branches share this limit. Each push starts
   * the CI of a repository, and all repositories of the account share the runners. The other repositories wait for a
   * later run. Absent: no limit.
   */
  maxPushes?: number;
  /**
   * This function gives the number of jobs that run at this time on the runners of the account of a repository. It gives
   * null when the number is not known.
   */
  runnersBusy?: (repo?: string) => Promise<number | null>;
  /** A sync push waits while `runnersBusy` gives this number of jobs or more. The default is `BUSY_LIMIT`. An update push does not wait. */
  busyLimit?: number;
  /**
   * The names of public packages with a security fix. A person gives them, and `advisories` finds the others. An update of such a package goes first, does not
   * wait for `maxPushes` and does not use its count. All other checks stay. A private package has no effect here.
   */
  urgent?: readonly string[] | null;
  /**
   * This function reads the advisories of the public packages that the ready updates change (security.ts). An update that
   * takes a repository out of an advisory then goes first, as an update of `urgent` does. The age rule stays for it, because
   * no person named its version. Absent or null: the train finds no security update by itself.
   */
  advisories?: ((targets: readonly AdvisoryTarget[]) => Promise<AdvisoryReading>) | null;
  /**
   * The repositories whose items go first in the queue of a run, as `account/name` (first.ts). The owner sets this list
   * from the priority of the work. An item of the list still waits for `maxPushes` and for all other checks. Only a public
   * repository of the plan counts. Absent or empty: no item goes first by value.
   */
  first?: readonly string[];
  /**
   * This function gives the time when the need of an update started (see `needStarts`). An update with no open pull
   * request waits from this time. Absent, or undefined: the update waits from the start of the run, and the report counts it.
   */
  needSince?: (u: RepoUpdate) => string | undefined;
  /** The policy of the candidate rules. The default is `CANDIDATE_POLICY`. */
  candidatePolicy?: CandidatePolicy;
  /**
   * The author of the commits of the train, the same as the author of the updater. With this author, the train does not push
   * to a branch that has a commit of another author. A new build from the default branch drops that commit.
   * Absent or null: the train does not read the commits of a branch.
   */
  author?: { name: string; email: string } | null;
  /**
   * The policy of the merge of a green pull request of the train or of the template sync that is behind its default branch
   * (behind-merge.ts). The default is `BEHIND_MERGE_POLICY`. Null: the strict rule, so each branch that is behind gets a new build.
   */
  behindMerge?: BehindMergePolicy | null;
  /**
   * True: after a red CI, each breaking step of a repository gets its own pull request (break-apart.ts). The other
   * updates stay on the update branch. Absent: each update stays in one pull request.
   */
  breakApart?: boolean;
  /** This function waits, between two reads of the mergeable state of GitHub. The default waits with a timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** The options of the template sync of `apply`. */
export interface SyncOptions {
  updater: SyncUpdater;
  /** The facts of the run. Null: the template is not readable, so the sync waits. */
  facts: RunFacts | null;
  /** Can the App change workflow files? `auto`: the first push that GitHub refuses tells. */
  workflows: WorkflowsMode;
  rules?: readonly SyncRule[];
  /**
   * The first sight of the sync need of each repository, from the state (refer to `needStarts`). A sync with no open pull request
   * waits from it. Absent: the sync waits from the date of the template commit, so each new template commit starts the wait again.
   */
  starts?: SyncStarts;
}

/**
 * The rule of the runner slots (40 per account): no new heavy start while 30 or more jobs run. Only a sync push waits for
 * this rule. The account has 30 jobs or more for most of a day, and this rule must not stop the update pushes for so long.
 */
export const BUSY_LIMIT = 30;

/**
 * The most branches of one run in the CLI, for the update pushes and the sync pushes together. A push starts approximately
 * 6 jobs (CI, the scans, the reviews), so 5 pushes start approximately 30 jobs.
 */
export const MAX_PUSHES = 5;

/**
 * The wait text of a pull request in a repository with no workflow file. No check starts, and the train merges only
 * after a green CI. So the pull request waits until the repository gets a CI workflow.
 */
export const NO_CI_WAIT: string = "The repository has no CI workflow, so no check starts. The train merges only after a green CI: add a CI workflow to the repository.";

/** The time between two scheduled runs of the train. The order of the pushes moves one place in this time. */
export const RUN_MS: number = 30 * 60_000;

/**
 * This function gives a list that starts at place `slot`. The train keeps no state between runs, and a fixed order lets the
 * same repositories push first each time. With this order, each repository of a list of n goes first once in n runs.
 */
export function rotate<T>(list: readonly T[], slot: number): T[] {
  const at = list.length === 0 ? 0 : slot % list.length;
  return [...list.slice(at), ...list.slice(0, at)];
}

/**
 * This function puts first the items whose open pull request had its last push longest ago. The caller gives that time:
 * the train uses the committer date of the head commit, because the train makes a new commit for each push. A pushed
 * pull request goes to the end of the next run. Thus a repository far from the start of the rotation also gets a push.
 * The rotation moves one place in each run, but a run pushes up to `MAX_PUSHES` branches.
 *
 * An item with no open pull request waits from `since`: the time when its need started. For the template sync, that is
 * the date of the template commit. When the caller does not know it, the run gives its own start, so the new item goes
 * after the pull requests that wait already. Without `since`, or with a time that does not parse, an item goes first,
 * in the order of the list.
 */
export function longestWaitFirst<T>(list: readonly T[], pushedOf: (item: T) => string | undefined, since?: string): T[] {
  const at = (x: T): number => {
    const t = pushedOf(x) ?? since;
    const ms = t === undefined ? Number.NaN : Date.parse(t);
    return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
  };
  return list.map((x, i) => ({ x, i, t: at(x) })).sort((a, b) => a.t - b.t || a.i - b.i).map((e) => e.x);
}

/** One item of the queue of a run: a push, or a merge of the default branch into a labeled pull request. */
export interface QueueItem {
  /** The key of the item: its effective wait (see `inheritedWait`), in milliseconds. A smaller key goes first. */
  at: number;
  /** The place of the item in the rotation of the run. It orders the items with the same key. */
  tie: number;
  /**
   * True when the item finishes work in flight. Its open pull request has green CI and is behind its base. Then one push (a
   * new build, or a merge of the base) lets it merge. An urgent update is also a finishing item. Absent: false.
   */
  finish?: boolean;
  /** True when the repository of the item is on the first list of the owner (`first`). Absent: false. */
  first?: boolean;
}

/**
 * This function gives the order of the queue of a run. The items of the first list go first, then the finishing items.
 * Then the oldest key goes first, and then the place in the rotation. The run pushes the items in this order up to its limit. So the pushed items are
 * always a prefix of this order.
 *
 * A push of a finishing item can give a merge, and a push of another item gives only a new CI run. Without this tier, new
 * work with an older key took the full limit. On 12-03 the template sync took 5 of 5 pushes in two runs.
 *
 * The first list gives the value of the work, and the other tiers do not know it. Many open pull requests are green and
 * behind, also each sync branch with a conflict, so the finishing tier is large. On 12-03 a green update of the repository
 * with the top priority waited 4 hours behind items with an older key.
 */
export function queueOrder<T extends QueueItem>(list: readonly T[]): T[] {
  // Two keys of minus infinity give NaN, so the tie orders them.
  const tier = (x: QueueItem): number => (x.first === true ? 0 : x.finish === true ? 1 : 2);
  return [...list].sort((a, b) => tier(a) - tier(b) || a.at - b.at || a.tie - b.tie);
}

/**
 * This function gives the effective wait of an item. That is the oldest of its own wait and the waits of each action
 * that waits for it, directly or through other actions. `start` holds the ids of the actions of the item. `dependentsOf` gives the
 * ids of the actions that wait directly for an action. `waitOf` gives the wait of an action, or undefined when it is not
 * known. Thus a dependency goes first exactly when something old waits for it.
 *
 * The key only gets older while the item waits, so the item with the oldest key always comes to the front.
 */
export function inheritedWait(own: number, start: readonly string[], dependentsOf: ReadonlyMap<string, readonly string[]>, waitOf: (id: string) => number | undefined): number {
  let at = own;
  const seen = new Set<string>();
  const next = [...start];
  for (let id = next.pop(); id !== undefined; id = next.pop()) {
    for (const d of dependentsOf.get(id) ?? []) {
      if (seen.has(d)) continue;
      seen.add(d);
      const w = waitOf(d);
      if (w !== undefined && w < at) at = w;
      next.push(d);
    }
  }
  return at;
}

/**
 * This function gives a counter of the jobs that run on the runners of an account. It counts the jobs `in_progress` of
 * each run `in_progress` of the repositories of the account. It keeps a count for `ttlMs`, and gives null for a list
 * that it cannot read. Each account has its own runners, so the counter of a repository counts only its account. With no
 * repository, it counts the account of the first repository.
 *
 * @param owner - The account of each repository, or one account for each.
 */
export function busyRunners(gh: GitHub, owner: string | AccountOf, repos: readonly string[], ttlMs = 60_000, now: () => number = Date.now): (repo?: string) => Promise<number | null> {
  const accountOf = accountFn(owner);
  const cached = new Map<string, { at: number; value: number | null }>();
  const count = async (account: string): Promise<number | null> => {
    let jobs = 0;
    for (const repo of repos.filter((r) => accountOf(r) === account)) {
      const runs = await gh.request<{ workflow_runs: { id: number }[] }>("GET", `/repos/${account}/${repo}/actions/runs?status=in_progress&per_page=100`);
      if (!runs.data) return null;
      for (const run of runs.data.workflow_runs) {
        const list = await gh.request<{ jobs: { status: string }[] }>("GET", `/repos/${account}/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
        if (!list.data) return null;
        jobs += list.data.jobs.filter((j) => j.status === "in_progress").length;
      }
    }
    return jobs;
  };
  return async (repo) => {
    const account = accountOf(repo ?? repos[0] ?? "");
    const known = cached.get(account);
    if (known && now() - known.at < ttlMs) return known.value;
    const fresh = { at: now(), value: await count(account) };
    cached.set(account, fresh);
    return fresh.value;
  };
}

interface Pull {
  number: number;
  html_url: string;
  node_id: string;
  title: string;
  body: string | null;
  state: string;
  created_at?: string;
  updated_at?: string;
  merged_at?: string | null;
  mergeable?: boolean | null;
  mergeable_state?: string;
  auto_merge?: unknown;
  head: { sha: string; ref: string; repo?: { full_name: string } | null };
  base: { ref: string };
  labels?: { name: string }[];
  draft?: boolean;
  /** The author of the pull request. `type` is "Bot" for a GitHub App. */
  user?: { login: string; type?: string } | null;
}

interface RepoMeta {
  default_branch: string;
  allow_auto_merge?: boolean;
  allow_merge_commit?: boolean;
  allow_squash_merge?: boolean;
  allow_rebase_merge?: boolean;
}

/**
 * The outcome of a merge of the default branch into a branch. `note` is the text for the detail. `pushed` is true when
 * the merge happened in this call. `limited` is true when the note tells the limit of pushes of the run.
 */
interface CaughtUp {
  note: string;
  pushed: boolean;
  limited: boolean;
}

/** This function gives the merge method of a repository: a merge commit when the repository permits it. */
export function mergeMethod(meta: { allow_merge_commit?: boolean; allow_squash_merge?: boolean } | null): "merge" | "squash" | "rebase" {
  if (!meta || meta.allow_merge_commit !== false) return "merge";
  return meta.allow_squash_merge !== false ? "squash" : "rebase";
}

/**
 * This function gives the scripts of the repository that an update starts, in their sequence. First come the `version` scripts
 * of the packages that release with the update, then the root script `release-train:update`. A dry run names them. A version
 * fix of the branch can add a version script that the plan does not know.
 */
export function plannedHooks(hooks: RepoHooks | undefined, u: Pick<RepoUpdate, "releases">): string[] {
  const version = new Set(hooks?.version ?? []);
  const paths = [...new Set((u.releases ?? []).map((x) => x.path))].filter((path) => version.has(path));
  return [...paths.map((path) => `the version script of ${path || "."}/package.json`), ...(hooks?.update ? [`the script ${UPDATE_SCRIPT} of package.json`] : [])];
}

/** This function gives the line of the step log for the new files of the script `release-train:update`, or null. A private repository gets only a count. */
export function updateFilesLine(name: string, isPrivate: boolean, files: readonly string[]): string | null {
  if (files.length === 0) return null;
  const count = `${files.length} new ${files.length === 1 ? "file" : "files"}`;
  return `${name}: the train added ${count} of the script ${UPDATE_SCRIPT} to the commit${isPrivate ? "." : `: ${files.join(", ")}.`}`;
}

/** This function gives the title of the pull request of an update. */
export function prTitle(u: RepoUpdate): string {
  if (u.items.length === 0) return "chore(pnpm): no release age wait for the packages of the owner";
  const deps = [...new Set(u.items.map((i) => i.dep))];
  const what = deps.length === 1 ? (deps[0] as string) : `${deps.length} packages`;
  if (u.breaking) return `chore(deps): breaking step of ${what}`;
  return `chore(deps): release train update of ${what}`;
}

/** The break section of the changelog of one package, for the pull request of its breaking step. */
export interface BreakNote {
  dep: string;
  text: string;
}

/** This function gives the body of the pull request of an update. */
export function prBody(u: RepoUpdate, r: (Pick<UpdateResult, "changes" | "unresolved" | "tool"> & { young?: YoungItem[]; releases?: ReleaseDone[]; fixed?: string[]; reverted?: string[]; apiReports?: string[]; apiReportError?: string; apiReportStep?: string; fixStep?: string; fixError?: string | null; urgentAge?: string[]; versionFixes?: FixDone[]; updateFiles?: string[] }) | null, marks: TrailerMarks | null = null, breaks: readonly BreakNote[] = []): string {
  const lockOf = new Map((r?.changes ?? []).map((c) => [`${c.path}|${c.dep}`, c]));
  const rows = u.items.map((i) => {
    const c = lockOf.get(`${i.path}|${manifestKey(i)}`);
    const range = i.newRange ? `\`${i.range}\` -> \`${i.newRange}\`` : `\`${i.range}\` (no change)`;
    const lock = `${c?.from ?? i.from ?? "none"} -> ${c?.to ?? i.to}`;
    return `| \`${i.dep}\` | \`${i.path || "."}\` | ${i.type} | ${range} | ${lock} |`;
  });
  const other = (r?.changes ?? []).filter((c) => !c.intended);
  const scopes = u.ageScopes ?? [];
  const settings = scopes.length > 0
    ? [
        "## pnpm settings",
        "",
        `\`pnpm-workspace.yaml\` gets ${scopes.map((s) => `\`${s}\``).join(" and ")} in \`minimumReleaseAgeExclude\`. The release train updates these packages, so pnpm installs their new versions at once. The minimumReleaseAge of pnpm stays for all other packages. The change removes each entry that these patterns cover.`,
        "",
      ]
    : [];
  const lines = [
    rows.length > 0
      ? "The release train updates the dependencies of this repository on packages of the owner."
      : "The release train changes the pnpm settings of this repository.",
    "",
    ...(rows.length > 0 ? ["## What changes", "", "| Package | Folder | Section | Range | Lockfile |", "|---|---|---|---|---|", ...rows, ""] : []),
    ...settings,
    "## Why",
    "",
    `${u.why} (plan action \`${u.actionId}\`, kind \`${u.kind}\`, wave ${u.wave}).`,
    "",
  ];
  if (u.breaking) {
    lines.push(
      "## Breaking step",
      "",
      "The update of this repository failed in CI. So the train puts each breaking step in its own pull request, and the other updates do not wait for it. When CI is red here, add a commit with the code change to this branch. The train keeps that commit.",
      "",
      ...(breaks.length > 0 ? breaks.flatMap((b) => [`### The breaks of \`${b.dep}\``, "", b.text, ""]) : ["The changelog of the package marks no break between the two versions, or the train cannot read it here.", ""]),
    );
  }
  if (u.apart) {
    lines.push(
      "## Breaking steps apart",
      "",
      "These breaking steps have their own pull requests, so they do not hold the updates of this one:",
      "",
      ...u.apart.map((a) => `- \`${a}\``),
      "",
      APART_MARK,
      "",
    );
  }
  const done = r?.releases ?? [];
  if (done.length > 0) {
    const via = done[0]?.via === "changeset" ? "a changeset" : "the new version in `package.json`";
    lines.push(
      "## Releases",
      "",
      `A runtime range of a new major version changes, so these packages release. This pull request has ${via}. After the merge, the release workflow of the repository publishes them.`,
      "",
      "| Package | Version | Type | Reason |",
      "|---|---|---|---|",
      ...done.map((x) => `| \`${x.name}\` | ${x.from} -> ${x.to} | ${x.type} | ${x.why} |`),
      "",
    );
  } else if (u.kind === "adopt-breaking") {
    lines.push("A range of a new major version changes. No published package of this repository changes a runtime range, so the train writes no version bump. If the update changes the shipped files of a package (for example, a bundled development dependency), the release check names it, and the version fix of the train adds its PATCH.", "");
  }
  const versionFixes = r?.versionFixes ?? [];
  if (versionFixes.length > 0) {
    lines.push(
      "## Version fix",
      "",
      "The update changes the shipped files of these packages, but their version is on npm. So the release check failed, and the version fix of the train added the PATCH. After the merge, the release workflow of the repository publishes them.",
      "",
      "| Package | Version |",
      "|---|---|",
      ...versionFixes.map((x) => `| \`${x.name}\` | ${x.via === "changeset" ? "a patch changeset" : `${x.from ?? "?"} -> ${x.to ?? "?"}`} |`),
      "",
    );
  }
  const updateFiles = r?.updateFiles ?? [];
  if (updateFiles.length > 0) {
    lines.push(
      `## New files of ${UPDATE_SCRIPT}`,
      "",
      `The root script \`${UPDATE_SCRIPT}\` wrote these new files after the install, and the train added each one to this commit. Git does not ignore them. Make sure that each file belongs in the repository.`,
      "",
      ...updateFiles.map((file) => `- \`${file}\``),
      "",
    );
  }
  const fixed = r?.fixed ?? [];
  if (fixed.length > 0) {
    lines.push(
      "## Conventions fix",
      "",
      "The new version of `@mark1russell7/conventions` has fixes for some of its rules. `conventions fix` wrote them in this commit, so these breaks do not block the update. CI checks the result. A break that stays needs a person.",
      "",
      ...fixed.map((file) => `- \`${file}\``),
      "",
    );
  }
  const reverted = r?.reverted ?? [];
  if (reverted.length > 0) {
    lines.push(
      "## Conventions fix removed",
      "",
      r?.fixStep !== undefined
        ? `\`conventions fix\` changed these files, but then ${r.fixStep} failed, so the train removed the fix. The rule stays broken here until a person adds the script and the first report.`
        : "`conventions fix` changed these files, but then `typecheck` failed. Without the fix it passed, so the train removed the fix. The rule stays broken here until the fix of conventions is correct: this is a bug of conventions, not of this repository.",
      "",
      ...reverted.map((file) => `- \`${file}\``),
      "",
      ...(r?.fixError ? ["```text", r.fixError, "```", ""] : []),
    );
  }
  const apiReports = r?.apiReports ?? [];
  if (apiReports.length > 0) {
    lines.push(
      "## API reports",
      "",
      "The update moves `api-report`, so the train started `api-report update`. The default branch passed `check:api`, so a difference here comes from the tool. A difference that is more than a change of form is a finding.",
      "",
      ...apiReports.map((file) => `- \`${file}\``),
      "",
    );
  }
  if (r?.apiReportError) {
    lines.push(
      "## API reports not updated",
      "",
      `The update moves \`api-report\`, but ${r.apiReportStep ?? "a step"} failed. \`check:api\` can fail on this branch until a person starts \`api-report update\`.`,
      "",
      "```text",
      r.apiReportError,
      "```",
      "",
    );
  }
  lines.push("## Other lockfile changes", "");
  if (other.length === 0) lines.push("None.");
  else for (const c of other) lines.push(`- \`${c.dep}\` in \`${c.path || "."}\`: ${c.from ?? "none"} -> ${c.to ?? "removed"}`);
  if (r && r.unresolved.length > 0) {
    lines.push("", `The lockfile does not hold the target version of: ${r.unresolved.map((d) => `\`${d}\``).join(", ")}. A next run tries again.`);
  }
  if (u.security && u.security.length > 0) {
    lines.push("", "This update corrects published security advisories, so it goes before the other updates of the train:", "");
    for (const f of u.security) lines.push(`- ${securityText(f, true)}`);
  }
  if (r?.urgentAge && r.urgentAge.length > 0) {
    const list = r.urgentAge.map((e) => `\`${e}\``).join(", ");
    lines.push("", `A person named these versions as urgent, so \`minimumReleaseAgeExclude\` of \`pnpm-workspace.yaml\` gets each exact version: ${list}.`);
  }
  if (r?.young && r.young.length > 0) {
    const list = r.young.map((y) => `\`${y.dep}@${y.version}\` (ready at ${y.readyAt})`).join(", ");
    lines.push("", `These versions are younger than the minimumReleaseAge of pnpm, so a later run adds them: ${list}.`);
  }
  if (u.held) {
    const list = u.held.deps.map((d) => `\`${d}\``).join(", ");
    lines.push("", `These packages wait for a release, or move with a package that waits, so a later run adds them: ${list}.`);
  }
  lines.push("", `The train made the lockfile with \`${r?.tool ?? "the package manager of the repository"}\`. ${prTrailer(u.fingerprint, "It", marks)}`);
  return lines.join("\n");
}

/** The marks of the candidate rules in the body of a pull request of the train. */
export interface TrailerMarks {
  /** The mark lines from `markLines`. The body has them after the fingerprint mark. */
  lines: readonly string[];
  /** The retry label. Present only when the candidate rules act, so the body tells how to ask for a new build. */
  retryLabel?: string;
}

/**
 * This function gives the last lines of each pull request body of the train. They are the merge rule, the fingerprint,
 * the marks of the candidate rules and the last line.
 */
export function prTrailer(fingerprint: string, subject = "It", marks: TrailerMarks | null = null): string {
  const rule = `${subject} merges this pull request when CI is green. When CI fails, it adds the label \`${BLOCKED_LABEL}\` and keeps the pull request open.`;
  const retry = marks?.retryLabel ? ` To get one new build of a red pull request, add the label \`${marks.retryLabel}\`.` : "";
  return [`${rule}${retry}`, "", `${MARK}${fingerprint} -->`, ...(marks?.lines ?? []), CLAUDE_LINE].join("\n");
}

/** This function gives the body of a template sync pull request. */
export function syncPrBody(r: SyncResult, tool: string | null, rules: readonly SyncRule[] = SYNC_RULES, marks: TrailerMarks | null = null): string {
  const tail = tool ? `The train made the lockfile with \`${tool}\`. ${prTrailer(r.fingerprint, "It", marks)}` : prTrailer(r.fingerprint, "The train", marks);
  return `${syncBody(r, rules)}\n\n${tail}`;
}

/**
 * This function gives the published versions on `main` that npm does not have, for each public repository.
 * A blocked release has none. A version in this list is in flight when its release workflow publishes it soon.
 */
export function pendingVersions(p: Plan, only: readonly string[] | null = null): Map<string, { name: string; version: string }[]> {
  const out = new Map<string, { name: string; version: string }[]>();
  for (const a of p.actions) {
    if (a.kind !== "release" || a.repoPrivate || a.blocked || (only && !only.includes(a.repo))) continue;
    const pending = a.packages.filter((x) => x.bump === null && x.to !== null).map((x) => ({ name: x.name, version: x.to as string }));
    if (pending.length > 0) out.set(a.repo, pending);
  }
  return out;
}

/** This function gives the fingerprint in the body of a pull request of the train, if it has one. */
export function bodyFingerprint(body: string | null | undefined): string | null {
  const i = body?.indexOf(MARK) ?? -1;
  if (!body || i < 0) return null;
  return body.slice(i + MARK.length).split(" ")[0] ?? null;
}

interface CheckRun {
  /** The name of the check run. A job of a called workflow has the name `<caller job> / <job>`. */
  name?: string;
  status: string;
  conclusion: string | null;
  check_suite?: { id: number } | null;
}

/** The job of the release check: the action release-check of the template, or the job release-check of reusable-ci.yml. */
export const RELEASE_CHECK_JOB = "release-check";

/** The state of the release check on a commit. `missing`: no check run of the release check is on the commit. */
export type ReleaseCheck = "passed" | "skipped" | "missing" | "failed" | "running";

/**
 * This function reads the release check from the check runs of a commit, after `latestRuns`. A check run counts when its
 * name is `release-check` or ends with ` / release-check`, so a caller of reusable-ci.yml at each depth counts.
 */
export function releaseCheckOf(runs: readonly CheckRun[]): ReleaseCheck {
  const checks = runs.filter((r) => r.name === RELEASE_CHECK_JOB || (r.name ?? "").endsWith(` / ${RELEASE_CHECK_JOB}`));
  if (checks.length === 0) return "missing";
  if (checks.some((r) => r.status !== "completed")) return "running";
  if (checks.some((r) => r.conclusion !== "success" && r.conclusion !== "skipped")) return "failed";
  return checks.some((r) => r.conclusion === "success") ? "passed" : "skipped";
}

/**
 * This function tells if the release check lets the train merge in a repository that publishes. The release check starts
 * the release build on the commit of the pull request. Thus a merge cannot stop the release on the default branch. On
 * 2026-11-13 in ireko, an update changed a shipped file, and that version was already on npm. A passed check lets the merge
 * go. A skipped check lets it go only in a private repository. There, reusable-ci.yml runs the check only with the input
 * release-check-private, because the minutes of a private repository cost money. A public repository with no check waits
 * until its CI has one.
 */
export function releaseCheckLets(check: ReleaseCheck, isPrivate: boolean): boolean {
  return check === "passed" || (check === "skipped" && isPrivate);
}

/** A workflow run of a commit, as far as `latestRuns` reads it. */
interface WorkflowRun {
  /** The id of the run. GitHub gives a later run a higher id. */
  id?: number;
  workflow_id: number;
  check_suite_id: number;
  created_at: string;
  status?: string;
  conclusion?: string | null;
}

/**
 * This function keeps the check runs that decide the CI of a commit. Each workflow run is its own check suite, so the
 * `latest` filter of GitHub keeps the checks of an older run of the same workflow. An example is a run that a new push
 * cancelled, after a later run of the same commit passed. Thus the function keeps only the newest workflow run of each
 * workflow. Two runs can start in the same second, and then the higher id is the newer run (layout-contract#331). A failed job of a workflow run that ended in success has `continue-on-error`, and the function also leaves
 * it out. Check runs of other apps stay.
 */
export function latestRuns<R extends CheckRun>(runs: readonly R[], workflowRuns: readonly WorkflowRun[]): R[] {
  const newest = new Map<number, WorkflowRun>();
  for (const w of workflowRuns) {
    const seen = newest.get(w.workflow_id);
    if (!seen || w.created_at > seen.created_at || (w.created_at === seen.created_at && (w.id ?? 0) > (seen.id ?? 0))) newest.set(w.workflow_id, w);
  }
  const keep = new Set([...newest.values()].map((w) => w.check_suite_id));
  const old = new Set(workflowRuns.map((w) => w.check_suite_id).filter((id) => !keep.has(id)));
  // The workflow runs that ended in success: a failed job of such a run does not fail the run
  const passed = new Set([...newest.values()].filter((w) => w.status === "completed" && w.conclusion === "success").map((w) => w.check_suite_id));
  const allowed = (r: R): boolean => r.status === "completed" && r.conclusion !== "success" && r.conclusion !== "skipped" && passed.has(r.check_suite?.id ?? -1);
  return runs.filter((r) => !(r.check_suite && old.has(r.check_suite.id)) && !allowed(r));
}

/**
 * This function changes the check runs and the commit status of a commit into one CI state.
 *
 * @param unread - True when a read of the check runs or of the commit status failed. A failure that the other read shows
 * still gives `failed`. Else the state is `unread`, not `green` or `none`. For example, an App with no permission for
 * commit statuses cannot read them in a private repository (the answer 403).
 */
export function ciState(runs: readonly CheckRun[], status: { state: string; total_count: number } | null, unread = false): CiState {
  const failed = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"]);
  const legacy = status && status.total_count > 0 ? status.state : null;
  if (runs.some((r) => r.status === "completed" && r.conclusion !== null && failed.has(r.conclusion))) return "failed";
  if (legacy === "failure" || legacy === "error") return "failed";
  if (unread) return "unread";
  if (runs.length === 0 && legacy === null) return "none";
  if (runs.some((r) => r.status !== "completed") || legacy === "pending") return "running";
  return "green";
}

/** This function gives the name of a private repository as a short hash. Only the holder of the key can match it. */
export function hashName(name: string, key = ""): string {
  return `private-${createHmac("sha256", key).update(name).digest("hex").slice(0, 8)}`;
}

/** One commit of a compare of GitHub: its sha, the author of the git commit, and the GitHub user of that author. */
export interface CompareCommit {
  sha: string;
  commit?: { author?: { name?: string; email?: string } | null } | null;
  author?: { login?: string } | null;
}

/** The mark of the comment of the train on a pull request whose branch has commits of other authors. The head sha follows it. */
export const OTHERS_MARK = "<!-- release-train:other-commits";

/**
 * This function gives the commits of a compare after the default branch that the train did not write, each as `sha by author`.
 * A commit is of the train when its git email or its GitHub user is that of the train. The App merges the default branch into
 * a branch with its own user, so such a merge is of the train. The function gives null when the compare does not list each
 * commit after the default branch.
 */
export function otherCommits(
  compare: { ahead_by?: number; commits?: readonly CompareCommit[] },
  author: { name: string; email: string },
  opener: { login: string; type?: string } | null = null,
): string[] | null {
  const listed = compare.commits ?? [];
  if (typeof compare.ahead_by !== "number" || compare.ahead_by > listed.length) return null;
  const email = author.email.toLowerCase();
  const logins = new Set([author.name, ...(trainOpener(opener) ? [opener.login] : [])]);
  return listed
    .filter((c) => !logins.has(c.author?.login ?? "") && (c.commit?.author?.email ?? "").toLowerCase() !== email)
    .map((c) => `${c.sha.slice(0, 7)} by ${c.author?.login ?? c.commit?.author?.name ?? "an unknown author"}`);
}

/**
 * This function tells if the opener of a pull request on a train branch is the train itself: a GitHub App (a bot). The train
 * opens each such pull request. Thus the commits of that App are commits of the train, also in a local run with the token of
 * a person. The opener of a person is not the train: a person can push to a branch that the person opened.
 */
export function trainOpener(opener: { login: string; type?: string } | null): opener is { login: string; type?: string } {
  return opener !== null && (opener.type === "Bot" || opener.login.endsWith("[bot]"));
}

/**
 * This function gives the text of a branch that the train keeps. `others` is the list of `otherCommits`, or null when GitHub
 * did not list the commits. `retryLabel` is the label that gives a new build, or null when the mode has no such label.
 */
export function othersText(others: readonly string[] | null, main: string, retryLabel: string | null): string {
  if (others === null) return `GitHub did not list the commits of the branch after ${main}, so the train does not know if a new build drops a commit of another author. The train does not push now.`;
  const lever = retryLabel ? `, or add the label \`${retryLabel}\`` : "";
  const n = others.length === 1 ? "1 commit" : `${others.length} commits`;
  return `The branch has ${n} that the train did not write (${others.join(", ")}). A new build from ${main} drops them, so the train does not push. It merges the pull request at green CI with them. To let the train build the branch again, remove them from the branch${lever}.`;
}

/** This function replaces each whole occurrence of a name in a text. A longer word that holds the name does not change. */
export function redactName(text: string, name: string, by: string): string {
  const esc = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return text.replace(new RegExp(`(?<![\\w-])${esc}(?![\\w-])`, "g"), by);
}

/** The mark of the error note of the train on a pull request. The hash of the reasons follows it: `<!-- release-train:error <hash> -->`. */
export const ERROR_MARK = "<!-- release-train:error";

/**
 * This function gives the body and the mark of the error note on a pull request. The public report hides the detail of a
 * private repository (publicReport). Thus the note is the place where its reason is readable, and only by the readers of
 * the repository. The mark holds a hash of the reasons. A later run with the same reasons writes nothing. Thus the day in
 * the note stays the day of the first run with them.
 */
export function errorNote(reasons: readonly string[], day: string): { body: string; mark: string } {
  const mark = `${ERROR_MARK} ${createHash("sha256").update(reasons.join("\n")).digest("hex").slice(0, 16)} -->`;
  const list = reasons.map((r) => `- ${r}`).join("\n");
  const body = `The release train could not act on this pull request in its run of ${day}:\n\n${list}\n\nThe train tries again in each later run. It edits this note when the reason changes. The note stays when the error ends.\n\n${mark}\n\n${CLAUDE_LINE}`;
  return { body, mark };
}

/**
 * The mark of the wait note of the train on a pull request. The rule, the code and the end of the wait follow it, so a
 * program can read them: `<!-- release-train:wait rule=R3 code=pace-wait until=<ISO time> -->`.
 */
export const WAIT_MARK = "<!-- release-train:wait";

/**
 * This function gives the body and the mark of the wait note on a pull request. A decision with no end time gives null.
 * The note tells the rule, the reason and the time. The run log also has them, but the owner of a repository does
 * not read that log. Two decisions with one rule, one code and one time have one mark, so a later run writes nothing.
 */
export function waitNote(d: CandidateDecision, repo: string, retryLabel: string): { body: string; mark: string } | null {
  if (d.action !== "wait" || d.until === undefined) return null;
  const until = new Date(d.until).toISOString();
  const mark = `${WAIT_MARK} rule=${d.rule} code=${d.code} until=${until} -->`;
  const pass = d.rule === "R3" ? `start the train with \`only=${repo}\`, or add the label \`${retryLabel}\`` : `add the label \`${retryLabel}\``;
  const body = `The release train waits before its next push to this pull request.\n\n- Rule: ${d.rule} (\`${d.code}\`)\n- Reason: ${d.reason}\n- The wait ends at: ${until}\n\nThe first run of the train after that time decides again. To pass the wait, ${pass}. The train edits this note when the wait changes. The note stays when the wait ends.\n\n${mark}\n\n${CLAUDE_LINE}`;
  return { body, mark };
}

/** This function removes the names, the links and the details of each private repository from a report. */
export function publicReport(r: ApplyReport, key = ""): ApplyReport {
  return {
    ...r,
    results: r.results.map((x) => {
      if (!x.private) return x;
      const { needs, ...rest } = x;
      const count = needs?.length ? ` Needs a hand or waits: ${needs.length}.` : "";
      return { ...rest, repo: hashName(x.repo, key), actionId: null, pr: null, detail: `A private repository: ${x.state}.${count}` };
    }),
  };
}

/** This function gives a text summary of a report: the pull requests by wave and the state of each repository. */
export function applySummary(r: ApplyReport): string {
  const lines = [`Release train apply for ${r.owner} at ${r.at}${r.dryRun ? " (dry run)" : ""}`];
  if (r.noRead !== undefined && r.noRead.length > 0) lines.push(noReadLine(r.noRead));
  if (r.skipped !== undefined && r.skipped > 0) lines.push(skippedLine(r.skipped));
  const prStates = new Set<RepoState>(["planned", "opened", "updated", "unchanged", "merged", "blocked"]);
  const isPr = (x: RepoResult): boolean => prStates.has(x.state) && x.kind !== SYNC_KIND && x.kind !== MERGE_KIND;
  const waves = [...new Set(r.results.filter(isPr).map((x) => x.wave ?? 0))].sort((a, b) => a - b);
  for (const w of waves) {
    const xs = r.results.filter((x) => isPr(x) && (x.wave ?? 0) === w);
    const pub = xs.filter((x) => !x.private).map((x) => x.repo);
    lines.push(`Wave ${w}: ${xs.length} pull requests. Public: ${pub.join(", ") || "none"}. Count of private repositories: ${xs.length - pub.length}.`);
  }
  const sync = r.results.filter((x) => x.kind === SYNC_KIND && prStates.has(x.state));
  if (sync.length > 0) {
    const pub = sync.filter((x) => !x.private).map((x) => x.repo);
    lines.push(`Template sync: ${sync.length} pull requests. Public: ${pub.join(", ") || "none"}. Count of private repositories: ${sync.length - pub.length}.`);
  }
  const labeled = r.results.filter((x) => x.kind === MERGE_KIND);
  if (labeled.length > 0) {
    const pub = labeled.filter((x) => !x.private).map((x) => x.repo);
    const merged = labeled.filter((x) => x.state === "merged").length;
    lines.push(`Label ${MERGE_LABEL}: ${labeled.length} pull requests, ${merged} merged. Public: ${pub.join(", ") || "none"}. Count of private repositories: ${labeled.length - pub.length}.`);
  }
  const wait = r.results.filter((x) => x.state === "waiting" && !x.paced);
  if (wait.length > 0) {
    lines.push(`Waiting for a release: ${wait.length}. Public: ${wait.filter((x) => !x.private).map((x) => x.repo).join(", ") || "none"}. Count of private repositories: ${wait.filter((x) => x.private).length}.`);
  }
  const held = r.results.filter((x) => x.held);
  if (held.length > 0) {
    const count = held.reduce((n, x) => n + (x.held ?? 0), 0);
    lines.push(`Items that wait for a release: ${count} in ${held.length} repositories. Public: ${held.filter((x) => !x.private).map((x) => x.repo).join(", ") || "none"}. Count of private repositories: ${held.filter((x) => x.private).length}.`);
  }
  const paced = r.results.filter((x) => x.paced);
  if (paced.length > 0) {
    lines.push(`Waiting for a later run: ${paced.length}. Public: ${paced.filter((x) => !x.private).map((x) => x.repo).join(", ") || "none"}. Count of private repositories: ${paced.filter((x) => x.private).length}.`);
  }
  const urgent = r.results.filter((x) => x.urgent);
  if (urgent.length > 0) {
    const states = [...new Set(urgent.map((x) => x.state))].map((s) => `${s} ${urgent.filter((x) => x.state === s).length}`).join(", ");
    lines.push(`Urgent: ${urgent.length} (${states}). Public: ${urgent.filter((x) => !x.private).map((x) => x.repo).join(", ") || "none"}. Count of private repositories: ${urgent.filter((x) => x.private).length}.`);
  }
  if (r.security) {
    const s = r.security;
    lines.push(`Security updates that the train found: ${s.updates}${s.advisories.length > 0 ? ` (${s.advisories.join(", ")})` : ""}, in ${s.packages} packages.`);
    for (const f of s.reasons) lines.push(`Goes first: ${securityText(f)}.`);
    if (s.coveredUpdates > 0) {
      lines.push(`Updates whose new version an advisory still covers, so the advisory does not make them urgent: ${s.coveredUpdates}.`);
      for (const f of s.covered) lines.push(`Still covered: ${securityText(f)}.`);
    }
    if (s.failed > 0) lines.push(`No read: ${s.failed} lists of advisories. A security update can wait its usual time.`);
    if (s.unreadable > 0) lines.push(`Advisory ranges with a form that the train cannot read: ${s.unreadable}.`);
  }
  if (r.urgentUnused) lines.push(`Urgent names with no ready update: ${r.urgentUnused}.`);
  if (r.startFallbacks) lines.push(`Updates with no known start of their need, which wait from the start of this run: ${r.startFallbacks}.`);
  if (r.candidates) {
    const c = r.candidates;
    const total = c.pairs.reduce((n, x) => n + x.count, 0);
    const held = c.held.reduce((n, x) => n + x.count, 0);
    const acted = c.acted.reduce((n, x) => n + x.count, 0);
    lines.push(`Candidate rules (mode ${c.mode}, share ${c.share}): ${acted} decisions applied, ${total} decisions compared, ${held} held by the run before the rules, ${c.requests} GitHub requests for their facts.`);
    if (c.pairs.length > 0) {
      lines.push("", "| Strict rule | Candidate rules | Rule | Code | Count |", "| --- | --- | --- | --- | ---: |");
      for (const x of c.pairs) lines.push(`| ${x.today} | ${x.next} | ${x.rule} | ${x.code} | ${x.count} |`);
      lines.push("");
    }
    if (c.held.length > 0) {
      lines.push("", "Held by the run before the rules:", "", "| Cause | Candidate decision | Count |", "| --- | --- | ---: |");
      for (const x of c.held) lines.push(`| ${x.cause} | ${x.next} | ${x.count} |`);
      lines.push("");
    }
    if (c.acted.length > 0) {
      // An empty value shows as "-", so each row has six cells.
      lines.push("", "Applied decisions:", "", "| Decision | Rule | Code | Held by | Result | Count |", "| --- | --- | --- | --- | --- | ---: |");
      for (const x of c.acted) lines.push(`| ${x.action} | ${x.rule ?? "-"} | ${x.code ?? "-"} | ${x.held ?? "-"} | ${x.state} | ${x.count} |`);
      lines.push("");
    }
  }
  if (r.rateLimit) {
    if (r.rateLimit.gate) lines.push(r.rateLimit.gate.note);
    const guarded = r.rateLimit.guard ? guardLine(r.rateLimit.guard) : null;
    if (guarded) lines.push(guarded);
    lines.push(rateLimitLine(r.rateLimit));
    if (r.rateLimit.routes) lines.push(...routeLines(r.rateLimit.routes));
    if (r.rateLimit.outside) lines.push(outsideLine(r.rateLimit.outside, r.rateLimit.routes ? readsOutside(r.rateLimit.start, r.rateLimit.end, r.rateLimit.routes, r.rateLimit.samples) : null));
    const refused = r.rateLimit.refusals ? refusalLine(r.rateLimit.refusals) : null;
    if (refused) lines.push(refused);
  }
  const counts = new Map<RepoState, number>();
  for (const x of r.results) counts.set(x.state, (counts.get(x.state) ?? 0) + 1);
  lines.push(`States: ${[...counts].map(([k, v]) => `${v} ${k}`).join(", ") || "none"}`, "");
  for (const x of r.results) {
    const pr = x.pr ? ` ${x.pr.url}` : "";
    const am = x.autoMerge ? ` merge=${x.autoMerge}` : "";
    const ci = x.ci ? ` ci=${x.ci}` : "";
    const kind = x.kind === SYNC_KIND ? " [template sync]" : x.kind === MERGE_KIND ? ` [${MERGE_LABEL}]` : "";
    lines.push(`- ${x.repo}${kind}: ${x.state}${x.wave === null ? "" : ` (wave ${x.wave})`}${pr}${am}${ci}. ${x.detail}`);
  }
  // The problems of the template sync that a person must correct. A private repository gives only a count.
  const hands = r.results.filter((x) => x.needs && x.needs.length > 0);
  const privateHands = r.results.filter((x) => x.private && x.kind === SYNC_KIND && / Needs a hand or waits: \d+\./.test(x.detail)).length;
  if (hands.length > 0 || privateHands > 0) {
    lines.push("", "Needs a hand (template sync):");
    for (const x of hands) {
      if (x.private) {
        lines.push(`- ${x.repo}: ${x.needs?.length ?? 0} items.`);
        continue;
      }
      for (const n of x.needs ?? []) lines.push(`- ${x.repo}: ${n.replaceAll("`", "")}`);
    }
    if (privateHands > 0) lines.push(`- Count of private repositories: ${privateHands}.`);
  }
  return lines.join("\n");
}

/**
 * This function applies the adoptions of the current wave: one branch and one pull request for each repository.
 * It updates an open pull request and closes a pull request that the plan no longer needs.
 * It merges or blocks a pull request from its CI state.
 * It keeps no state between runs: each run reads the state from GitHub again.
 */
export async function apply(o: ApplyOptions): Promise<ApplyReport> {
  const sofar: ApplySoFar = { results: [], inFlight: [] };
  try {
    return await applySteps(o, sofar);
  } catch (e) {
    if (!(e instanceof RateStop)) throw e;
    // A stop of the guard ends the run (budget.ts). The report keeps each result and each release in flight before the
    // stop, so the summary tells each push and each start of a release workflow.
    return { owner: o.owner, at: (o.now ?? new Date()).toISOString(), dryRun: o.dryRun, results: sofar.results, inFlight: sofar.inFlight };
  }
}

/** The results of `apply` so far. A stop of the guard keeps each result and each release in flight before it. */
interface ApplySoFar {
  results: RepoResult[];
  inFlight: { name: string; version: string }[];
}

/** This function throws a stop of the guard of the run again, so that `apply` ends with the report so far. Each other error stays with its step. */
function stopOn(e: unknown): void {
  if (e instanceof RateStop) throw e;
}

/** This function does the steps of `apply`. It adds each result and each release in flight to `sofar` at once. */
async function applySteps(o: ApplyOptions, sofar: ApplySoFar): Promise<ApplyReport> {
  const log = o.log ?? (() => {});
  const label = o.label ?? ((repo: string, priv: boolean) => (priv ? hashName(repo) : repo));
  const gh = o.gh;
  const owner = o.owner;
  // Each repository of the plan has its account. The paths, the branch heads and the searches of a repository use it.
  const accountOf = accountOfRepos(owner, o.plan.repos);
  const accounts = [owner, ...new Set(o.plan.repos.map((r) => r.account ?? owner).filter((a) => a !== owner))];
  const at = (repo: string): string => `/repos/${accountOf(repo)}/${repo}`;
  /** This function tells if the last run of the release workflow did not fail: a failed run does not publish again by itself. */
  const lastReleaseFlies = async (repo: string): Promise<boolean> => {
    const last = (await gh.request<{ workflow_runs: { status: string; conclusion: string | null }[] }>("GET", `${at(repo)}/actions/workflows/release.yml/runs?per_page=1`)).data?.workflow_runs?.[0];
    return !last || last.status !== "completed" || last.conclusion === "success";
  };
  // A version that starts by hand is not in flight, so a range can still go into it. An error of a read holds the item for one run.
  const flying = new Set<string>();
  for (const repo of pendingVersions(o.plan, o.only ?? null).keys()) {
    if (!o.plan.actions.some((a) => a.kind === "adopt-breaking" && a.repo === repo)) continue;
    try {
      const wf = await gh.request<{ content?: string }>("GET", `${at(repo)}/contents/.github/workflows/release.yml`);
      const text = wf.data?.content ? Buffer.from(wf.data.content, "base64").toString("utf8") : "";
      if (text && !dispatchOnly(text) && (await lastReleaseFlies(repo))) flying.add(repo);
    } catch (e) {
      stopOn(e);
      flying.add(repo);
    }
  }
  const sel = selectUpdates(o.plan, o.only ?? null, o.cascade ?? "all", flying, o.holds ?? []);
  const privateOf = new Map(o.plan.repos.map((r) => [r.name, r.private]));
  /** The repositories of the plan with no workflow file on the default branch (`RepoInfo.ci`). A push to them starts no CI run. */
  const noCi = new Set(o.plan.repos.filter((r) => r.ci === false).map((r) => r.name));
  /** This function tells if a push to a repository starts CI: the repository has CI, or the push writes a workflow file. */
  const startsCi = (repo: string, writesWorkflow = false): boolean => writesWorkflow || !noCi.has(repo);
  const scan = o.plan.repos.map((r) => r.name).filter((n) => !o.only || o.only.includes(n));
  const results = sofar.results;
  const result = (x: Omit<RepoResult, "private"> & { private?: boolean }): RepoResult => {
    const full: RepoResult = { ...x, private: x.private ?? privateOf.get(x.repo) ?? true };
    results.push(full);
    const detail = full.private ? "" : ` ${full.detail}`;
    log(`${label(full.repo, full.private)}: ${full.state}${full.pr && !full.private ? ` ${full.pr.url}` : ""}.${detail}`);
    return full;
  };

  /**
   * This function writes one note of the train on a pull request: a comment with a mark that starts with `kind`. It edits
   * the note when the mark changes, and it writes nothing when the mark is the same. A failed read writes nothing, so a
   * later run does not write a second note. A fault of a note goes to the log and does not stop the run.
   */
  const writeNote = async (repo: string, number: number, what: string, kind: string, note: { body: string; mark: string }): Promise<void> => {
    const name = label(repo, privateOf.get(repo) ?? true);
    try {
      const seen = await gh.request<{ id: number; body?: string }[]>("GET", `${at(repo)}/issues/${number}/comments?per_page=100`);
      if (!seen.ok) {
        log(`${name}: no ${what}, because GitHub did not list the comments of the pull request (HTTP ${seen.status}).`);
        return;
      }
      const old = (seen.data ?? []).find((c) => (c.body ?? "").includes(kind));
      if (old && (old.body ?? "").includes(note.mark)) return;
      const w = old
        ? await gh.request("PATCH", `${at(repo)}/issues/comments/${old.id}`, { body: note.body })
        : await gh.request("POST", `${at(repo)}/issues/${number}/comments`, { body: note.body });
      log(w.ok ? `${name}: the ${what} on the pull request tells the reason.` : `${name}: the write of the ${what} failed (HTTP ${w.status}).`);
    } catch (e) {
      stopOn(e);
      // The message can have the address of the request, so the log of a private repository has no message.
      log(`${name}: the ${what} failed${privateOf.get(repo) ?? true ? "." : `: ${e instanceof Error ? e.message : String(e)}`}`);
    }
  };

  /** This function writes the wait note of a pull request, for a decision that waits until a time (waitNote). */
  const tellWait = async (repo: string, pr: Pull, d: CandidateDecision): Promise<void> => {
    const note = waitNote(d, repo, policy.retryLabel);
    if (note !== null) await writeNote(repo, pr.number, "wait note", WAIT_MARK, note);
  };

  /**
   * This function writes the error note of each pull request with an error in this run. The note is one comment, and the
   * train edits it when the reasons change. The names of the other private repositories in a reason become their hashes.
   * The note stays when the error ends. The train reads the comments only of a pull request with an error, so a run spends
   * no request on the others.
   */
  const errorNotes = async (): Promise<void> => {
    const day = (o.now ?? new Date()).toISOString().slice(0, 10);
    const hidden = [...privateOf].filter(([, p]) => p).map(([n]) => n).sort((a, b) => b.length - a.length);
    const notes = new Map<string, { repo: string; number: number; reasons: string[] }>();
    for (const r of results) {
      if (r.state !== "error" || r.pr === null) continue;
      // A run that shows the private names (--show-private) has no hash, so a note still gives no other private name.
      const reason = hidden.filter((n) => n !== r.repo).reduce((t, n) => redactName(t, n, label(n, true) === n ? "(a private repository)" : label(n, true)), r.detail);
      const key = `${r.repo}#${r.pr.number}`;
      const note = notes.get(key) ?? { repo: r.repo, number: r.pr.number, reasons: [] };
      if (!note.reasons.includes(reason)) note.reasons.push(reason);
      notes.set(key, note);
    }
    for (const n of notes.values()) await writeNote(n.repo, n.number, "error note", ERROR_MARK, errorNote(n.reasons, day));
  };

  /** This function reads the open pull request of a branch of the train, in each repository of the plan. */
  const openOf = async (branch: string): Promise<Map<string, Pull>> => {
    const found = new Map<string, Pull>();
    await pool(scan, o.concurrency ?? 6, async (repo) => {
      const res = await gh.request<Pull[]>("GET", `${at(repo)}/pulls?state=open&head=${accountOf(repo)}:${encodeURIComponent(branch)}&per_page=10`);
      const pr = (res.data ?? []).find((p) => p.head.ref === branch);
      if (pr) found.set(repo, pr);
    });
    return found;
  };
  /**
   * This function reads the open pull requests of the update branch and of the breaking steps, in each repository of the
   * plan. One list gives both, so it costs one request for each repository, as the read of one branch does. A branch of a
   * fork can have the name of a branch of the train, so only a branch of the same repository counts.
   */
  const openUpdates = async (): Promise<{ update: Map<string, Pull>; breaking: Map<string, Pull[]> }> => {
    const update = new Map<string, Pull>();
    const breaking = new Map<string, Pull[]>();
    await pool(scan, o.concurrency ?? 6, async (repo) => {
      for (let page = 1; page <= OPEN_PAGES_MAX; page++) {
        const res = await gh.request<Pull[]>("GET", `${at(repo)}/pulls?state=open&per_page=100&page=${page}`);
        for (const p of res.data ?? []) {
          if (p.head.repo !== undefined && p.head.repo?.full_name !== `${accountOf(repo)}/${repo}`) continue;
          if (p.head.ref === TRAIN_BRANCH) update.set(repo, p);
          else if (p.head.ref.startsWith(BREAK_BRANCH)) breaking.set(repo, [...(breaking.get(repo) ?? []), p]);
        }
        if ((res.data ?? []).length < 100) break;
      }
    });
    return { update, breaking };
  };
  const opened = o.breakApart ? await openUpdates() : { update: await openOf(TRAIN_BRANCH), breaking: new Map<string, Pull[]>() };
  const open = opened.update;
  /** This function gives the open pull request of an update: the one of its breaking step, or the one of the update branch. */
  const openFor = (u: RepoUpdate): Pull | undefined => (u.breaking ? opened.breaking.get(u.repo)?.find((p) => p.head.ref === u.breaking?.branch) : open.get(u.repo));

  /**
   * This function makes the labels of the train that a repository does not have. It reads the labels of the repository
   * one time in a run, and makes only the missing ones. Before, it made each label in each run, and GitHub refused each
   * label that existed (10 of 10 requests failed in a run of 11-17). When the read fails, it makes each label, as before.
   */
  const labelsDone = new Set<string>();
  const ensureLabels = async (repo: string): Promise<void> => {
    if (labelsDone.has(repo)) return;
    labelsDone.add(repo);
    const labels: (readonly [string, string, string])[] = [
      [TRAIN_LABEL, "1d76db", "A pull request of the release train."],
      [BLOCKED_LABEL, "b60205", "CI failed on a pull request of the release train."],
    ];
    // Only the mode one-candidate reads the retry label, so only that mode makes it.
    if (modeOf(repo, privateOf.get(repo) ?? true) === "one-candidate") labels.push([policy.retryLabel, "fbca04", "Add this label for one new build of a red pull request of the release train."]);
    const read = await gh.request<{ name: string }[]>("GET", `${at(repo)}/labels?per_page=100`);
    const have = new Set(read.ok && Array.isArray(read.data) ? read.data.map((l) => l.name.toLowerCase()) : []);
    for (const [name, color, description] of labels) {
      if (have.has(name.toLowerCase())) continue;
      await gh.request("POST", `${at(repo)}/labels`, { name, color, description });
    }
  };

  /**
   * This function turns off the native auto-merge of GitHub on a pull request of the train. GitHub merges on green CI of the
   * head, also when the default branch moved after the run. Two lockfile changes then merge with no conflict into a lockfile
   * that does not agree with `package.json`. So only `settle` merges, after it compares the branch with the default branch.
   */
  const disableAutoMerge = async (pr: Pull, repo: string): Promise<"train"> => {
    if (pr.auto_merge) {
      await gh.graphql("mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }", { id: pr.node_id }, accountOf(repo));
    }
    return "train";
  };

  /**
   * This function gives the number of commits of the default branch that are not in `sha`, or null when GitHub does not
   * answer. A branch that is behind has CI on an old base. A merge then can give a lockfile with no entry for a version.
   */
  const compareOf = async (
    repo: string,
    sha: string,
    defaultBranch: string,
  ): Promise<{ behind: number; workflows: boolean; files: string[]; cut: boolean; mergeBase: string | null; baseAgeHours: number | null; mainHead: string | null } | null> => {
    const res = await gh.request<{
      behind_by: number;
      files?: { filename: string }[];
      merge_base_commit?: { sha?: string; commit?: { committer?: { date?: string } } };
      base_commit?: { sha?: string };
    }>(
      "GET",
      `${at(repo)}/compare/${encodeURIComponent(defaultBranch)}...${sha}`,
    );
    if (typeof res.data?.behind_by !== "number") return null;
    const files = (res.data.files ?? []).map((f) => f.filename);
    // GitHub gives at most COMPARE_FILES_MAX files. A longer list can hide a workflow file, so it counts as one.
    const cut = files.length >= COMPARE_FILES_MAX;
    return {
      behind: res.data.behind_by,
      workflows: cut || files.some((f) => f.startsWith(WORKFLOWS_DIR)),
      files,
      cut,
      mergeBase: res.data.merge_base_commit?.sha ?? null,
      // The age of the merge base is the limit of the rule of behind-merge.ts (RT30), not the count of the commits behind.
      baseAgeHours: baseAgeHours(res.data.merge_base_commit?.commit?.committer?.date ?? null, (o.now ?? new Date()).getTime()),
      mainHead: res.data.base_commit?.sha ?? null,
    };
  };

  /**
   * This function counts the runs of the release workflow on the default branch that are not done (queued, waiting or in
   * progress). It gives null when GitHub does not answer. A repository without a release workflow has none.
   */
  const releaseRunsOpen = async (repo: string, defaultBranch: string): Promise<number | null> => {
    const res = await gh.request<{ workflow_runs: { status: string }[] }>("GET", `${at(repo)}/actions/workflows/release.yml/runs?branch=${encodeURIComponent(defaultBranch)}&per_page=10`);
    if (res.status === 404) return 0;
    if (!res.ok || !res.data) return null;
    return (res.data.workflow_runs ?? []).filter((r) => r.status !== "completed").length;
  };

  /**
   * The CI state of a commit, and its release check, from one read of its check runs. `stuck` is true when only runs that
   * are older than `stuckCiHours` of the candidate policy keep the state at `running` (`stuckCi`, as in R1).
   */
  const checksOf = async (repo: string, sha: string): Promise<{ ci: CiState; release: ReleaseCheck; stuck: boolean }> => {
    const runs = await gh.request<{ check_runs: CheckRun[] }>("GET", `${at(repo)}/commits/${sha}/check-runs?per_page=100`);
    const status = await gh.request<{ state: string; total_count: number }>("GET", `${at(repo)}/commits/${sha}/status`);
    const workflows = await gh.request<{ workflow_runs: WorkflowRun[] }>("GET", `${at(repo)}/actions/runs?head_sha=${sha}&per_page=100`);
    const latest = latestRuns(runs.data?.check_runs ?? [], workflows.data?.workflow_runs ?? []);
    const unread = !runs.ok || !status.ok;
    const ci = ciState(latest, status.data, unread);
    const hours = (o.candidatePolicy ?? CANDIDATE_POLICY).stuckCiHours;
    const stuck = ci === "running" && stuckCi(runs.data?.check_runs ?? [], status.data, workflows.data?.workflow_runs ?? [], (o.now ?? new Date()).getTime(), hours, unread).stuck;
    return { ci, release: releaseCheckOf(latest), stuck };
  };
  const ciOf = async (repo: string, sha: string): Promise<CiState> => (await checksOf(repo, sha)).ci;

  /**
   * This function tells if a repository publishes: its default branch has `.github/workflows/release.yml`. A read that
   * fails gives null, and the merge waits: a gate that cannot read gives no pass. One read for each repository in a run.
   */
  const publishesOf = new Map<string, boolean | null>();
  const publishes = async (repo: string): Promise<boolean | null> => {
    if (!publishesOf.has(repo)) {
      const res = await gh.request("GET", `${at(repo)}/contents/.github/workflows/release.yml`);
      publishesOf.set(repo, res.ok ? true : res.status === 404 ? false : null);
    }
    return publishesOf.get(repo) ?? null;
  };

  /**
   * This function gives the reason why a green pull request waits for its release check, or null when the merge can go.
   * In a repository that publishes, a merge needs a passed release check on the head commit (releaseCheckLets). Each merge
   * of the train goes through it. `known`: the release check that the caller read with the CI state, if it has one.
   */
  const releaseHold = async (repo: string, sha: string, known?: ReleaseCheck): Promise<string | null> => {
    const pub = await publishes(repo);
    if (pub === null) return "CI is green, but GitHub did not tell if the repository publishes (.github/workflows/release.yml). The train does not merge it now.";
    if (!pub) return null;
    const release = known ?? (await checksOf(repo, sha)).release;
    if (releaseCheckLets(release, privateOf.get(repo) ?? false)) return null;
    return `CI is green, but the repository publishes and the release check of this commit is ${release}. The release check starts the release build on a pull request (the job release-check of reusable-ci.yml, or the action release-check of the template). The train merges after it passes.`;
  };

  /**
   * This function reads the merge gates of a repository from the root package.json of its default branch (merge-gates.ts).
   * A repository with no root package.json has no gates. A read that fails gives null, and the merge waits: a gate that
   * cannot read gives no pass. One read for each repository in a run.
   */
  const gatesOf = new Map<string, GateReading | null>();
  const mergeGates = async (repo: string, defaultBranch: string): Promise<GateReading | null> => {
    if (!gatesOf.has(repo)) {
      const res = await gh.request<{ content?: string }>("GET", `${at(repo)}/contents/package.json?ref=${encodeURIComponent(defaultBranch)}`);
      let reading: GateReading | null = null;
      if (res.status === 404) reading = { gates: [], faults: [] };
      else if (res.ok && typeof res.data?.content === "string") {
        try {
          reading = readMergeGates(JSON.parse(Buffer.from(res.data.content, "base64").toString("utf8")));
        } catch {
          reading = { gates: [], faults: ["the root package.json is not valid JSON"] };
        }
      }
      gatesOf.set(repo, reading);
    }
    return gatesOf.get(repo) ?? null;
  };

  /**
   * This function gives the reason why a green pull request waits for a merge gate, or null when the merge can go. A gate
   * of the repository covers the change when one of its patterns matches a changed file. When the list of files is cut or
   * not read (`cut`), each gate covers the change. Each gate that covers the change needs its commit status in the state `success`, at most
   * `maxAgeMinutes` old. A wrong entry of the gates holds each merge of the repository.
   */
  const gateHold = async (repo: string, sha: string, defaultBranch: string, files: readonly string[], cut: boolean): Promise<string | null> => {
    const reading = await mergeGates(repo, defaultBranch);
    if (reading === null) return `CI is green, but GitHub did not give the root package.json of ${defaultBranch}, so the train cannot read the merge gates. The train does not merge it now.`;
    if (reading.faults.length > 0) return `CI is green, but the merge gates of the root package.json are not valid: ${reading.faults.join("; ")}. The train does not merge until they are fixed.`;
    const covered = gatesFor(reading.gates, files, cut);
    if (covered.length === 0) return null;
    const res = await gh.request<{ statuses?: CommitStatus[] }>("GET", `${at(repo)}/commits/${sha}/status?per_page=100`);
    if (!res.ok || !res.data) return `CI is green, but GitHub did not give the commit statuses for the merge gates. The train does not merge it now.`;
    const reasons = gateReasons(covered, res.data.statuses ?? [], (o.now ?? new Date()).getTime());
    if (reasons.length === 0) return null;
    return `CI is green, but a merge gate holds it: ${reasons.join("; ")}. The train merges when each status of a gate is success and fresh.`;
  };

  /**
   * This function counts the workflow runs of a repository that are queued or in progress. It counts only the runs on a
   * branch other than `branch` and the default branch: the gates of other changes. A merge into the default branch while
   * such a gate runs makes its result old ("green on the rebased head"), so the gate runs again.
   * Thus the train merges when they are done.
   */
  const otherRuns = async (repo: string, branch: string, meta: RepoMeta | null): Promise<number> => {
    let count = 0;
    for (const status of ["in_progress", "queued"]) {
      const res = await gh.request<{ workflow_runs: { head_branch: string | null }[] }>("GET", `${at(repo)}/actions/runs?status=${status}&per_page=100`);
      for (const run of res.data?.workflow_runs ?? []) {
        if (run.head_branch !== branch && run.head_branch !== (meta?.default_branch ?? "main")) count++;
      }
    }
    return count;
  };

  const hasLabel = (pr: Pull, name: string): boolean => (pr.labels ?? []).some((l) => l.name === name);

  /**
   * This function merges the default branch into a branch that is behind, with the update-branch API of GitHub. Then CI
   * starts again on the current base. It takes only a branch of the same repository with no conflict. A Renovate branch keeps its
   * rebase box, because Renovate rebases it. The API refuses a change of the head after the read (HTTP 422).
   *
   * The merge starts CI, so it counts as a push in the limit of the run. The queue of the run gives it its place (see
   * `catchUps`). The function gives the text to add to the detail, and `pushed` is true when it merged in this call.
   * `limited` is true when the text tells the limit of the run, so the caller does not tell it a second time.
   */
  const catchUp = async (repo: string, pr: Pull, main: string): Promise<CaughtUp> => {
    const no = (note: string): CaughtUp => ({ note, pushed: false, limited: false });
    if ((pr.body ?? "").includes(RENOVATE_REBASE_BOX)) return no("");
    if (pr.head.repo === null || (pr.head.repo !== undefined && pr.head.repo.full_name !== `${accountOf(repo)}/${repo}`)) return no("");
    const conflict = ` The branch has a conflict with ${main}: its author must merge ${main} into it.`;
    const full = (await gh.request<Pull>("GET", `${at(repo)}/pulls/${pr.number}`)).data;
    if (full?.mergeable === false || full?.mergeable_state === "dirty") return no(conflict);
    // The merge starts CI as a push does, so it counts in the limit of pushes of the run.
    const done = caught.get(`${repo}#${pr.number}`);
    if (done !== undefined) return { ...done, pushed: false };
    const wait = limitWait(repo);
    if (wait !== null) return { note: ` The merge of ${main} into the branch waits: ${wait}`, pushed: false, limited: true };
    const r = await gh.request("PUT", `${at(repo)}/pulls/${pr.number}/update-branch`, { expected_head_sha: pr.head.sha });
    if (r.ok) {
      countPush(repo);
      return { note: ` The train merged ${main} into the branch, so CI runs again.`, pushed: true, limited: false };
    }
    return no(r.status === 422 ? conflict : ` The update of the branch failed (HTTP ${r.status}).`);
  };

  const behindPolicy = o.behindMerge === undefined ? BEHIND_MERGE_POLICY : o.behindMerge;
  const behindRead = new Map<string, BehindMergeVerdict>();
  /** The reason of a rebuild of a green branch that is behind and that the rule of behind-merge.ts does not merge, by repository and branch. */
  const rebuildWhy = new Map<string, string>();
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  /**
   * This function gives the decision of the rule of behind-merge.ts for a green branch of the train or of the template sync
   * that is behind. It gives null for another branch, or when the policy is null: then the strict rule holds.
   */
  const behindVerdict = async (
    repo: string,
    pr: Pull,
    branch: string,
    cmp: { behind: number; baseAgeHours: number | null; mergeBase: string | null; mainHead: string | null },
  ): Promise<BehindMergeVerdict | null> => {
    if (behindPolicy === null || (!isUpdateBranch(branch) && branch !== SYNC_BRANCH)) return null;
    // One read for each head on each head of the default branch: the check before the rebuild and settle share it.
    const key = cmp.mainHead === null ? null : `${repo}#${pr.number}@${pr.head.sha}...${cmp.mainHead}`;
    const known = key === null ? undefined : behindRead.get(key);
    if (known) return known;
    const io = { get: <T>(path: string) => gh.request<T>("GET", path), sleep };
    const v = await readBehindMerge(behindPolicy, io, {
      repoPath: at(repo),
      number: pr.number,
      behind: cmp.behind,
      baseAgeHours: cmp.baseAgeHours,
      mergeBase: cmp.mergeBase,
      mainHead: cmp.mainHead,
      filesMax: COMPARE_FILES_MAX,
    });
    if (key !== null) behindRead.set(key, v);
    return v;
  };
  /** This function labels a pull request that the train merged while it was behind, so the backstop reads the CI of its merge commit. */
  const labelBehind = async (repo: string, pr: Pull): Promise<string> => {
    const r = await gh.request("POST", `${at(repo)}/issues/${pr.number}/labels`, { labels: [BEHIND_LABEL] });
    return r.ok ? "" : ` The label ${BEHIND_LABEL} failed (HTTP ${r.status}), so the backstop does not read this merge.`;
  };

  /**
   * This function merges a green pull request, or labels a red one. It gives the new state. It merges a branch that has
   * each commit of the default branch, so CI ran on the current base. A branch of the train or of the template sync that
   * is behind merges only by the rule of behind-merge.ts. Another branch that is behind waits for a new build.
   *
   * `caughtUp` is true when it merged the default branch into the branch: that is a push. `held` names a cause outside
   * the candidate rules that stopped the merge. `limited` is true when the detail tells the limit of the run.
   */
  const settle = async (
    repo: string,
    pr: Pull,
    meta: RepoMeta | null,
    branch: string = TRAIN_BRANCH,
    deleteBranch = true,
  ): Promise<{ state: RepoState; ci: CiState; detail: string; behind?: number; caughtUp?: boolean; limited?: boolean; held?: HeldCause; mergedBehind?: number }> => {
    const { ci, release } = await checksOf(repo, pr.head.sha);
    if (ci === "failed") {
      if (!hasLabel(pr, BLOCKED_LABEL)) await gh.request("POST", `${at(repo)}/issues/${pr.number}/labels`, { labels: [BLOCKED_LABEL] });
      return { state: "blocked", ci, detail: "CI failed. The pull request stays open with the blocked label." };
    }
    if (ci === "green") {
      const ageHours = pr.created_at ? ((o.now ?? new Date()).getTime() - Date.parse(pr.created_at)) / 3_600_000 : 0;
      const others = ageHours < YIELD_MAX_HOURS ? await otherRuns(repo, branch, meta) : 0;
      if (others > 0) {
        return { state: "unchanged", ci, detail: `CI is green, but ${others} workflow run(s) of other branches are not done. The train merges in a later run, so their result stays valid.` };
      }
      const main = meta?.default_branch ?? "main";
      const cmp = await compareOf(repo, pr.head.sha, main);
      if (cmp === null) return { state: "unchanged", ci, detail: `CI is green, but GitHub did not compare the branch with ${main}. The train does not merge it now.` };
      let behindWhy = "";
      if (cmp.behind > 0) {
        const verdict = await behindVerdict(repo, pr, branch, cmp);
        if (verdict?.merge) {
          behindWhy = verdict.reason;
        } else {
          const caught = await catchUp(repo, pr, main);
          const why = verdict ? ` It does not merge as it is [${verdict.code}]: ${verdict.reason}.` : "";
          return {
            state: "unchanged",
            ci,
            behind: cmp.behind,
            detail: `CI is green, but the branch is ${cmp.behind} commit(s) behind ${main}.${why} The train builds it again from ${main} before a merge.${caught.note}`,
            ...(caught.pushed ? { caughtUp: true } : {}),
            ...(caught.limited ? { limited: true } : {}),
          };
        }
      }
      // A release run tags the commit of its version. When a merge changes a workflow file before the tag, GitHub refuses the
      // tag (HTTP 403): the token of a workflow cannot write workflow files. So a change of a workflow file waits for the run.
      if (cmp.workflows) {
        const open = await releaseRunsOpen(repo, main);
        if (open === null) return { state: "unchanged", ci, held: "release-run", detail: `CI is green and the branch changes workflow files, but GitHub did not list the release runs of ${main}. The train does not merge it now.` };
        if (open > 0) {
          return { state: "unchanged", ci, held: "release-run", detail: `CI is green, but the branch changes workflow files and ${open} release run(s) of ${main} are not done. The train merges after the release, so GitHub does not refuse its tag.` };
        }
      }
      const hold = await releaseHold(repo, pr.head.sha, release);
      if (hold !== null) return { state: "unchanged", ci, held: "release-check", detail: hold };
      const gate = await gateHold(repo, pr.head.sha, main, cmp.files, cmp.cut);
      if (gate !== null) return { state: "unchanged", ci, held: "merge-gate", detail: gate };
      const m = await gh.request("PUT", `${at(repo)}/pulls/${pr.number}/merge`, { merge_method: mergeMethod(meta), sha: pr.head.sha });
      if (m.ok) {
        const note = cmp.behind > 0 ? await labelBehind(repo, pr) : "";
        if (deleteBranch) await gh.request("DELETE", `${at(repo)}/git/refs/heads/${branch}`);
        const detail = cmp.behind > 0 ? `CI was green. The train merged the pull request ${cmp.behind} commit(s) behind ${main} [behind-merge]: ${behindWhy}.${note}` : "CI was green. The train merged the pull request.";
        return { state: "merged", ci, detail, mergedBehind: cmp.behind };
      }
      return { state: "unchanged", ci, detail: `CI is green, but the merge failed (HTTP ${m.status}${m.message ? `: ${m.message}` : ""}).` };
    }
    const why = ci === "none" ? "No CI check started yet." : ci === "unread" ? "No read: a read of the check runs or of the commit status failed, so the train waits." : "CI runs.";
    return { state: "unchanged", ci, detail: why };
  };

  /** This function gives the field `mergedBehind` of a result of settle that merged, and no field for another result. */
  const mergedOf = (s: { state: RepoState; mergedBehind?: number }): Pick<RepoResult, "mergedBehind"> => (s.state === "merged" ? { mergedBehind: s.mergedBehind ?? null } : {});

  /** This function closes a pull request of the train with a comment, marks it as closed by the train and deletes the branch. */
  const closeTrainPr = async (repo: string, pr: Pull, why: string, branch: string = TRAIN_BRANCH): Promise<void> => {
    await gh.request("POST", `${at(repo)}/issues/${pr.number}/comments`, { body: `The release train closes this pull request: ${why}.\n\n${CLAUDE_LINE}` });
    await gh.request("PATCH", `${at(repo)}/pulls/${pr.number}`, { state: "closed", body: `${pr.body ?? ""}\n${CLOSED_MARK}` });
    await gh.request("DELETE", `${at(repo)}/git/refs/heads/${branch}`);
  };

  /** This function finds a pull request of a branch that a person closed with the same changes. The train does not open it again. */
  const declinedPr = async (repo: string, branch: string, fp: string): Promise<Pull | undefined> => {
    const closed = await gh.request<Pull[]>("GET", `${at(repo)}/pulls?state=closed&head=${accountOf(repo)}:${encodeURIComponent(branch)}&per_page=20`);
    return (closed.data ?? []).find((p) => !p.merged_at && !(p.body ?? "").includes(CLOSED_MARK) && bodyFingerprint(p.body) === fp);
  };

  /**
   * This function tells if the branch of an open pull request must start again from the default branch, with a new install.
   * That is so when GitHub cannot merge it, or when it is behind the default branch. A merge of the default branch into the branch is not the fix:
   * it makes the same merge of two lockfiles. A green branch that is behind keeps its build when the rule of behind-merge.ts
   * merges it as it is: then settle merges it.
   */
  const needsRebuild = async (repo: string, existing: Pull | null, defaultBranch: string, branch: string): Promise<boolean> => {
    if (!existing) return false;
    const full = await gh.request<Pull>("GET", `${at(repo)}/pulls/${existing.number}`);
    if (full.data?.mergeable === false) return true;
    const cmp = await compareOf(repo, existing.head.sha, defaultBranch);
    if (!cmp || cmp.behind === 0) return false;
    if (behindPolicy === null || (!isUpdateBranch(branch) && branch !== SYNC_BRANCH)) return true;
    const why = (v: BehindMergeVerdict) => rebuildWhy.set(`${repo}@${branch}`, ` The branch was ${cmp.behind} commit(s) behind ${defaultBranch}. It did not merge as it was [${v.code}]: ${v.reason}.`);
    // A decision of the rule with no read needs no read of the CI either (3 requests).
    const early = behindMergeNoRead(behindPolicy, cmp);
    if (early) {
      why(early);
      return true;
    }
    // A branch whose CI runs waits for its end, as R1 of the candidate rules: a rebuild throws the running CI away. On a
    // repository with long CI (labs) and a default branch that moves, each run of the train threw away the CI again (RT31).
    // A red or stuck CI gets the rebuild. The limit of behind-merge.ts (above) still rebuilds a branch whose merge base is too old.
    const ci = await checksOf(repo, existing.head.sha);
    if (ci.ci === "running" && !ci.stuck) return false;
    if (ci.ci !== "green") return true;
    const v = await behindVerdict(repo, existing, branch, cmp);
    if (v?.merge) return false;
    if (v) why(v);
    return true;
  };

  const prRef = (p: Pull | null) => (p ? { number: p.number, url: p.html_url } : null);

  /**
   * This function opens or updates the pull request of a branch after the work in a clone. It adds the labels, turns on
   * the native auto-merge off, and merges or blocks the pull request from its CI state. The update pull requests and the template sync use it.
   */
  const publish = async (p: {
    common: Pick<RepoResult, "repo" | "private" | "actionId" | "kind" | "wave" | "items" | "needs" | "held">;
    branch: string;
    existing: Pull | null;
    meta: RepoMeta;
    pushed: boolean;
    sha: string | null;
    title: string;
    body: string;
    note: string;
    /** False: the candidate rules decided, so a branch with no push does not go through `settle`. The default is true. */
    settle?: boolean;
    /** A label that the train removes from the pull request after a push: the retry label. */
    removeLabel?: string;
    /**
     * The record of the decision. In the mode `shadow`, settle adds its catch-up push and its held merge. In the mode
     * `one-candidate`, a branch with no new commit gets the cause `skip`.
     */
    record?: DecisionRecord;
  }): Promise<void> => {
    const repo = p.common.repo;
    let pr: Pull;
    let state: RepoState;
    if (p.existing) {
      const existing = p.existing;
      pr = existing;
      state = p.pushed ? "updated" : "unchanged";
      if (p.pushed || existing.body !== p.body || existing.title !== p.title) {
        const upd = await gh.request<Pull>("PATCH", `${at(repo)}/pulls/${existing.number}`, { title: p.title, body: p.body });
        if (upd.data) pr = { ...upd.data, labels: existing.labels ?? [] };
      }
      if (p.pushed) {
        pr = { ...pr, head: { ...pr.head, sha: p.sha ?? pr.head.sha } };
        if (hasLabel(existing, BLOCKED_LABEL)) {
          await gh.request("DELETE", `${at(repo)}/issues/${existing.number}/labels/${encodeURIComponent(BLOCKED_LABEL)}`);
          pr = { ...pr, labels: (pr.labels ?? []).filter((l) => l.name !== BLOCKED_LABEL) };
        }
        if (p.removeLabel && hasLabel(existing, p.removeLabel)) {
          await gh.request("DELETE", `${at(repo)}/issues/${existing.number}/labels/${encodeURIComponent(p.removeLabel)}`);
          const gone = p.removeLabel;
          pr = { ...pr, labels: (pr.labels ?? []).filter((l) => l.name !== gone) };
        }
      }
    } else {
      const made = await gh.request<Pull>("POST", `${at(repo)}/pulls`, { title: p.title, body: p.body, head: p.branch, base: p.meta.default_branch });
      if (!made.data) throw new Error(`GitHub did not open the pull request (HTTP ${made.status}${made.message ? `: ${made.message}` : ""}).`);
      pr = made.data;
      state = "opened";
    }
    await ensureLabels(repo);
    if (!hasLabel(pr, TRAIN_LABEL)) await gh.request("POST", `${at(repo)}/issues/${pr.number}/labels`, { labels: [TRAIN_LABEL] });
    const autoMerge = await disableAutoMerge(pr, repo);
    // A repository with no CI gets no check, so its pull request waits for a CI workflow, not for a later run.
    const how = noCi.has(repo) ? NO_CI_WAIT : "The train merges it on green in a later run.";
    if (state === "opened" || state === "updated") {
      result({ ...p.common, state, pr: prRef(pr), autoMerge, ci: "none", detail: `${how}${p.note}` });
      return;
    }
    if (p.settle === false) {
      // The candidate rules decided a push, but the run pushed no commit: the update or the sync gave no change.
      if (p.record) p.record.cause = "skip";
      result({ ...p.common, state, pr: prRef(pr), autoMerge, ci: null, detail: `The branch has these changes already. ${how}${p.note}` });
      return;
    }
    const s = await settle(repo, pr, p.meta, p.branch);
    if (p.record) {
      p.record.caughtUp = s.caughtUp === true;
      p.record.cause = s.held ?? null;
    }
    result({ ...p.common, state: s.state, pr: prRef(pr), autoMerge, ci: s.ci, detail: s.state === "merged" ? s.detail : `${s.detail} ${how}`, ...mergedOf(s) });
  };

  // The candidate rules (see candidate-policy.ts). The mode `shadow` acts as `strict` and logs the decision of the rules
  // next to the action of the strict rule. The mode `one-candidate` acts on the decision and logs a record of it. The
  // share of the policy selects the repositories of the mode `one-candidate`. The other repositories stay in `shadow`.
  const policy = o.candidatePolicy ?? CANDIDATE_POLICY;
  const nowMs = (o.now ?? new Date()).getTime();
  const reader = candidateReader(gh, accountOf, policy, nowMs, [TRAIN_BRANCH, SYNC_BRANCH], { policy: behindPolicy, sleep });
  const pairs = new Map<string, CandidatePair>();
  const heldPairs = new Map<string, CandidateHeld>();
  const actedCounts = new Map<string, CandidateActed>();
  /** This function gives the mode of the candidate rules for a repository. The share uses the label of the log, so it reads no private name. A private repository can get the mode `one-candidate` outside the share. */
  const modeOf = (repo: string, isPrivate: boolean): CandidateMode => modeFor(policy, label(repo, isPrivate), isPrivate);
  /** This function gives the marks of the candidate rules for the body of a pull request, or null in the mode `strict`. */
  const marksOf = (mode: CandidateMode, attempt: number, items: readonly CandidateItem[] | null, files: readonly CandidateItem[] | null = null): TrailerMarks | null => {
    if (mode === "strict") return null;
    return { lines: markLines({ attempt, ...(items ? { items } : {}), ...(files ? { files } : {}) }), ...(mode === "one-candidate" ? { retryLabel: policy.retryLabel } : {}) };
  };
  /** This function gives the file changes of a sync result for the files mark and the plan of the candidate rules. */
  const filesOfSync = (r: SyncResult): CandidateItem[] | null => syncItems(Object.keys(r.writes), r.removes, r.install);

  /**
   * This function reads the commits of the branch of an open pull request after the default branch. It gives a hold when a
   * commit is of another author, or when GitHub does not list the commits. It gives null when the train can push.
   * A new build from the default branch drops each commit of another author (codeatlas, 11-17), so such a branch waits.
   * A branch with no open pull request gets no read: its commits were in a pull request that a person merged or closed.
   */
  const othersHold = async (repo: string, pr: Pull, defaultBranch: string, mode: CandidateMode): Promise<{ text: string; comment: boolean } | null> => {
    if (!o.author) return null;
    const res = await gh.request<{ ahead_by?: number; commits?: CompareCommit[] }>("GET", `${at(repo)}/compare/${encodeURIComponent(defaultBranch)}...${pr.head.sha}`);
    const others = res.ok && res.data ? otherCommits(res.data, o.author, pr.user ?? null) : null;
    if (others !== null && others.length === 0) return null;
    return { text: othersText(others, defaultBranch, mode === "one-candidate" ? policy.retryLabel : null), comment: others !== null };
  };

  /**
   * This function keeps the branch of an open pull request with no push, for a hold of `othersHold`. It writes one comment
   * for each head of the branch, and it merges the pull request at green CI. It gives the parts of the result. A dry run writes nothing.
   */
  const keepBranch = async (
    repo: string,
    pr: Pull,
    meta: RepoMeta,
    branch: string,
    hold: { text: string; comment: boolean },
    record: DecisionRecord,
  ): Promise<Pick<RepoResult, "state" | "autoMerge" | "ci" | "detail" | "mergedBehind">> => {
    record.cause = "other-commits";
    if (o.dryRun) return { state: "waiting", autoMerge: null, ci: null, detail: hold.text };
    if (hold.comment) {
      const mark = `${OTHERS_MARK} ${pr.head.sha} -->`;
      const seen = await gh.request<{ body?: string }[]>("GET", `${at(repo)}/issues/${pr.number}/comments?per_page=100`);
      // A failed read writes no comment, so a later run does not write a second one.
      if (seen.ok && !(seen.data ?? []).some((c) => (c.body ?? "").includes(mark))) {
        await gh.request("POST", `${at(repo)}/issues/${pr.number}/comments`, { body: `${hold.text}\n\n${mark}\n\n${CLAUDE_LINE}` });
      }
    }
    const autoMerge = await disableAutoMerge(pr, repo);
    const s = await settle(repo, pr, meta, branch);
    record.caughtUp = s.caughtUp === true;
    const state: RepoState = s.state === "unchanged" ? "waiting" : s.state;
    if (state === "merged") record.cause = null;
    return { state, autoMerge, ci: s.ci, detail: `${hold.text} ${s.detail}`, ...mergedOf(s) };
  };

  /**
   * This function gives the `attempt` number for the body after the work of a run. The value `red` is true when the CI of
   * the head before the push failed: only then a push of the same plan counts up.
   */
  const attemptOf = (existing: Pull | null, fp: string, pushed: boolean, act: CandidateDecision | null, red: boolean): number =>
    act && pushed ? (act.attempt ?? 1) : nextAttempt(existing ? { fingerprint: bodyFingerprint(existing.body), attempt: bodyAttempt(existing.body) } : null, fp, pushed, red);
  /**
   * This function reads the facts that the candidate rules need for a branch, and gives their decision. A failed read gives
   * null. With `read` false, it reads no fact: it gives a decision that needs no fact, or `not read`.
   */
  const candidateOf = async (
    kind: CandidateKind,
    t: CandidateTarget & { pr: Pull | null },
    plan: { fingerprint: string; items: CandidateItem[] | null },
    urgent: boolean,
    read = true,
  ): Promise<DecideResult | "not read" | null> => {
    const pr = t.pr;
    const facts: CandidateFacts = {
      kind,
      private: t.private,
      now: nowMs,
      urgent,
      only: o.only?.includes(t.repo) ?? false,
      yieldMaxHours: YIELD_MAX_HOURS,
      plan,
      open: pr
        ? { fingerprint: bodyFingerprint(pr.body), attempt: bodyAttempt(pr.body), items: kind === "sync" ? bodyFiles(pr.body) : bodyItems(pr.body), createdAt: pr.created_at ? Date.parse(pr.created_at) : null, retryLabel: hasLabel(pr, policy.retryLabel) }
        : null,
    };
    if (!read) {
      const step = decide(policy, facts);
      return "decision" in step ? { decision: step.decision, facts, needs: [] } : "not read";
    }
    try {
      return await decideWith(policy, facts, (need) => reader.read(need, t));
    } catch (e) {
      log(`${label(t.repo, t.private)}: the candidate rules did not decide${t.private ? "." : `: ${e instanceof Error ? e.message : String(e)}`}`);
      stopOn(e);
      return null;
    }
  };
  /** This function gives the action of the strict rule from the result of a repository, or null for a result with no such action. */
  const strictAction = (x: RepoResult): CandidateAction | null => {
    if (x.state === "opened" || x.state === "updated") return "push";
    if (x.state === "merged") return "merge";
    if (x.state === "unchanged" || x.state === "blocked" || x.state === "waiting") return "wait";
    if (x.state === "planned") return /^The run (opens|updates)/.test(x.detail) ? "push" : "wait";
    return null;
  };
  /**
   * This function counts the pair of the strict action and the decision of the candidate rules, and logs it. The log of a
   * private repository has its label and no reason. A cause outside the rules can hold a decision. That decision goes to
   * the held counts and not to the pairs. A catch-up merge of settle is a push of the strict rule.
   *
   * A record of the mode `one-candidate` goes to `actedOf`. In that mode, the rules act, so it has no pair to compare.
   */
  const pairOf = (repo: string, isPrivate: boolean, kind: CandidateKind, rec: DecisionRecord, added: readonly RepoResult[]): void => {
    if (rec.mode === "one-candidate") {
      actedOf(repo, isPrivate, kind, rec, added);
      return;
    }
    const d = rec.d;
    if (!d) return;
    const why = (x: CandidateDecision): string => ` by ${x.rule} [${x.code}]${isPrivate ? "" : `: ${x.reason}`}`;
    if (rec.cause !== null) {
      const next: HeldNext = d === "not read" ? d : d.action;
      const key = `${rec.cause}|${next}`;
      const held = heldPairs.get(key) ?? { cause: rec.cause, next, count: 0 };
      held.count += 1;
      heldPairs.set(key, held);
      log(`${label(repo, isPrivate)}: candidate rules (${kind}): held by ${rec.cause} before the rules, candidate ${next}${d === "not read" ? "" : why(d)}.`);
      return;
    }
    if (d === "not read") return;
    const last = added[added.length - 1];
    const today = rec.caughtUp ? "push" : last ? strictAction(last) : null;
    if (!today) return;
    const key = `${today}|${d.action}|${d.rule}|${d.code}`;
    const pair = pairs.get(key) ?? { today, next: d.action, rule: d.rule, code: d.code, count: 0 };
    pair.count += 1;
    pairs.set(key, pair);
    log(`${label(repo, isPrivate)}: candidate rules (${kind}): strict ${today}, candidate ${d.action}${why(d)}.`);
  };
  /**
   * This function counts the decision that the run applied in the mode `one-candidate`, and logs it. The result is the
   * state of the last result that the step added. The log of a private repository has its label and no reason.
   */
  const actedOf = (repo: string, isPrivate: boolean, kind: CandidateKind, rec: DecisionRecord, added: readonly RepoResult[]): void => {
    const d = rec.d;
    const last = added[added.length - 1];
    if (!d || !last) return;
    const row: CandidateActed =
      d === "not read"
        ? { action: d, rule: null, code: null, held: null, state: last.state, count: 0 }
        : { action: d.action, rule: d.rule, code: d.code, held: rec.cause, state: last.state, count: 0 };
    const key = `${row.action}|${row.rule}|${row.code}|${row.held}|${row.state}`;
    const count = actedCounts.get(key) ?? row;
    count.count += 1;
    actedCounts.set(key, count);
    const at = `${label(repo, isPrivate)}: candidate rules (${kind}): acted`;
    if (d === "not read") {
      log(`${at} not read, result ${row.state}.`);
      return;
    }
    log(`${at} ${d.action} by ${d.rule} [${d.code}], result ${row.state}${row.held ? `, held by ${row.held}` : ""}${isPrivate ? "" : `: ${d.reason}`}.`);
  };
  type Common = Omit<RepoResult, "state" | "pr" | "autoMerge" | "ci" | "detail">;
  /**
   * This function applies a decision of the candidate rules that is not a push: a wait or a merge. When GitHub refuses the
   * merge of a candidate that is behind, the candidate is stale (R2) in the same run. The function then gives the next
   * decision when it is a push. Else it gives null, and the result of the repository is in the report. The function writes
   * the last decision into `record`, with the cause outside the rules that stopped it.
   */
  const settleCandidate = async (common: Common, t: CandidateTarget & { pr: Pull | null }, meta: RepoMeta, dr: DecideResult, record: DecisionRecord): Promise<CandidateDecision | null> => {
    const repo = common.repo;
    const pr = t.pr;
    const d = dr.decision;
    const ci = dr.facts.ci?.state ?? null;
    if (o.dryRun) {
      const what = !pr ? "The run waits" : d.action === "merge" ? `The run merges PR #${pr.number}` : `The run keeps PR #${pr.number}`;
      result({ ...common, state: "planned", pr: prRef(pr), autoMerge: null, ci, detail: `${what}: ${d.reason}.` });
      return null;
    }
    if (!pr) {
      result({ ...common, state: "waiting", paced: true, pr: null, autoMerge: null, ci: null, detail: `${d.reason}.` });
      return null;
    }
    const autoMerge = await disableAutoMerge(pr, repo);
    if (d.action === "wait") {
      // A red candidate keeps the blocked label, as in the strict rule.
      const failed = ci === "failed";
      if (failed && !hasLabel(pr, BLOCKED_LABEL)) await gh.request("POST", `${at(repo)}/issues/${pr.number}/labels`, { labels: [BLOCKED_LABEL] });
      await tellWait(repo, pr, d);
      result({ ...common, state: failed ? "blocked" : "unchanged", pr: prRef(pr), autoMerge, ci, detail: `${d.reason}.` });
      return null;
    }
    // A change of a workflow file waits for the release runs of the default branch, as in settle.
    const main = meta.default_branch;
    const cmp = await reader.compare(repo, pr.head.sha, main);
    if (cmp === null || cmp.cut || cmp.files.some((f) => f.startsWith(WORKFLOWS_DIR))) {
      const runs = await releaseRunsOpen(repo, main);
      if (runs === null || runs > 0) {
        const why = runs === null ? `GitHub did not list the release runs of ${main}` : `${runs} release run(s) of ${main} are not done`;
        record.cause = "release-run";
        result({ ...common, state: "unchanged", pr: prRef(pr), autoMerge, ci, detail: `CI is green, but the branch can change workflow files and ${why}. The train merges after the release, so GitHub does not refuse its tag.` });
        return null;
      }
    }
    const hold = await releaseHold(repo, pr.head.sha);
    if (hold !== null) {
      record.cause = "release-check";
      result({ ...common, state: "unchanged", pr: prRef(pr), autoMerge, ci, detail: hold });
      return null;
    }
    // A list of files that GitHub did not give can hide a file of a gate, so each gate counts.
    const gate = await gateHold(repo, pr.head.sha, main, cmp?.files ?? [], cmp === null || cmp.cut);
    if (gate !== null) {
      record.cause = "merge-gate";
      result({ ...common, state: "unchanged", pr: prRef(pr), autoMerge, ci, detail: gate });
      return null;
    }
    const m = await gh.request("PUT", `${at(repo)}/pulls/${pr.number}/merge`, { merge_method: mergeMethod(meta), sha: pr.head.sha });
    if (m.ok) {
      const note = dr.facts.behind !== 0 ? await labelBehind(repo, pr) : "";
      await gh.request("DELETE", `${at(repo)}/git/refs/heads/${t.branch}`);
      result({ ...common, state: "merged", pr: prRef(pr), autoMerge, ci, detail: `The train merged the pull request: ${d.reason}.${note}`, mergedBehind: dr.facts.behind ?? null });
      return null;
    }
    const failed = `the merge failed (HTTP ${m.status}${m.message ? `: ${m.message}` : ""})`;
    if (dr.facts.behind === null || (dr.facts.behind ?? 0) > 0) {
      try {
        const next = await decideWith(policy, { ...dr.facts, mergeRefused: true }, (need) => reader.read(need, t));
        // The record has the second decision: the decision that counts is the last one of the run.
        record.d = next.decision;
        record.facts = next.facts;
        if (next.decision.action === "push") return next.decision;
        record.cause = "merge-failed";
        await tellWait(repo, pr, next.decision);
        result({ ...common, state: "unchanged", pr: prRef(pr), autoMerge, ci, detail: `CI is green, but ${failed}. ${next.decision.reason}.` });
        return null;
      } catch {
        // The result below tells the failed merge.
      }
    }
    record.cause = "merge-failed";
    result({ ...common, state: "unchanged", pr: prRef(pr), autoMerge, ci, detail: `CI is green, but ${failed}.` });
    return null;
  };
  /**
   * This function reads the decision of the candidate rules for a branch in the modes `shadow` and `one-candidate`. In the
   * mode `one-candidate`, it applies a wait or a merge, and gives a push for the caller. The value `done` is true when the
   * result of the repository is in the report. In the mode `shadow`, `held` names a cause outside the rules that holds a
   * branch with no candidate. Then the run reads no fact for the branch.
   *
   * In both modes, `record` gets the mode and the decision. In the mode `one-candidate`, a failed read gives the decision
   * `not read`.
   */
  const candidateStep = async (
    mode: CandidateMode,
    kind: CandidateKind,
    common: Common,
    t: CandidateTarget & { pr: Pull | null },
    meta: RepoMeta,
    plan: { fingerprint: string; items: CandidateItem[] | null },
    urgent: boolean,
    record: DecisionRecord,
    held: HeldCause | null = null,
  ): Promise<{ act: CandidateDecision | null; done: boolean }> => {
    if (mode === "strict") return { act: null, done: false };
    record.mode = mode;
    if (mode === "shadow") {
      const decided = await candidateOf(kind, t, plan, urgent, !(held !== null && t.pr === null));
      record.d = decided === "not read" ? decided : (decided?.decision ?? null);
      record.facts = decided === "not read" ? null : (decided?.facts ?? null);
      return { act: null, done: false };
    }
    const decided = await candidateOf(kind, t, plan, urgent);
    if (decided === "not read" || !decided) {
      record.d = "not read";
      result({ ...common, state: "error", pr: prRef(t.pr), autoMerge: null, ci: null, detail: "The candidate rules did not read their facts. A later run tries again." });
      return { act: null, done: true };
    }
    record.d = decided.decision;
    record.facts = decided.facts;
    const act = decided.decision.action === "push" ? decided.decision : await settleCandidate(common, t, meta, decided, record);
    return { act, done: act === null };
  };

  const pacing = o.maxPushes !== undefined || o.runnersBusy !== undefined;
  /** A queue item of the run, with the work that it does in its turn. */
  type Turn = QueueItem & { run: () => Promise<void> };
  /**
   * This function gives the time of the last push of each open pull request of the train. That time is the committer date
   * of its head commit. A label, a comment or a body edit changes `updated_at` but not this time. Thus an edit with no push
   * keeps the place of the pull request in the order. When the commit is not readable, the time is `updated_at`.
   */
  /** This function gives the committer date of a commit, or undefined when the commit is not readable. */
  const commitDate = async (repo: string, sha: string): Promise<string | undefined> => {
    const res = await gh.request<{ commit?: { committer?: { date?: string } } }>("GET", `${at(repo)}/commits/${sha}`);
    return res.data?.commit?.committer?.date;
  };
  /** This function gives the time of the last push of a pull request: the committer date of its head, else `updated_at`. */
  const pushTime = async (repo: string, pr: Pull): Promise<string | undefined> => (await commitDate(repo, pr.head.sha)) ?? pr.updated_at;
  const pushedAt = async (prs: Map<string, Pull>): Promise<Map<string, string | undefined>> => {
    const times = new Map<string, string | undefined>();
    await pool([...prs], o.concurrency ?? 6, async ([repo, pr]) => {
      times.set(repo, await pushTime(repo, pr));
    });
    return times;
  };
  /** This function gives a time in milliseconds, as `longestWaitFirst` orders it: no time, or one that does not parse, goes first. */
  const waitMs = (t: string | undefined): number => {
    const ms = t === undefined ? Number.NaN : Date.parse(t);
    return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
  };
  /** The start of the run. A new item with no known start of its need waits from it. */
  const runStart = (o.now ?? new Date()).toISOString();
  const slot = Math.floor((o.now ?? new Date()).getTime() / RUN_MS);
  let pushes = 0;
  /**
   * This function gives the reason why a push to a repository waits for the limit of pushes, or null when it can push. The
   * limit protects the shared runners, so it holds only a push that starts CI (refer to `startsCi`).
   */
  const limitWait = (repo: string, writesWorkflow = false): string | null =>
    startsCi(repo, writesWorkflow) && o.maxPushes !== undefined && pushes >= o.maxPushes ? `This run pushed ${pushes} branches, the most of one run, because the runners are shared. A later run pushes this one.` : null;
  /** This function counts a push in the limit of the run. A push that starts no CI run does not count. */
  const countPush = (repo: string, writesWorkflow = false): void => {
    if (startsCi(repo, writesWorkflow)) pushes += 1;
  };
  /**
   * This map holds the merges of the default branch into labeled pull requests in the queue of this run. The key is
   * `repo#number`, and the value is the outcome of the merge. The function catchUp gives its text later, with no second merge.
   */
  const caught = new Map<string, CaughtUp>();
  let startFallbacks = 0;
  /** This function gives the reason why a sync push waits for the busy runners, or null when it can push. */
  const busyWait = async (repo: string): Promise<string | null> => {
    if (!o.runnersBusy) return null;
    const busy = await o.runnersBusy(repo);
    const limit = o.busyLimit ?? BUSY_LIMIT;
    return busy !== null && busy >= limit ? `${busy} jobs run on the runners of the account, and a sync push waits at ${limit} or more. A later run pushes this one.` : null;
  };
  // Only a public name counts: GitHub shows the input of a run, so a private name must not change what a run does.
  const publicPackages = new Set(o.plan.nodes.filter((n) => n.kind === "package" && !n.repoPrivate).map((n) => n.name));
  const urgentNames = new Set((o.urgent ?? []).filter((n) => publicPackages.has(n)));
  // The security updates that no person named. The requests hold only public names, as the urgent names do.
  const fixesOf = new Map<string, SecurityFix[]>();
  const coveredOf = new Map<string, SecurityFix[]>();
  let security: SecurityReport | null = null;
  if (o.advisories) {
    const deps = new Set(sel.ready.flatMap((u) => u.items.map((i) => i.dep)));
    const targets = o.plan.nodes.filter((n) => n.kind === "package" && !n.repoPrivate && deps.has(n.name)).map((n) => ({ package: n.name, repo: `${accountOf(n.repo)}/${n.repo}` }));
    const read = targets.length > 0 ? await o.advisories(targets) : { ranges: [], failed: 0, unreadable: 0 };
    for (const u of sel.ready) {
      const { fixes, covered } = securityChanges(u.items, read.ranges);
      if (fixes.length > 0) fixesOf.set(u.actionId, fixes);
      if (covered.length > 0) coveredOf.set(u.actionId, covered);
    }
    // The report is public, so it has the changes of public repositories only. The counts have all the updates.
    const shown = (of: ReadonlyMap<string, SecurityFix[]>): SecurityFix[] => {
      const changes = sel.ready.filter((u) => !u.private).flatMap((u) => of.get(u.actionId) ?? []);
      return [...new Map(changes.map((f) => [`${f.dep}|${f.from}|${f.to}`, f])).values()];
    };
    const reasons = shown(fixesOf);
    const advisories = [...new Set(reasons.flatMap((f) => f.advisories.map((a) => a.id)))].sort();
    security = {
      packages: new Set(targets.map((t) => t.package)).size,
      updates: fixesOf.size,
      advisories,
      reasons,
      coveredUpdates: coveredOf.size,
      covered: shown(coveredOf),
      failed: read.failed,
      unreadable: read.unreadable,
    };
    if (fixesOf.size > 0) log(`Security updates that the train found: ${fixesOf.size}${advisories.length > 0 ? ` (${advisories.join(", ")})` : ""}. They go first.`);
    if (read.failed > 0) log(`::warning::The run did not read ${read.failed} lists of advisories, so a security update can wait its usual time.`);
  }
  const isUrgent = (u: RepoUpdate): boolean => fixesOf.has(u.actionId) || u.items.some((i) => urgentNames.has(i.dep));
  // The same rule for the first list: the log of a run is public, so a private name must not change what a run does.
  const fullName = (repo: string): string => `${accountOf(repo)}/${repo}`;
  const firstRepos = new Set(o.plan.repos.filter((r) => !r.private && (o.first ?? []).includes(fullName(r.name))).map((r) => r.name));
  const isFirst = (repo: string): boolean => firstRepos.has(repo);
  // A count only: the log of a run is public.
  if (pacing && noCi.size > 0) log(`${noCi.size === 1 ? "1 repository" : `${noCi.size} repositories`} of the plan have no CI workflow: their pushes are outside the limit of pushes, and their pull requests do not merge.`);
  if (pacing && (o.first ?? []).length > 0) {
    const names = [...firstRepos].map(fullName).sort();
    const other = (o.first ?? []).length - names.length;
    log(`The first list puts ${names.length === 0 ? "no repository" : names.join(", ")} first in the queue.${other > 0 ? ` The names of the list that are not a public repository of the plan have no effect: ${other}.` : ""}`);
  }
  /**
   * This function tells if the open pull request of a queue item finishes work in flight. Its CI is green and it is behind
   * its base (refer to `queueOrder`). It reads the compare first (one request). It reads the CI (three requests) only for a
   * branch that is behind. With no pace, the run does not order the queue, so the function reads nothing.
   */
  const finishes = async (repo: string, pr: Pull | undefined): Promise<boolean> => {
    if (!pacing || pr === undefined) return false;
    const cmp = await compareOf(repo, pr.head.sha, pr.base.ref);
    if (cmp === null || cmp.behind === 0) return false;
    return (await ciOf(repo, pr.head.sha)) === "green";
  };

  /**
   * This function merges each open pull request with the label MERGE_LABEL in a repository of the plan, through settle.
   * It takes only a branch of the same repository on the default branch. It does not delete the branch, because the
   * branch is not of the train. A Renovate branch that is behind gets a tick in its rebase box, so Renovate rebases it and CI runs again.
 * Another branch that is behind gets the default branch merged in by settle.
   */
  const mergeLabeled = async (): Promise<void> => {
    const items = await findLabeled();
    if (items === null) return;
    for (const { repo, number } of items) {
      const base0 = { repo, actionId: `merge:${repo}#${number}`, kind: MERGE_KIND, wave: null, items: 0, autoMerge: "train" as const };
      try {
        const meta = await metaOf(repo);
        const pr = (await gh.request<Pull>("GET", `${at(repo)}/pulls/${number}`)).data;
        if (!pr || pr.state !== "open") continue;
        const main = meta?.default_branch ?? "main";
        // A branch of a fork has a name that can match a branch of this repository, and a merge into another base is not a release path.
        if (pr.head.repo?.full_name !== `${accountOf(repo)}/${repo}` || pr.base.ref !== main || pr.draft) {
          result({ ...base0, state: "skipped", pr: prRef(pr), ci: null, detail: `The train merges only a branch of this repository into ${main}, and not a draft.` });
          continue;
        }
        if (o.dryRun) {
          result({ ...base0, state: "planned", pr: prRef(pr), ci: null, detail: "The run merges the pull request when CI is green." });
          continue;
        }
        await disableAutoMerge(pr, repo);
        const s = await settle(repo, pr, meta, pr.head.ref, false);
        let detail = s.detail;
        if ((s.behind ?? 0) > 0) {
          const body = pr.body ?? "";
          // settle merges the default branch into a branch with no rebase box.
          if (body.includes(RENOVATE_REBASE_BOX)) {
            const r = await gh.request("PATCH", `${at(repo)}/pulls/${pr.number}`, { body: body.replace(RENOVATE_REBASE_BOX, "- [x] <!-- rebase-check -->") });
            detail += r.ok ? " The train ticked the rebase box, so Renovate rebases the branch." : ` The tick of the rebase box failed (HTTP ${r.status}).`;
          }
        }
        result({ ...base0, state: s.state, pr: prRef(pr), ci: s.ci, detail, ...mergedOf(s) });
      } catch (e) {
        result({ ...base0, state: "error", pr: null, ci: null, detail: e instanceof Error ? e.message : String(e) });
        stopOn(e);
      }
    }
  };

  /** This function finds the open pull requests with the label MERGE_LABEL in the repositories of the plan. It searches one time in a run. */
  let labeled: Promise<{ repo: string; number: number }[] | null> | undefined;
  const findLabeled = (): Promise<{ repo: string; number: number }[] | null> =>
    (labeled ??= (async () => {
      // One search for each account: the search of an account takes the token of that account.
      const items: { number: number; repository_url: string }[] = [];
      for (const account of accounts) {
        const q = `user:${account} is:pr is:open label:${MERGE_LABEL}`;
        const found = await gh.request<{ items?: { number: number; repository_url: string }[] }>("GET", `/search/issues?per_page=100&q=${encodeURIComponent(q)}`);
        if (!found.ok || !found.data) {
          log(`GitHub did not search the pull requests with the label ${MERGE_LABEL} (HTTP ${found.status}).`);
          return null;
        }
        items.push(...(found.data.items ?? []));
      }
      const inScan = new Set(scan);
      return items.map((i) => ({ repo: i.repository_url.split("/").pop() ?? "", number: i.number })).filter((i) => inScan.has(i.repo));
    })());
  /**
   * The backstop of behind-merge.ts. One search for each account finds the merged pull requests with the label BEHIND_LABEL
   * and without the label REVERTED_LABEL. The CI of each merge commit decides (backstopAction). A red merge commit on a
   * green first parent gets a revert pull request, the label REVERTED_LABEL and a comment. The train does not merge the
   * revert: a person reads the cause first. A green merge commit, a red one on a red parent, and a merge older than the
   * window lose the label BEHIND_LABEL. A merge commit with CI that runs, or with no read, waits for a later run.
   */
  const backstop = async (policy: BehindMergePolicy): Promise<void> => {
    const items: { number: number; repository_url: string }[] = [];
    for (const account of accounts) {
      const q = `user:${account} is:pr is:merged label:${BEHIND_LABEL} -label:${REVERTED_LABEL}`;
      const found = await gh.request<{ items?: { number: number; repository_url: string }[] }>("GET", `/search/issues?per_page=100&q=${encodeURIComponent(q)}`);
      if (!found.ok || !found.data) {
        log(`GitHub did not search the pull requests with the label ${BEHIND_LABEL} (HTTP ${found.status}), so the backstop reads them in a later run.`);
        return;
      }
      items.push(...(found.data.items ?? []));
    }
    const inScan = new Set(scan);
    for (const item of items) {
      const repo = item.repository_url.split("/").pop() ?? "";
      if (!inScan.has(repo)) continue;
      const base0 = { repo, actionId: `backstop:${repo}#${item.number}`, kind: BACKSTOP_KIND, wave: null, items: 0, autoMerge: null };
      const name = label(repo, privateOf.get(repo) ?? true);
      try {
        const pr = (await gh.request<Pull & { merge_commit_sha?: string | null }>("GET", `${at(repo)}/pulls/${item.number}`)).data;
        // A search result can be old: the backstop acts only on a merged pull request that has the label now.
        if (!pr?.merged_at || !pr.merge_commit_sha || !hasLabel(pr, BEHIND_LABEL) || hasLabel(pr, REVERTED_LABEL)) continue;
        const sha = pr.merge_commit_sha;
        const merge: CommitCi = await ciOf(repo, sha);
        let parent: CommitCi = "unread";
        if (merge === "failed") {
          const first = (await gh.request<{ parents?: { sha: string }[] }>("GET", `${at(repo)}/commits/${sha}`)).data?.parents?.[0]?.sha;
          if (first) parent = await ciOf(repo, first);
        }
        const ageDays = ((o.now ?? new Date()).getTime() - Date.parse(pr.merged_at)) / 86_400_000;
        const action = backstopAction(policy, merge, parent, ageDays);
        if (action === "wait") continue;
        if (action !== "revert") {
          if (!o.dryRun) await gh.request("DELETE", `${at(repo)}/issues/${pr.number}/labels/${encodeURIComponent(BEHIND_LABEL)}`);
          log(`${name}: the backstop of PR #${pr.number}: ${action}.`);
          continue;
        }
        const short = sha.slice(0, 7);
        if (o.dryRun) {
          result({ ...base0, state: "planned", pr: prRef(pr), ci: "failed", detail: `The push CI of the merge commit ${short} of #${pr.number} is red, and its parent was green. The run opens a revert pull request.` });
          continue;
        }
        // The label goes first: the search leaves out a pull request with it, so no later run opens a second revert.
        const marked = await gh.request("POST", `${at(repo)}/issues/${pr.number}/labels`, { labels: [REVERTED_LABEL] });
        if (!marked.ok) {
          result({ ...base0, state: "error", pr: prRef(pr), ci: "failed", detail: `The push CI of the merge commit ${short} of #${pr.number} is red, but the label ${REVERTED_LABEL} failed (HTTP ${marked.status}). A later run tries again.` });
          continue;
        }
        const body = `The release train merged #${pr.number} while the branch was behind the default branch. The push CI of its merge commit ${short} is red, and the CI of its parent was green. This pull request reverts it. The train does not merge it: read the cause first.\n\n${CLAUDE_LINE}`;
        const made = await gh.graphql<{ revertPullRequest?: { revertPullRequest?: { number: number; url: string } | null } | null }>(
          "mutation($id: ID!, $title: String!, $body: String!) { revertPullRequest(input: { pullRequestId: $id, title: $title, body: $body }) { revertPullRequest { number url } } }",
          { id: pr.node_id, title: `Revert "${pr.title}"`, body },
          accountOf(repo),
        );
        const revert = made.data?.revertPullRequest?.revertPullRequest ?? null;
        if (!revert) {
          // No revert: the label goes again, so a later run tries again.
          await gh.request("DELETE", `${at(repo)}/issues/${pr.number}/labels/${encodeURIComponent(REVERTED_LABEL)}`);
          result({ ...base0, state: "error", pr: prRef(pr), ci: "failed", detail: `The push CI of the merge commit ${short} of #${pr.number} is red, but GitHub did not open the revert${made.errors.length ? ` (${made.errors.join("; ")})` : ""}. A later run tries again.` });
          continue;
        }
        await gh.request("DELETE", `${at(repo)}/issues/${pr.number}/labels/${encodeURIComponent(BEHIND_LABEL)}`);
        await gh.request("POST", `${at(repo)}/issues/${pr.number}/comments`, { body: `The push CI of the merge commit ${short} is red, and the CI of its parent was green. The release train opened the revert #${revert.number}.\n\n${CLAUDE_LINE}` });
        result({ ...base0, state: "opened", pr: { number: revert.number, url: revert.url }, ci: "failed", detail: `The push CI of the merge commit ${short} of #${pr.number} is red, and its parent was green. The train opened the revert #${revert.number}. A person reads the cause and merges it.` });
      } catch (e) {
        result({ ...base0, state: "error", pr: null, ci: null, detail: e instanceof Error ? e.message : String(e) });
        stopOn(e);
      }
    }
  };
  const metas = new Map<string, RepoMeta | null>();
  const metaOf = async (repo: string): Promise<RepoMeta | null> => {
    if (!metas.has(repo)) metas.set(repo, (await gh.request<RepoMeta>("GET", `${at(repo)}`)).data);
    return metas.get(repo) ?? null;
  };

  /**
   * This function gives a queue item for each labeled pull request that settle merges `main` into in this run. It reads
   * the same facts as mergeLabeled, settle and catchUp. The branch is green and behind the default branch, and it is of
   * the same repository. It has no Renovate rebase box and no conflict, and no run of another branch is open. Its key is
   * the time of the last push of the head. It inherits the waits of the actions that wait for the release of its repository. An item that the run does not use (the facts changed) costs at most one push.
   * Each item is green and behind, so it finishes work in flight and goes before the other items (refer to `queueOrder`).
   */
  const catchUps = async (tie0: number, inherit: (own: number, start: readonly string[]) => number): Promise<Turn[]> => {
    if (o.maxPushes === undefined || o.dryRun) return [];
    const items: Turn[] = [];
    for (const { repo, number } of (await findLabeled()) ?? []) {
      const meta = await metaOf(repo);
      const main = meta?.default_branch ?? "main";
      const pr = (await gh.request<Pull>("GET", `${at(repo)}/pulls/${number}`)).data;
      if (!pr || pr.state !== "open" || pr.draft || pr.base.ref !== main || pr.head.repo?.full_name !== `${accountOf(repo)}/${repo}`) continue;
      if ((pr.body ?? "").includes(RENOVATE_REBASE_BOX) || pr.mergeable === false || pr.mergeable_state === "dirty") continue;
      if ((await ciOf(repo, pr.head.sha)) !== "green") continue;
      const ageHours = pr.created_at ? ((o.now ?? new Date()).getTime() - Date.parse(pr.created_at)) / 3_600_000 : 0;
      if (ageHours < YIELD_MAX_HOURS && (await otherRuns(repo, pr.head.ref, meta)) > 0) continue;
      const cmp = await compareOf(repo, pr.head.sha, main);
      if (cmp === null || cmp.behind === 0) continue;
      const releases = o.plan.actions.filter((a) => a.repo === repo && a.kind === "release").map((a) => a.id);
      const key = `${repo}#${number}`;
      items.push({
        at: inherit(waitMs(await pushTime(repo, pr)), releases),
        tie: tie0 + items.length,
        finish: true,
        first: isFirst(repo),
        run: async () => void caught.set(key, await catchUp(repo, pr, main)),
      });
    }
    return items;
  };

  // 0. Split the update of each repository whose CI is red, or whose breaking steps are apart already (break-apart.ts).
  if (o.breakApart) sel.ready = await splitReady();
  const branches = new Set(sel.ready.flatMap((u) => (u.breaking ? [`${u.repo}@${u.breaking.branch}`] : [])));
  const waits = new Set(sel.waiting.map((w) => w.repo));

  // 1. Close each open pull request of the train that the plan no longer needs. A plan with a skipped repository is not complete, so
  // it closes none: the update can be for a package of that repository.
  const complete = (o.skipped ?? 0) === 0;
  for (const [repo, prs] of complete ? opened.breaking : []) {
    for (const pr of prs) {
      if (branches.has(`${repo}@${pr.head.ref}`) || waits.has(repo)) continue;
      const base0 = { repo, actionId: null, kind: null, wave: null, items: 0, pr: prRef(pr), autoMerge: null, ci: null };
      if (!o.dryRun) await closeTrainPr(repo, pr, "the plan has no such breaking step for this repository now", pr.head.ref);
      result({ ...base0, state: "closed", detail: o.dryRun ? "The run closes this pull request: the plan has no such breaking step." : "The plan has no such breaking step for the repository." });
    }
  }
  for (const [repo, pr] of complete ? open : []) {
    if (sel.needed.has(repo)) continue;
    if (o.dryRun) {
      result({ repo, actionId: null, kind: null, wave: null, state: "closed", items: 0, pr: { number: pr.number, url: pr.html_url }, autoMerge: null, ci: null, detail: "The run closes this pull request: the plan has no update for the repository." });
      continue;
    }
    await closeTrainPr(repo, pr, "the plan has no update for this repository now");
    result({ repo, actionId: null, kind: null, wave: null, state: "closed", items: 0, pr: { number: pr.number, url: pr.html_url }, autoMerge: null, ci: null, detail: "The plan has no update for the repository." });
  }

  // In a plan that is not complete, such a pull request stays as it is. The skipped repository can have a release in flight
  // that holds its ranges, so the run does not merge it. The report names it.
  for (const [repo, prs] of complete ? [] : [...[...open].map(([name, pr]) => [name, [pr]] as const), ...opened.breaking]) {
    for (const pr of prs) {
      if (pr === open.get(repo) ? sel.needed.has(repo) : branches.has(`${repo}@${pr.head.ref}`) || waits.has(repo)) continue;
      result({ repo, actionId: null, kind: null, wave: null, state: "waiting", items: 0, pr: prRef(pr), autoMerge: null, ci: null, detail: "The plan is not complete, because the reads of a repository failed. It has no update for this pull request, so the pull request waits for a complete plan." });
    }
  }

  // 2. The adoptions that wait for a release. An open pull request of the train in such a repository still merges on green,
  // except when a release in flight holds its ranges.
  for (const w of sel.waiting) {
    const pr = open.get(w.repo);
    const base0 = { repo: w.repo, private: w.private, actionId: w.actionId, kind: null, wave: w.wave, items: 0, autoMerge: null };
    if (pr && !o.dryRun && w.holdsOpen !== true) {
      const meta = (await gh.request<RepoMeta>("GET", `${at(w.repo)}`)).data;
      await disableAutoMerge(pr, w.repo);
      const s = await settle(w.repo, pr, meta);
      result({ ...base0, state: s.state === "unchanged" ? "waiting" : s.state, pr: { number: pr.number, url: pr.html_url }, ci: s.ci, detail: `${s.detail} The rest of the update waits for ${w.dependsOn.join(", ") || "npm"}.`, ...mergedOf(s) });
      continue;
    }
    result({ ...base0, state: "waiting", pr: pr ? { number: pr.number, url: pr.html_url } : null, ci: null, detail: `It waits for ${w.dependsOn.join(", ") || "the target versions on npm"}.` });
  }

  // An open pull request of a breaking step in a repository that waits: it merges on green too, with the same exception.
  for (const w of sel.waiting) {
    if (o.dryRun || w.holdsOpen === true) continue;
    for (const pr of opened.breaking.get(w.repo) ?? []) {
      await disableAutoMerge(pr, w.repo);
      const s = await settle(w.repo, pr, await metaOf(w.repo), pr.head.ref);
      result({ repo: w.repo, private: w.private, actionId: w.actionId, kind: null, wave: w.wave, items: 0, autoMerge: null, state: s.state === "unchanged" ? "waiting" : s.state, pr: prRef(pr), ci: s.ci, detail: s.detail, ...mergedOf(s) });
    }
  }

  // 3 and 4. The adoptions of the current wave, the template sync and the merges of main into labeled pull requests. One
  // limit covers all of them, so with a pace they are in one queue with one key: the effective wait (see `inheritedWait`).
  // The wait of an action is the time of the last push of the open pull request of the train in its repository. An urgent
  // update goes first and does not count in the limit. A push that finishes a green pull request goes before new work.
  const trainPushed = pacing ? await pushedAt(open) : new Map<string, string | undefined>();
  const breakPushed = new Map<string, string | undefined>();
  if (pacing) for (const [repo, prs] of opened.breaking) for (const pr of prs) breakPushed.set(`${repo}@${pr.head.ref}`, await pushTime(repo, pr));
  const dependentsOf = new Map<string, string[]>();
  for (const a of o.plan.actions) for (const d of a.dependsOn) dependentsOf.set(d, [...(dependentsOf.get(d) ?? []), a.id]);
  const actionRepo = new Map(o.plan.actions.map((a) => [a.id, a.kind === "release" ? null : a.repo]));
  const waitOf = (id: string): number | undefined => {
    const repo = actionRepo.get(id);
    const t = repo ? trainPushed.get(repo) : undefined;
    const ms = t === undefined ? Number.NaN : Date.parse(t);
    return Number.isNaN(ms) ? undefined : ms;
  };
  const inherit = (own: number, start: readonly string[]): number => inheritedWait(own, start, dependentsOf, waitOf);
  const updates = await updateQueue();
  const syncs = o.sync ? await syncQueue(o.sync, updates.length) : [];
  const merges = await catchUps(updates.length + syncs.length, inherit);
  const queue = [...updates, ...syncs, ...merges];
  for (const item of pacing ? queueOrder(queue) : queue) await item.run();

  /**
   * This function gives a queue item for each adoption of the current wave: one branch and one pull request for each
   * repository. With a pace, a repository whose push must wait gets no clone. An open pull request still merges on green,
   * or gets the blocked label.
   */
  async function updateQueue(): Promise<Turn[]> {
    // A ready adoption waits for no action, so it is in wave 0, and the pace cannot put a later wave first. An adoption that
    // another action waits for inherits the wait of that action, so it goes first when the action waited long.
    // An update with no open pull request waits from the start of its need, so its key does not renew in each run.
    const list = pacing ? rotate(sel.ready, slot) : sel.ready;
    const finishing = await pool(list, o.concurrency ?? 6, (u) => (isUrgent(u) ? Promise.resolve(true) : finishes(u.repo, openFor(u))));
    return list.map((u, tie) => {
      const need = pacing ? o.needSince?.(u) : undefined;
      const pushed = u.breaking ? breakPushed.get(`${u.repo}@${u.breaking.branch}`) : trainPushed.get(u.repo);
      if (pacing && pushed === undefined && need === undefined && !isUrgent(u)) {
        startFallbacks++;
        log(`${label(u.repo, u.private)}: the start of the need is not known, so the update waits from the start of this run.`);
      }
      return {
        at: isUrgent(u) ? Number.NEGATIVE_INFINITY : inherit(waitMs(pushed ?? need ?? runStart), [u.actionId]),
        tie,
        finish: finishing[tie] === true,
        first: isFirst(u.repo),
        run: () => updateOne(u),
      };
    });
  }

  /**
   * This function splits each ready update whose breaking steps go apart. The order of the parts is the update with no
   * break first, so its push does not wait behind a break. A commit of another author on the red update branch keeps the
   * update whole: that person repairs the update as it is.
   */
  async function splitReady(): Promise<RepoUpdate[]> {
    const sets = moveSets(o.plan.nodes.filter((n) => n.kind === "package").map((n) => n.name), o.plan.edges);
    const out: RepoUpdate[] = [];
    for (const u of sel.ready) {
      const pr = open.get(u.repo) ?? null;
      const apart = opened.breaking.get(u.repo) ?? [];
      const why = goesApart({ update: pr, breaking: apart.length });
      const parts = why === null ? [u] : splitBreaking(u, sets, new Set(apart.map((p) => p.head.ref)));
      if (parts.length > 1 && why === "red" && pr !== null) {
        const meta = await metaOf(u.repo);
        if ((await othersHold(u.repo, pr, meta?.default_branch ?? "main", modeOf(u.repo, u.private))) !== null) {
          log(`${label(u.repo, u.private)}: the update is red, and its branch has a commit of another author, so its breaking steps stay in it.`);
          out.push(u);
          continue;
        }
      }
      if (parts.length > 1) log(`${label(u.repo, u.private)}: ${parts.filter((p) => p.breaking).length} breaking step(s) go apart, because ${why === "red" ? "the CI of the update failed" : "they are apart since an earlier run"}.`);
      out.push(...parts);
    }
    return out;
  }

  /**
   * This function reads the break sections of the changelogs for the pull request of a breaking step. A public
   * repository gets no text of a private package. A changelog that is not readable gives no text, and stops nothing.
   */
  async function breakNotes(u: RepoUpdate): Promise<BreakNote[]> {
    const notes: BreakNote[] = [];
    if (!u.breaking) return notes;
    for (const dep of u.breaking.deps) {
      const item = u.items.find((i) => i.dep === dep && i.newRange !== null);
      const node = o.plan.nodes.find((n) => n.kind === "package" && n.name === dep);
      if (!item || !node || (node.repoPrivate && !u.private)) continue;
      try {
        const path = [node.path, "CHANGELOG.md"].filter(Boolean).join("/");
        const file = await gh.request<{ content?: string }>("GET", `${at(node.repo)}/contents/${path}`);
        const text = file.data?.content ? breakText(Buffer.from(file.data.content, "base64").toString("utf8"), item.from, item.to) : null;
        if (text !== null) notes.push({ dep, text });
      } catch (e) {
        stopOn(e);
        log(`${label(u.repo, u.private)}: the changelog of a breaking step is not readable.`);
      }
    }
    return notes;
  }

  /** This function applies one adoption, and counts the pair of the mode `shadow` or the applied decision of the mode `one-candidate`. */
  async function updateOne(u: RepoUpdate): Promise<void> {
    const record = decisionRecord();
    const before = results.length;
    await updateRepo(u, record);
    pairOf(u.repo, u.private, "update", record, results.slice(before));
  }

  /** This function applies one adoption: one branch and one pull request for the repository. */
  async function updateRepo(u: RepoUpdate, record: DecisionRecord): Promise<void> {
    const existing = openFor(u) ?? null;
    const branch = u.breaking?.branch ?? TRAIN_BRANCH;
    const urgent = isUrgent(u);
    const common = { repo: u.repo, private: u.private, actionId: u.actionId, kind: u.kind, wave: u.wave, items: u.items.length, ...(urgent ? { urgent } : {}), ...(u.held ? { held: u.held.items } : {}) };
    if (u.lockKind === "yarn") {
      result({ ...common, state: "skipped", pr: prRef(existing), autoMerge: null, ci: null, detail: "The train cannot update a Yarn lockfile." });
      return;
    }
    if (u.submodules?.length) {
      // Each run would fail the same way: the install in the clone does not find the packages of the submodules
      const detail = `The workspace has git submodules (${u.submodules.join(", ")}). The clone of the train has no submodules, so the install cannot find their packages. Move the package into the repository or publish it.`;
      result({ ...common, state: "skipped", pr: prRef(existing), autoMerge: null, ci: null, detail });
      return;
    }
    try {
      const metaRes = await gh.request<RepoMeta>("GET", `${at(u.repo)}`);
      if (!metaRes.data) throw new Error(`The repository is not readable (HTTP ${metaRes.status}).`);
      const meta = metaRes.data;
      if (!existing) {
        // A person closed a pull request with the same changes: the train does not open it again.
        const declined = await declinedPr(u.repo, branch, u.fingerprint);
        if (declined) {
          result({ ...common, state: "declined", pr: prRef(declined), autoMerge: null, ci: null, detail: "A closed pull request has the same changes. The train does not open it again." });
          return;
        }
      }
      if (existing && !complete && !urgent && bodyFingerprint(existing.body) !== u.fingerprint) {
        // The plan has no package of a skipped repository, so its update can have fewer changes than the pull request. The
        // pull request keeps its changes. It does not merge in this run, because a release in flight can hold a range that
        // the plan does not show. The next complete plan updates it.
        const why = "The plan is not complete, because the reads of a repository failed. The run does not replace the changes of the pull request.";
        if (!o.dryRun) await disableAutoMerge(existing, u.repo);
        record.cause = "skip";
        result({ ...common, state: "waiting", pr: prRef(existing), autoMerge: null, ci: null, detail: why });
        return;
      }
      const mode = modeOf(u.repo, u.private);
      const target = { repo: u.repo, private: u.private, branch, defaultBranch: meta.default_branch, pr: existing };
      // A branch with no candidate always gets a push from the strict rule. When the limit of the run holds that push, it
      // is held before the rules, so the mode shadow reads no fact for it.
      const heldFirst: HeldCause | null = !existing && !urgent && limitWait(u.repo) !== null ? "limit" : null;
      const step = await candidateStep(mode, "update", common, target, meta, { fingerprint: u.fingerprint, items: candidateItems(u.items) }, urgent, record, heldFirst);
      if (step.done) return;
      const act = step.act;
      const rebuild = act ? act.rebuild === true : await needsRebuild(u.repo, existing, meta.default_branch, branch);
      // A branch with these changes on the current default branch needs no push.
      const due = act !== null || !existing || rebuild || bodyFingerprint(existing.body) !== u.fingerprint;
      const wait = urgent ? null : limitWait(u.repo);
      // A commit of another author on the branch: the push waits, so it does not drop that commit. The retry label lets a person ask for a new build.
      const others = existing && due && wait === null && !act?.removeLabel ? await othersHold(u.repo, existing, meta.default_branch, mode) : null;
      if (existing && others !== null) {
        result({ ...common, pr: prRef(existing), ...(await keepBranch(u.repo, existing, meta, branch, others, record)) });
        return;
      }
      if (o.dryRun && (wait === null || !due)) {
        const hooks = plannedHooks(o.plan.repos.find((x) => x.name === u.repo)?.hooks, u);
        const what =!existing ? "The run opens a pull request" : due ? `The run updates PR #${existing.number}` : `The run keeps PR #${existing.number}`;
        if (due && !urgent) countPush(u.repo);
        result({ ...common, state: "planned", pr: prRef(existing), autoMerge: null, ci: null, detail: `${what} for ${u.items.length === 0 ? "the pnpm settings" : `${u.items.length} ${u.items.length === 1 ? "change" : "changes"}`}${u.items.length > 0 && u.ageScopes ? " and the pnpm settings" : ""}${u.releases?.length ? `, with the release of ${u.releases.map((x) => x.name).join(", ")}` : ""}.${hooks.length > 0 ? ` It starts ${hooks.join(", then ")}.` : ""}` });
        return;
      }
      if (wait !== null && act) {
        // The candidate rules decided the push, so the branch waits with no settle. The limit of the run holds the push.
        record.cause = "limit";
        if (existing && !o.dryRun) await disableAutoMerge(existing, u.repo);
        result({ ...common, state: "waiting", paced: true, pr: prRef(existing), autoMerge: existing ? "train" : null, ci: null, detail: `${act.reason}. ${wait}` });
        return;
      }
      if (wait !== null) {
        // No clone: each clone can push. The next run reads the plan again, so it pushes the newest versions.
        if (existing && !o.dryRun) await disableAutoMerge(existing, u.repo);
        const s = existing && !o.dryRun ? await settle(u.repo, existing, meta, branch) : null;
        const state: RepoState = !s || (due && s.state === "unchanged") ? "waiting" : s.state;
        record.cause = state === "waiting" ? "limit" : (s?.held ?? null);
        record.caughtUp = s?.caughtUp === true;
        // The detail of settle tells the limit when the limit held its merge of the default branch: the text comes once.
        const detail = state === "waiting" ? (s?.limited ? s.detail : `${s ? `${s.detail} ` : ""}${wait}`) : (s?.detail ?? wait);
        result({ ...common, state, ...(state === "waiting" ? { paced: true } : {}), pr: prRef(existing), autoMerge: s ? "train" : null, ci: s?.ci ?? null, detail, ...(s ? mergedOf(s) : {}) });
        return;
      }
      const urgentDeps = [...new Set(u.items.map((i) => i.dep).filter((dep) => urgentNames.has(dep)))];
      const r = await o.updater.update(urgent ? { ...u, urgentDeps } : u, { defaultBranch: meta.default_branch, rebuild });
      if (r.status === "pushed" && !urgent) countPush(u.repo);
      if (r.status === "failed") {
        record.cause = "error";
        result({ ...common, state: "error", pr: prRef(existing), autoMerge: null, ci: null, detail: `The update failed: ${r.error ?? "unknown error"}` });
        return;
      }
      if (r.status === "young") {
        record.cause = "young";
        // CI refuses a lockfile with a version younger than the minimumReleaseAge of pnpm. The update waits for its age.
        const ready = r.young.map((y) => `${y.dep}@${y.version} at ${y.readyAt}`).join(", ");
        if (existing) await closeTrainPr(u.repo, existing, `its versions are younger than the minimumReleaseAge of pnpm. A later run opens it again (ready: ${ready})`, branch);
        result({ ...common, state: "waiting", pr: prRef(existing), autoMerge: null, ci: null, detail: `It waits for the minimumReleaseAge of pnpm: ${ready}.${existing ? " The train closed the pull request." : ""}` });
        return;
      }
      if (r.status === "tarball") {
        record.cause = "tarball";
        // An install of such a version fails in CI. An open pull request stays as it is, and the next run tries again.
        result({ ...common, state: "waiting", pr: prRef(existing), autoMerge: null, ci: null, detail: `It waits for the tarball of ${(r.tarballs ?? []).join(", ")} on npm.` });
        return;
      }
      if ((r.status === "no-change" || r.status === "unresolved") && !existing) {
        const why = r.status === "no-change" ? "The update changes no file." : `The lockfile does not get the target versions (${r.unresolved.join(", ")}).`;
        record.cause = "skip";
        result({ ...common, state: "skipped", pr: null, autoMerge: null, ci: null, detail: why });
        return;
      }
      const filesLine = updateFilesLine(label(u.repo, u.private), u.private, r.updateFiles ?? []);
      if (filesLine !== null) log(filesLine);
      const isShown = (i: { dep: string }): boolean => !r.young.some((y) => y.dep === i.dep);
      const shown: RepoUpdate = { ...u, items: u.items.filter(isShown), security: (fixesOf.get(u.actionId) ?? []).filter(isShown) };
      const pushed = r.status === "pushed";
      await publish({
        common,
        branch,
        existing,
        meta,
        pushed,
        sha: r.sha,
        title: prTitle(shown),
        body: prBody(shown, r, marksOf(mode, attemptOf(existing, u.fingerprint, pushed, act, record.facts?.ci?.state === "failed"), candidateItems(shown.items)), await breakNotes(shown)),
        note: `${rebuildWhy.get(`${u.repo}@${branch}`) ?? ""}${r.unresolved.length > 0 ? ` Unresolved: ${r.unresolved.join(", ")}.` : ""}`,
        settle: act === null,
        ...(act?.removeLabel ? { removeLabel: policy.retryLabel } : {}),
        record,
      });
    } catch (e) {
      record.cause = "error";
      result({ ...common, state: "error", pr: prRef(existing), autoMerge: null, ci: null, detail: e instanceof Error ? e.message : String(e) });
      stopOn(e);
    }
  }

  /**
   * This function gives a queue item for the template sync of each repository. A rule that changes workflow files waits
   * when the App cannot change them. In mode `auto`, the first push that GitHub refuses turns these rules off for the rest
   * of the run.
   */
  async function syncQueue(s: SyncOptions, tie0: number): Promise<Turn[]> {
    if (!s.facts) {
      log("Template sync: the template is not readable, so the sync waits.");
      return [];
    }
    if (!complete) {
      // The Renovate days balance the load of all repositories. With no read of one of them, a day can move for no reason.
      log("Template sync: the plan is not complete, so the sync waits.");
      return [];
    }
    const rules = s.rules ?? SYNC_RULES;
    // The files of each repository, read one time. The Renovate days need the files of all repositories of the plan.
    const filesCache = new Map<string, Promise<RepoFiles | null>>();
    const filesOf = (repo: string): Promise<RepoFiles | null> => {
      let p = filesCache.get(repo);
      if (!p) {
        p = apiFiles(gh, accountOf(repo), repo);
        filesCache.set(repo, p);
      }
      return p;
    };
    const facts0: RunFacts = rules.some((r) => r.id === "renovate-day")
      ? {
          ...s.facts,
          renovateDay: await renovateDays(
            await pool(o.plan.repos, o.concurrency ?? 6, async (r) => ({ repo: r.name, files: await filesOf(r.name).catch(() => null) })),
            s.facts,
          ),
        }
      : s.facts;
    const syncOpen = await openOf(SYNC_BRANCH);
    const syncPushed = pacing ? await pushedAt(syncOpen) : new Map<string, string | undefined>();
    // A repository with no open sync pull request waits from the first run that saw its need (`s.starts`). A new need
    // waits from the template commit that it needs, not from for ever.
    const syncSince = pacing ? ((await commitDate(TEMPLATE_REPO, s.facts.templateSha)) ?? runStart) : runStart;
    const pending = pendingVersions(o.plan, o.only ?? null);
    let workflows = s.workflows !== "no";
    /** This function syncs the template files of one repository. */
    const syncOne = async (repo: string, record: DecisionRecord): Promise<void> => {
      const isPrivate = privateOf.get(repo) ?? true;
      const existing = syncOpen.get(repo) ?? null;
      const facts: SyncFacts = { ...facts0, repo, account: accountOf(repo), releaseInFlight: releaseInFlight(repo, pending), private: isPrivate };
      const commonOf = (r: SyncResult) => ({
        repo,
        private: isPrivate,
        actionId: `sync:${repo}`,
        kind: SYNC_KIND,
        wave: null,
        items: r.outcomes.filter((x) => x.state === "applied").reduce((n, x) => n + x.changes.length, 0),
        needs: syncNeeds(r),
      });
      const fail = (detail: string) => {
        record.cause = "error";
        result({ repo, private: isPrivate, actionId: `sync:${repo}`, kind: SYNC_KIND, wave: null, items: 0, state: "error", pr: prRef(existing), autoMerge: null, ci: null, detail });
      };
      try {
        const files = await filesOf(repo);
        if (!files) return;
        let planned = await syncRepo(files, facts, rules, workflows);
        const applied = (r: SyncResult): string[] => r.outcomes.filter((x) => x.state === "applied").map((x) => x.rule);
        /** This function closes the open sync pull request, or reports the problems of a repository with no change. */
        const nothing = async (r: SyncResult): Promise<void> => {
          // The permission gate holds the pins: the need stays, and the report names the cause. An open pull request with
          // the old pins closes, so no merge moves the pins to a commit whose runs GitHub refuses.
          const gated = r.outcomes.some((x) => x.state === "held" && x.waits.includes(PERMISSIONS_WAIT));
          // With no read of the import policies, the run does not know that the files are in sync. An open pull request can
          // hold a policy, so it stays open.
          const unread = !gated && r.outcomes.some((x) => x.waits.includes(POLICIES_WAIT));
          if (gated) record.cause = "permissions";
          else if (!unread) s.starts?.done(repo);
          const common = commonOf(r);
          if (existing && unread) {
            result({ ...common, state: "waiting", pr: prRef(existing), autoMerge: null, ci: null, detail: POLICIES_WAIT });
          } else if (existing) {
            if (!o.dryRun) await closeTrainPr(repo, existing, gated ? "the permission gate holds the pins of the template" : "the template files of this repository are in sync now", SYNC_BRANCH);
            const why = gated ? `${PERMISSIONS_WAIT} Refer to the needs.` : "The template files are in sync.";
            result({ ...common, state: "closed", pr: prRef(existing), autoMerge: null, ci: null, detail: `${o.dryRun ? "The run closes this pull request: " : ""}${why}` });
          } else if (common.needs.length > 0) {
            result({ ...common, state: "skipped", pr: null, autoMerge: null, ci: null, detail: gated ? `No template file changes now. ${PERMISSIONS_WAIT}` : "No template file changes now." });
          }
        };
        if (applied(planned).length === 0) {
          await nothing(planned);
          return;
        }
        // The need stays in the state until a run finds the files in sync, also while the push waits.
        s.starts?.need(repo, syncSince);
        const metaRes = await gh.request<RepoMeta>("GET", `${at(repo)}`);
        if (!metaRes.data) throw new Error(`The repository is not readable (HTTP ${metaRes.status}).`);
        const meta = metaRes.data;
        if (!existing) {
          const declined = await declinedPr(repo, SYNC_BRANCH, planned.fingerprint);
          if (declined) {
            result({ ...commonOf(planned), state: "declined", pr: prRef(declined), autoMerge: null, ci: null, detail: "A closed pull request has the same changes. The train does not open it again." });
            return;
          }
        }
        const mode = modeOf(repo, isPrivate);
        const target = { repo, private: isPrivate, branch: SYNC_BRANCH, defaultBranch: meta.default_branch, pr: existing };
        // A branch with no candidate always gets a push from the strict rule. When the limit of the run or the busy runners
        // hold that push, it is held before the rules, so the mode shadow reads no fact for it. The wait is read one time.
        // A sync that writes a workflow file starts CI also in a repository with no CI, so its push counts.
        const writesWorkflow = hasCiWorkflow(Object.keys(planned.writes));
        const waitOf = async (): Promise<{ wait: string | null; cause: HeldCause | null }> => {
          if (!startsCi(repo, writesWorkflow)) return { wait: null, cause: null };
          const limit = limitWait(repo, writesWorkflow);
          if (limit !== null) return { wait: limit, cause: "limit" };
          const busy = await busyWait(repo);
          return { wait: busy, cause: busy !== null ? "busy" : null };
        };
        const early = mode === "shadow" && !existing ? await waitOf() : null;
        const step = await candidateStep(mode, "sync", commonOf(planned), target, meta, { fingerprint: planned.fingerprint, items: filesOfSync(planned) }, false, record, early?.cause ?? null);
        if (step.done) return;
        const act = step.act;
        const rebuild = act ? act.rebuild === true : await needsRebuild(repo, existing, meta.default_branch, SYNC_BRANCH);
        const same = act === null && existing !== null && !rebuild && bodyFingerprint(existing.body) === planned.fingerprint;
        const held = same ? { wait: null, cause: null } : (early ?? (await waitOf()));
        const wait = held.wait;
        // RT32: the strict rule merges a green sync branch before it pushes a newer plan, and keeps a build that runs. The
        // template moves several times a day. So each push of a newer plan started CI again, and the limit held the rest
        // with no merge. On 12-03, 18 sync pull requests were open, the oldest since 11-17.
        const firstMerge = act === null && existing !== null && !rebuild && !same && !o.dryRun;
        const keepBuild = async (pr: Pull): Promise<boolean> => {
          const s = await settle(repo, pr, meta, SYNC_BRANCH);
          if (!syncKeepsBuild(s)) return false;
          record.caughtUp = s.caughtUp === true;
          record.cause = s.held ?? null;
          const autoMerge = await disableAutoMerge(pr, repo);
          const next = s.state === "merged" ? "A later run syncs the newer template commits." : "The newer template commits wait for this build, so the run does not start its CI again.";
          result({ ...commonOf(planned), state: s.state, pr: prRef(pr), autoMerge, ci: s.ci, detail: `${s.detail} ${next}`, ...mergedOf(s) });
          return true;
        };
        if (wait !== null) {
          if (firstMerge && existing && (await keepBuild(existing))) return;
          record.cause = held.cause;
          result({ ...commonOf(planned), state: "waiting", paced: true, pr: prRef(existing), autoMerge: null, ci: null, detail: act ? `${act.reason}. ${wait}` : wait });
          return;
        }
        // A commit of another author on the branch: the push waits, as for an update branch.
        const others = existing && !same && !act?.removeLabel ? await othersHold(repo, existing, meta.default_branch, mode) : null;
        if (existing && others !== null) {
          result({ ...commonOf(planned), pr: prRef(existing), ...(await keepBranch(repo, existing, meta, SYNC_BRANCH, others, record)) });
          return;
        }
        if (firstMerge && existing && (await keepBuild(existing))) return;
        if (o.dryRun) {
          const what = existing ? `The run updates PR #${existing.number}` : "The run opens a pull request";
          if (!same) countPush(repo, writesWorkflow);
          result({ ...commonOf(planned), state: "planned", pr: prRef(existing), autoMerge: null, ci: null, detail: `${what} for the template sync: ${applied(planned).join(", ")}.` });
          return;
        }
        let r: SyncPush;
        if (existing && same) {
          // The branch has these changes already: no clone and no push.
          r = { status: "same", sha: existing.head.sha, result: planned, tool: null, error: null };
        } else {
          countPush(repo, writesWorkflow);
          const ctx = { defaultBranch: meta.default_branch, rebuild };
          r = await s.updater.sync({ repo, facts, workflows, rules }, ctx);
          if (r.status === "workflows-denied" && workflows) {
            workflows = false;
            log("Template sync: GitHub refused a workflow change, because the App has no Workflows permission. The rules that change workflow files wait.");
            planned = await syncRepo(files, facts, rules, false);
            r = applied(planned).length > 0 ? await s.updater.sync({ repo, facts, workflows, rules }, ctx) : { status: "no-change", sha: null, result: planned, tool: null, error: null };
          }
        }
        if (r.status === "failed" || r.status === "workflows-denied") {
          fail(`The template sync failed: ${r.error ?? "unknown error"}`);
          return;
        }
        const done = r.result ?? planned;
        if (r.status === "no-change" || applied(done).length === 0) {
          record.cause = "skip";
          await nothing(done);
          return;
        }
        const pushed = r.status === "pushed";
        await publish({
          common: commonOf(done),
          branch: SYNC_BRANCH,
          existing,
          meta,
          pushed,
          sha: r.sha,
          title: SYNC_TITLE,
          // Without a new clone, the body keeps the name of the tool that made the lockfile.
          body: existing && r.status === "same" && r.tool === null && existing.body ? existing.body : syncPrBody(done, r.tool, rules, marksOf(mode, attemptOf(existing, done.fingerprint, pushed, act, record.facts?.ci?.state === "failed"), null, filesOfSync(done))),
          note: rebuildWhy.get(`${repo}@${SYNC_BRANCH}`) ?? "",
          settle: act === null,
          ...(act?.removeLabel ? { removeLabel: policy.retryLabel } : {}),
          record,
        });
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e));
        stopOn(e);
      }
    };
    const list = pacing ? rotate(scan, slot) : scan;
    const syncPaired = async (repo: string): Promise<void> => {
      const record = decisionRecord();
      const before = results.length;
      await syncOne(repo, record);
      pairOf(repo, privateOf.get(repo) ?? true, "sync", record, results.slice(before));
    };
    const finishing = await pool(list, o.concurrency ?? 6, (repo) => finishes(repo, syncOpen.get(repo)));
    return list.map((repo, i) => ({ at: waitMs(syncPushed.get(repo) ?? s.starts?.since(repo) ?? syncSince), tie: tie0 + i, finish: finishing[i] === true, first: isFirst(repo), run: () => syncPaired(repo) }));
  }

  // 5. The releases. A public package whose version on main is newer than npm is in flight: its release workflow publishes it.
  // A repository whose release workflow starts only by hand (for example with changesets) needs a dispatch after green CI on main.
  // A version pull request of changesets needs a merge in each release mode.
  // Only a version that a release workflow publishes soon is in flight: a workflow that starts on a push, a workflow that runs,
  // or a workflow that this run started. A version of a workflow that waits for a start by hand is not in flight.
  const inFlight = sofar.inFlight;
  const infoOf = new Map(o.plan.repos.map((r) => [r.name, r]));
  const pendingOf = pendingVersions(o.plan, o.only ?? null);
  const releaseRepos = new Set(pendingOf.keys());
  for (const r of o.plan.repos) if (!r.private && (r.pendingChangesets ?? 0) > 0 && (!o.only || o.only.includes(r.name))) releaseRepos.add(r.name);
  const fly = (repo: string): void => void inFlight.push(...(pendingOf.get(repo) ?? []));
  for (const repo of releaseRepos) {
    const info = infoOf.get(repo);
    const changesets = info?.pendingChangesets ?? 0;
    const base0 = { repo, private: false, actionId: `release:${repo}`, kind: "release", wave: null, items: 0, autoMerge: null };
    try {
      const wf = await gh.request<{ content?: string }>("GET", `${at(repo)}/contents/.github/workflows/release.yml`);
      const text = wf.data?.content ? Buffer.from(wf.data.content, "base64").toString("utf8") : "";
      if (!text) continue;
      const onPush = !dispatchOnly(text);
      // A last release run that failed does not publish again by itself, so its versions are not in flight.
      const flyOnPush = async (): Promise<void> => {
        if (await lastReleaseFlies(repo)) fly(repo);
      };
      if (!o.releaseDispatch) {
        if (onPush) await flyOnPush();
        continue;
      }
      // A release that starts on a push opens a version pull request for its changesets. It publishes only after that pull
      // request merges. On 12-03, the version pull requests of docker-sqlite and highways were green for 10 to 20 hours with no merge.
      if (onPush && changesets === 0) {
        await flyOnPush();
        continue;
      }
      const metaRes = await gh.request<RepoMeta>("GET", `${at(repo)}`);
      const meta = metaRes.data;
      if (!meta) throw new Error(`The repository is not readable (HTTP ${metaRes.status}).`);
      // A version pull request of changesets merges on green, in each release mode. Its merge makes the version on main newer than npm.
      const vpr = (await gh.request<Pull[]>("GET", `${at(repo)}/pulls?state=open&head=${accountOf(repo)}:${encodeURIComponent(VERSION_BRANCH)}&per_page=5`)).data?.[0];
      if (onPush && !vpr) {
        await flyOnPush();
        continue;
      }
      if (vpr) {
        if (o.dryRun) {
          result({ ...base0, state: "planned", pr: { number: vpr.number, url: vpr.html_url }, ci: null, detail: "The run merges the version pull request when CI is green." });
          continue;
        }
        const s = await settle(repo, vpr, meta, VERSION_BRANCH);
        result({ ...base0, state: s.state, pr: { number: vpr.number, url: vpr.html_url }, ci: s.ci, detail: `Version pull request: ${s.detail}`, ...mergedOf(s) });
        continue;
      }
      const runs = await gh.request<{ workflow_runs: { status: string }[] }>("GET", `${at(repo)}/actions/workflows/release.yml/runs?branch=${encodeURIComponent(meta.default_branch)}&per_page=5`);
      if ((runs.data?.workflow_runs ?? []).some((x) => x.status !== "completed")) {
        fly(repo);
        result({ ...base0, state: "waiting", pr: null, ci: null, detail: "The release workflow runs." });
        continue;
      }
      const head = (await gh.request<{ sha: string }>("GET", `${at(repo)}/commits/${encodeURIComponent(meta.default_branch)}`)).data?.sha;
      const ci = head ? await ciOf(repo, head) : "none";
      if (ci !== "green") {
        result({ ...base0, state: "waiting", pr: null, ci, detail: `The release waits for green CI on ${meta.default_branch}.` });
        continue;
      }
      const what = changesets > 0 ? "the version pull request" : "the publish";
      if (o.dryRun) {
        result({ ...base0, state: "planned", pr: null, ci, detail: `The run starts the release workflow for ${what}.` });
        continue;
      }
      const d = await gh.request("POST", `${at(repo)}/actions/workflows/release.yml/dispatches`, { ref: meta.default_branch });
      if (!d.ok) {
        const need = d.status === 403 || d.status === 404 ? " The GitHub App needs the permission Actions: write." : "";
        result({ ...base0, state: "error", pr: null, ci, detail: `The dispatch of the release workflow failed (HTTP ${d.status}).${need}` });
        continue;
      }
      fly(repo);
      result({ ...base0, state: "opened", pr: null, ci, detail: `The train started the release workflow for ${what}.` });
    } catch (e) {
      result({ ...base0, state: "error", pr: null, ci: null, detail: e instanceof Error ? e.message : String(e) });
      stopOn(e);
    }
  }

  // 6. The pull requests of other authors with the label MERGE_LABEL, for example the Renovate pins of workflow actions.
  // A merge by Renovate or by the auto-merge of GitHub has no hold for a release run, so GitHub can refuse a tag. The train
  // merges them with the holds of settle. This step comes after the releases, so a release run that this run started holds too.
  await mergeLabeled();

  // 6b. The backstop of the merges of branches that were behind (behind-merge.ts): a red merge commit gets a revert.
  if (behindPolicy !== null) await backstop(behindPolicy);

  // 7. The error notes: the reason of each error of this run, on the open pull request of the repository (errorNote).
  if (!o.dryRun) await errorNotes();

  const changed = new Set(sel.ready.flatMap((u) => u.items.map((i) => i.dep)));
  const urgentUnused = [...new Set(o.urgent ?? [])].filter((n) => !urgentNames.has(n) || !changed.has(n)).length;
  return {
    owner,
    at: (o.now ?? new Date()).toISOString(),
    dryRun: o.dryRun,
    results,
    inFlight,
    ...(security ? { security } : {}),
    ...(urgentUnused > 0 ? { urgentUnused } : {}),
    ...(startFallbacks > 0 ? { startFallbacks } : {}),
    ...(policy.mode !== "strict"
      ? {
          candidates: {
            mode: policy.mode,
            share: policy.share,
            pairs: [...pairs.values()].sort((a, b) => b.count - a.count),
            held: [...heldPairs.values()].sort((a, b) => b.count - a.count),
            acted: [...actedCounts.values()].sort((a, b) => b.count - a.count),
            requests: reader.requests(),
          },
        }
      : {}),
  };
}

/** The branch of the version pull request of changesets. */
export const VERSION_BRANCH = "changeset-release/main";

/** This function tells if a release workflow starts only by hand: it has `workflow_dispatch` and no `push` trigger. */
export function dispatchOnly(workflow: string): boolean {
  const lines = workflow.split("\n").map((l) => l.trim());
  const push = lines.some((l) => l.startsWith("push:") || l === "push" || l === "- push" || l.startsWith("on: push") || (l.startsWith("on: [") && l.includes("push")));
  return !push && lines.some((l) => l.startsWith("workflow_dispatch"));
}
