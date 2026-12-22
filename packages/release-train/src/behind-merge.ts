/**
 * The merge of a green pull request of the train that is behind its default branch (roadmap item RT26), and its backstop.
 *
 * Before, the strict rule merged the default branch into each green branch that was behind, and CI ran again. In a busy
 * repository the default branch moved again during that CI, so a pull request stayed open for days. This module gives
 * the rule that lets such a branch merge with no new build. It also gives the backstop: a merge that turns the default
 * branch red gets a revert.
 *
 * The rule merges a branch that is behind only when each of these facts holds:
 * - The checks of the head are green. The caller reads them before this module.
 * - The commit of the merge base is `maxBaseAgeHours` hours old or newer (roadmap item RT30). The count of the commits
 *   behind is no limit. A busy default branch takes 100 commits in one hour. A limit of 20 commits gave a new build at
 *   each run of the train, so the branch did not merge.
 * - The commits behind change no file that changes the install: a `package.json`, the lockfile, `.npmrc` or
 *   `pnpm-workspace.yaml`, in any folder, and no workflow file. GitHub can cut a list of files short. Then the reader finds
 *   the changed files in the git trees of the merge base and of the default branch (`treeBlockedFiles`). A cut list with no
 *   read of the trees counts as a change.
 * - GitHub can merge the branch (`mergeable` is true), and the first parent of its test merge commit is the current head of
 *   the default branch. So the merge read is of the current base, not of an old one.
 *
 * GitHub computes `mergeable` in the background, so a null is no answer. The reader reads it again, `mergeableReads`
 * times with `mergeableWaitMs` between the reads. A null after the last read gives a new build, with the code
 * `mergeable-unknown`.
 *
 * One rule decides in each mode: the strict rule of apply.ts and the candidate rules (R2, candidate-policy.ts) both use
 * `readBehindMerge` (roadmap item RT27).
 */

/** The policy of the merge of a branch that is behind its default branch. */
export interface BehindMergePolicy {
  /** The most hours from the commit of the merge base to the read. A branch with an older merge base gets a new build. */
  readonly maxBaseAgeHours: number;
  /** The names of the files that stop the merge when a commit behind changes one of them, in any folder. */
  readonly blockedNames: readonly string[];
  /** The folders whose files stop the merge when a commit behind changes one of them. */
  readonly blockedFolders: readonly string[];
  /** The most reads of git trees for one list of files that GitHub cut short. Past it, the cut list counts as a change. */
  readonly treeReadsMax: number;
  /** The count of the reads of the mergeable state of GitHub. */
  readonly mergeableReads: number;
  /** The wait between two reads of the mergeable state, in milliseconds. */
  readonly mergeableWaitMs: number;
  /** The days after a merge in which the backstop reads the CI of its merge commit. */
  readonly backstopDays: number;
}

/**
 * The policy of the train, with the values of 2026-12-03. The limit of the age is the yield window of the train (24 hours),
 * so a pull request in its yield window keeps its build. The limit of the tree reads is for 100 changed folders: on
 * 2026-12-22, the busiest repository changed files in 71 folders in 6 hours.
 */
export const BEHIND_MERGE_POLICY: BehindMergePolicy = {
  maxBaseAgeHours: 24,
  blockedNames: ["package.json", "pnpm-lock.yaml", ".npmrc", "pnpm-workspace.yaml"],
  blockedFolders: [".github/workflows/"],
  treeReadsMax: 200,
  mergeableReads: 5,
  mergeableWaitMs: 10_000,
  backstopDays: 7,
};

/** The label of a pull request that the train merged while it was behind. The backstop reads the CI of its merge commit. */
export const BEHIND_LABEL = "release-train:merged-behind";
/** The label of a pull request whose merge commit turned the default branch red, after the train opened its revert. */
export const REVERTED_LABEL = "release-train:reverted";
/** The kind of the result of the backstop. */
export const BACKSTOP_KIND = "behind-revert";

