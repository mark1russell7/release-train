// All repository and package names in these tests are made up.
import { describe, expect, it } from "vitest";
import { buildGraph, publicView } from "./graph.ts";
import { bumpVersion, plan, suggestRange } from "./plan.ts";
import type { Manifest, NpmInfo, RepoSnapshot, Resolved } from "./types.ts";

function repo(
  name: string,
  manifests: Record<string, Manifest>,
  opts: { private?: boolean; resolved?: Resolved; lock?: RepoSnapshot["lockKind"] } = {},
): RepoSnapshot {
  return {
    name,
    private: opts.private ?? false,
    defaultBranch: "main",
    manifests: Object.entries(manifests).map(([path, manifest]) => ({ path, manifest })),
    lockKind: opts.lock ?? "pnpm",
    resolved: opts.resolved ?? {},
    warnings: [],
  };
}
const npm = (latest: string): NpmInfo => ({ exists: true, latest });
const NONE: NpmInfo = { exists: false, latest: null };

function run(repos: RepoSnapshot[], registry: Record<string, NpmInfo>) {
  return plan(buildGraph({ owner: "example-owner", repos, npm: registry, now: new Date("2026-01-01T00:00:00Z") }));
}

describe("range logic", () => {
  it("plans a lockfile update only when the new version is in range", () => {
    const p = run(
      [
        repo("core-repo", { "": { name: "@ex/core", version: "1.4.0" } }),
        repo("app-repo", { "": { name: "@ex/app", version: "2.0.0", dependencies: { "@ex/core": "^1.2.0" } } }, {
          resolved: { "": { "@ex/core": "1.3.0" } },
        }),
      ],
      { "@ex/core": npm("1.4.0"), "@ex/app": npm("2.0.0") },
    );
    expect(p.actions.map((a) => [a.id, a.kind])).toEqual([["update:app-repo", "adopt-in-range"]]);
    expect(p.actions[0]?.items[0]).toMatchObject({ dep: "@ex/core", resolved: "1.3.0", to: "1.4.0", newRange: null });
    // A caret range already reaches the users, so the dependent does not release.
    expect(p.counts.actions.release).toBe(0);
    expect(p.nodes.find((n) => n.id === "@ex/app")?.status).toBe("adopt");
  });

  it("moves a repository only to a version that release.yml of its own repository built", () => {
    const repos = [
      repo("core-repo", { "": { name: "@ex/core", version: "1.4.0" } }),
      repo("app-repo", { "": { name: "app", private: true, dependencies: { "@ex/core": "^1.2.0" } } }, { resolved: { "": { "@ex/core": "1.3.0" } } }),
      repo("next-repo", { "": { name: "next", private: true, dependencies: { "@ex/core": "^1.4.0" } } }, { resolved: { "": { "@ex/core": "1.4.0" } } }),
    ];
    const at = (provenance: NpmInfo["provenance"] | undefined) => run(repos, { "@ex/core": { ...npm("1.4.0"), ...(provenance === undefined ? {} : { provenance }) } });
    const release = { repository: "https://github.com/example-owner/core-repo", workflow: ".github/workflows/release.yml" };
    expect(at(release).actions.map((a) => a.id)).toEqual(["update:app-repo"]);
    // A snapshot from before the field: no check
    expect(at(undefined).actions.map((a) => a.id)).toEqual(["update:app-repo"]);
    for (const [provenance, why] of [
      [null, "@ex/core@1.4.0 has no provenance on npm"],
      [{ ...release, repository: "https://github.com/someone/core-repo" }, "was built by .github/workflows/release.yml of https://github.com/someone/core-repo"],
      [{ ...release, workflow: ".github/workflows/other.yml" }, "was built by .github/workflows/other.yml"],
    ] as const) {
      const p = at(provenance);
      expect(p.actions).toEqual([]);
      const edges = p.edges.map((e) => [e.from, e.status]);
      // The edge that holds the version stays current: the hold only stops a move
      expect(edges).toEqual([
        ["app-repo:.", "waiting"],
        ["next-repo:.", "current"],
      ]);
      expect(p.edges[0]?.why).toContain(why);
    }
  });

  it("marks an edge current when the lockfile has the newest version", () => {
    const p = run(
      [
        repo("core-repo", { "": { name: "@ex/core", version: "1.4.0" } }),
        repo("app-repo", { "": { name: "app", private: true, devDependencies: { "@ex/core": "^1.0.0" } } }, {
          resolved: { "": { "@ex/core": "1.4.0(peer@1.0.0)" } },
        }),
      ],
      { "@ex/core": npm("1.4.0") },
    );
    expect(p.actions).toEqual([]);
    expect(p.edges[0]?.status).toBe("current");
  });

  it("plans a breaking adoption and a cascade release for a published runtime dependent", () => {
    const p = run(
      [
        repo("core-repo", { "": { name: "@ex/core", version: "2.0.0" } }),
        repo("lib-repo", { "": { name: "@ex/lib", version: "1.1.0", dependencies: { "@ex/core": "^1.5.0" } } }, {
          resolved: { "": { "@ex/core": "1.5.0" } },
        }),
      ],
      { "@ex/core": npm("1.5.0"), "@ex/lib": npm("1.1.0") },
    );
    expect(p.actions.map((a) => a.id)).toEqual(["release:core-repo", "update:lib-repo", "release:lib-repo"]);
    const upd = p.actions[1];
    expect(upd?.kind).toBe("adopt-breaking");
    expect(upd?.items[0]?.newRange).toBe("^2.0.0");
    expect(upd?.dependsOn).toEqual(["release:core-repo"]);
    expect(p.actions[2]?.dependsOn).toEqual(["update:lib-repo"]);
    expect(p.actions[2]?.packages[0]).toMatchObject({ name: "@ex/lib", to: "1.1.1", bump: "patch" });
    expect(p.actions.map((a) => a.wave)).toEqual([0, 1, 2]);
  });

  it("does not cascade a breaking adoption in devDependencies", () => {
    const p = run(
      [
        repo("core-repo", { "": { name: "@ex/core", version: "2.0.0" } }),
        repo("lib-repo", { "": { name: "@ex/lib", version: "1.1.0", devDependencies: { "@ex/core": "^1.0.0" } } }, {
          resolved: { "": { "@ex/core": "1.0.0" } },
        }),
      ],
      { "@ex/core": npm("2.0.0"), "@ex/lib": npm("1.1.0") },
    );
    expect(p.actions.map((a) => [a.id, a.kind])).toEqual([["update:lib-repo", "adopt-breaking"]]);
  });

  it("makes a peer dependency change a breaking release of the dependent", () => {
    const p = run(
      [
        repo("core-repo", { "": { name: "@ex/core", version: "3.0.0" } }),
        repo("plug-repo", { "": { name: "@ex/plug", version: "1.2.0", peerDependencies: { "@ex/core": "^2.0.0" } } }),
      ],
      { "@ex/core": npm("3.0.0"), "@ex/plug": npm("1.2.0") },
    );
    const rel = p.actions.find((a) => a.id === "release:plug-repo");
    expect(rel?.packages[0]).toMatchObject({ to: "2.0.0", bump: "major" });
  });

  it("reports a range that asks for a version that does not exist", () => {
    const p = run(
      [
        repo("core-repo", { "": { name: "@ex/core", version: "1.0.0" } }),
        repo("lib-repo", { "": { name: "@ex/lib", version: "1.0.0", dependencies: { "@ex/core": "^2.0.0" } } }),
      ],
      { "@ex/core": npm("1.0.0"), "@ex/lib": npm("1.0.0") },
    );
    expect(p.edges[0]?.status).toBe("blocked");
    expect(p.nodes.find((n) => n.id === "@ex/lib")?.status).toBe("blocked");
  });
});

