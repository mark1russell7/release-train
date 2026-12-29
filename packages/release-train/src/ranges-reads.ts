/**
 * The network of the command `ranges`: one `fetch` with kept answers, the guard of the rate budget and a limit of requests.
 *
 * A kept answer has the validators of its content. GitHub and npm answer 304 when the content is the same, so a daily run
 * reads only what changed. A blob of GitHub has the hash of its content in its address, so its kept answer needs no request.
 */
import { requestLimit, rateGuard } from "./budget.ts";
import type { FetchFn } from "./collect.ts";
import { keptGitHubFetch, keptSecretProblem, openTrainKept, sealTrainKept } from "./kept.ts";
import { requestMeter } from "./meter.ts";

/** The address of the npm registry. */
const NPM_REGISTRY = "https://registry.npmjs.org";

/** The options of `openRangeReads`. */
export interface RangeReadsOptions {
  /** The `fetch` that sends the requests. The default is the global `fetch`. */
  fetch?: FetchFn;
  /** The most requests of the run, to GitHub and to npm together. A request over it stops the run. */
  maxRequests: number;
  /** The GitHub requests that must be left to the token at the start. With 0, only a spent window holds a request. */
  need: number;
  /** The part of the hourly limit that the run uses, above 0 and at most 1. It has an effect only with a need above 0. */
  part: number;
  /** The longest wait for the reset of the rate limit, in milliseconds. */
  maxWaitMs: number;
  /** The sealed file of the kept answers. Absent: the run keeps no answer. */
  kept?: string | undefined;
  /** The secret of the seal. */
  secret: string;
  log: (line: string) => void;
}

/** The network of one run. */
export interface RangeReads {
  fetch: FetchFn;
  /** This function writes the count of the requests to the log, and seals the kept answers. `complete` is false after a stop. */
  close(complete: boolean): Promise<void>;
}

/** This function opens the network of a run. With no usable secret, the run keeps no answer, and the log says so. */
export async function openRangeReads(o: RangeReadsOptions): Promise<RangeReads> {
  const limited = requestLimit(o.fetch ?? ((url, init) => fetch(url, init)), o.maxRequests);
  const meter = requestMeter(limited.fetch);
  const problem = o.kept === undefined ? null : keptSecretProblem(o.secret);
  if (problem !== null) o.log(`kept answers: off, because ${problem}`);
  const path = problem === null ? o.kept : undefined;
  const kept = path === undefined ? null : await openTrainKept(path, o.secret);
  if (kept !== null) o.log(kept.note ?? `kept answers: ${kept.opened.length} from the run before`);
  let pinned = 0;
  // Each kept fetch answers only for its own host, and it gives each other request to the fetch below it.
  const answers = kept === null ? meter.fetch : keptGitHubFetch(keptGitHubFetch(meter.fetch, kept.store, undefined, () => void pinned++), kept.store, NPM_REGISTRY);
  const guard = rateGuard(answers, { tracker: meter.rate, need: o.need, part: o.part, maxWaitMs: o.maxWaitMs, log: o.log });
  return {
    fetch: guard.fetch,
    close: async (complete) => {
      o.log(`requests: ${limited.sent()} of at most ${o.maxRequests}, ${limited.unchanged()} with no new content (304), ${pinned} answered with no request`);
      if (kept === null || path === undefined) return;
      try {
        const sealed = await sealTrainKept(path, kept, o.secret, complete);
        o.log(`kept answers: sealed ${sealed.entries} entries, ${Math.ceil(sealed.bytes / 1024)} KiB`);
      } catch (error) {
        // The next run then reads each answer again. A failed seal does not fail the check.
        o.log(`kept answers: the seal failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
