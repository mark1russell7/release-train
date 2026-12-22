import { describe, expect, it } from "vitest";
import type { GhResponse, GitHub } from "./github.ts";
import { RateStop } from "./meter.ts";
import { ADVISORY_PAGES, AFFECTS_MAX, type AdvisoryRange, advisoryRange, advisoryRanges, readAdvisories, securityFixes } from "./security.ts";

const GHSA = "GHSA-aaaa-bbbb-cccc";
/** This function gives an advisory in the form of the two lists of GitHub. */
const advisory = (name: string, range: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  ghsa_id: GHSA,
  withdrawn_at: null,
  vulnerabilities: [{ package: { ecosystem: "npm", name }, vulnerable_version_range: range }],
  ...more,
});
const known = (name: string, range: string, id = GHSA): AdvisoryRange => ({ id, package: name, range });

/** This function gives a client that answers each path from `answers`, and keeps the paths. */
function client(answers: (path: string) => Partial<GhResponse<unknown>>): { gh: GitHub; paths: string[] } {
  const paths: string[] = [];
  const gh: GitHub = {
    request: (async (_method: string, path: string) => {
      paths.push(path);
      return { status: 200, ok: true, data: [], message: null, ...answers(path) };
    }) as GitHub["request"],
    graphql: async () => ({ data: null, errors: [] }),
  };
  return { gh, paths };
}

describe("advisoryRange", () => {
  it("reads the forms that GitHub writes", () => {
    expect(advisoryRange(">= 1.0.0, < 1.0.1")).toBe(">=1.0.0 <1.0.1");
    expect(advisoryRange("= 4.17.23")).toBe("4.17.23");
    expect(advisoryRange("<= 2.0.0")).toBe("<=2.0.0");
  });

  it("refuses an empty range and a text, so they do not cover each version", () => {
    expect(advisoryRange("")).toBeNull();
    expect(advisoryRange(" , ")).toBeNull();
    expect(advisoryRange("all versions before the fix")).toBeNull();
  });
});

describe("advisoryRanges", () => {
  it("leaves out a withdrawn advisory, a draft and a package of another registry", () => {
    const page = [
      advisory("fix", "< 1.0.1", { withdrawn_at: "2026-01-01T00:00:00Z" }),
      advisory("fix", "< 1.0.1", { state: "draft" }),
      { ghsa_id: GHSA, vulnerabilities: [{ package: { ecosystem: "pip", name: "fix" }, vulnerable_version_range: "< 1.0.1" }] },
      advisory("fix", "< 1.0.2", { state: "published" }),
    ];
    expect(advisoryRanges(page)).toEqual({ ranges: [known("fix", "<1.0.2")], unreadable: 0 });
  });

  it("counts a range that it cannot read, and reads a wrong form as nothing", () => {
    expect(advisoryRanges([advisory("fix", "")])).toEqual({ ranges: [], unreadable: 1 });
    for (const page of [null, {}, [null], [{ ghsa_id: GHSA }], [{ ghsa_id: GHSA, vulnerabilities: [null] }]]) expect(advisoryRanges(page)).toEqual({ ranges: [], unreadable: 0 });
  });
});

describe("securityFixes", () => {
  const ranges = [known("fix", ">=1.0.0 <1.0.1")];

  it("finds a change that goes out of the range of an advisory", () => {
    expect(securityFixes([{ dep: "fix", from: "1.0.0", to: "1.0.1" }], ranges)).toEqual([{ dep: "fix", from: "1.0.0", to: "1.0.1", advisories: [GHSA] }]);
  });

  it("finds nothing when the old version is not covered, the new one is still covered, or the old one is not known", () => {
    expect(securityFixes([{ dep: "fix", from: "1.0.1", to: "1.0.2" }], ranges)).toEqual([]);
    expect(securityFixes([{ dep: "fix", from: "1.0.0", to: "1.0.0" }], ranges)).toEqual([]);
    expect(securityFixes([{ dep: "fix", from: null, to: "1.0.1" }], ranges)).toEqual([]);
    expect(securityFixes([{ dep: "other", from: "1.0.0", to: "1.0.1" }], ranges)).toEqual([]);
  });

  it("finds nothing when a second range of the same advisory covers the new version", () => {
    expect(securityFixes([{ dep: "fix", from: "1.0.0", to: "2.0.0" }], [...ranges, known("fix", ">=2.0.0 <2.0.1")])).toEqual([]);
  });

  it("gives each change one time, with its advisories in order", () => {
    const two = [known("fix", "<1.0.1", "GHSA-zzzz-zzzz-zzzz"), known("fix", "<1.0.1")];
    const change = { dep: "fix", from: "1.0.0", to: "1.0.1" };
    expect(securityFixes([change, change], two)).toEqual([{ ...change, advisories: [GHSA, "GHSA-zzzz-zzzz-zzzz"] }]);
  });

  it("reads a prerelease as a version of the range", () => {
    expect(securityFixes([{ dep: "fix", from: "1.0.1-rc.1", to: "1.0.1" }], [known("fix", "<1.0.1")])).toHaveLength(1);
  });
});

