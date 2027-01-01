import { diagnostics } from "@mark1russell7/otel-ts/log";
import { metrics, trace } from "@opentelemetry/api";
import { callerOf, createProcedure, definePackage } from "@procedures/client";
import type { AnyProcedure, ProcedureModule } from "@procedures/client";
import { z } from "zod";
import { callTelemetry } from "./ranges-procedure.ts";
import { listReports } from "./report-list.ts";
import type { ReportList, ReportListDeps, ReportListInput } from "./report-list.ts";
import { moveReports } from "./report-move.ts";
import type { ReportMove, ReportMoveDeps, ReportMoveInput } from "./report-move.ts";
import { DEP_TYPES } from "./types.ts";

const BumpSchema = z.enum(["none", "patch", "minor", "major"]);
const ChangeSchema = z.object({ change: z.enum(["added", "removed", "changed"]), subpath: z.string(), name: z.string() });

/** The schema of the input of `train.reports.move`. */
export const ReportMoveInputSchema: z.ZodType<ReportMoveInput> = z.object({ dir: z.string().min(1), range: z.string().min(1) });

/** The schema of the output of `train.reports.move`. */
export const ReportMoveSchema: z.ZodType<ReportMove> = z.object({
  status: z.enum(["moved", "already", "unfit", "failed"]),
  reason: z.string().nullable(),
  step: z.string().nullable(),
  manager: z.string().nullable(),
  ranges: z.array(z.object({ file: z.string(), type: z.enum(DEP_TYPES), from: z.string(), to: z.string() })),
  locked: z.object({ from: z.array(z.string()), to: z.array(z.string()) }),
  otherLocks: z.array(z.object({ path: z.string(), dep: z.string(), from: z.string().nullable(), to: z.string().nullable() })),
  reports: z.array(
    z.object({
      file: z.string(),
      package: z.string(),
      version: z.string().nullable(),
      formMoved: z.boolean(),
      formLines: z.array(z.number()),
      realLines: z.array(z.object({ sign: z.enum(["+", "-"]), line: z.number(), text: z.string() })),
      changes: z.array(ChangeSchema),
      pending: BumpSchema,
      needed: BumpSchema,
    }),
  ),
  findings: z.array(z.object({ package: z.string(), version: z.string().nullable(), file: z.string(), needed: BumpSchema, pending: BumpSchema, changes: z.array(ChangeSchema) })),
  note: z.object({ file: z.string(), kind: z.enum(["empty", "named"]) }).nullable(),
  updated: z.array(z.string()),
  restored: z.array(z.string()),
  outside: z.array(z.string()),
  left: z.array(z.string()),
});

/** The schema of the input of `train.reports.list`. */
export const ReportListInputSchema: z.ZodType<ReportListInput> = z.object({ owner: z.string().min(1), target: z.string().min(1), publicOnly: z.boolean() });

/** The schema of the output of `train.reports.list`. */
export const ReportListSchema: z.ZodType<ReportList> = z.object({
  target: z.string(),
  rows: z.array(
    z.object({
      repo: z.string(),
      private: z.boolean(),
      state: z.enum(["open", "moved", "home", "none"]),
      locked: z.array(z.string()),
      step: z.object({ pin: z.string(), effect: z.enum(["fails", "notice", "checks", "absent", "skipped"]), failsFrom: z.string().nullable() }).nullable(),
    }),
  ),
  unread: z.array(z.object({ repo: z.string(), private: z.boolean(), detail: z.string() })),
});

/** The path of the procedure that moves one checkout. */
export const REPORT_MOVE_PATH: readonly string[] = ["train", "reports", "move"];
/** The path of the procedure that lists the repositories. */
export const REPORT_LIST_PATH: readonly string[] = ["train", "reports", "list"];

