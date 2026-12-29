import { diagnostics } from "@mark1russell7/otel-ts/log";
import { metrics, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { callerOf, createProcedure, definePackage } from "@procedures/client";
import type { AnyProcedure, ProcedureModule } from "@procedures/client";
import { z } from "zod";
import type { Accounts } from "./accounts.ts";
import type { FetchFn } from "./collect.ts";
import { accountsGitHub } from "./github.ts";
import { callTelemetry } from "./ranges-procedure.ts";
import { measureTrainWeek, searchTrainPrs } from "./train-week-read.ts";
import type { TrainPrState, TrainWeekRead, TrainWeekReads } from "./train-week-read.ts";
import type { MergedPrs } from "./train-week.ts";

/** The input of the procedure `train.week`. */
export interface WeekInput {
  /** When this field is true, the measure counts no pull request of a private repository. */
  publicOnly: boolean;
}

/** The parts of the procedure `train.week` that are not data: the accounts with their tokens, the network and the clock. */
export interface WeekDeps {
  accounts: Accounts;
  fetch?: FetchFn;
  /**
   * The clock, for a test. The default is `Date.now`. The time is not an input, because a search gives the state of the present
   * only. A measure of a past time has wrong counts.
   */
  now?: () => number;
}

/** The schema of the input of `train.week`. */
export const WeekInputSchema: z.ZodType<WeekInput> = z.strictObject({ publicOnly: z.boolean() });

/** The schema of the output of `train.week`. */
export const TrainWeekSchema: z.ZodType<TrainWeekRead> = z.object({
  at: z.string(),
  open: z.number(),
  openComplete: z.boolean(),
  ageMedianDays: z.number().nullable(),
  ageMaxDays: z.number().nullable(),
  overLimit: z.number(),
  reposBehind: z.number(),
  merged: z.number(),
  mergedComplete: z.boolean(),
  mergeMedianHours: z.number().nullable(),
});

/** The path of the procedure. */
export const WEEK_PATH: readonly string[] = ["train", "week"];

const METER = "release-train";

/** This function does one read in a CLIENT span with the count of its pull requests. The span has no name of an account. */
function readInSpan(state: TrainPrState, read: () => Promise<MergedPrs>): Promise<MergedPrs> {
  return trace.getTracer(METER).startActiveSpan("train.week search", { kind: SpanKind.CLIENT, attributes: { "release_train.week.state": state } }, async (span) => {
    try {
      const found = await read();
      span.setAttributes({ "release_train.week.count": found.prs.length, "release_train.week.complete": found.complete });
      return found;
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: `The read of the ${state} pull requests failed.` });
      throw error;
    } finally {
      span.end();
    }
  });
}

/** This function writes the numbers of a measure to the active span, to the gauges and to the log. A number that is null has no value there. */
function recordWeek(week: TrainWeekRead): void {
  const meter = metrics.getMeter(METER);
  const counts = { open: week.open, over_limit: week.overLimit, merged: week.merged };
  const requests = meter.createGauge("release_train.week.pull_requests", { description: "The pull requests of the train in the last measure, by state.", unit: "{pull_request}" });
  for (const [state, value] of Object.entries(counts)) requests.record(value, { state });
  meter.createGauge("release_train.week.repositories_behind", { description: "The repositories with an open pull request of the train.", unit: "{repository}" }).record(week.reposBehind);
  const age = meter.createGauge("release_train.week.age", { description: "The age of the open pull requests of the train.", unit: "d" });
  if (week.ageMedianDays !== null) age.record(week.ageMedianDays, { statistic: "median" });
  if (week.ageMaxDays !== null) age.record(week.ageMaxDays, { statistic: "max" });
  if (week.mergeMedianHours !== null) meter.createGauge("release_train.week.merge_time", { description: "The median time from the opening to the merge.", unit: "h" }).record(week.mergeMedianHours);
  const facts = {
    "release_train.week.open": week.open,
    "release_train.week.over_limit": week.overLimit,
    "release_train.week.merged": week.merged,
    "release_train.week.repositories_behind": week.reposBehind,
    "release_train.week.complete": week.openComplete && week.mergedComplete,
  };
  trace.getActiveSpan()?.setAttributes(facts);
  const log = diagnostics(METER);
  if (facts["release_train.week.complete"]) log.info("The weekly measure of the train ended.", facts);
  else log.warn("The weekly measure of the train does not have each pull request.", facts);
}

/** This function gives the accounts of the run. A run that is not public throws for an account with no token, because its counts are then too small. */
function accountsToRead(accounts: Accounts, publicOnly: boolean): string[] {
  const without = accounts.others.filter((account) => accounts.token(account) === null).length;
  if (!publicOnly && without > 0) throw new Error(`The count of the other accounts with no token is ${without}, so the measure cannot read each repository. Give the tokens, or measure the public repositories only.`);
  return [accounts.home, ...accounts.others];
}

/** This function reads the pull requests and gives the measure. It makes no write. */
async function readWeek({ publicOnly }: WeekInput, deps: WeekDeps): Promise<TrainWeekRead> {
  try {
    const { of } = accountsGitHub(deps.accounts, deps.fetch ? { fetch: deps.fetch } : {});
    const reads: TrainWeekReads = {
      open: (account) => readInSpan("open", () => searchTrainPrs(of(account), { account, state: "open", publicOnly })),
      merged: (account, since) => readInSpan("merged", () => searchTrainPrs(of(account), { account, state: "merged", since, publicOnly })),
    };
    const week = await measureTrainWeek({ accounts: accountsToRead(deps.accounts, publicOnly), now: (deps.now ?? Date.now)() }, reads);
    recordWeek(week);
    return week;
  } catch (error) {
    diagnostics(METER).error("The weekly measure of the train failed.", error);
    throw error;
  }
}

/** This function gives the module with the procedure `train.week`. The accounts, the network and the clock are its fixed parts. */
export function weekModule(deps: WeekDeps): ProcedureModule {
  const week: AnyProcedure = createProcedure()
    .path([...WEEK_PATH])
    .input(WeekInputSchema)
    .output(TrainWeekSchema)
    .meta({
      description: "Measure the last week of the train: the open update pull requests, their age, the repositories behind and the time to a merge",
      args: [],
      shorts: {},
      output: "json",
      effects: { reads: ["network"], writes: [] },
    })
    .handler((input: WeekInput): Promise<TrainWeekRead> => readWeek(input, deps))
    .build();
  return definePackage("release-train", [week]).module;
}

/** This function starts `train.week` in this process, with the telemetry of `callTelemetry`. */
export function callWeek(input: WeekInput, deps: WeekDeps): Promise<TrainWeekRead> {
  return callerOf(weekModule(deps))<TrainWeekRead>([...WEEK_PATH], input, { interceptors: [callTelemetry()] });
}