/** The facts of the rule. The reader gives them in this order, and it stops at the first fact that stops the merge. */
export interface BehindMergeFacts {
  /** The count of the commits of the default branch that are not in the branch. The reason tells it, but it is no limit. */
  behind: number;
  /** The hours from the commit of the merge base to the read. Null: the compare gave no time of the merge base. */
  baseAgeHours: number | null;
  /** The files that the default branch changed since the merge base. Null: the read failed. Undefined: not read. */
  mainFiles?: readonly string[] | null;
  /** True when GitHub cut the list of files short. */
  mainFilesCut?: boolean;
  /** The mergeable state after the reads. Null: GitHub gave no answer in the reads. Undefined: not read. */
  mergeable?: boolean | null;
  /** True when the first parent of the test merge commit is the head of the default branch. Null: no read. Undefined: not read. */
  testMergeCurrent?: boolean | null;
}

/** The code of a decision of the rule. Only `behind-merge` merges. */
export type BehindMergeCode =
  | "behind-merge"
  | "base-age-no-read"
  | "too-old"
  | "main-files-no-read"
  | "main-files-cut"
  | "blocked-file"
  | "mergeable-unknown"
  | "not-mergeable"
  | "test-merge-no-read"
  | "test-merge-stale";

/** A decision of the rule. `files` names the blocked files of the commits behind, at most 5. */
export interface BehindMergeVerdict {
  merge: boolean;
  code: BehindMergeCode;
  reason: string;
  files?: string[];
}

/** This function gives the files of a list that stop the merge: a blocked name in any folder, or a file in a blocked folder. */
export function blockedFiles(p: BehindMergePolicy, files: readonly string[]): string[] {
  const names = new Set(p.blockedNames);
  return files.filter((f) => names.has(f.slice(f.lastIndexOf("/") + 1)) || p.blockedFolders.some((d) => f.startsWith(d)));
}

/** One entry of a git tree: a file (blob), a folder (tree) or a submodule (commit). */
export interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

/** A reader of one level of a git tree, by the sha of the tree or of a commit. Null: the read failed, or GitHub cut the tree. */
export type TreeRead = (treeish: string) => Promise<readonly TreeEntry[] | null>;

/**
 * This function gives the blocked files that are different in the git trees `from` and `to`. It reads the two trees one level
 * at a time, from the root. Two folders with the same sha have the same files, so it does not read them. A file that is in one
 * tree only, or that has a different sha or mode, is a change. It stops at the first level with a blocked file. Null: a read
 * failed or the limit `treeReadsMax` stopped the reads, and no blocked file was found before it.
 */
export async function treeBlockedFiles(p: BehindMergePolicy, read: TreeRead, from: string, to: string): Promise<string[] | null> {
  let level: { folder: string; a: string | null; b: string | null }[] = [{ folder: "", a: from, b: to }];
  let reads = 0;
  while (level.length > 0) {
    const next: typeof level = [];
    const changed: string[] = [];
    let unread = false;
    for (const { folder, a, b } of level) {
      reads += (a === null ? 0 : 1) + (b === null ? 0 : 1);
      if (reads > p.treeReadsMax) {
        unread = true;
        break;
      }
      const ea = a === null ? [] : await read(a);
      const eb = b === null ? [] : await read(b);
      if (ea === null || eb === null) {
        unread = true;
        continue;
      }
      const ta = new Map(ea.map((e) => [e.path, e]));
      const tb = new Map(eb.map((e) => [e.path, e]));
      for (const name of new Set([...ta.keys(), ...tb.keys()])) {
        const x = ta.get(name);
        const y = tb.get(name);
        if (x?.sha === y?.sha && x?.mode === y?.mode) continue;
        const path = `${folder}${name}`;
        const treeA = x?.type === "tree" ? x.sha : null;
        const treeB = y?.type === "tree" ? y.sha : null;
        if (treeA !== null || treeB !== null) next.push({ folder: `${path}/`, a: treeA, b: treeB });
        // An entry that is not a folder in one of the two trees is a changed file, also when the other tree has a folder.
        if ((x && x.type !== "tree") || (y && y.type !== "tree")) changed.push(path);
      }
    }
    const blocked = blockedFiles(p, changed);
    if (blocked.length > 0) return blocked;
    if (unread) return null;
    level = next;
  }
  return [];
}

/**
 * This function gives the hours from the commit time of a merge base to `nowMs`. It gives null for no time or a time that
 * does not parse. A time after `nowMs` gives 0, because a clock skew of GitHub does not make a base newer than the read.
 */