/** This function writes the result of a move to the active span, to the counter of the moves and to the log. */
function recordMove(move: ReportMove): void {
  const log = diagnostics("release-train");
  const span = trace.getActiveSpan();
  const lines = { form: move.reports.reduce((sum, item) => sum + item.formLines.length, 0), real: move.reports.reduce((sum, item) => sum + item.realLines.length, 0) };
  span?.setAttributes({ "release_train.move.status": move.status, "release_train.move.reports": move.reports.length, "release_train.move.lines.form": lines.form, "release_train.move.lines.real": lines.real, "release_train.move.findings": move.findings.length });
  const meter = metrics.getMeter("release-train");
  meter.createCounter("release_train.report_moves", { description: "The moves of api-report in one checkout, by status.", unit: "{move}" }).add(1, { status: move.status });
  meter.createCounter("release_train.report_findings", { description: "The packages with a real change of the public API that no release named.", unit: "{package}" }).add(move.findings.length);
  for (const finding of move.findings) log.warn("A report names a change of the public API that no release named.", { "release_train.package": finding.package, "release_train.package.version": finding.version ?? "none", "release_train.bump.needed": finding.needed, "release_train.bump.pending": finding.pending });
  if (move.status === "failed") log.error("The move of api-report stopped.", new Error(move.reason ?? "no reason"), { "release_train.step": move.step ?? "none" });
  else log.info("The move of api-report ended.", { "release_train.move.status": move.status });
}

/** This function writes the counts of a list to the active span, to the gauge of the repositories and to the log. No name of a repository goes out. */
function recordList(list: ReportList): void {
  const counts = { open: 0, moved: 0, home: 0, none: 0, unread: list.unread.length };
  for (const row of list.rows) counts[row.state] += 1;
  const gauge = metrics.getMeter("release-train").createGauge("release_train.report_repositories", { description: "The repositories of the last list, by the state of their api-report.", unit: "{repository}" });
  const span = trace.getActiveSpan();
  for (const [state, value] of Object.entries(counts)) {
    gauge.record(value, { state });
    span?.setAttribute(`release_train.reports.${state}`, value);
  }
  const log = diagnostics("release-train");
  const text = "The list of the locked api-report versions ended.";
  if (counts.unread > 0) log.warn(text, counts);
  else log.info(text, counts);
}

/** This function gives the module with the procedure `train.reports.move`. The commands are its fixed parts. */
export function reportMoveModule(deps: ReportMoveDeps = {}): ProcedureModule {
  const move: AnyProcedure = createProcedure()
    .path([...REPORT_MOVE_PATH])
    .input(ReportMoveInputSchema)
    .output(ReportMoveSchema)
    .meta({
      description: "Move one checkout of a repository to a new version of api-report and write its reports again",
      args: ["dir"],
      shorts: {},
      output: "json",
      effects: { reads: ["fs", "network"], writes: ["fs"] },
    })
    .handler(async (input: ReportMoveInput): Promise<ReportMove> => {
      const result = await moveReports(input, deps);
      recordMove(result);
      return result;
    })
    .build();
  return definePackage("release-train", [move]).module;
}

/** This function gives the module with the procedure `train.reports.list`. The accounts and the network are its fixed parts. */
export function reportListModule(deps: ReportListDeps): ProcedureModule {
  const list: AnyProcedure = createProcedure()
    .path([...REPORT_LIST_PATH])
    .input(ReportListInputSchema)
    .output(ReportListSchema)
    .meta({
      description: "List the locked api-report of each repository and the day on which its shared CI step fails",
      args: [],
      shorts: {},
      output: "json",
      effects: { reads: ["network"], writes: [] },
    })
    .handler(async (input: ReportListInput): Promise<ReportList> => {
      const result = await listReports(input, deps);
      recordList(result);
      return result;
    })
    .build();
  return definePackage("release-train", [list]).module;
}

/** This function starts `train.reports.move` in this process, with the telemetry of `callTelemetry`. */
export function callReportMove(input: ReportMoveInput, deps: ReportMoveDeps = {}): Promise<ReportMove> {
  return callerOf(reportMoveModule(deps))<ReportMove>([...REPORT_MOVE_PATH], input, { interceptors: [callTelemetry()] });
}

/** This function starts `train.reports.list` in this process, with the telemetry of `callTelemetry`. */
export function callReportList(input: ReportListInput, deps: ReportListDeps): Promise<ReportList> {
  return callerOf(reportListModule(deps))<ReportList>([...REPORT_LIST_PATH], input, { interceptors: [callTelemetry()] });
}
