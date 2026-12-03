// All repository names in these tests are made up.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BEHIND_MERGE_POLICY, backstopAction, baseAgeHours, behindMerge, behindMergeNoRead, blockedFiles, readBehindMerge } from "./behind-merge.ts";
import type { BehindMergeFacts, BehindMergeIo, BehindMergeTarget, CommitCi } from "./behind-merge.ts";

const P = BEHIND_MERGE_POLICY;
/** The facts of a branch that the rule merges: 3 behind on a base 2 hours old, no blocked file, a clean merge read on the current head. */
const good: BehindMergeFacts = { behind: 3, baseAgeHours: 2, mainFiles: ["src/a.ts", "README.md"], mainFilesCut: false, mergeable: true, testMergeCurrent: true };

describe("behindMerge", () => {
  it("merges a branch at any count of commits behind when its merge base is 24 hours old or newer and each fact holds", () => {
    expect(behindMerge(P, good)).toMatchObject({ merge: true, code: "behind-merge" });
    expect(behindMerge(P, good)?.reason).toContain("3 commit(s) behind on a merge base 2.0 hours old");
    // A busy default branch: 500 commits in 5 hours. A limit of 20 commits gave a new build at each run of the train (RT30).
    expect(behindMerge(P, { ...good, behind: 500, baseAgeHours: 5 })).toMatchObject({ merge: true });
    expect(behindMerge(P, { ...good, baseAgeHours: 24 })).toMatchObject({ merge: true });
  });

  it("does not merge a branch whose merge base is more than 24 hours old, or has no time, and reads no other fact for it", () => {
    expect(behindMerge(P, { behind: 1, baseAgeHours: 24.5 })).toMatchObject({ merge: false, code: "too-old" });
    expect(behindMerge(P, { ...good, baseAgeHours: 30 })?.reason).toContain("30.0 hours old, more than 24");
    expect(behindMerge(P, { behind: 1, baseAgeHours: null })).toMatchObject({ merge: false, code: "base-age-no-read" });
  });

  it("gives no decision for a fact that is not read yet, so the reader reads the next fact", () => {
    expect(behindMerge(P, { behind: 3, baseAgeHours: 1 })).toBeNull();
    expect(behindMerge(P, { behind: 3, baseAgeHours: 1, mainFiles: [] })).toBeNull();
    expect(behindMerge(P, { behind: 3, baseAgeHours: 1, mainFiles: [], mergeable: true })).toBeNull();
  });

  it("stops at a list of files that it did not read, or that GitHub cut short", () => {
    expect(behindMerge(P, { ...good, mainFiles: null })).toMatchObject({ merge: false, code: "main-files-no-read" });
    expect(behindMerge(P, { ...good, mainFilesCut: true })).toMatchObject({ merge: false, code: "main-files-cut" });
  });

  it("stops at a change of an install or workflow file in the commits behind, and names at most 5 files", () => {
    for (const f of ["package.json", "packages/x/package.json", "pnpm-lock.yaml", ".npmrc", "pnpm-workspace.yaml", ".github/workflows/ci.yml"]) {
      expect(behindMerge(P, { ...good, mainFiles: ["src/a.ts", f] })).toMatchObject({ merge: false, code: "blocked-file", files: [f] });
    }
    const many = ["a/package.json", "b/package.json", "c/package.json", "d/package.json", "e/package.json", "f/package.json", "g/package.json"];
    const v = behindMerge(P, { ...good, mainFiles: many });
    expect(v?.files).toEqual(many.slice(0, 5));
    expect(v?.reason).toContain("and 2 more");
  });

  it("does not take a name that only looks like a blocked file", () => {
    expect(blockedFiles(P, ["docs/package.json.md", "my-package.json", "docs/.github/workflows/x.yml", ".github/workflow.md", "npmrc"])).toEqual([]);
  });

  it("stops at an unknown, false or stale merge read of GitHub", () => {
    const unknown = behindMerge(P, { ...good, mergeable: null });
    expect(unknown).toMatchObject({ merge: false, code: "mergeable-unknown" });
    expect(unknown?.reason).toContain("mergeable unknown");
    expect(behindMerge(P, { ...good, mergeable: false })).toMatchObject({ merge: false, code: "not-mergeable" });
    expect(behindMerge(P, { ...good, testMergeCurrent: null })).toMatchObject({ merge: false, code: "test-merge-no-read" });
    expect(behindMerge(P, { ...good, testMergeCurrent: false })).toMatchObject({ merge: false, code: "test-merge-stale" });
  });

  it("merges only when each fact holds (property over all facts)", () => {
    const fileArb = fc.oneof(fc.constantFrom("src/a.ts", "README.md", "package.json", "x/pnpm-lock.yaml", ".npmrc", ".github/workflows/ci.yml", "docs/b.md"), fc.string());
    const factsArb = fc.record({
      behind: fc.integer({ min: 1, max: 1000 }),
      baseAgeHours: fc.option(fc.double({ min: 0, max: 48, noNaN: true }), { nil: null }),
      mainFiles: fc.option(fc.array(fileArb, { maxLength: 8 }), { nil: null }),
      mainFilesCut: fc.boolean(),
      mergeable: fc.option(fc.boolean(), { nil: null }),
      testMergeCurrent: fc.option(fc.boolean(), { nil: null }),
    });
    fc.assert(
      fc.property(factsArb, (f) => {
        const v = behindMerge(P, f);
        expect(v).not.toBeNull();
        const holds = f.baseAgeHours !== null && f.baseAgeHours <= P.maxBaseAgeHours && f.mainFiles !== null && !f.mainFilesCut && blockedFiles(P, f.mainFiles).length === 0 && f.mergeable === true && f.testMergeCurrent === true;
        expect(v?.merge).toBe(holds);
        expect(v?.code === "behind-merge").toBe(holds);
      }),
    );
  });
});

