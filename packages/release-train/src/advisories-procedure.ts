import { diagnostics } from "@mark1russell7/otel-ts/log";
import { metrics, trace } from "@opentelemetry/api";
import { callerOf, createProcedure, definePackage } from "@procedures/client";
import type { AnyProcedure, ProcedureModule } from "@procedures/client";
import { z } from "zod";
import type { GitHub } from "./github.ts";
import { type OsvOptions, readOsv } from "./osv.ts";
import { callTelemetry } from "./ranges-procedure.ts";
import { ADVISORY_LEVELS, type AdvisoryReading, type AdvisoryTarget, readAdvisories } from "./security.ts";

/** The input of the procedure `train.advisories`: the public packages of the ready updates, with their public repositories. */
export interface AdvisoriesInput {
  targets: readonly AdvisoryTarget[];
}

/** The parts of the procedure `train.advisories` that are not data: the client of GitHub, and the network of OSV. */
export interface AdvisoriesDeps {
  gh: GitHub;
  osv?: OsvOptions;
}

/** The schema of the input of `train.advisories`. */
export const AdvisoriesInputSchema: z.ZodType<AdvisoriesInput> = z.strictObject({ targets: z.array(z.strictObject({ package: z.string().min(1), repo: z.string().min(1) })) });

/** The schema of the output of `train.advisories`. */
export const AdvisoryReadingSchema: z.ZodType<AdvisoryReading> = z.object({
  ranges: z.array(z.object({ id: z.string(), package: z.string(), range: z.string(), level: z.enum(ADVISORY_LEVELS).nullable(), patched: z.string().nullable() })),
  failed: z.number(),
  unreadable: z.number(),
});

/** The path of the procedure. */
export const ADVISORIES_PATH: readonly string[] = ["train", "advisories"];

/** This function writes the counts of a reading to the active span, to the gauge and to the log. No name of a package goes out. */
function recordReading(reading: AdvisoryReading, packages: number): void {
  const counts = { packages, ranges: reading.ranges.length, failed: reading.failed, unreadable: reading.unreadable };
  const gauge = metrics.getMeter("release-train").createGauge("release_train.advisories", { description: "The last read of the advisories, by state.", unit: "{count}" });
  for (const [state, value] of Object.entries(counts)) {
    gauge.record(value, { state });
    trace.getActiveSpan()?.setAttribute(`release_train.advisories.${state}`, value);
  }
  const log = diagnostics("release-train");
  if (reading.failed > 0) log.warn("The read of the advisories is not complete.", counts);
  else log.info("The read of the advisories ended.", counts);
}

/** This function gives the module with the procedure `train.advisories`. The clients are its fixed parts. */
export function advisoriesModule(deps: AdvisoriesDeps): ProcedureModule {
  const advisories: AnyProcedure = createProcedure()
    .path([...ADVISORIES_PATH])
    .input(AdvisoriesInputSchema)
    .output(AdvisoryReadingSchema)
    .meta({
      description: "Read the published advisories of public npm packages from GitHub and from OSV",
      args: [],
      shorts: {},
      output: "json",
      effects: { reads: ["network"], writes: [] },
    })
    .handler(async ({ targets }: AdvisoriesInput): Promise<AdvisoryReading> => {
      try {
        const reading = await readAdvisories(deps.gh, targets, (names) => readOsv(names, deps.osv));
        recordReading(reading, new Set(targets.map((t) => t.package)).size);
        return reading;
      } catch (error) {
        diagnostics("release-train").error("The read of the advisories stopped.", error);
        throw error;
      }
    })
    .build();
  return definePackage("release-train", [advisories]).module;
}

/** This function starts `train.advisories` in this process, with the telemetry of `callTelemetry`. */
export function callAdvisories(targets: readonly AdvisoryTarget[], deps: AdvisoriesDeps): Promise<AdvisoryReading> {
  return callerOf(advisoriesModule(deps))<AdvisoryReading>([...ADVISORIES_PATH], { targets }, { interceptors: [callTelemetry()] });
}
