/**
 * The weekly measure of the train. It tells if the packages of an owner stay current. The parts are the open update pull
 * requests, their age, the time to a merge and the repositories that are behind. The target is no pull request older than
 * 2 days.
 *
 * A repository counts as behind when it has an open pull request of the train. The train holds each push to its pace, so a
 * repository can be behind for some hours with no pull request yet. This count does not see such a repository.
 *
 * This module has no I/O and reads no clock. The caller reads the pull requests and gives the time.
 */
import { median } from "@mark1russell7/rigor-statistics";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The time between two measures. */
export const TRAIN_WEEK_MS: number = 7 * DAY_MS;

/** The target: no pull request of the train is older than this. */
export const TRAIN_AGE_LIMIT_MS: number = 2 * DAY_MS;

/** A pull request of the train, as the GraphQL search of GitHub gives it. The measure reads only these fields. */
export interface TrainPrTimes {
  readonly createdAt?: string | null | undefined;
  readonly mergedAt?: string | null | undefined;
  readonly repository?: { readonly nameWithOwner?: string | null | undefined } | null | undefined;
}

/** The measure of one week. */
export interface TrainWeek {
  /** The time of the measure. */
  readonly at: string;
  /** The count of the open pull requests. */
  readonly open: number;
  /** The median age of the open pull requests in days, or null with no open pull request. */
  readonly ageMedianDays: number | null;
  /** The age of the oldest open pull request in days, or null with no open pull request. */
  readonly ageMaxDays: number | null;
  /** The count of the open pull requests older than `TRAIN_AGE_LIMIT_MS`. */
  readonly overLimit: number;
  /** The count of the repositories with an open pull request. */
  readonly reposBehind: number;
  /** The count of the pull requests that merged in the week. */
  readonly merged: number;
  /** False when the search of the merged pull requests has more than its pages hold. */
  readonly mergedComplete: boolean;
  /** The median time from the opening to the merge in hours, or null with no merge. */
  readonly mergeMedianHours: number | null;
}

/** The merged pull requests of the week. `complete` is false when the search did not give all of them. */
export interface MergedPrs {
  readonly prs: readonly TrainPrTimes[];
  readonly complete: boolean;
}

const tenth = (value: number): number => Math.round(value * 10) / 10;
const middle = (values: readonly number[]): number | null => (values.length > 0 ? tenth(median(values)) : null);

/** This function tells if a new measure is due: there is none, its time does not read, or it is a week old. */
export function trainWeekDue(last: { readonly at?: string | undefined } | null | undefined, now: number): boolean {
  const at = Date.parse(last?.at ?? "");
  return !(now - at < TRAIN_WEEK_MS);
}

/**
 * This function gives the measure of the week from the open and the merged pull requests. An age or a merge time leaves out a
 * pull request whose times do not read, and the counts keep it.
 */
export function trainWeek(open: readonly TrainPrTimes[], merged: MergedPrs, now: number): TrainWeek {
  const ages = open.map((pr) => now - Date.parse(pr.createdAt ?? "")).filter((age) => Number.isFinite(age));
  const times = merged.prs.map((pr) => Date.parse(pr.mergedAt ?? "") - Date.parse(pr.createdAt ?? "")).filter((time) => Number.isFinite(time));
  return {
    at: `${new Date(now).toISOString().slice(0, 19)}Z`,
    open: open.length,
    ageMedianDays: middle(ages.map((age) => age / DAY_MS)),
    ageMaxDays: ages.length > 0 ? tenth(Math.max(...ages) / DAY_MS) : null,
    overLimit: ages.filter((age) => age > TRAIN_AGE_LIMIT_MS).length,
    reposBehind: new Set(open.map((pr) => pr.repository?.nameWithOwner).filter((name) => typeof name === "string")).size,
    merged: merged.prs.length,
    mergedComplete: merged.complete,
    mergeMedianHours: middle(times.map((time) => time / HOUR_MS)),
  };
}