/** A fake reader: each path gives the next answer of its list, and the last answer again after the end. */
function io(routes: Record<string, { ok: boolean; data: unknown }[]>) {
  const reads: string[] = [];
  const sleeps: number[] = [];
  const at = new Map<string, number>();
  const r: BehindMergeIo = {
    async get<T>(path: string) {
      reads.push(path);
      const list = routes[path];
      if (!list) return { ok: false, data: null as T | null };
      const i = at.get(path) ?? 0;
      at.set(path, i + 1);
      return list[Math.min(i, list.length - 1)] as { ok: boolean; data: T | null };
    },
    async sleep(ms) {
      sleeps.push(ms);
    },
  };
  return { r, reads, sleeps };
}

describe("baseAgeHours", () => {
  const now = Date.parse("2026-12-03T05:00:00Z");
  it("gives the hours from the commit time of the merge base to the read", () => {
    expect(baseAgeHours("2026-12-03T03:00:00Z", now)).toBe(2);
    expect(baseAgeHours("2026-12-02T04:30:00Z", now)).toBe(24.5);
  });

  it("gives null for no time or a bad time, and 0 for a time after the read", () => {
    expect(baseAgeHours(null, now)).toBeNull();
    expect(baseAgeHours("not a date", now)).toBeNull();
    expect(baseAgeHours("2026-12-03T05:10:00Z", now)).toBe(0);
  });
});

describe("behindMergeNoRead", () => {
  it("decides with no read for an old merge base, no time of the merge base, or a compare with no merge base or no head of main", () => {
    expect(behindMergeNoRead(P, { behind: 3, baseAgeHours: 25, mergeBase: "base1", mainHead: "main1" })).toMatchObject({ merge: false, code: "too-old" });
    expect(behindMergeNoRead(P, { behind: 3, baseAgeHours: null, mergeBase: "base1", mainHead: "main1" })).toMatchObject({ merge: false, code: "base-age-no-read" });
    expect(behindMergeNoRead(P, { behind: 3, baseAgeHours: 1, mergeBase: null, mainHead: "main1" })).toMatchObject({ merge: false, code: "main-files-no-read" });
    expect(behindMergeNoRead(P, { behind: 3, baseAgeHours: 1, mergeBase: "base1", mainHead: null })).toMatchObject({ merge: false, code: "main-files-no-read" });
  });

  it("gives null when the rule must read GitHub, at any count of commits behind", () => {
    expect(behindMergeNoRead(P, { behind: 3, baseAgeHours: 1, mergeBase: "base1", mainHead: "main1" })).toBeNull();
    expect(behindMergeNoRead(P, { behind: 300, baseAgeHours: 24, mergeBase: "base1", mainHead: "main1" })).toBeNull();
  });
});