describe("npm aliases", () => {
  it("does not move a second copy of a package that the importer also has under its own name", () => {
    const p = run(
      [
        repo(
          "geo-repo",
          {
            "": { name: "@ex/geo", version: "0.5.3" },
            "packages/bench": {
              name: "@ex/geo-bench",
              private: true,
              devDependencies: { "@ex/geo": "workspace:*", "geo-base": "npm:@ex/geo@0.3.1" },
            },
          },
          { resolved: { "packages/bench": { "@ex/geo": "link:../..", "geo-base": "0.3.1" } } },
        ),
      ],
      { "@ex/geo": npm("0.5.3") },
    );
    const copy = p.edges.find((e) => e.spec === "npm:@ex/geo@0.3.1");
    expect(copy?.status).toBe("current");
    expect(copy?.why).toContain("second copy");
    expect(p.actions.filter((a) => a.repo === "geo-repo").map((a) => a.kind)).toEqual([]);
  });

  it("still moves an alias that is the only dependency on its package", () => {
    const p = run(
      [
        repo("core-repo", { "": { name: "@ex/core", version: "2.0.0" } }),
        repo("app-repo", { "": { name: "@ex/app", version: "1.0.0", private: true, dependencies: { "core-alias": "npm:@ex/core@^1.0.0" } } }, {
          resolved: { "": { "core-alias": "1.0.0" } },
        }),
      ],
      { "@ex/core": npm("2.0.0") },
    );
    expect(p.edges.find((e) => e.spec === "npm:@ex/core@^1.0.0")?.status).toBe("breaking");
  });
});

