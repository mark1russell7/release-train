// All repository and package names in these tests are made up.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Clock } from "@mark1russell7/service";
import type { RepoUpdate } from "./apply.ts";
import type { FetchFn } from "./collect.ts";
import { TARBALL_TRIES, TARBALL_WAIT_MS, tarballUrl, tarballWait } from "./tarballs.ts";
import { gitUpdater, type RunFn } from "./workspace.ts";

const REG = "https://registry.example";
const TARBALL = `${REG}/files/core-2.0.0.tgz`;

/** This clock does not wait: it records each delay and starts the next request at once. */
const instant = (waits: number[]): Clock => ({
  now: () => 0,
  after: (ms, run) => {
    waits.push(ms);
    queueMicrotask(run);
    return Object.assign(() => {}, { unref: () => {} }) as ReturnType<Clock["after"]>;
  },
});

/** This registry lists the version 2.0.0. It answers 404 for the tarball in the first `misses` requests. */
function registry(misses: number): { fetch: FetchFn; heads: string[] } {
  const heads: string[] = [];
  return {
    heads,
    fetch: async (url, init) => {
      if (init?.method === "HEAD") {
        heads.push(url);
        return new Response(null, { status: heads.length > misses ? 200 : 404 });
      }
      return new Response(JSON.stringify({ versions: { "2.0.0": { dist: { tarball: TARBALL } } } }), { status: 200 });
    },
  };
}

describe("the wait for the tarballs", () => {
  const core = { dep: "@ex/core", version: "2.0.0" };
  const wait = (fetch: FetchFn, waits: number[] = [], lines: string[] = [], url: string | undefined = TARBALL) =>
    tarballWait({ fetch, registry: REG, tarballOf: async () => url, clock: instant(waits), log: (line) => lines.push(line) });

  it("sends a new request after a 404 and ends at the first 200", async () => {
    const { fetch, heads } = registry(2);
    const waits: number[] = [];
    const lines: string[] = [];
    expect(await wait(fetch, waits, lines)([core])).toEqual([]);
    expect(heads).toEqual([TARBALL, TARBALL, TARBALL]);
    expect(waits).toEqual([2000, 4000]);
    expect(lines).toEqual(["tarball of @ex/core@2.0.0: HTTP 404, retry 1 of 8", "tarball of @ex/core@2.0.0: HTTP 404, retry 2 of 8"]);
  });

  it("gives the version when its tarball is not ready at the limit", async () => {
    const { fetch, heads } = registry(Infinity);
    const waits: number[] = [];
    const lines: string[] = [];
    expect(await wait(fetch, waits, lines)([core])).toEqual(["@ex/core@2.0.0"]);
    expect(heads.length).toBe(TARBALL_TRIES);
    expect(waits.reduce((a, b) => a + b, 0)).toBe(TARBALL_WAIT_MS);
    expect(TARBALL_WAIT_MS).toBe(150_000);
    expect(lines.at(-1)).toBe("::warning::The tarball of @ex/core@2.0.0 is not ready after 9 requests: HTTP 404");
  });

  it("tries again after a network error", async () => {
    let n = 0;
    const fetch: FetchFn = async () => {
      n += 1;
      if (n === 1) throw new Error("socket closed");
      return new Response(null, { status: 200 });
    };
    expect(await wait(fetch)([core])).toEqual([]);
    expect(n).toBe(2);
  });

  it("uses the usual URL when the npm document does not have the version yet", async () => {
    const { fetch, heads } = registry(0);
    await tarballWait({ fetch, registry: REG, tarballOf: async () => undefined })([core, { dep: "plain", version: "1.0.0-rc.1" }]);
    expect(heads).toEqual([`${REG}/@ex/core/-/core-2.0.0.tgz`, `${REG}/plain/-/plain-1.0.0-rc.1.tgz`]);
    expect(tarballUrl(REG, "plain", "1.0.0")).toBe(`${REG}/plain/-/plain-1.0.0.tgz`);
  });

  it("gives exactly the versions with no tarball, and sends the requests of each version one time in a run", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.record({ n: fc.nat(5), missing: fc.nat(TARBALL_TRIES + 2) }), { maxLength: 8 }), async (rows) => {
        const misses = new Map(rows.map((r) => [`p${r.n}`, r.missing]));
        const seen = new Map<string, number>();
        const fetch: FetchFn = async (url) => {
          const name = url.slice(REG.length + 1).split("/")[0] ?? "";
          seen.set(name, (seen.get(name) ?? 0) + 1);
          return new Response(null, { status: (seen.get(name) ?? 0) > (misses.get(name) ?? 0) ? 200 : 404 });
        };
        const check = tarballWait({ fetch, registry: REG, tarballOf: async () => undefined, clock: instant([]) });
        const versions = rows.map((r) => ({ dep: `p${r.n}`, version: "1.0.0" }));
        const expected = [...misses].filter(([, m]) => m >= TARBALL_TRIES).map(([name]) => `${name}@1.0.0`);
        expect((await check(versions)).sort()).toEqual(expected.sort());
        const first = new Map(seen);
        expect((await check(versions)).sort()).toEqual(expected.sort());
        expect(seen).toEqual(first);
      }),
      { numRuns: 100, seed: 20261222 },
    );
  });
});

