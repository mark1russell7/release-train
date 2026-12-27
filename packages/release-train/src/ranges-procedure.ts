import { metrics, trace } from "@opentelemetry/api";
import { callerOf, createProcedure, definePackage, tracingInterceptor } from "@procedures/client";
import type { AnyProcedure, Caller, Interceptor, PackageDefinition, ProcedureModule } from "@procedures/client";
import { z } from "zod";
import type { Accounts } from "./accounts.ts";
import { collect } from "./collect.ts";
import type { CollectOptions, FetchFn } from "./collect.ts";
import { buildGraph, publicView } from "./graph.ts";
import type { HoldReading } from "./holds.ts";
import { rangeReport, rangesOver } from "./ranges.ts";
import type { RangeApp, RangeReport } from "./ranges.ts";
import { DEP_TYPES } from "./types.ts";

/** The input of the procedure `train.ranges`. */
export interface RangesInput {
  /** The home account. */
  owner: string;
  /** When this field is true, the run reads no private repository. */
  publicOnly: boolean;
  /** The time of the run, as an ISO 8601 text, or null for the time of the call. */
  now: string | null;
  /** The apps whose normal dependencies the run reads too. */
  apps: RangeApp[];
  /** The holds with the reason of a range, after `readHolds`. */
  holds: HoldReading;
}

/** The parts of the procedure `train.ranges` that are not data: the accounts with their tokens, the network and the log. */
export interface RangesDeps {
  accounts: Accounts;
  fetch?: FetchFn;
  log?: (line: string) => void;
  /** This function gives the hash of a private repository, as a public file of the holds names it. */
  label?: (repo: string) => string;
  onRepos?: NonNullable<CollectOptions["onRepos"]>;
  onPrivatePackages?: NonNullable<CollectOptions["onPrivatePackages"]>;
}

const DepTypeSchema = z.enum(DEP_TYPES);
const PLACE = { repo: z.string(), private: z.boolean(), path: z.string(), dep: z.string() };

/** The schema of the input of `train.ranges`. */
export const RangesInputSchema: z.ZodType<RangesInput> = z.object({
  owner: z.string().min(1),
  publicOnly: z.boolean(),
  now: z.iso.datetime().nullable(),
  apps: z.array(z.object({ repo: z.string().min(1), path: z.string().exactOptional() })),
  holds: z.object({
    holds: z.array(z.object({ package: z.string(), repo: z.string().exactOptional(), reason: z.string(), ruling: z.string(), until: z.string() })),
    faults: z.array(z.string()),
  }),
});

/** The schema of the output of `train.ranges`. */
export const RangeReportSchema: z.ZodType<RangeReport> = z.object({
  owner: z.string(),
  generatedAt: z.string(),
  manifests: z.number(),
  apps: z.number(),
  ranges: z.number(),
  rows: z.array(
    z.object({
      ...PLACE,
      name: z.string().nullable(),
      type: DepTypeSchema,
      range: z.string(),
      source: z.enum(["main", "npm"]),
      latest: z.string(),
      step: z.enum(["major", "minor", "patch"]),
      app: z.boolean(),
      repair: z.object({ version: z.string(), publishedAt: z.string(), ageDays: z.number() }).nullable(),
      over: z.boolean(),
      held: z.object({ reason: z.string(), ruling: z.string(), until: z.string() }).nullable(),
    }),
  ),
  kept: z.array(z.object({ ...PLACE, range: z.string(), latest: z.string(), reason: z.string() })),
  noRange: z.array(z.object({ ...PLACE, spec: z.string() })),
  unread: z.array(z.object({ name: z.string(), private: z.boolean(), detail: z.string() })),
  noRead: z.array(z.string()),
  skipped: z.number(),
  faults: z.array(z.string()),
  warnings: z.array(z.string()),
});

/** The path of the procedure. */
export const RANGES_PATH: readonly string[] = ["train", "ranges"];

/** This function writes the counts of a report to the active span and to the gauge `release_train.ranges`. */
function record(report: RangeReport): void {
  const counts = { compared: report.ranges, missed: report.rows.length, over: report.rows.filter((row) => row.over && row.held === null).length, unread: report.unread.length + report.noRead.length + report.skipped };
  const gauge = metrics.getMeter("release-train").createGauge("release_train.ranges", { description: "The ranges of the last check, by state.", unit: "{range}" });
  const span = trace.getActiveSpan();
  for (const [state, value] of Object.entries(counts)) {
    gauge.record(value, { state });
    span?.setAttribute(`release_train.ranges.${state}`, value);
  }
  span?.setAttribute("release_train.ranges.pass", !rangesOver(report));
}

/** This function reads the manifests and npm, and gives the report. It makes no write. */
async function readRanges(input: RangesInput, deps: RangesDeps): Promise<RangeReport> {
  const data = await collect({
    owner: input.owner,
    token: deps.accounts.token(deps.accounts.home),
    accounts: deps.accounts,
    publicOnly: input.publicOnly,
    manifestsOnly: true,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.log ? { log: deps.log } : {}),
    ...(deps.onRepos ? { onRepos: deps.onRepos } : {}),
    ...(deps.onPrivatePackages ? { onPrivatePackages: deps.onPrivatePackages } : {}),
  });
  const graph = buildGraph({ owner: input.owner, repos: data.repos, npm: data.npm, warnings: data.warnings });
  const report = rangeReport({
    graph: input.publicOnly ? publicView(graph) : graph,
    now: input.now === null ? new Date() : new Date(input.now),
    noRead: data.noRead ?? [],
    skipped: data.skipped?.length ?? 0,
    apps: input.apps,
    holds: input.holds,
    ...(deps.label ? { label: deps.label } : {}),
  });
  record(report);
  return report;
}

/** This function gives the module with the procedure `train.ranges`. The accounts and the network are its fixed parts. */
export function rangesModule(deps: RangesDeps): ProcedureModule {
  const ranges: AnyProcedure = createProcedure()
    .path([...RANGES_PATH])
    .input(RangesInputSchema)
    .output(RangeReportSchema)
    .meta({
      description: "Find each range that excludes the newest npm version of a package of the owner",
      args: [],
      shorts: {},
      output: "json",
      effects: { reads: ["network"], writes: [] },
    })
    .handler((input: RangesInput): Promise<RangeReport> => readRanges(input, deps))
    .build();
  const train: PackageDefinition = definePackage("release-train", [ranges]);
  return train.module;
}

/**
 * This function gives the interceptor of each call: a span, and the duration with its outcome in the histogram
 * `release_train.procedure.duration`. With no SDK of OpenTelemetry, it sends nothing.
 */
export function callTelemetry(): Interceptor {
  return tracingInterceptor({
    onSpan: (span) => {
      const duration = metrics.getMeter("release-train").createHistogram("release_train.procedure.duration", { description: "The time of one procedure call.", unit: "s" });
      duration.record((span.durationMs ?? 0) / 1000, { "rpc.method": span.key, outcome: span.status });
    },
  });
}

/** This function starts `train.ranges` in this process, with the telemetry of `callTelemetry`. */
export function callRanges(input: RangesInput, deps: RangesDeps): Promise<RangeReport> {
  const call: Caller = callerOf(rangesModule(deps));
  return call<RangeReport>([...RANGES_PATH], input, { interceptors: [callTelemetry()] });
}