describe("0.x rules", () => {
  it("treats a new minor before 1.0.0 as breaking", () => {
    const p = run(
      [
        repo("core-repo", { "": { name: "@ex/core", version: "0.3.0" } }),
        repo("lib-repo", { "": { name: "@ex/lib", version: "0.4.2", dependencies: { "@ex/core": "^0.2.1" } } }, {
          resolved: { "": { "@ex/core": "0.2.1" } },
        }),
      ],
      { "@ex/core": npm("0.3.0"), "@ex/lib": npm("0.4.2") },
    );
    expect(p.actions.find((a) => a.id === "update:lib-repo")?.kind).toBe("adopt-breaking");
    expect(p.actions.find((a) => a.id === "update:lib-repo")?.items[0]?.newRange).toBe("^0.3.0");
  });

  it("treats a new patch before 1.0.0 as in range", () => {
    const p = run(
      [
        repo("core-repo", { "": { name: "@ex/core", version: "0.2.5" } }),
        repo("lib-repo", { "": { name: "@ex/lib", version: "0.4.2", dependencies: { "@ex/core": "^0.2.1" } } }, {
          resolved: { "": { "@ex/core": "0.2.1" } },
        }),
      ],
      { "@ex/core": npm("0.2.5"), "@ex/lib": npm("0.4.2") },
    );
    expect(p.actions.map((a) => [a.id, a.kind])).toEqual([["update:lib-repo", "adopt-in-range"]]);
  });

  it("raises MINOR for a breaking bump before 1.0.0", () => {
    expect(bumpVersion("0.4.2", "major")).toBe("0.5.0");
    expect(bumpVersion("1.4.2", "major")).toBe("2.0.0");
    expect(bumpVersion("0.4.2", "patch")).toBe("0.4.3");
  });

  it("suggests a caret range of the new version", () => {
    expect(suggestRange("~1.2.0", "2.0.0")).toBe("^2.0.0");
    expect(suggestRange("1.2.0", "2.0.0")).toBe("^2.0.0");
    expect(suggestRange(">=1 <2", "2.0.0")).toBe("^2.0.0");
  });
});

describe("release and new package", () => {
  it("plans a release for an unreleased bump and a checklist for a new package", () => {
    const p = run(
      [repo("multi-repo", { "": { name: "multi-monorepo", private: true }, "packages/a": { name: "@ex/a", version: "1.1.0" }, "packages/b": { name: "@ex/b", version: "0.1.0" } })],
      { "@ex/a": npm("1.0.0"), "@ex/b": NONE },
    );
    expect(p.actions.map((a) => a.id)).toEqual(["new:@ex/b", "release:multi-repo"]);
    expect(p.actions[0]?.checklist.join(" ")).toContain("npm-bootstrap.ts");
    expect(p.nodes.find((n) => n.id === "@ex/b")?.status).toBe("new-package");
    expect(p.nodes.find((n) => n.id === "@ex/a")?.status).toBe("release");
  });

  it("does not adopt a prerelease on main", () => {
    const p = run(
      [
        repo("core-repo", { "": { name: "@ex/core", version: "2.0.0-rc.1" } }),
        repo("lib-repo", { "": { name: "@ex/lib", version: "1.0.0", dependencies: { "@ex/core": "^1.0.0" } } }, {
          resolved: { "": { "@ex/core": "1.9.0" } },
        }),
      ],
      { "@ex/core": npm("1.9.0"), "@ex/lib": npm("1.0.0") },
    );
    expect(p.actions.map((a) => a.id)).toEqual(["release:core-repo"]);
  });
});

