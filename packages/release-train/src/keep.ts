import semver from "semver";
import { SETTINGS_KEY } from "./merge-gates.ts";

/**
 * One range that a repository keeps on purpose, from the field `releaseTrain.keep` of its root package.json. The train
 * does not move the range of `dep` in the package.json of the folder `path`, and it lists the range as kept in the report.
 *
 * The field maps a package folder (the root folder is "" or ".") to the names of the kept packages and the reason of
 * each keep:
 *
 *   "releaseTrain": { "keep": { "packages/site": { "@ex/packing": "The data stamp is a fixed study of 0.6.1." } } }
 *
 * Only an exact range (one version, such as `0.6.1`) can be kept. A caret range moves with each install, so a keep of
 * it says nothing. On 11-27 the train moved the exact pin `0.6.1` of a site to `^0.20.0`, and its stamp test stayed red
 * for 24 hours (item strategy/train-keep-exact-ranges).
 */
export interface KeptRange {
  /** The folder of the package.json in the repository. The root folder is the empty string. */
  path: string;
  dep: string;
  reason: string;
}

/** The result of `readKeeps`. Only a valid keep is in `keeps`. */
export interface KeepReading {
  keeps: KeptRange[];
  faults: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** This function gives the folder of a key of the field: no "./" at the start, no "/" at the end, and "" for the root. */
export function keepFolder(key: string): string {
  const folder = key.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  return folder === "." ? "" : folder;
}

/**
 * This function reads the kept ranges of a root package.json. A manifest with no field `releaseTrain.keep` has no keeps
 * and no faults. A folder that is not an object, and a keep with no reason, give a fault and keep nothing.
 */
export function readKeeps(manifest: unknown): KeepReading {
  if (!isRecord(manifest)) return { keeps: [], faults: [] };
  const settings = manifest[SETTINGS_KEY];
  if (!isRecord(settings)) return { keeps: [], faults: [] };
  const field = settings["keep"];
  if (field === undefined) return { keeps: [], faults: [] };
  if (!isRecord(field)) return { keeps: [], faults: [`${SETTINGS_KEY}.keep is not an object of package folders`] };
  const reading: KeepReading = { keeps: [], faults: [] };
  for (const [key, deps] of Object.entries(field)) {
    const name = `${SETTINGS_KEY}.keep["${key}"]`;
    if (!isRecord(deps)) {
      reading.faults.push(`${name} is not an object of package names and reasons`);
      continue;
    }
    for (const [dep, reason] of Object.entries(deps)) {
      if (typeof reason !== "string" || reason.trim() === "") {
        reading.faults.push(`${name}["${dep}"] has no reason: a kept range needs one, in plain words`);
        continue;
      }
      reading.keeps.push({ path: keepFolder(key), dep, reason: reason.trim() });
    }
  }
  return reading;
}

/** This function tells if a range is exact: one version, also with "=" or "v" before it. Only an exact range can be kept. */
export function isExactRange(range: string): boolean {
  return semver.valid(semver.clean(range) ?? "") !== null;
}

/** This function gives the keep of the range of `dep` in the folder `path`, or undefined. */
export function keepOf(keeps: readonly KeptRange[] | undefined, path: string, dep: string): KeptRange | undefined {
  return keeps?.find((k) => k.path === path && k.dep === dep);
}
