import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { GhResponse, GitHub } from "./github.ts";
import { RateStop } from "./meter.ts";
import { ADVISORY_PAGES, AFFECTS_MAX, type AdvisoryRange, advisoryRange, advisoryRanges, readAdvisories, securityChanges, securityText } from "./security.ts";

const GHSA = "GHSA-aaaa-bbbb-cccc";
/** This function gives an advisory in the form of the two lists of GitHub. */
const advisory = (name: string, range: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  ghsa_id: GHSA,
  withdrawn_at: null,
  vulnerabilities: [{ package: { ecosystem: "npm", name }, vulnerable_version_range: range }],
  ...more,
});
/** This function gives one range of an advisory. The text of the range is the part of a `vers` text after the scheme. */
const known = (name: string, range: string, id = GHSA): AdvisoryRange => ({ id, package: name, range: `vers:npm/${range}`, level: null, patched: null });
const fact = (firstGood: string | null = "1.0.1") => ({ id: GHSA, level: null, firstGood });
const SEED = seedOf("release-train/security");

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
    expect(advisoryRange(">= 1.0.0, < 1.0.1")).toEqual(["vers:npm/>=1.0.0|<1.0.1"]);
    expect(advisoryRange("= 4.17.23")).toEqual(["vers:npm/4.17.23"]);
    expect(advisoryRange("<= 2.0.0")).toEqual(["vers:npm/<=2.0.0"]);
    expect(advisoryRange("*")).toEqual(["vers:npm/*"]);
  });

  it("gives one text for each part of a range with two parts", () => {
    expect(advisoryRange("< 1.0.1 || >= 2.0.0, < 2.0.1")).toEqual(["vers:npm/<1.0.1", "vers:npm/>=2.0.0|<2.0.1"]);
  });

  it("refuses an empty range and a text, so they do not cover each version", () => {
    expect(advisoryRange("")).toBeNull();
    expect(advisoryRange(" , ")).toBeNull();
    expect(advisoryRange("all versions before the fix")).toBeNull();
  });

  it("refuses limits that hold no version, because the union of them holds almost each version", () => {
    expect(advisoryRange(">= 2.0.0, < 1.0.0")).toBeNull();
    expect(advisoryRange("> 1.0.0, > 2.0.0")).toBeNull();
    expect(advisoryRange("> 1.0.0, <= 1.0.0")).toBeNull();
  });

  it("reads the two limits in each order, and two equal limits as one version", () => {
    expect(advisoryRange("< 1.0.1, >= 1.0.0")).toEqual(["vers:npm/>=1.0.0|<1.0.1"]);
    expect(advisoryRange(">= 1.0.0, <= 1.0.0")).toEqual(["vers:npm/1.0.0"]);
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
    expect(advisoryRanges(page)).toEqual({ ranges: [known("fix", "<1.0.2")], unreadable: 0, withdrawn: [GHSA] });
  });

  it("reads the level and the first good version of the two lists", () => {
    const of = (more: Record<string, unknown>, severity?: string) =>
      advisoryRanges([{ ghsa_id: GHSA, severity, vulnerabilities: [{ package: { ecosystem: "npm", name: "fix" }, vulnerable_version_range: "< 1.0.1", ...more }] }]).ranges[0];
    expect(of({ first_patched_version: "1.0.1" }, "critical")).toMatchObject({ level: "critical", patched: "1.0.1" });
    expect(of({ patched_versions: "1.0.1" }, "medium")).toMatchObject({ level: "medium", patched: "1.0.1" });
    expect(of({ patched_versions: ">= 1.0.1" }, "unknown")).toMatchObject({ level: null, patched: null });
  });

  it("counts a range that it cannot read, and reads a wrong form as nothing", () => {
    expect(advisoryRanges([advisory("fix", "")])).toEqual({ ranges: [], unreadable: 1, withdrawn: [] });
    for (const page of [null, {}, [null], [{ ghsa_id: GHSA }], [{ ghsa_id: GHSA, vulnerabilities: [null] }]]) expect(advisoryRanges(page)).toEqual({ ranges: [], unreadable: 0, withdrawn: [] });
  });
});