describe("graph shapes", () => {
  it("gives a diamond one combined action that waits for both sides", () => {
    // base <- left, right <- top
    const p = run(
      [
        repo("base-repo", { "": { name: "@ex/base", version: "2.0.0" } }),
        repo("left-repo", { "": { name: "@ex/left", version: "1.0.0", dependencies: { "@ex/base": "^1.0.0" } } }, { resolved: { "": { "@ex/base": "1.0.0" } } }),
        repo("right-repo", { "": { name: "@ex/right", version: "1.0.0", dependencies: { "@ex/base": "^1.0.0" } } }, { resolved: { "": { "@ex/base": "1.0.0" } } }),
        repo("top-repo", { "": { name: "top", private: true, dependencies: { "@ex/left": "^1.0.0", "@ex/right": "^1.0.0" } } }, {
          resolved: { "": { "@ex/left": "1.0.0", "@ex/right": "1.0.0" } },
        }),
      ],
      { "@ex/base": npm("1.0.0"), "@ex/left": npm("1.0.0"), "@ex/right": npm("1.0.0") },
    );
    const top = p.actions.filter((a) => a.repo === "top-repo");
    expect(top).toHaveLength(1);
    expect(top[0]?.kind).toBe("adopt-in-range");
    expect(top[0]?.items.map((i) => i.to)).toEqual(["1.0.1", "1.0.1"]);
    expect(top[0]?.dependsOn).toEqual(["release:left-repo", "release:right-repo"]);
    const wave = (id: string) => p.actions.find((a) => a.id === id)?.wave;
    expect(wave("release:base-repo")).toBe(0);
    expect(wave("update:left-repo")).toBe(1);
    expect(wave("release:left-repo")).toBe(2);
    expect(wave("update:top-repo")).toBe(3);
    // Nodes get a level for the layout from left to right.
    const lvl = (id: string) => p.nodes.find((n) => n.id === id)?.level;
    expect([lvl("@ex/base"), lvl("@ex/left"), lvl("top-repo:.")]).toEqual([0, 1, 2]);
  });

  it("reports a cycle between packages", () => {
    const p = run(
      [
        repo("x-repo", { "": { name: "@ex/x", version: "1.0.0", dependencies: { "@ex/y": "^1.0.0" } } }, { resolved: { "": { "@ex/y": "1.0.0" } } }),
        repo("y-repo", { "": { name: "@ex/y", version: "1.0.0", devDependencies: { "@ex/x": "^1.0.0" } } }, { resolved: { "": { "@ex/x": "1.0.0" } } }),
        repo("z-repo", { "": { name: "@ex/z", version: "1.0.0", dependencies: { "@ex/w": "^1.0.0" } } }, { resolved: { "": { "@ex/w": "1.0.0" } } }),
        repo("w-repo", { "": { name: "@ex/w", version: "1.0.0", dependencies: { "@ex/z": "^1.0.0" } } }, { resolved: { "": { "@ex/z": "1.0.0" } } }),
      ],
      { "@ex/x": npm("1.0.0"), "@ex/y": npm("1.0.0"), "@ex/z": npm("1.0.0"), "@ex/w": npm("1.0.0") },
    );
    expect(p.cycles).toHaveLength(2);
    expect(p.cycles).toContainEqual({ packages: ["@ex/x", "@ex/y"], runtime: false });
    expect(p.cycles).toContainEqual({ packages: ["@ex/w", "@ex/z"], runtime: true });
    const lvl = (id: string) => p.nodes.find((n) => n.id === id)?.level;
    expect(lvl("@ex/x")).toBe(lvl("@ex/y"));
  });

  it("reports a cycle of actions and still orders every action", () => {
    const p = run(
      [
        repo("x-repo", { "": { name: "@ex/x", version: "2.0.0", dependencies: { "@ex/y": "^1.0.0" } } }, { resolved: { "": { "@ex/y": "1.0.0" } } }),
        repo("y-repo", { "": { name: "@ex/y", version: "2.0.0", dependencies: { "@ex/x": "^1.0.0" } } }, { resolved: { "": { "@ex/x": "1.0.0" } } }),
      ],
      { "@ex/x": npm("1.0.0"), "@ex/y": npm("1.0.0") },
    );
    expect(p.actionCycles.length).toBeGreaterThan(0);
    expect(p.actions.every((a) => a.order > 0)).toBe(true);
  });

  it("records workspace edges apart and waits for a new package", () => {
    const p = run(
      [
        repo("mono-repo", {
          "": { name: "mono", private: true },
          "packages/core": { name: "@ex/mcore", version: "1.0.0" },
          "packages/fresh": { name: "@ex/fresh", version: "0.1.0" },
          "packages/ui": { name: "@ex/mui", version: "1.0.0", dependencies: { "@ex/mcore": "workspace:*", "@ex/fresh": "workspace:^" } },
        }, { resolved: { "packages/ui": { "@ex/mcore": "link:../core", "@ex/fresh": "link:../fresh" } } }),
      ],
      { "@ex/mcore": npm("1.0.0"), "@ex/mui": npm("1.0.0"), "@ex/fresh": NONE },
    );
    const ws = p.edges.filter((e) => e.kind === "workspace");
    expect(ws).toHaveLength(2);
    expect(ws.every((e) => e.sameRepo && e.resolved === null)).toBe(true);
    expect(ws.find((e) => e.to === "@ex/mcore")?.status).toBe("workspace");
    expect(ws.find((e) => e.to === "@ex/fresh")?.status).toBe("waiting");
  });

  it("flags git specifiers and blocks a release only for runtime sections of a published package", () => {
    const p = run(
      [
        repo("tool-repo", { "": { name: "@ex/tool", version: "1.0.0" } }),
        repo("lib-repo", { "": { name: "@ex/lib", version: "1.1.0", dependencies: { "@ex/tool": "github:example-owner/tool-repo#abc123" } } }),
        repo("dev-repo", { "": { name: "@ex/dev", version: "1.0.0", devDependencies: { "@ex/tool": "github:example-owner/tool-repo" } } }),
      ],
      { "@ex/tool": npm("1.0.0"), "@ex/lib": npm("1.0.0"), "@ex/dev": npm("1.0.0") },
    );
    expect(p.flags).toHaveLength(2);
    expect(p.counts.blockingFlags).toBe(1);
    const rel = p.actions.find((a) => a.id === "release:lib-repo");
    expect(rel?.blocked).toBe(true);
    expect(p.nodes.find((n) => n.id === "@ex/lib")?.status).toBe("blocked");
    expect(p.nodes.find((n) => n.id === "@ex/dev")?.status).toBe("up-to-date");
  });
});