describe("readAdvisories", () => {
  const targets = [
    { package: "@ex/fix", repo: "example-owner/fix-repo" },
    { package: "@ex/two", repo: "example-owner/fix-repo" },
  ];

  it("asks the global list one time and each repository one time, and joins the two lists", async () => {
    const { gh, paths } = client(() => ({ data: [advisory("@ex/fix", "< 1.0.1"), advisory("stranger", "< 9.0.0")] }));
    expect(await readAdvisories(gh, targets)).toEqual({ ranges: [known("@ex/fix", "<1.0.1")], failed: 0, unreadable: 0 });
    expect(paths).toEqual([
      "/advisories?ecosystem=npm&per_page=100&affects=%40ex%2Ffix%2C%40ex%2Ftwo",
      "/repos/example-owner/fix-repo/security-advisories?state=published&per_page=100",
    ]);
  });

  it("splits a long list of names, and asks nothing with no target", async () => {
    const many = Array.from({ length: AFFECTS_MAX + 1 }, (_, n) => ({ package: `p${n}`, repo: "example-owner/one" }));
    const { gh, paths } = client(() => ({}));
    await readAdvisories(gh, many);
    expect(paths.filter((p) => p.startsWith("/advisories"))).toHaveLength(2);
    const none = client(() => ({}));
    expect(await readAdvisories(none.gh, [])).toEqual({ ranges: [], failed: 0, unreadable: 0 });
    expect(none.paths).toEqual([]);
  });

  it("follows the pages, and counts a list with too many pages as a failed read", async () => {
    const pages = client((path) => (path === "next" ? { data: [advisory("@ex/two", "< 2.0.0")] } : path.startsWith("/advisories") ? { next: "next" } : {}));
    expect(await readAdvisories(pages.gh, targets)).toEqual({ ranges: [known("@ex/two", "<2.0.0")], failed: 0, unreadable: 0 });
    const endless = client((path) => (path.startsWith("/repos") ? {} : { next: "again" }));
    expect((await readAdvisories(endless.gh, targets)).failed).toBe(1);
    expect(endless.paths).toHaveLength(ADVISORY_PAGES + 1);
  });

  it("keeps the advisories of one list when the other list fails", async () => {
    const refused = client((path) => (path.startsWith("/repos") ? { ok: false, status: 403, data: { message: "no" } } : { data: [advisory("@ex/fix", "< 1.0.1")] }));
    expect(await readAdvisories(refused.gh, targets)).toEqual({ ranges: [known("@ex/fix", "<1.0.1")], failed: 1, unreadable: 0 });
    const broken = client((path) => {
      if (path.startsWith("/advisories")) throw new Error("no network");
      return { data: [advisory("@ex/fix", "< 1.0.1")] };
    });
    expect(await readAdvisories(broken.gh, targets)).toEqual({ ranges: [known("@ex/fix", "<1.0.1")], failed: 1, unreadable: 0 });
  });

  it("gives the stop of the rate budget to the caller", async () => {
    const { gh } = client(() => {
      throw new RateStop("stop", "2026-01-01T00:00:00Z");
    });
    await expect(readAdvisories(gh, targets)).rejects.toBeInstanceOf(RateStop);
  });
});
