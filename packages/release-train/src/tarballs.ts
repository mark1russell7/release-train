// The wait for the tarballs of the new versions. The npm registry can list a version some minutes before each server of
// its CDN has the tarball. In that time, an install of the version fails with HTTP 404, and CI of the pull request is red.
import { retry, type Clock } from "@mark1russell7/service";
import { backoffDelay, type Backoff } from "@mark1russell7/service/backoff";
import type { FetchFn } from "./collect.ts";

/** One version of a package on npm. */
export interface PackageVersion {
  readonly dep: string;
  readonly version: string;
}

/** The backoff between the requests of one tarball: 2 s, 4 s, 8 s, 16 s, then 30 s. Each time is in milliseconds. */
export const TARBALL_BACKOFF: Backoff = { base: 2000, factor: 2, cap: 30_000 };

/** This number is the most requests for one tarball, the first request included. */
export const TARBALL_TRIES = 9;

/** This time is the most time of one request, in milliseconds. */
const REQUEST_LIMIT = 10_000;

/** The most time that the train waits between the requests of one tarball, in milliseconds. */
export const TARBALL_WAIT_MS: number = Array.from({ length: TARBALL_TRIES - 1 }, (_, i) => backoffDelay(TARBALL_BACKOFF, i + 1)).reduce((sum, ms) => sum + ms, 0);

/** The options of `tarballWait`. */
export interface TarballWaitOptions {
  /** The function that sends the requests. */
  fetch: FetchFn;
  /** This function gives the tarball URL that the npm document has for a version, or undefined when it has none. */
  tarballOf: (dep: string, version: string) => Promise<string | undefined>;
  /** The URL of the npm registry, with no slash at its end. */
  registry: string;
  /** This function gets one line for each new request and for each tarball that is not ready. */
  log?: (line: string) => void;
  /** This clock waits between the requests. Tests give a clock that does not wait. */
  clock?: Clock;
}

/** This function gives the usual tarball URL of a version, for a version that the read npm document does not have yet. */
export function tarballUrl(registry: string, dep: string, version: string): string {
  return `${registry}/${dep}/-/${dep.slice(dep.indexOf("/") + 1)}-${version}.tgz`;
}

/**
 * This function makes the wait of one run. The wait sends `HEAD` requests to the tarball of each version. It ends at the
 * first answer with a status from 200 to 299, or after the last try. It gives the versions with no tarball as `name@version`,
 * in the order of the input. The run waits for each tarball at most one time, also when many repositories use its version.
 */
export function tarballWait(o: TarballWaitOptions): (versions: readonly PackageVersion[]) => Promise<string[]> {
  const log = o.log ?? ((): void => {});
  const known = new Map<string, Promise<boolean>>();
  const ready = async (id: string, { dep, version }: PackageVersion): Promise<boolean> => {
    const url = (await o.tarballOf(dep, version)) ?? tarballUrl(o.registry, dep, version);
    try {
      await retry(
        async () => {
          const res = await o.fetch(url, { method: "HEAD", signal: AbortSignal.timeout(REQUEST_LIMIT) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
        },
        {
          ...TARBALL_BACKOFF,
          tries: TARBALL_TRIES,
          ...(o.clock ? { clock: o.clock } : {}),
          delayOf: (error, attempt) => {
            log(`tarball of ${id}: ${error instanceof Error ? error.message : String(error)}, retry ${attempt} of ${TARBALL_TRIES - 1}`);
            return null;
          },
        },
      );
      return true;
    } catch (error) {
      log(`::warning::The tarball of ${id} is not ready after ${TARBALL_TRIES} requests: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
  return async (versions) => {
    const unique = new Map(versions.map((v) => [`${v.dep}@${v.version}`, v] as const));
    const states = await Promise.all(
      [...unique].map(async ([id, v]) => {
        const state = known.get(id) ?? ready(id, v);
        known.set(id, state);
        return { id, ready: await state };
      }),
    );
    return states.filter((s) => !s.ready).map((s) => s.id);
  };
}
