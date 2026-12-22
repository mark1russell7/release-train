// All repository and package names in these tests are made up.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fingerprint, prBody, selectUpdates } from "./apply.ts";
import type { RepoUpdate } from "./apply.ts";
import { buildGraph } from "./graph.ts";
import { parsePnpmLock } from "./parse.ts";
import { plan } from "./plan.ts";
import type { Manifest, NpmInfo, RepoSnapshot, Resolved } from "./types.ts";
import { editManifest, gitUpdater } from "./workspace.ts";
import type { RunFn } from "./workspace.ts";

const OWNER = "example-owner";
const npm = (latest: string): NpmInfo => ({ exists: true, latest });

function repo(name: string, manifests: Record<string, Manifest>, resolved: Resolved = {}): RepoSnapshot {
  return {
    name,
    private: false,
    defaultBranch: "main",
    manifests: Object.entries(manifests).map(([path, manifest]) => ({ path, manifest })),
    lockKind: "pnpm",
    resolved,
    warnings: [],
  };
}

/** The plan of an app that has `core-alias` as its only dependency on @ex/core, which is at 2.0.0 on npm. */
function loneAliasPlan() {
  return plan(
    buildGraph({
      owner: OWNER,
      repos: [
        repo("core-repo", { "": { name: "@ex/core", version: "2.0.0" } }),
        repo("app-repo", { "": { name: "@ex/app", version: "1.0.0", private: true, dependencies: { "core-alias": "npm:@ex/core@^1.0.0" } } }, { "": { "core-alias": "1.0.0" } }),
      ],
      npm: { "@ex/core": npm("2.0.0") },
      now: new Date("2026-01-01T00:00:00Z"),
    }),
  );
}

