import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { TRAIN_AGE_LIMIT_MS, TRAIN_WEEK_MS, trainWeek, trainWeekDue } from "./index.ts";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const DAY = 86_400_000;
const at = (days: number): string => new Date(NOW - days * DAY).toISOString();
const pr = (repo: string, opened: number, merged?: number) => ({ createdAt: at(opened), ...(merged === undefined ? {} : { mergedAt: at(merged) }), repository: { nameWithOwner: repo } });
const none = { prs: [], complete: true };

describe("trainWeek", () => {
  it("gives the count, the ages, the repositories and the time to a merge", () => {
    const week = trainWeek([pr("o/a", 0.5), pr("o/a", 1.5), pr("o/b", 6)], { prs: [pr("o/c", 3, 2), pr("o/d", 3, 2.75)], complete: true }, NOW);
    expect(week).toEqual({ at: "2026-12-22T12:00:00Z", open: 3, ageMedianDays: 1.5, ageMaxDays: 6, overLimit: 1, reposBehind: 2, merged: 2, mergedComplete: true, mergeMedianHours: 15 });
  });

  it("gives null, not 0, for an age or a time with no pull request", () => {
    expect(trainWeek([], none, NOW)).toMatchObject({ open: 0, ageMedianDays: null, ageMaxDays: null, overLimit: 0, reposBehind: 0, mergeMedianHours: null });
    expect(trainWeek([{ createdAt: "no time", repository: null }], none, NOW)).toMatchObject({ open: 1, ageMaxDays: null, reposBehind: 0 });
  });

  it("keeps a pull request at the limit, and counts one that is older", () => {
    const open = (age: number) => [{ createdAt: new Date(NOW - age).toISOString() }];
    expect(trainWeek(open(TRAIN_AGE_LIMIT_MS), none, NOW).overLimit).toBe(0);
    expect(trainWeek(open(TRAIN_AGE_LIMIT_MS + 1), none, NOW).overLimit).toBe(1);
  });

  it("tells that the search did not give each merged pull request, and leaves a bad merge time out of the median only", () => {
    const merged = { prs: [pr("o/a", 3, 2), { createdAt: at(3), mergedAt: null }], complete: false };
    expect(trainWeek([], merged, NOW)).toMatchObject({ merged: 2, mergedComplete: false, mergeMedianHours: 24 });
  });

  it("does not depend on the order of the pull requests, and the median is not more than the maximum", () => {
    fc.assert(fc.property(fc.array(fc.tuple(fc.constantFrom("o/a", "o/b", "o/c"), fc.integer({ min: 0, max: 900 })), { minLength: 1, maxLength: 20 }), (rows) => {
      const open = rows.map(([repo, tenths]) => pr(repo, tenths / 10));
      const week = trainWeek(open, none, NOW);
      expect(trainWeek([...open].reverse(), none, NOW)).toEqual(week);
      expect(week.ageMedianDays).toBeLessThanOrEqual(week.ageMaxDays!);
      expect(week.overLimit).toBeLessThanOrEqual(week.open);
      expect(week.reposBehind).toBe(new Set(rows.map(([repo]) => repo)).size);
    }), { seed: 1 });
  });
});

describe("trainWeekDue", () => {
  it("is true with no measure, with a bad time and after one week", () => {
    expect(trainWeekDue(undefined, NOW)).toBe(true);
    expect(trainWeekDue(null, NOW)).toBe(true);
    expect(trainWeekDue({ at: "no time" }, NOW)).toBe(true);
    expect(trainWeekDue({ at: new Date(NOW - TRAIN_WEEK_MS).toISOString() }, NOW)).toBe(true);
    expect(trainWeekDue({ at: new Date(NOW - TRAIN_WEEK_MS + 1000).toISOString() }, NOW)).toBe(false);
  });
});