describe("securityChanges", () => {
  const ranges = [known("fix", ">=1.0.0|<1.0.1")];
  const none = { fixes: [], covered: [] };

  it("finds a change that goes out of the range of an advisory", () => {
    expect(securityChanges([{ dep: "fix", from: "1.0.0", to: "1.0.1" }], ranges)).toEqual({ fixes: [{ dep: "fix", from: "1.0.0", to: "1.0.1", advisories: [fact()] }], covered: [] });
  });

  it("finds nothing when the old version is not covered, or the old one is not known", () => {
    expect(securityChanges([{ dep: "fix", from: "1.0.1", to: "1.0.2" }], ranges)).toEqual(none);
    expect(securityChanges([{ dep: "fix", from: null, to: "1.0.1" }], ranges)).toEqual(none);
    expect(securityChanges([{ dep: "other", from: "1.0.0", to: "1.0.1" }], ranges)).toEqual(none);
  });

  it("gives a new version that the advisory still covers as covered, not as a fix", () => {
    const wide = [known("fix", "<1.0.5")];
    const change = { dep: "fix", from: "1.0.0", to: "1.0.1" };
    expect(securityChanges([change], wide)).toEqual({ fixes: [], covered: [{ ...change, advisories: [fact("1.0.5")] }] });
  });

  it("finds no fix when a second range of the same advisory covers the new version", () => {
    const found = securityChanges([{ dep: "fix", from: "1.0.0", to: "2.0.0" }], [...ranges, known("fix", ">=2.0.0|<2.0.1")]);
    expect(found.fixes).toEqual([]);
    expect(found.covered).toHaveLength(1);
  });

  it("gives the two results of one change from two advisories", () => {
    const change = { dep: "fix", from: "1.0.0", to: "1.0.1" };
    const found = securityChanges([change], [...ranges, known("fix", "<1.0.5", "GHSA-zzzz-zzzz-zzzz")]);
    expect(found.fixes.map((f) => f.advisories.map((a) => a.id))).toEqual([[GHSA]]);
    expect(found.covered.map((f) => f.advisories.map((a) => a.id))).toEqual([["GHSA-zzzz-zzzz-zzzz"]]);
  });

  it("gives each change one time, with its advisories in order", () => {
    const two = [known("fix", "<1.0.1", "GHSA-zzzz-zzzz-zzzz"), known("fix", "<1.0.1")];
    const change = { dep: "fix", from: "1.0.0", to: "1.0.1" };
    expect(securityChanges([change, change], two).fixes).toEqual([{ ...change, advisories: [fact(), { ...fact(), id: "GHSA-zzzz-zzzz-zzzz" }] }]);
  });

  it("reads a prerelease as a version of the range", () => {
    expect(securityChanges([{ dep: "fix", from: "1.0.1-rc.1", to: "1.0.1" }], [known("fix", "<1.0.1")]).fixes).toHaveLength(1);
  });

  it("takes a version that is not readable as no version of a range", () => {
    expect(securityChanges([{ dep: "fix", from: "latest", to: "1.0.1" }], [known("fix", "*")])).toEqual(none);
    expect(securityChanges([{ dep: "fix", from: "1.0.0", to: "latest" }], ranges).fixes).toEqual([]);
  });

  it("gives the level and the first good version from each source that tells them", () => {
    const change = [{ dep: "fix", from: "1.0.0", to: "2.0.0" }];
    const facts = (...found: AdvisoryRange[]) => securityChanges(change, found).fixes[0]?.advisories[0];
    // The range `<=1.0.0` has no first good version, so the field of the source gives it.
    expect(facts({ ...known("fix", "<=1.0.0"), level: "high", patched: "1.0.4" })).toEqual({ id: GHSA, level: "high", firstGood: "1.0.4" });
    expect(facts(known("fix", "<=1.0.0"))).toEqual({ id: GHSA, level: null, firstGood: null });
    expect(facts(known("fix", "<1.0.1"), { ...known("fix", "<1.0.1"), level: "low" })).toEqual({ id: GHSA, level: "low", firstGood: "1.0.1" });
    // A source can name a version that the advisory covers, or a version of an older line.
    expect(facts({ ...known("fix", "<1.0.3"), patched: "1.0.1" })?.firstGood).toBe("1.0.3");
    expect(facts({ ...known("fix", ">=1.0.0|<1.0.3"), patched: "0.9.9" })?.firstGood).toBe("1.0.3");
    expect(facts(known("fix", "<2.0.0-0"))?.firstGood).toBe("2.0.0");
  });

  describe("on made ranges", () => {
    const part = fc.nat({ max: 6 });
    const version = fc.tuple(part, part, part).map((v) => v.join("."));
    const order = (a: string, b: string): number => a.localeCompare(b, "en", { numeric: true });
    /** Four versions in their order: the start of a range, a version in it, its end, and a version at or after the end. */
    const four = fc.uniqueArray(version, { minLength: 4, maxLength: 4 }).map((v) => v.sort(order) as [string, string, string, string]);
    const isUrgent = (from: string, to: string, text: string): boolean => {
      const { ranges: made, unreadable } = advisoryRanges([advisory("fix", text)]);
      expect(unreadable).toBe(0);
      return securityChanges([{ dep: "fix", from, to }], made).fixes.length > 0;
    };

    it("never finds an update inside the range urgent", () => {
      fc.assert(fc.property(four, ([start, one, two, end]) => {
        expect(isUrgent(one, two, `>= ${start}, < ${end}`)).toBe(false);
        expect(isUrgent(start, two, `>= ${start}, < ${end}`)).toBe(false);
        expect(isUrgent(one, two, `<= ${two}`)).toBe(false);
      }), { seed: SEED });
    });

    it("always finds an update from inside to outside urgent, with the end as the first good version", () => {
      fc.assert(fc.property(four, ([start, inside, end, after]) => {
        for (const to of [end, after]) for (const from of [start, inside]) expect(isUrgent(from, to, `>= ${start}, < ${end}`)).toBe(true);
        expect(isUrgent(inside, end, `<= ${inside}`)).toBe(true);
        const made = advisoryRanges([advisory("fix", `>= ${start}, < ${end}`)]).ranges;
        expect(securityChanges([{ dep: "fix", from: inside, to: after }], made).fixes[0]?.advisories[0]?.firstGood).toBe(end);
      }), { seed: SEED });
    });

    it("never finds an update from outside urgent", () => {
      fc.assert(fc.property(four, ([before, start, end, after]) => {
        for (const to of [start, end, after]) expect(isUrgent(before, to, `>= ${start}, < ${end}`)).toBe(false);
        expect(isUrgent(end, after, `>= ${start}, < ${end}`)).toBe(false);
      }), { seed: SEED });
    });
  });
});