export function baseAgeHours(mergeBaseAt: string | null, nowMs: number): number | null {
  if (mergeBaseAt === null) return null;
  const t = Date.parse(mergeBaseAt);
  return Number.isFinite(t) ? Math.max(0, (nowMs - t) / 3_600_000) : null;
}

/**
 * This function gives the decision of the rule for a branch that is behind. A fact that is not read yet gives no decision
 * (null), so the reader reads the next fact. The facts go in the order of the reader: the age of the merge base, the files,
 * the mergeable state, the test merge.
 */
export function behindMerge(p: BehindMergePolicy, f: BehindMergeFacts): BehindMergeVerdict | null {
  const no = (code: BehindMergeCode, reason: string, files?: string[]): BehindMergeVerdict => ({ merge: false, code, reason, ...(files ? { files } : {}) });
  if (f.baseAgeHours === null) return no("base-age-no-read", "GitHub gave no commit time of the merge base");
  if (f.baseAgeHours > p.maxBaseAgeHours) return no("too-old", `its merge base is ${f.baseAgeHours.toFixed(1)} hours old, more than ${p.maxBaseAgeHours}`);
  if (f.mainFiles === undefined) return null;
  if (f.mainFiles === null) return no("main-files-no-read", "GitHub did not list the files of the commits behind");
  if (f.mainFilesCut) return no("main-files-cut", "GitHub cut the list of the files of the commits behind short, so it can hide a blocked file");
  const blocked = blockedFiles(p, f.mainFiles);
  if (blocked.length > 0) return no("blocked-file", `the commits behind change ${blocked.slice(0, 5).join(", ")}${blocked.length > 5 ? ` and ${blocked.length - 5} more` : ""}`, blocked.slice(0, 5));
  if (f.mergeable === undefined) return null;
  if (f.mergeable === null) return no("mergeable-unknown", `GitHub did not give the mergeable state in ${p.mergeableReads} reads (mergeable unknown)`);
  if (!f.mergeable) return no("not-mergeable", "GitHub cannot merge the branch");
  if (f.testMergeCurrent === undefined) return null;
  if (f.testMergeCurrent === null) return no("test-merge-no-read", "GitHub gave no test merge commit to read");
  if (!f.testMergeCurrent) return no("test-merge-stale", "the test merge of GitHub is of an old head of the default branch");
  return { merge: true, code: "behind-merge", reason: `it is ${f.behind} commit(s) behind on a merge base ${f.baseAgeHours.toFixed(1)} hours old, the commits behind change no install or workflow file, and the merge read of GitHub is clean on the current head` };
}

/** The reads of the reader: one GET of the API of GitHub, and a wait. */
export interface BehindMergeIo {
  get<T>(path: string): Promise<{ ok: boolean; data: T | null }>;
  sleep(ms: number): Promise<void>;
}

/** The facts of a branch that the reader needs from the compare of the default branch with the head of the branch. */
export interface BehindMergeTarget {
  /** The path of the repository in the API, for example `/repos/owner/name`. */
  repoPath: string;
  number: number;
  behind: number;
  /** The hours from the commit of the merge base to the read. Null: the compare gave no time. */
  baseAgeHours: number | null;
  /** The merge base of the branch and the default branch. Null: the compare gave none. */
  mergeBase: string | null;
  /** The head of the default branch at the compare. Null: the compare gave none. */
  mainHead: string | null;
  /** The most files that one compare lists. A list of this length can leave out files. */
  filesMax: number;
}

/**
 * This function gives the decision of the rule that needs no read of GitHub, or null when the rule must read. A branch with
 * a merge base that is too old, or with no time of the merge base, does not merge. A compare with no merge base or no head of
 * the default branch gives no list of files, so the branch does not merge. The caller then skips its other reads, for example
 * the CI of the head.
 */
export function behindMergeNoRead(p: BehindMergePolicy, t: Pick<BehindMergeTarget, "behind" | "baseAgeHours" | "mergeBase" | "mainHead">): BehindMergeVerdict | null {
  const v = behindMerge(p, { behind: t.behind, baseAgeHours: t.baseAgeHours });
  if (v) return v;
  return t.mergeBase === null || t.mainHead === null ? behindMerge(p, { behind: t.behind, baseAgeHours: t.baseAgeHours, mainFiles: null }) : null;
}

