import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiModel, packageReport } from "@mark1russell7/api-report";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { generated, oldReport, SAMPLE, writePackage } from "./report-form.fixture.ts";
import type { Declared, Generated } from "./report-form.fixture.ts";
import { canonicalReport, compareReports, isOldForm } from "./report-form.ts";

const golden = (form: "old" | "new"): string => readFileSync(new URL(`./report-form.${form}.txt`, import.meta.url), "utf8");
const RUNS = { numRuns: 200, seed: seedOf("release-train report-form") };

/** This function gives the report of the installed api-report for a generated package. */
function newReport(g: Generated): string {
  const dir = mkdtempSync(join(tmpdir(), "report-form-"));
  try {
    writePackage(dir, g);
    return packageReport(dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

/** This function adds one declaration of an entry, so each generated package has an export that a test can change. */
const withPlant = (g: Generated, planted: Partial<Declared> | null): Generated => ({
  ...g,
  declared: [...g.declared, { name: "Untouched", file: "index", shape: "const", value: 1, hex: false, chunkRef: false }, ...(planted === null ? [] : [{ name: "Planted", file: "index", shape: "const", value: 7, hex: false, chunkRef: false, ...planted } as Declared])],
});

describe("the two forms of a report", () => {
  it("holds the generated old reports to the text of the real version 0.5.40", () => {
    expect(oldReport(SAMPLE)).toBe(golden("old"));
    expect(newReport(SAMPLE)).toBe(golden("new"));
  });

  it("writes the real old report as the real new version writes it", () => {
    expect(isOldForm(golden("old"))).toBe(true);
    expect(isOldForm(golden("new"))).toBe(false);
    expect(canonicalReport(golden("old"))).toBe(golden("new"));
  });

  it("changes nothing in a report of the new form", () => {
    fc.assert(fc.property(generated, (g) => {
      const text = newReport(g);
      expect(canonicalReport(text)).toBe(text);
    }), RUNS);
  });

  it("reads a report with no declarations and a report with Windows line ends", () => {
    const text = "# The public API of a\n\n## ./data.json: no declaration file\n\nfile ./data.json: data.json\n";
    expect(canonicalReport(text)).toBe(text);
    expect(canonicalReport(golden("old").replaceAll("\n", "\r\n"))).toBe(golden("new"));
  });
});

describe("the comparison of two reports", () => {
  it("gives no finding for the same API in the two forms", () => {
    fc.assert(fc.property(generated, (g) => {
      const after = newReport(g);
      const result = compareReports(oldReport(g), after);
      expect(result.realLines).toEqual([]);
      expect(result.changes).toEqual([]);
      expect(result.formMoved).toBe(true);
      expect(result.formLines.length).toBeGreaterThan(0);
    }), RUNS);
  });

  it("names a removed, an added and a changed export, and each line has one kind", () => {
    fc.assert(fc.property(generated, fc.constantFrom("removed", "added", "changed"), (g, change) => {
      const before = withPlant(g, change === "added" ? null : {});
      const after = newReport(withPlant(g, change === "removed" ? null : change === "added" ? {} : { value: 8 }));
      const result = compareReports(oldReport(before), after);
      expect(result.changes).toEqual([{ change, subpath: ".", name: "Planted" }]);
      const lines = after.split("\n");
      for (const line of result.realLines) if (line.sign === "+") expect(lines[line.line - 1]).toBe(line.text);
      const real = new Set(result.realLines.filter((line) => line.sign === "+").map((line) => line.line));
      expect(result.formLines.filter((line) => real.has(line))).toEqual([]);
    }), RUNS);
  });

  it("counts only the lines that the form changed, also in a report with more changed lines than the limit of diffLines", () => {
    // The home replaces the whole text above 2,000 changes. Each name here changes two lines: its row and its heading.
    const names = Array.from({ length: 1500 }, (_, at) => `N${String(at).padStart(4, "0")}`);
    const rows = names.map((name) => `${name}: dist/index.d.ts#${name}`);
    const declared = names.map((name) => `### dist/index.d.ts#${name}\nexport declare const ${name}: 1;\n`);
    const before = `# The public API of a\n\n## . (dist/index.d.ts): names\n\n${rows.join("\n")}\n\n## Declarations\n\n${declared.join("\n")}`;
    const after = canonicalReport(before);
    const result = compareReports(before, after);
    const lines = after.split("\n");
    expect(result.realLines).toEqual([]);
    expect(result.formLines.map((line) => lines[line - 1])).toEqual([...names.map((name) => `${name}: .#${name}`), ...names.map((name) => `### .#${name}`)]);
  });

  it("names a changed declaration of a chunk and of a namespace by its export", () => {
    const at = (value: number): Generated => ({ declared: [{ name: "Alpha", file: "one", shape: "type", value, hex: true, chunkRef: true }, { name: "Beta", file: "tools", shape: "function", value, hex: true, chunkRef: false }], shared: { Alpha: [{ entry: "svg", alias: "zeta", typeOnly: true }] }, ambient: [], spaces: ["index"], external: [] });
    expect(compareReports(oldReport(at(16)), newReport(at(16))).changes).toEqual([]);
    expect(compareReports(oldReport(at(16)), newReport(at(17))).changes).toEqual([
      { change: "changed", subpath: ".", name: "tools.Beta" },
      { change: "changed", subpath: "./svg", name: "zeta" },
    ]);
  });

  it("names a changed ambient declaration, which the model of api-report does not read", () => {
    const at = (member: string, module: string | null): Generated => ({ declared: [], shared: {}, ambient: [{ file: "index", module, member }], spaces: [], external: [] });
    // The home does not have these names today. When it reads them, `ambientChanges` can go.
    expect(apiModel(newReport(at("Window", null)), "").entries[0]?.names).toEqual([]);
    expect(compareReports(oldReport(at("Window", null)), newReport(at("Theme", null))).changes).toEqual([{ change: "changed", subpath: ".", name: "declare global" }]);
    expect(compareReports(oldReport(at("Window", null)), newReport(at("Window", "a b"))).changes).toEqual([
      { change: "removed", subpath: ".", name: "declare global" },
      { change: "added", subpath: ".", name: 'declare module "a b"' },
    ]);
  });

  it("gives no finding for the space that a new comment leaves in a declaration", () => {
    // A comment before each member of a union gave these two texts, in a report that its CI did not check
    const report = (key: string, text: string): string => `# The public API of a\n\n## . (dist/index.d.ts): names\n\ntype Site: ${key}\n\n## Declarations\n\n### ${key}\n${text}\n`;
    const before = report("dist/index.d.ts#Site", 'type Site = {\n  readonly t: "a | b";\n} | {\n  readonly t: "c";\n};');
    const spaces = report(".#Site", 'type Site =\n{\n  readonly t: "a | b";\n} |   {\n  readonly t: "c";\n};');
    expect(compareReports(before, spaces)).toMatchObject({ formMoved: true, realLines: [], changes: [] });
    expect(compareReports(before, spaces.replace("a | b", "a |  b")).changes).toEqual([{ change: "changed", subpath: ".", name: "Site" }]);
    expect(compareReports(before, spaces.replace("readonly t", "readonlyt")).changes).toEqual([{ change: "changed", subpath: ".", name: "Site" }]);
  });

  it("reads white space next to a mark as no change, and no other text", () => {
    fc.assert(fc.property(generated, fc.infiniteStream(fc.constantFrom("", " ", "\n", "  ")), (g, spaces) => {
      const after = newReport(withPlant(g, {}));
      const at = after.indexOf("### .#Planted\n");
      const spaced = `${after.slice(0, at)}${after.slice(at).replace(/ = |;/, (mark) => `${spaces.next().value}${mark}${spaces.next().value}`.replace(/\n+$/, ""))}`;
      expect(compareReports(oldReport(withPlant(g, {})), spaced).changes).toEqual([]);
      expect(compareReports(oldReport(withPlant(g, { value: 8 })), spaced).changes).toEqual([{ change: "changed", subpath: ".", name: "Planted" }]);
    }), RUNS);
  });

  it("gives a change with no name for a line outside the names", () => {
    const text = "# The public API of a\n\n## ./data.json: no declaration file\n\nfile ./data.json: data.json\n";
    expect(compareReports(text, text.replace(": data.json", ": other.json"))).toMatchObject({ changes: [{ change: "changed", subpath: "", name: "" }], formMoved: false });
  });
});