describe("privacy", () => {
  it("removes each private repository from the public output", () => {
    const g = buildGraph({
      owner: "example-owner",
      repos: [
        repo("open-core", { "": { name: "@ex/open", version: "1.1.0" } }),
        repo("secret-repo", { "": { name: "@ex/secret-pkg", version: "1.0.0", dependencies: { "@ex/open": "^1.0.0" } } }, {
          private: true,
          resolved: { "": { "@ex/open": "1.0.0" } },
        }),
        repo("open-app", { "": { name: "open-app", private: true, dependencies: { "@ex/secret-pkg": "^1.0.0", "@ex/open": "^1.0.0" } } }, {
          resolved: { "": { "@ex/secret-pkg": "1.0.0", "@ex/open": "1.0.0" } },
        }),
      ],
      npm: { "@ex/open": npm("1.0.0"), "@ex/secret-pkg": npm("1.0.0") },
      warnings: ["something about secret-repo"],
    });
    const text = JSON.stringify(plan(publicView(g)));
    expect(text).not.toContain("secret");
    expect(text).toContain("open-app");
    // The full plan for the private page still has it.
    expect(JSON.stringify(plan(g))).toContain("secret-repo");
  });
});

describe("the version gate", () => {
  it("blocks a release whose version on main npm has already, under a tag that is not latest", () => {
    const repos = [repo("core-repo", { "": { name: "@ex/core", version: "1.5.0" } })];
    const free = run(repos, { "@ex/core": { ...npm("1.4.0"), versions: ["1.4.0"] } });
    expect(free.actions.map((a) => [a.id, a.blocked])).toEqual([["release:core-repo", false]]);
    expect(free.counts.taken).toBe(0);

    const p = run(repos, { "@ex/core": { ...npm("1.4.0"), versions: ["1.4.0", "1.5.0"] } });
    expect(p.actions.map((a) => [a.id, a.blocked])).toEqual([["release:core-repo", true]]);
    expect(p.actions[0]?.blockers[0]).toContain("npm has @ex/core@1.5.0 already");
    expect(p.counts.taken).toBe(1);
    expect(p.taken).toEqual([expect.objectContaining({ name: "@ex/core", repo: "core-repo", version: "1.5.0", pulls: [] })]);
    expect(p.nodes.find((n) => n.id === "@ex/core")?.status).toBe("blocked");
  });

  // The case that started it: conventions took a new MINOR, and the published api-report kept conventions ^0.40.0
  const mono = (deps: Record<string, string> | undefined, reportVersions: string[] = ["0.5.2"]) =>
    run(
      [
        repo("mono-repo", {
          "": { name: "mono", private: true },
          "packages/conv": { name: "@ex/conv", version: "0.41.0" },
          "packages/report": { name: "@ex/report", version: "0.5.2", dependencies: { "@ex/conv": "workspace:^" } },
        }),
      ],
      {
        "@ex/conv": { ...npm("0.40.0"), versions: ["0.40.0"] },
        "@ex/report": { ...npm("0.5.2"), versions: reportVersions, ...(deps ? { latestDeps: { dependencies: deps } } : {}) },
      },
    );

  it("gives a PATCH to a dependent whose published workspace range does not cover the new version", () => {
    const p = mono({ "@ex/conv": "^0.40.0" });
    expect(p.actions.map((a) => a.id)).toEqual(["release:mono-repo"]);
    expect(p.actions[0]?.packages.map((x) => [x.name, x.to, x.bump])).toEqual([
      ["@ex/conv", "0.41.0", null],
      ["@ex/report", "0.5.3", "patch"],
    ]);
    expect(p.counts.behind).toBe(1);
    expect(p.behind).toEqual([{ name: "@ex/report", repo: "mono-repo", dep: "@ex/conv", range: "^0.40.0", version: "0.41.0" }]);
    expect(p.nodes.find((n) => n.id === "@ex/report")?.next).toBe("0.5.3");
  });

  it("gives no PATCH when the published range covers the new version, or when npm gave no ranges", () => {
    for (const p of [mono({ "@ex/conv": "^0.41.0" }), mono(undefined)]) {
      expect(p.actions[0]?.packages.map((x) => x.name)).toEqual(["@ex/conv"]);
      expect(p.counts.behind).toBe(0);
    }
  });

  it("takes the first free version for a cascade release", () => {
    const p = mono({ "@ex/conv": "^0.40.0" }, ["0.5.2", "0.5.3"]);
    expect(p.actions[0]?.packages.find((x) => x.name === "@ex/report")?.to).toBe("0.5.4");
    expect(p.counts.taken).toBe(0);
  });
});

