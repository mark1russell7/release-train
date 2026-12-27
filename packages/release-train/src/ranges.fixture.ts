// Fixed answers of GitHub and npm for the tests of the command `ranges`. All names are made up. No test uses the network.
import type { FetchFn } from "./collect.ts";
import type { Manifest, NpmInfo, RepoSnapshot } from "./types.ts";

const DAY = 24 * 60 * 60 * 1000;

/** The time of each run in the tests. */
export const NOW: Date = new Date("2026-12-10T12:00:00Z");

/** This function gives the time some days before the run, as an ISO 8601 text. */
export const daysAgo = (days: number): string => new Date(NOW.getTime() - days * DAY).toISOString();

/** This function gives a snapshot of a repository. */
export function repo(name: string, manifests: Record<string, Manifest>, isPrivate = false): RepoSnapshot {
  return {
    name,
    private: isPrivate,
    defaultBranch: "main",
    manifests: Object.entries(manifests).map(([path, manifest]) => ({ path, manifest })),
    lockKind: "pnpm",
    resolved: {},
    warnings: [],
  };
}

/** This function gives the npm state of a package from its versions and their ages in days. The last version is the latest one. */
export function npm(ages: Record<string, number>, more: Partial<NpmInfo> = {}): NpmInfo {
  const versions = Object.keys(ages);
  return {
    exists: true,
    latest: versions.at(-1) ?? null,
    versions,
    latestDeps: {},
    times: Object.fromEntries(Object.entries(ages).map(([version, age]) => [version, daysAgo(age)])),
    ...more,
  };
}

/** The answers of the network: the repositories, and the npm state of each package. A status is a failed read. */
export interface Answers {
  repos: readonly RepoSnapshot[];
  npm: Readonly<Record<string, NpmInfo | number>>;
}

/** This function gives a `fetch` with fixed answers. It writes each address to `calls`. */
export function answers(a: Answers, calls: string[] = []): FetchFn {
  const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  return async (url, init) => {
    calls.push(url);
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname);
    if (u.hostname === "registry.npmjs.org") {
      if (path.startsWith("/-/npm/v1/attestations/")) return json({}, 404);
      const name = Object.keys(a.npm).find((n) => path === `/${n}` || path.startsWith(`/${n}/`));
      const info = name === undefined ? undefined : a.npm[name];
      if (info === undefined) return json({}, 404);
      if (typeof info === "number") return json({}, info);
      if (path !== `/${name}`) return json({ repository: { url: "git+https://github.com/example-owner/x.git" }, maintainers: [{ name: "example-owner" }] });
      const full = !JSON.stringify(init?.headers ?? {}).includes("install-v1");
      if (full) return json({ time: info.times ?? {} });
      const versions = Object.fromEntries((info.versions ?? []).map((v) => [v, v === info.latest ? (info.latestDeps ?? {}) : {}]));
      return json({ "dist-tags": { latest: info.latest }, versions });
    }
    if (path === "/user" || path === "/installation/repositories") return json({ message: "no" }, 403);
    if (path.endsWith("/repos")) return json(a.repos.map((r) => ({ name: r.name, private: r.private, archived: false, fork: false, default_branch: "main", owner: { login: "example-owner" } })));
    const [, , , name = "", kind, ...rest] = path.split("/");
    const files = new Map((a.repos.find((r) => r.name === name)?.manifests ?? []).map((m) => [m.path === "" ? "package.json" : `${m.path}/package.json`, m.manifest]));
    if (kind === "git") return json({ tree: [...[...files.keys()], "pnpm-workspace.yaml", "pnpm-lock.yaml"].map((p) => ({ path: p, type: "blob" })), truncated: false });
    if (kind === "contents") {
      if (rest.join("/") === "pnpm-workspace.yaml") return new Response("packages:\n  - packages/*\n");
      const manifest = files.get(rest.join("/"));
      return manifest === undefined ? json({}, 404) : new Response(JSON.stringify(manifest));
    }
    return json({ message: `unknown ${url}` }, 500);
  };
}
