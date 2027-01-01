import { diagnostics } from "@mark1russell7/otel-ts/log";
import { metrics, trace } from "@opentelemetry/api";
import { callerOf, createProcedure, definePackage, tracingInterceptor } from "@procedures/client";
import type { AnyProcedure, Caller, Interceptor, PackageDefinition, ProcedureModule } from "@procedures/client";
import { z } from "zod";
import type { Accounts } from "./accounts.ts";
import { MISSED_KINDS } from "./change-notes.ts";
import { collect } from "./collect.ts";
import type { Collected, CollectOptions, FetchFn, PackagePlace } from "./collect.ts";
import { buildGraph, publicView } from "./graph.ts";
import type { HoldReading } from "./holds.ts";
import { rangeReport, rangesOver } from "./ranges.ts";
import type { RangeApp, RangeReport, RangeUnread } from "./ranges.ts";
import { DEP_TYPES } from "./types.ts";
import type { Graph } from "./types.ts";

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
  /** The options of the retries of a GitHub read. A test gives a clock that does not wait. */
  retry?: NonNullable<CollectOptions["retry"]>;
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
      missing: z.enum(MISSED_KINDS),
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

/**
 * This function writes the counts of a report to the active span, to the gauges and to the log. No name of a repository or of a
 * package goes out. The gauge `release_train.ranges.oldest_repair` has no value when no range misses a repair.
 */
function record(report: RangeReport): void {
  const counts = { compared: report.ranges, missed: report.rows.length, over: report.rows.filter((row) => row.over && row.held === null).length, unread: report.unread.length + report.noRead.length + report.skipped };
  const meter = metrics.getMeter("release-train");
  const gauge = meter.createGauge("release_train.ranges", { description: "The ranges of the last check, by state.", unit: "{range}" });
  const span = trace.getActiveSpan();
  for (const [state, value] of Object.entries(counts)) {
    gauge.record(value, { state });
    span?.setAttribute(`release_train.ranges.${state}`, value);
  }
  const kinds = meter.createGauge("release_train.ranges.missed", { description: "The ranges that exclude the newest version, by what they miss.", unit: "{range}" });
  for (const kind of MISSED_KINDS) kinds.record(report.rows.filter((row) => row.missing === kind).length, { kind });
  // The rows have the oldest repair first. A held row counts too, because its user has no repair.
  const oldest = report.rows[0]?.repair?.ageDays;
  if (oldest !== undefined) {
    meter.createGauge("release_train.ranges.oldest_repair", { description: "The age of the oldest repair that a range misses.", unit: "d" }).record(oldest);
    span?.setAttribute("release_train.ranges.oldest_repair", oldest);
  }
  const pass = !rangesOver(report);
  span?.setAttribute("release_train.ranges.pass", pass);
  const log = diagnostics("release-train");
  const facts = { ...counts, faults: report.faults.length, ...(oldest === undefined ? {} : { oldest_repair_days: oldest }) };
  if (pass) log.info("The check of the ranges passes.", facts);
  else log.warn("The check of the ranges fails.", facts);
}

/** This function gives the packages with a row, with the place of each one. The run reads the change notes of only these packages. */
function missedPlaces(report: RangeReport, graph: Pick<Graph, "packages">): PackagePlace[] {
  const missed = new Set(report.rows.map((row) => row.dep));
  return graph.packages.filter((node) => missed.has(node.name)).map(({ name, repo, path }) => ({ name, repo, path }));
}

/** This function gives the `package.json` files that the run could not read. The name has the repository and the folder. */
function unreadManifests(repos: Collected["repos"]): RangeUnread[] {
  return repos.flatMap((repo) => (repo.unread ?? []).map(({ path, reason }) => ({ name: path === "" ? repo.name : `${repo.name}/${path}`, private: repo.private, detail: reason })));
}

/** This function reads the manifests, npm and the change notes of the packages with a row. It gives the report, and it makes no write. */
async function readRanges(input: RangesInput, deps: RangesDeps): Promise<RangeReport> {
  const now = input.now === null ? new Date() : new Date(input.now);
  const reportOf = (data: Pick<Collected, "repos" | "npm"> & Partial<Collected>): { graph: Graph; report: RangeReport } => {
    const full = buildGraph({ owner: input.owner, repos: data.repos, npm: data.npm, warnings: data.warnings ?? [] });
    const graph = input.publicOnly ? publicView(full) : full;
    const report = rangeReport({
      graph,
      now,
      noRead: data.noRead ?? [],
      skipped: data.skipped?.length ?? 0,
      unreadManifests: unreadManifests(data.repos),
      changelogs: data.changelogs ?? {},
      apps: input.apps,
      holds: input.holds,
      ...(deps.label ? { label: deps.label } : {}),
    });
    return { graph, report };
  };
  const data = await collect({
    owner: input.owner,
    token: deps.accounts.token(deps.accounts.home),
    accounts: deps.accounts,
    publicOnly: input.publicOnly,
    manifestsOnly: true,
    changelogsOf: (read) => {
      const { report, graph } = reportOf(read);
      return missedPlaces(report, graph);
    },
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.log ? { log: deps.log } : {}),
    ...(deps.retry ? { retry: deps.retry } : {}),
    ...(deps.onRepos ? { onRepos: deps.onRepos } : {}),
    ...(deps.onPrivatePackages ? { onPrivatePackages: deps.onPrivatePackages } : {}),
  });
  const { report } = reportOf(data);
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
    .handler(async (input: RangesInput): Promise<RangeReport> => {
      try {
        return await readRanges(input, deps);
      } catch (error) {
        // The text of the error can name a private repository, so the record has only its class. The caller prints the text.
        diagnostics("release-train").error("The check of the ranges stopped.", undefined, { "error.type": error instanceof Error ? error.name : "unknown" });
        throw error;
      }
    })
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
