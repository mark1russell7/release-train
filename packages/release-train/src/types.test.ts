import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { WORKFLOW_FILE, hasCiWorkflow } from "./types.ts";

describe("hasCiWorkflow", () => {
  it("finds a workflow file of GitHub Actions in the paths of a tree", () => {
    expect(hasCiWorkflow(["package.json", ".github/workflows/ci.yml"])).toBe(true);
    expect(hasCiWorkflow([".github/workflows/release.yaml"])).toBe(true);
  });

  it("does not take other files of the folder .github as CI", () => {
    expect(hasCiWorkflow([])).toBe(false);
    expect(hasCiWorkflow([".github/renovate.json", ".github/workflows/README.md", ".github/workflows/sub/x.yml", "src/.github/workflows/ci.yml"])).toBe(false);
  });

  it("gives true exactly when one path matches WORKFLOW_FILE (property)", () => {
    const pathArb = fc.oneof(fc.constantFrom(".github/workflows/ci.yml", ".github/workflows/a.yaml", ".github/x.yml", "README.md", "src/index.ts"), fc.string());
    fc.assert(
      fc.property(fc.array(pathArb, { maxLength: 8 }), (paths) => {
        expect(hasCiWorkflow(paths)).toBe(paths.some((p) => WORKFLOW_FILE.test(p)));
        expect(hasCiWorkflow(new Set(paths))).toBe(hasCiWorkflow(paths));
      }),
      { seed: 1221 },
    );
  });
});