describe("securityText", () => {
  it("tells the id, the level and the first good version, with a link to the page of the source", () => {
    const fix = { dep: "fix", from: "1.0.0", to: "1.0.2", advisories: [{ id: GHSA, level: "high" as const, firstGood: "1.0.1" }, { id: "MAL-2026-1", level: null, firstGood: null }] };
    expect(securityText(fix)).toBe(`\`fix\` 1.0.0 -> 1.0.2: ${GHSA} (level high, first good version 1.0.1), MAL-2026-1 (no level, no known good version)`);
    expect(securityText(fix, true)).toContain(`[${GHSA}](https://github.com/advisories/${GHSA}) (level high`);
    expect(securityText(fix, true)).toContain("[MAL-2026-1](https://osv.dev/vulnerability/MAL-2026-1)");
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

  it("joins the third source, and leaves out a package that is not a target", async () => {
    const { gh } = client(() => ({}));
    const asked: (readonly string[])[] = [];
    const more = async (names: readonly string[]) => (asked.push(names), { ranges: [known("@ex/fix", "<1.0.1"), known("stranger", "*")], failed: 0, unreadable: 1 });
    expect(await readAdvisories(gh, targets, more)).toEqual({ ranges: [known("@ex/fix", "<1.0.1")], failed: 0, unreadable: 1 });
    expect(asked).toEqual([["@ex/fix", "@ex/two"]]);
  });

  it("takes the ranges of GitHub before the copy of the same advisory in the third source", async () => {
    const { gh } = client((path) => (path.startsWith("/repos") ? {} : { data: [advisory("@ex/fix", "< 1.0.1")] }));
    const other = known("@ex/fix", "<3.0.0", "MAL-2026-1");
    const more = async () => ({ ranges: [known("@ex/fix", "*"), known("@ex/two", "*"), other], failed: 0, unreadable: 0 });
    const { ranges } = await readAdvisories(gh, targets, more);
    expect(ranges).toEqual([known("@ex/fix", "<1.0.1"), known("@ex/two", "*"), other]);
    expect(securityChanges([{ dep: "@ex/fix", from: "1.0.0", to: "1.0.1" }], ranges).fixes[0]?.advisories).toEqual([fact()]);
  });

  it("takes the full copy of an advisory when GitHub has one range that is not readable", async () => {
    const vulnerabilities = ["< 1.0.1", "2.x before the fix"].flatMap((range) => advisory("@ex/fix", range)["vulnerabilities"]);
    const { gh } = client((path) => (path.startsWith("/repos") ? {} : { data: [{ ...advisory("@ex/fix", ""), vulnerabilities }] }));
    const copy = [known("@ex/fix", "<1.0.1"), known("@ex/fix", ">=2.0.0|<2.0.1")];
    const alone = await readAdvisories(gh, targets);
    expect(alone).toEqual({ ranges: [], failed: 0, unreadable: 1 });
    const { ranges } = await readAdvisories(gh, targets, async () => ({ ranges: copy, failed: 0, unreadable: 0 }));
    expect(ranges).toEqual(copy);
    expect(securityChanges([{ dep: "@ex/fix", from: "1.0.0", to: "2.0.0" }], ranges)).toMatchObject({ fixes: [], covered: [{ dep: "@ex/fix" }] });
  });

  it("leaves out each copy of an advisory that GitHub shows as withdrawn", async () => {
    const { gh } = client((path) => ({ data: [{ ...advisory("@ex/fix", "< 1.0.1"), ...(path.startsWith("/repos") ? {} : { withdrawn_at: "2026-01-02T00:00:00Z" }) }] }));
    const other = known("@ex/fix", "<1.0.1", "MAL-2026-1");
    const more = async () => ({ ranges: [known("@ex/fix", "<1.0.1"), other], failed: 0, unreadable: 0 });
    expect((await readAdvisories(gh, targets, more)).ranges).toEqual([other]);
  });

  it("keeps the lists of GitHub when the third source fails", async () => {
    const { gh } = client(() => ({ data: [advisory("@ex/fix", "< 1.0.1")] }));
    const reading = await readAdvisories(gh, targets, async () => Promise.reject(new Error("no network")));
    expect(reading).toEqual({ ranges: [known("@ex/fix", "<1.0.1")], failed: 1, unreadable: 0 });
  });

  it("gives the stop of the rate budget to the caller", async () => {
    const { gh } = client(() => {
      throw new RateStop("stop", "2026-01-01T00:00:00Z");
    });
    await expect(readAdvisories(gh, targets)).rejects.toBeInstanceOf(RateStop);
  });
});
