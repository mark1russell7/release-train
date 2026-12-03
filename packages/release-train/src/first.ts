import { fieldOf, isRecord, textOf } from "@mark1russell7/optional/read";
import { DAY_MS, dayStart } from "./holds.ts";

/** The file of the first list in the root of the repository. */
export const FIRST_FILE = "train-first.json";

/** The most days from the run to the date of an entry of the first list. */
export const FIRST_MAX_DAYS = 14;

/**
 * One repository whose items go first in the push queue of a run. The owner sets the list from the current priority of
 * the work. An entry has a reason and a last day, so the list does not keep an old priority.
 */
export interface FirstRepo {
  /** The repository as `account/name`. */
  repo: string;
  /** The reason in plain words. */
  reason: string;
  /** The last day of the entry, as `YYYY-MM-DD` in UTC. */
  until: string;
}

/** The result of `readFirst`. Only a valid entry is in `repos`. */
export interface FirstReading {
  repos: FirstRepo[];
  faults: string[];
}

/** This function gives the entry of a record of the file. A field that is not text is an empty field. */
function entryOf(record: unknown): FirstRepo {
  const field = (key: string): string => (textOf(record, key) ?? "").trim();
  return { repo: field("repo"), reason: field("reason"), until: field("until") };
}

/** This function gives the faults of one entry at the time `now`. */
function entryFaults(entry: FirstRepo, now: Date): string[] {
  const name = entry.repo === "" ? "An entry with no repo" : entry.repo;
  const faults: string[] = [];
  if (!/^[\w.-]+\/[\w.-]+$/.test(entry.repo)) faults.push(`${name}: the field repo is not of the form account/name.`);
  if (entry.reason === "") faults.push(`${name}: the entry has no reason.`);
  const start = dayStart(entry.until);
  if (start === null) {
    faults.push(`${name}: the entry has no date of the form YYYY-MM-DD.`);
    return faults;
  }
  const today = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
  if (start < today) faults.push(`${name}: the date ${entry.until} of the entry is in the past.`);
  if (start - today > FIRST_MAX_DAYS * DAY_MS) faults.push(`${name}: the date ${entry.until} of the entry is more than ${FIRST_MAX_DAYS} days after the run.`);
  return faults;
}

/** This function reads the value of the file of the first list. An entry with a fault has no effect, and the run writes the fault. */
export function readFirst(value: unknown, now: Date): FirstReading {
  const list = isRecord(value) ? fieldOf(value, "first") : undefined;
  if (!Array.isArray(list)) return { repos: [], faults: ["The file of the first list has no list first."] };
  const reading: FirstReading = { repos: [], faults: [] };
  const seen = new Set<string>();
  for (const item of list as unknown[]) {
    const entry = entryOf(item);
    const faults = entryFaults(entry, now);
    if (entry.repo !== "" && seen.has(entry.repo)) faults.push(`${entry.repo}: the file has two entries of this repository.`);
    seen.add(entry.repo);
    reading.faults.push(...faults);
    if (faults.length === 0) reading.repos.push(entry);
  }
  return reading;
}
