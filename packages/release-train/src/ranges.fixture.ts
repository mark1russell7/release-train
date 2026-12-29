// Fixed answers of GitHub and npm for the tests of the command `ranges`. All names are made up. No test uses the network.
import { createHash } from "node:crypto";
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
  /** The text or the failed status of a file, by the repository and the path, for example `kit-repo/CHANGELOG.md`. */
  files?: Readonly<Record<string, string | number>>;
  /** The repositories whose git tree is too large for one answer. */
  truncated?: readonly string[];
  /** When this field is true, each answer has an `ETag`, each file has a blob with its hash, and a match gives a 304. */
  tagged?: boolean;
}

/** This function gives a text of the length of a git hash. */
const sha = (text: string): string => createHash("sha1").update(text).digest("hex");

/** This function gives a `fetch` with fixed answers. It writes each address to `calls`. */
export function answers(a: Answers, calls: string[] = []): FetchFn {
  const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const answer: FetchFn = async (url, init) => {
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
    const files = new Map<string, string | number>((a.repos.find((r) => r.name === name)?.manifests ?? []).map((m) => [m.path === "" ? "package.json" : `${m.path}/package.json`, JSON.stringify(m.manifest)]));
    files.set("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
    for (const [file, body] of Object.entries(a.files ?? {})) if (file.startsWith(`${name}/`)) files.set(file.slice(name.length + 1), body);
    const give = (body: string | number | undefined): Response => (typeof body === "string" ? new Response(body) : json({}, body ?? 404));
    if (kind === "git" && rest[0] === "blobs") return give([...files.values()].find((body) => sha(String(body)) === rest[1]));
    if (kind === "git") return json({ tree: [...files.entries(), ["pnpm-lock.yaml", ""] as const].map(([p, body]) => ({ path: p, type: "blob", ...(a.tagged ? { sha: sha(String(body)) } : {}) })), truncated: a.truncated?.includes(name) ?? false });
    if (kind === "contents") return give(files.get(rest.join("/")));
    return json({ message: `unknown ${url}` }, 500);
  };
  if (a.tagged !== true) return answer;
  return async (url, init) => {
    const res = await answer(url, init);
    if (res.status !== 200) return res;
    const text = await res.text();
    const headers = { ...Object.fromEntries(res.headers), etag: `"${sha(text)}"` };
    return new Headers(init?.headers).get("if-none-match") === headers.etag ? new Response(null, { status: 304, headers }) : new Response(text, { headers });
  };
}
