// All package names and change notes in these tests are made up.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { changelogTexts, changeNotes, missedKind } from "./change-notes.ts";
import type { MissedKind } from "./change-notes.ts";

const section = (version: string, ...parts: string[]): string => [`## ${version}`, "", ...parts, ""].join("\n");
const entry = (heading: string, text = "The kit draws the border again."): string => `### ${heading} Changes\n\n- abc1234: ${text}\n`;
const RAISE = "### Patch Changes\n\n- Updated dependencies [abc1234]\n  - @ex/core@0.12.0\n";

describe("the change notes of a version", () => {
  it.each([
    ["a patch entry", "0.75.1", [entry("Patch")], "repair", true],
    ["a patch entry in a version x.y.0", "0.75.0", [entry("Patch")], "repair", true],
    ["only a raise of a dependency", "0.75.1", [RAISE], "repair", false],
    ["a minor entry before 1.0.0", "0.75.0", [entry("Minor")], "break", false],
    ["a minor entry from 1.0.0 on", "1.4.0", [entry("Minor")], "feature", false],
    ["a minor entry and a patch entry", "1.4.0", [entry("Minor"), entry("Patch")], "feature", true],
    ["a major entry", "2.0.0", [entry("Major"), entry("Patch")], "break", true],
    ["a break mark in a patch entry", "0.75.1", [entry("Patch", "This version has breaking changes. The export `border` is gone.")], "break", true],
    ["no heading and a PATCH above 0", "0.75.1", ["The kit draws the border again."], "repair", false],
    ["no heading and a new MINOR from 1.0.0 on", "1.4.0", ["A new border."], "feature", false],
    ["no heading and a new MINOR before 1.0.0", "0.75.0", ["A new border."], "break", false],
    ["no heading and a new MAJOR", "2.0.0", ["A new border."], "break", false],
  ])("%s: %s", (_, version, parts, kind, repairs) => {
    expect(changeNotes(`# @ex/kit\n\n${section(version, ...parts)}`).get(version)).toEqual({ kind, repairs });
  });

  it("reads each version apart, and no text of another heading", () => {
    const text = `# @ex/kit\n\n${section("0.75.1", entry("Patch"))}\n## Notes for readers\n\n${entry("Major")}\n${section("0.75.0", entry("Minor"))}`;
    expect([...changeNotes(text)]).toEqual([["0.75.1", { kind: "repair", repairs: true }], ["0.75.0", { kind: "break", repairs: false }]]);
    expect(changelogTexts(text).map((x) => x.version)).toEqual(["0.75.1", "0.75.0"]);
    expect(changeNotes("")).toEqual(new Map());
  });
});

describe("the kind of the missed versions", () => {
  const notes = new Map([["1.0.1", { kind: "repair", repairs: true }], ["1.1.0", { kind: "feature", repairs: false }], ["2.0.0", { kind: "break", repairs: false }]] as const);
  it.each<[string[], MissedKind]>([
    [["1.0.1"], "repair"],
    [["1.0.1", "1.1.0"], "feature"],
    [["1.0.1", "1.1.0", "2.0.0"], "break"],
    [["1.0.1", "1.0.2"], "unknown"],
    [["1.0.2", "2.0.0"], "break"],
    [[], "unknown"],
  ])("%j is %s", (versions, kind) => {
    expect(missedKind(versions, notes)).toBe(kind);
  });

  it("does not depend on the order of the versions, and one more version never makes a break less", () => {
    const list = fc.array(fc.constantFrom("1.0.1", "1.0.2", "1.1.0", "2.0.0"), { minLength: 1, maxLength: 8 });
    fc.assert(
      fc.property(list, list, (a, b) => {
        expect(missedKind([...a].reverse(), notes)).toBe(missedKind(a, notes));
        if (missedKind(a, notes) === "break") expect(missedKind([...a, ...b], notes)).toBe("break");
        if (missedKind([...a, ...b], notes) === "repair") expect(missedKind(a, notes)).toBe("repair");
      }),
      { numRuns: 300, seed: 20261229 },
    );
  });
});