describe("the versions of the open pull requests", () => {
  const withPulls = (snap: RepoSnapshot, pulls: { number: number; path?: string; version: string }[]): RepoSnapshot => ({
    ...snap,
    pulls: pulls.map((pr) => ({ path: "", ...pr })),
  });

  it("finds two pull requests that set one version, also of a private package", () => {
    // The live case: two pull requests of a private tool both set the next PATCH
    const p = run([withPulls(repo("tool-repo", { "": { name: "tool", private: true, version: "0.2.14" } }), [{ number: 139, version: "0.2.15" }, { number: 136, version: "0.2.15" }])], {});
    expect(p.counts.taken).toBe(1);
    expect(p.taken).toEqual([expect.objectContaining({ name: "tool", repo: "tool-repo", version: "0.2.15", pulls: [136, 139] })]);
    expect(p.taken[0]?.why).toContain("The pull requests #136, #139 all set 0.2.15.");
  });

  it("finds a version that main or npm has already, and passes a free version", () => {
    const core = repo("core-repo", { "": { name: "@ex/core", version: "1.4.0" } });
    const registry = { "@ex/core": { ...npm("1.4.0"), versions: ["1.4.0", "1.6.0"] } };
    const p = run([withPulls(core, [{ number: 1, version: "1.4.0" }, { number: 2, version: "1.6.0" }, { number: 3, version: "1.5.0" }])], registry);
    expect(p.taken.map((t) => [t.version, t.pulls])).toEqual([["1.4.0", [1]], ["1.6.0", [2]]]);
    expect(p.taken[0]?.why).toContain("main has 1.4.0, so 1.4.0 is not new.");
    expect(p.taken[1]?.why).toContain("npm has @ex/core@1.6.0 already.");
    // No open pull request or a snapshot from before the field: nothing is taken
    expect(run([withPulls(core, [{ number: 3, version: "1.5.0" }])], registry).counts.taken).toBe(0);
    expect(run([core], registry).counts.taken).toBe(0);
  });

  it("keeps the pull requests of a private repository out of the public view", () => {
    const snap = withPulls(repo("tool-repo", { "": { name: "tool", version: "0.1.0" } }, { private: true }), [{ number: 1, version: "0.1.1" }]);
    const g = buildGraph({ owner: "example-owner", repos: [snap], npm: {}, now: new Date("2026-01-01T00:00:00Z") });
    expect(g.pulls).toEqual([{ number: 1, path: "", version: "0.1.1", repo: "tool-repo" }]);
    expect(publicView(g).pulls).toEqual([]);
  });
});