describe("the update of a repository and the tarballs", () => {
  const update = (repo: string): RepoUpdate =>
    ({
      repo,
      private: false,
      kind: "adopt-breaking",
      lockKind: "pnpm",
      fingerprint: "f0f0f0f0f0f0",
      items: [{ path: "", dependent: repo, dep: "@ex/core", type: "dependencies", range: "^1.0.0", newRange: "^2.0.0", from: "1.0.0", to: "2.0.0", why: "w" }],
    }) as unknown as RepoUpdate;

  const start = (misses: number) => {
    const { fetch, heads } = registry(misses);
    const cmds: string[] = [];
    // This list has the count of the requests at each install, so a test can compare the order of the two.
    const headsAtInstall: number[] = [];
    const run: RunFn = async (cmd, args, opts) => {
      cmds.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "git" && args[0] === "clone") {
        mkdirSync(opts.cwd, { recursive: true });
        writeFileSync(join(opts.cwd, "package.json"), JSON.stringify({ name: "app", dependencies: { "@ex/core": "^1.0.0" } }));
      }
      if (cmd === "git" && args[0] === "fetch") return { code: 128, stdout: "", stderr: "no such ref" };
      if (cmd === "pnpm" && args[0] === "install") {
        headsAtInstall.push(heads.length);
        writeFileSync(join(opts.cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '@ex/core':\n        specifier: ^2.0.0\n        version: 2.0.0\n");
      }
      return { code: 0, stdout: cmd === "pnpm" && args[0] === "--version" ? "10.0.0\n" : cmd === "git" && args[0] === "status" ? " M package.json\n" : "sha1\n", stderr: "" };
    };
    const waits: number[] = [];
    const up = gitUpdater({ owner: "example-owner", token: "t", author: { name: "a", email: "a@b" }, run, fetch, registry: REG, clock: instant(waits) });
    return { up, cmds, heads, headsAtInstall, waits };
  };
  const ctx = { defaultBranch: "main", rebuild: false };

  it("pushes only after the tarball answers 200", async () => {
    const { up, cmds, headsAtInstall, waits } = start(1);
    const r = await up.update(update("app-repo"), ctx);
    expect(r.error).toBeNull();
    expect(r.status).toBe("pushed");
    expect(waits).toEqual([2000]);
    expect(headsAtInstall[0]).toBe(2);
    expect(cmds.some((c) => c.startsWith("git push"))).toBe(true);
  });

  it("makes no install and no push when the tarball is not ready, and waits one time for two repositories", async () => {
    const { up, cmds, heads } = start(Infinity);
    for (const repo of ["app-repo", "tool-repo"]) {
      expect(await up.update(update(repo), ctx)).toMatchObject({ status: "tarball", sha: null, tarballs: ["@ex/core@2.0.0"], error: null });
    }
    expect(heads.length).toBe(TARBALL_TRIES);
    expect(cmds.filter((c) => c.startsWith("pnpm install") || c.startsWith("git push") || c.startsWith("git commit"))).toEqual([]);
  });
});