describe("the manifest key of an npm alias", () => {
  it("is on the edge, and on the plan item only when it differs from the package name", () => {
    const p = loneAliasPlan();
    const edge = p.edges.find((e) => e.spec === "npm:@ex/core@^1.0.0");
    expect(edge).toMatchObject({ key: "core-alias", to: "@ex/core", resolved: "1.0.0" });
    expect(p.actions.find((a) => a.id === "update:app-repo")?.items[0]).toMatchObject({ dep: "@ex/core", key: "core-alias", newRange: "^2.0.0" });
    const plain = plan(
      buildGraph({
        owner: OWNER,
        repos: [repo("core-repo", { "": { name: "@ex/core", version: "2.0.0" } }), repo("app-repo", { "": { name: "@ex/app", version: "1.0.0", private: true, dependencies: { "@ex/core": "^1.0.0" } } }, { "": { "@ex/core": "1.0.0" } })],
        npm: { "@ex/core": npm("2.0.0") },
        now: new Date("2026-01-01T00:00:00Z"),
      }),
    );
    expect(plain.edges.find((e) => e.to === "@ex/core")?.key).toBe("@ex/core");
    expect(plain.actions.find((a) => a.id === "update:app-repo")?.items[0]).not.toHaveProperty("key");
  });

  it("changes the range of the alias in the manifest by its key, and not by the name of the target", () => {
    const text = `${JSON.stringify({ name: "x", dependencies: { "core-alias": "npm:@ex/core@^1.0.0" } }, null, 2)}\n`;
    expect(editManifest(text, [{ type: "dependencies", dep: "@ex/core", range: "^1.0.0", newRange: "^2.0.0" }]).failed).toEqual(["@ex/core"]);
    const out = editManifest(text, [{ type: "dependencies", dep: "core-alias", range: "^1.0.0", newRange: "^2.0.0" }]);
    expect(out.failed).toEqual([]);
    expect(JSON.parse(out.text).dependencies["core-alias"]).toBe("npm:@ex/core@^2.0.0");
  });

  it("reads the version of an alias in a pnpm lockfile without the name of the package", () => {
    const lock = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      core-alias:\n        specifier: npm:@ex/core@^2.0.0\n        version: '@ex/core@2.0.0'\n      plain-alias:\n        specifier: npm:other@^1.0.0\n        version: other@1.2.3(react@19.0.0)\n      '@ex/util':\n        specifier: ^1.0.0\n        version: 1.4.0(react@19.0.0)\n";
    expect(parsePnpmLock(lock)).toEqual({ "": { "core-alias": "2.0.0", "plain-alias": "1.2.3", "@ex/util": "1.4.0" } });
  });

  it("keeps the fingerprint of an item with no key, and changes it for a key", () => {
    const item = { path: "", dependent: "@ex/app", dep: "@ex/core", type: "dependencies" as const, range: "^1.0.0", newRange: "^2.0.0", from: "1.0.0", to: "2.0.0", why: "" };
    const plainFp = fingerprint([item]);
    expect(fingerprint([{ ...item }])).toBe(plainFp);
    expect(fingerprint([{ ...item, key: "core-alias" }])).not.toBe(plainFp);
  });

  it("updates a lone alias with a breaking range from start to end", async () => {
    const u = selectUpdates(loneAliasPlan(), ["app-repo"]).ready[0] as RepoUpdate;
    expect(u.items).toHaveLength(1);
    expect(u.items[0]).toMatchObject({ dep: "@ex/core", key: "core-alias", range: "^1.0.0", newRange: "^2.0.0", from: "1.0.0", to: "2.0.0" });
    const specs: string[] = [];
    const cmds: string[] = [];
    /** pnpm writes the alias with the real name in `version`, as in a real lockfile. */
    const lockOf = (cwd: string, version: string): string => {
      const m = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { dependencies: Record<string, string> };
      return `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      core-alias:\n        specifier: ${m.dependencies["core-alias"] ?? ""}\n        version: '@ex/core@${version}'\n`;
    };
    const run: RunFn = async (cmd, args, opts) => {
      cmds.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "git" && args[0] === "clone") {
        mkdirSync(opts.cwd, { recursive: true });
        writeFileSync(join(opts.cwd, "package.json"), `${JSON.stringify({ name: "@ex/app", private: true, dependencies: { "core-alias": "npm:@ex/core@^1.0.0" } }, null, 2)}\n`);
        writeFileSync(join(opts.cwd, "pnpm-lock.yaml"), lockOf(opts.cwd, "1.0.0"));
        mkdirSync(join(opts.cwd, ".git"), { recursive: true });
        writeFileSync(join(opts.cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
      }
      if (cmd === "git" && args[0] === "fetch") return { code: 128, stdout: "", stderr: "no such ref" };
      if (cmd === "pnpm" && args[0] === "install") {
        const m = JSON.parse(readFileSync(join(opts.cwd, "package.json"), "utf8")) as { dependencies: Record<string, string> };
        const spec = m.dependencies["core-alias"] ?? "";
        specs.push(spec);
        // The lockfile holds the exact version when the manifest has it, else the version of the old range.
        const exact = /@(\d+\.\d+\.\d+)$/.exec(spec)?.[1];
        writeFileSync(join(opts.cwd, "pnpm-lock.yaml"), lockOf(opts.cwd, exact ?? "2.0.0"));
      }
      const stdout = cmd === "pnpm" && args[0] === "--version" ? "10.0.0\n" : cmd === "git" && args[0] === "status" ? " M package.json\n" : "";
      return { code: 0, stdout, stderr: "" };
    };
    const up = gitUpdater({ owner: OWNER, token: "t", author: { name: "a", email: "a@b" }, run, fetch: async () => new Response("{}", { status: 200 }) });
    const r = await up.update(u, { defaultBranch: "main", rebuild: false });
    expect(r.error).toBeNull();
    expect(r.status).toBe("pushed");
    expect(r.unresolved).toEqual([]);
    // First the exact target version, then the final range; both by the alias key.
    expect(specs.slice(0, 2)).toEqual(["npm:@ex/core@2.0.0", "npm:@ex/core@^2.0.0"]);
    expect(r.changes).toEqual([{ path: "", dep: "core-alias", from: "1.0.0", to: "2.0.0", intended: true }]);
    expect(prBody(u, r)).toContain("| `@ex/core` | `.` | dependencies | `^1.0.0` -> `^2.0.0` | 1.0.0 -> 2.0.0 |");
    expect(cmds.some((c) => c.startsWith("pnpm update"))).toBe(false);
  });
});