/** This function gives the reader of the git trees of one repository. */
function treeReader(io: BehindMergeIo, repoPath: string): TreeRead {
  return async (treeish) => {
    const res = await io.get<{ tree?: TreeEntry[]; truncated?: boolean }>(`${repoPath}/git/trees/${treeish}`);
    return res.ok && Array.isArray(res.data?.tree) && res.data.truncated !== true ? res.data.tree : null;
  };
}

/** This function reads the facts of the rule in order, and it gives the decision. It stops at the first fact that stops the merge. */
export async function readBehindMerge(p: BehindMergePolicy, io: BehindMergeIo, t: BehindMergeTarget): Promise<BehindMergeVerdict> {
  const early = behindMergeNoRead(p, t);
  if (early) return early;
  const f: BehindMergeFacts = { behind: t.behind, baseAgeHours: t.baseAgeHours };
  const res = await io.get<{ files?: { filename: string }[] }>(`${t.repoPath}/compare/${t.mergeBase}...${t.mainHead}`);
  const files = res.ok && res.data ? (res.data.files ?? []).map((x) => x.filename) : null;
  f.mainFiles = files;
  f.mainFilesCut = files !== null && files.length >= t.filesMax;
  if (files !== null && f.mainFilesCut) {
    // A blocked file in the part of the list that GitHub gave decides. Else the git trees tell each changed file.
    const given = blockedFiles(p, files);
    const blocked = given.length > 0 || t.mergeBase === null || t.mainHead === null ? given : await treeBlockedFiles(p, treeReader(io, t.repoPath), t.mergeBase, t.mainHead);
    if (blocked !== null) {
      f.mainFiles = blocked;
      f.mainFilesCut = false;
    }
  }
  let v = behindMerge(p, f);
  if (v) return v;
  let pull: { mergeable?: boolean | null; merge_commit_sha?: string | null } | null = null;
  f.mergeable = null;
  for (let i = 0; i < p.mergeableReads; i++) {
    if (i > 0) await io.sleep(p.mergeableWaitMs);
    const res = await io.get<{ mergeable?: boolean | null; merge_commit_sha?: string | null }>(`${t.repoPath}/pulls/${t.number}`);
    pull = res.ok ? res.data : null;
    if (typeof pull?.mergeable === "boolean") {
      f.mergeable = pull.mergeable;
      break;
    }
  }
  v = behindMerge(p, f);
  if (v) return v;
  const sha = pull?.merge_commit_sha ?? null;
  if (sha === null || t.mainHead === null) {
    f.testMergeCurrent = null;
  } else {
    const res = await io.get<{ parents?: { sha: string }[] }>(`${t.repoPath}/commits/${sha}`);
    const first = res.ok ? res.data?.parents?.[0]?.sha : undefined;
    f.testMergeCurrent = first === undefined ? null : first === t.mainHead;
  }
  return behindMerge(p, f) ?? { merge: false, code: "test-merge-no-read", reason: "the rule gave no decision" };
}

/** The CI state of a commit, as the train reads it for a pull request. */
export type CommitCi = "none" | "running" | "failed" | "green" | "unread";

/** The action of the backstop for one merge of a branch that was behind. */
export type BackstopAction = "revert" | "clear-green" | "clear-main-red" | "clear-window" | "wait";

/**
 * This function gives the action of the backstop for one merge commit. A red merge commit whose first parent was green
 * gets a revert. A red merge commit on a red parent did not make the red, so the label goes. A green merge commit also
 * loses its label. A merge commit with CI that runs, or with no read, waits, but only for `backstopDays` after the merge.
 */
export function backstopAction(p: BehindMergePolicy, merge: CommitCi, parent: CommitCi, ageDays: number): BackstopAction {
  if (merge === "green") return "clear-green";
  if (merge === "failed") {
    if (parent === "green") return "revert";
    if (parent === "failed") return "clear-main-red";
  }
  return ageDays > p.backstopDays ? "clear-window" : "wait";
}