describe("kept exact ranges (releaseTrain.keep)", () => {
  const packing = repo("packing-repo", { "": { name: "@ex/packing", version: "0.20.0" } });
  const site = (range: string, keep: unknown) =>
    repo(
      "site-repo",
      {
        "": { name: "site-root", private: true, releaseTrain: { keep } },
        "packages/site": { name: "site", private: true, dependencies: { "@ex/packing": range } },
      },
      { resolved: { "packages/site": { "@ex/packing": range.replace(/^\^/, "") } } },
    );
  const registry = { "@ex/packing": npm("0.20.0") };
  const REASON = "The data stamp is a fixed study of 0.6.1.";

  it("leaves a kept exact range as it is and lists it as kept", () => {
    const p = run([packing, site("0.6.1", { "packages/site": { "@ex/packing": REASON } })], registry);
    const edge = p.edges.find((e) => e.to === "@ex/packing");
    expect(edge?.status).toBe("current");
    expect(edge?.why).toContain(REASON);
    expect(p.actions.filter((a) => a.repo === "site-repo")).toEqual([]);
    expect(p.kept).toEqual([{ repo: "site-repo", path: "packages/site", dep: "@ex/packing", type: "dependencies", range: "0.6.1", reason: REASON }]);
    expect(p.counts.kept).toBe(1);
    expect(p.keepFaults).toEqual([]);
  });

  it("gives a fault for a kept caret range, and moves it as usual", () => {
    const p = run([packing, site("^0.6.1", { "./packages/site/": { "@ex/packing": REASON } })], registry);
    expect(p.kept).toEqual([]);
    expect(p.keepFaults).toHaveLength(1);
    expect(p.keepFaults[0]).toContain("^0.6.1");
    expect(p.counts.keepFaults).toBe(1);
    expect(p.actions.filter((a) => a.repo === "site-repo").map((a) => a.kind)).toEqual(["adopt-breaking"]);
  });

  it("gives a fault for a keep with no reason, and keeps nothing", () => {
    const p = run([packing, site("0.6.1", { "packages/site": { "@ex/packing": " " } })], registry);
    expect(p.kept).toEqual([]);
    expect(p.repos.find((r) => r.name === "site-repo")?.warnings.join("\n")).toContain("has no reason");
    expect(p.actions.filter((a) => a.repo === "site-repo").map((a) => a.kind)).toEqual(["adopt-breaking"]);
  });

  it("gives a fault for a keep of a package that the folder does not have", () => {
    const p = run([packing, site("0.6.1", { "packages/site": { "@ex/packing": REASON, "@ex/other": REASON } })], registry);
    expect(p.kept).toHaveLength(1);
    expect(p.keepFaults).toEqual([expect.stringContaining("@ex/other")]);
  });

  it("starts no cascade release from a kept runtime range of a published package", () => {
    const lib = repo(
      "lib-repo",
      { "": { name: "@ex/lib", version: "1.0.0", dependencies: { "@ex/packing": "0.6.1" }, releaseTrain: { keep: { "": { "@ex/packing": REASON } } } } },
      { resolved: { "": { "@ex/packing": "0.6.1" } } },
    );
    const p = run([packing, lib], { ...registry, "@ex/lib": npm("1.0.0") });
    expect(p.actions.filter((a) => a.repo === "lib-repo")).toEqual([]);
    expect(p.kept.map((k) => k.repo)).toEqual(["lib-repo"]);
  });
});
