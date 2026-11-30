// All names in these tests are made up.
import { describe, expect, it } from "vitest";
import { isExactRange, keepFolder, keepOf, readKeeps } from "./keep.ts";

describe("readKeeps", () => {
  it("reads nothing from a manifest with no field", () => {
    expect(readKeeps({ name: "x" })).toEqual({ keeps: [], faults: [] });
    expect(readKeeps({ releaseTrain: { mergeGates: [] } })).toEqual({ keeps: [], faults: [] });
    expect(readKeeps(null)).toEqual({ keeps: [], faults: [] });
  });

  it("reads each folder and package with its reason", () => {
    const r = readKeeps({ releaseTrain: { keep: { ".": { a: "why a" }, "./packages/site/": { b: " why b " } } } });
    expect(r).toEqual({ keeps: [{ path: "", dep: "a", reason: "why a" }, { path: "packages/site", dep: "b", reason: "why b" }], faults: [] });
  });

  it("gives a fault for a wrong shape and for a keep with no reason", () => {
    expect(readKeeps({ releaseTrain: { keep: [] } }).faults).toHaveLength(1);
    const r = readKeeps({ releaseTrain: { keep: { site: "b", web: { c: "", d: 1, e: "ok" } } } });
    expect(r.keeps).toEqual([{ path: "web", dep: "e", reason: "ok" }]);
    expect(r.faults).toHaveLength(3);
  });
});

describe("isExactRange", () => {
  it("takes one version only", () => {
    for (const r of ["0.6.1", "=0.6.1", "v0.6.1", "1.2.3-rc.1"]) expect(isExactRange(r), r).toBe(true);
    for (const r of ["^0.6.1", "~0.6.1", "0.6", "*", ">=1.0.0", "1.x", "latest", "workspace:*"]) expect(isExactRange(r), r).toBe(false);
  });
});

describe("keepFolder and keepOf", () => {
  it("normalizes a folder key and finds a keep", () => {
    expect(["", ".", "./", " packages\\site\\ "].map(keepFolder)).toEqual(["", "", "", "packages/site"]);
    const keeps = [{ path: "packages/site", dep: "b", reason: "r" }];
    expect(keepOf(keeps, "packages/site", "b")).toBe(keeps[0]);
    expect(keepOf(keeps, "", "b")).toBeUndefined();
    expect(keepOf(undefined, "", "b")).toBeUndefined();
  });
});
