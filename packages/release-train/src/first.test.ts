import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FIRST_FILE, readFirst } from "./first.ts";

const now = new Date("2026-12-03T03:00:00Z");
const entry = { repo: "ex/a", reason: "The current work needs it first.", until: "2026-12-10" };

describe("readFirst", () => {
  it("keeps a valid entry", () => {
    expect(readFirst({ first: [entry] }, now)).toEqual({ repos: [entry], faults: [] });
  });

  it("gives a fault for a file with no list", () => {
    expect(readFirst({}, now)).toEqual({ repos: [], faults: ["The file of the first list has no list first."] });
    expect(readFirst(null, now).faults).toHaveLength(1);
  });

  it("drops each entry with a fault, and keeps the valid entries", () => {
    const reading = readFirst(
      {
        first: [
          entry,
          { ...entry, repo: "b" },
          { ...entry, repo: "ex/c", reason: " " },
          { ...entry, repo: "ex/d", until: "2026-12-02" },
          { ...entry, repo: "ex/e", until: "2026-12-18" },
          { ...entry, repo: "ex/f", until: "12/10/2026" },
          { ...entry, repo: 7 },
          entry,
        ],
      },
      now,
    );
    expect(reading.repos).toEqual([entry]);
    expect(reading.faults).toEqual([
      "b: the field repo is not of the form account/name.",
      "ex/c: the entry has no reason.",
      "ex/d: the date 2026-12-02 of the entry is in the past.",
      "ex/e: the date 2026-12-18 of the entry is more than 14 days after the run.",
      "ex/f: the entry has no date of the form YYYY-MM-DD.",
      "An entry with no repo: the field repo is not of the form account/name.",
      "ex/a: the file has two entries of this repository.",
    ]);
  });

  it("keeps the entry on its last day and on the 14th day", () => {
    expect(readFirst({ first: [{ ...entry, until: "2026-12-03" }] }, now).faults).toEqual([]);
    expect(readFirst({ first: [{ ...entry, until: "2026-12-17" }] }, now).faults).toEqual([]);
  });

  it("reads the file of the repository with no fault of form", () => {
    const value: unknown = JSON.parse(readFileSync(new URL(`../../../${FIRST_FILE}`, import.meta.url), "utf8"));
    // The test drops the faults of a date, so a date in the past does not fail a later build. The run writes that fault.
    const faults = readFirst(value, now).faults.filter((f) => !f.includes("in the past") && !f.includes("days after the run"));
    expect(faults).toEqual([]);
  });
});