describe("readBehindMerge", () => {
  const repoPath = "/repos/example-owner/busy-repo";
  const t: BehindMergeTarget = { repoPath, number: 7, behind: 3, baseAgeHours: 2, mergeBase: "base1", mainHead: "main1", filesMax: 300 };
  const cmp = `${repoPath}/compare/base1...main1`;
  const pr = `${repoPath}/pulls/7`;
  const testMerge = `${repoPath}/commits/tm1`;
  const ok = (data: unknown) => ({ ok: true, data });
  const clean = (mergeables: (boolean | null)[], parent = "main1", files: string[] = ["src/a.ts"]) => ({
    [cmp]: [ok({ files: files.map((filename) => ({ filename })) })],
    [pr]: mergeables.map((mergeable) => ok({ mergeable, merge_commit_sha: "tm1" })),
    [testMerge]: [ok({ parents: [{ sha: parent }, { sha: "sha7" }] })],
  });

  it("reads the files, the mergeable state and the test merge in order, and merges", async () => {
    const f = io(clean([true]));
    expect(await readBehindMerge(P, f.r, t)).toMatchObject({ merge: true, code: "behind-merge" });
    expect(f.reads).toEqual([cmp, pr, testMerge]);
    expect(f.sleeps).toEqual([]);
  });

  it("reads a null mergeable state again: null, null, true merges after 2 waits of 10 s", async () => {
    const f = io(clean([null, null, true]));
    expect(await readBehindMerge(P, f.r, t)).toMatchObject({ merge: true });
    expect(f.reads.filter((p) => p === pr)).toHaveLength(3);
    expect(f.sleeps).toEqual([10_000, 10_000]);
  });

  it("gives mergeable unknown after 5 null reads, and reads no test merge", async () => {
    const f = io(clean([null]));
    const v = await readBehindMerge(P, f.r, t);
    expect(v).toMatchObject({ merge: false, code: "mergeable-unknown" });
    expect(v.reason).toContain("mergeable unknown");
    expect(f.reads.filter((p) => p === pr)).toHaveLength(5);
    expect(f.sleeps).toHaveLength(4);
    expect(f.reads).not.toContain(testMerge);
  });

  it("stops before any read for a branch whose merge base is too old or has no time", async () => {
    const old = io(clean([true]));
    expect(await readBehindMerge(P, old.r, { ...t, baseAgeHours: 30 })).toMatchObject({ merge: false, code: "too-old" });
    expect(old.reads).toEqual([]);
    const unread = io(clean([true]));
    expect(await readBehindMerge(P, unread.r, { ...t, baseAgeHours: null })).toMatchObject({ merge: false, code: "base-age-no-read" });
    expect(unread.reads).toEqual([]);
  });

  it("stops at the files: a blocked file, a cut list, a failed read, or no merge base", async () => {
    const lock = io(clean([true], "main1", ["src/a.ts", "pnpm-lock.yaml"]));
    expect(await readBehindMerge(P, lock.r, t)).toMatchObject({ code: "blocked-file", files: ["pnpm-lock.yaml"] });
    expect(lock.reads).toEqual([cmp]);
    const cut = io(clean([true], "main1", ["a", "b", "c"]));
    expect(await readBehindMerge(P, cut.r, { ...t, filesMax: 3 })).toMatchObject({ code: "main-files-cut" });
    const failed = io({ [cmp]: [{ ok: false, data: null }] });
    expect(await readBehindMerge(P, failed.r, t)).toMatchObject({ code: "main-files-no-read" });
    const noBase = io(clean([true]));
    expect(await readBehindMerge(P, noBase.r, { ...t, mergeBase: null })).toMatchObject({ code: "main-files-no-read" });
    expect(noBase.reads).toEqual([]);
  });

  it("stops at a test merge of an old head of the default branch, or with no test merge", async () => {
    expect(await readBehindMerge(P, io(clean([true], "old-main")).r, t)).toMatchObject({ merge: false, code: "test-merge-stale" });
    const none = io({ ...clean([true]), [pr]: [ok({ mergeable: true, merge_commit_sha: null })] });
    expect(await readBehindMerge(P, none.r, t)).toMatchObject({ merge: false, code: "test-merge-no-read" });
    const unread = io({ ...clean([true]), [testMerge]: [{ ok: false, data: null }] });
    expect(await readBehindMerge(P, unread.r, t)).toMatchObject({ merge: false, code: "test-merge-no-read" });
  });

  it("stops at a branch that GitHub cannot merge", async () => {
    expect(await readBehindMerge(P, io(clean([false])).r, t)).toMatchObject({ merge: false, code: "not-mergeable" });
  });
});

describe("backstopAction", () => {
  it("reverts only a red merge commit whose first parent was green", () => {
    const all: CommitCi[] = ["none", "running", "failed", "green", "unread"];
    for (const merge of all) {
      for (const parent of all) {
        const a = backstopAction(P, merge, parent, 1);
        expect(a === "revert").toBe(merge === "failed" && parent === "green");
      }
    }
  });

  it("clears the label of a green merge commit and of a red one on a red parent", () => {
    expect(backstopAction(P, "green", "unread", 1)).toBe("clear-green");
    expect(backstopAction(P, "failed", "failed", 1)).toBe("clear-main-red");
  });

  it("waits for CI that runs or has no read, but not past the window of 7 days", () => {
    for (const merge of ["none", "running", "unread"] as const) {
      expect(backstopAction(P, merge, "unread", 6.9)).toBe("wait");
      expect(backstopAction(P, merge, "unread", 7.1)).toBe("clear-window");
    }
    expect(backstopAction(P, "failed", "running", 1)).toBe("wait");
    expect(backstopAction(P, "failed", "running", 8)).toBe("clear-window");
  });
});
