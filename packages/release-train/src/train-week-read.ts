/**
 * The reads of the weekly measure. `measureTrainWeek` gets its reads as parameters, so it has no network and no clock.
 * `searchTrainPrs` is the read through the search of GitHub.
 *
 * The measure has counts and times only. Thus it names no repository, and a public log can show it.
 */
import { TRAIN_LABEL } from "./apply.ts";
import type { GitHub } from "./github.ts";
import { TRAIN_WEEK_MS, trainWeek } from "./train-week.ts";
import type { MergedPrs, TrainPrTimes, TrainWeek } from "./train-week.ts";

/** The state of the pull requests of one read. */
export type TrainPrState = "open" | "merged";

/** The reads of the measure. Each read is for one account, and a read that fails throws. */
export interface TrainWeekReads {
  /** This function gives the open pull requests of the train. */
  open(account: string): Promise<MergedPrs>;
  /** This function gives the pull requests of the train that merged at `since` or later. `since` is an ISO 8601 text. */
  merged(account: string, since: string): Promise<MergedPrs>;
}

/** The measure of one week, and the state of the read of the open pull requests. */
export interface TrainWeekRead extends TrainWeek {
  /** False when the search of the open pull requests has more than its pages hold. The counts are then too small. */
  readonly openComplete: boolean;
}

/**
 * This function reads the pull requests of each account and gives the measure of the last week. A read that fails stops the
 * measure, because a part of the accounts gives numbers that look good and are wrong.
 *
 * @param input - The accounts, and the time of the measure in milliseconds.
 * @param reads - The reads of the pull requests.
 */
export async function measureTrainWeek(input: { readonly accounts: readonly string[]; readonly now: number }, reads: TrainWeekReads): Promise<TrainWeekRead> {
  const since = `${new Date(input.now - TRAIN_WEEK_MS).toISOString().slice(0, 19)}Z`;
  const open: MergedPrs[] = [];
  const merged: MergedPrs[] = [];
  for (const account of input.accounts) {
    open.push(await reads.open(account));
    merged.push(await reads.merged(account, since));
  }
  const all = (parts: readonly MergedPrs[]): MergedPrs => ({ prs: parts.flatMap((part) => part.prs), complete: parts.every((part) => part.complete) });
  const opened = all(open);
  return { ...trainWeek(opened.prs, all(merged), input.now), openComplete: opened.complete };
}

/** The GraphQL query of one page of the search. */
export const TRAIN_PRS_QUERY = `query($q: String!, $after: String) {
  search(type: ISSUE, first: 100, query: $q, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { createdAt mergedAt repository { nameWithOwner } } }
  }
}`;

/** The search of GitHub gives at most 1000 results, so more pages give nothing. `issueCount` has all matches, also those after 1000. */
const MAX_PAGES = 10;

/** The answer of `TRAIN_PRS_QUERY`. */
interface SearchAnswer {
  readonly search: {
    readonly issueCount: number;
    readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
    readonly nodes: readonly (TrainPrTimes | null)[];
  } | null;
}

/** The options of one search. */
export interface TrainPrSearch {
  readonly account: string;
  readonly state: TrainPrState;
  /** The first time of a merge, as an ISO 8601 text. */
  readonly since?: string;
  /** When this field is true, the search gives no private repository. */
  readonly publicOnly?: boolean;
}

/** This function gives the text of the search. */
export function trainPrsSearch(search: TrainPrSearch): string {
  return [
    "is:pr",
    `is:${search.state}`,
    `user:${search.account}`,
    `label:${TRAIN_LABEL}`,
    ...(search.publicOnly === true ? ["is:public"] : []),
    ...(search.since === undefined ? [] : [`merged:>=${search.since}`]),
  ].join(" ");
}

/**
 * This function reads the pull requests of the train in one account, page by page. It throws for an answer with an error or
 * with no data. The read is complete only when the pages hold as many results as the search counts.
 */
export async function searchTrainPrs(gh: Pick<GitHub, "graphql">, search: TrainPrSearch): Promise<MergedPrs> {
  const q = trainPrsSearch(search);
  const prs: TrainPrTimes[] = [];
  let results = 0;
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, errors }: { data: SearchAnswer | null; errors: string[] } = await gh.graphql<SearchAnswer>(TRAIN_PRS_QUERY, { q, after }, search.account);
    const found: SearchAnswer["search"] = data?.search ?? null;
    if (errors.length > 0 || found === null) throw new Error(`GitHub did not give the ${search.state} pull requests of the train: ${errors[0] ?? "the answer has no data"}.`);
    prs.push(...found.nodes.filter((node) => node !== null));
    results += found.nodes.length;
    if (!found.pageInfo.hasNextPage) return { prs, complete: results >= found.issueCount };
    after = found.pageInfo.endCursor;
  }
  return { prs, complete: false };
}

/** This function gives the measure as text for a person. */
export function trainWeekSummary(week: TrainWeekRead): string {
  const value = (number: number | null, unit: string): string => (number === null ? "none" : `${number} ${unit}`);
  const least = (complete: boolean): string => (complete ? "" : "at least ");
  return [
    `The week of the train up to ${week.at}`,
    `Open pull requests: ${least(week.openComplete)}${week.open}, older than 2 days: ${week.overLimit}, repositories behind: ${week.reposBehind}`,
    `Age of the open pull requests: median ${value(week.ageMedianDays, "days")}, maximum ${value(week.ageMaxDays, "days")}`,
    `Merged pull requests: ${least(week.mergedComplete)}${week.merged}, median time to a merge: ${value(week.mergeMedianHours, "hours")}`,
  ].join("\n");
}
