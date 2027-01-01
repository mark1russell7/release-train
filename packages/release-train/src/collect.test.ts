// All names in these tests are made up. No test uses the network.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs, runApply, summary } from "./cli.ts";
import { withoutEndSlash } from "@mark1russell7/files/url-path";
import { retryAfterDelay, type Clock } from "@mark1russell7/service";
import { collect, HttpError, listRepos, manifestFolder, MAX_SKIPPED_REPOS, nextLink, patchVersion, rateLimited, rateLimitText, rateLimitWait, runtimeRanges, tokenKind } from "./collect.ts";
import type { FetchFn, GhRepo, PageRead } from "./collect.ts";
import { docId, writeDb } from "./db.ts";
import { keptGitHubFetch } from "./kept.ts";
import { gitHub } from "./github.ts";
import { RateStop } from "./meter.ts";
import { NetworkError, networkReason } from "./network-error.ts";
import { keptStore } from "polite-crawler/api";
import { buildGraph, publicView } from "./graph.ts";
import { accountOfPath } from "./accounts.ts";
import { routeTemplate } from "./meter.ts";
import { repositoryOf } from "./move.ts";
import { matchWorkspaces, parseNpmLock, parsePnpmLock, parseSpec } from "./parse.ts";
import { plan } from "./plan.ts";
import { addProgress, checkState } from "./progress.ts";

const API = "https://api.github.com";
const REG = "https://registry.npmjs.org";

interface FakeRepo {
  name: string;
  private?: boolean;
  archived?: boolean;
  fork?: boolean;
  files: Record<string, string>;
  /** The paths of the git submodules: entries of type "commit" in the tree. */
  links?: string[];
}

type PullFiles = Record<string, { filename: string; patch?: string }[] | null>;

function fakeFetch(repos: FakeRepo[], npm: Record<string, string | null>, calls: string[] = [], built: Record<string, { repository: string; path: string } | null> = {}, pullFiles: PullFiles = {}): FetchFn {
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  return async (url) => {
    calls.push(url);
    const u = new URL(url);
    if (u.origin === new URL(REG).origin) {
      // The provenance of a version: release.yml of the repository that has the package, unless the test names it in `built`
      const att = /^\/-\/npm\/v1\/attestations\/(.+)@[^@]+$/.exec(decodeURIComponent(u.pathname));
      if (att) {
        const name = att[1] ?? "";
        const repo = repos.find((r) => Object.entries(r.files).some(([file, text]) => file.endsWith("package.json") && (() => { try { return (JSON.parse(text) as { name?: unknown }).name === name; } catch { return false; } })()));
        const workflow = built[name] ?? (repo ? { repository: `https://github.com/example-owner/${repo.name}`, path: ".github/workflows/release.yml" } : null);
        if (workflow === null) return new Response("", { status: 404 });
        const statement = { predicate: { buildDefinition: { externalParameters: { workflow } } } };
        return json({ attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString("base64") } } }] });
      }
      const ver = /^\/(.+)\/(\d[^/]*)$/.exec(decodeURIComponent(u.pathname));
      if (ver) {
        const foreign = ver[1] === "vendored-lib";
        return json({
          repository: { url: foreign ? "git+https://github.com/someone-else/vendored-lib.git" : "git+https://github.com/example-owner/x.git" },
          maintainers: [{ name: foreign ? "someone-else" : "example-owner" }],
        });
      }
      const name = decodeURIComponent(u.pathname.slice(1));
      const v = npm[name];
      return v === undefined ? new Response("", { status: 404 }) : json({ "dist-tags": { latest: v } });
    }
    const p = u.pathname;
    if (p === "/user") return json({ message: "no" }, 403);
    if (p === "/users/example-owner/repos") {
      const list = repos.map((r) => ({
        name: r.name,
        private: r.private ?? false,
        archived: r.archived ?? false,
        fork: r.fork ?? false,
        default_branch: "main",
        owner: { login: "example-owner" },
      }));
      // Two pages, to test the link header.
      if (u.searchParams.get("page") === "2") return json(list.slice(2));
      return json(list.slice(0, 2), 200, { link: `<${API}${p}?page=2>; rel="next"` });
    }
    const tree = /^\/repos\/example-owner\/([^/]+)\/git\/trees\/main$/.exec(p);
    if (tree) {
      const r = repos.find((x) => x.name === tree[1]);
      if (!r) return json({}, 404);
      if (Object.keys(r.files).length === 0) return json({ message: "Git Repository is empty." }, 409);
      return json({ tree: [...Object.keys(r.files).map((path) => ({ path, type: "blob" })), ...(r.links ?? []).map((path) => ({ path, type: "commit" }))], truncated: false });
    }
    const content = /^\/repos\/example-owner\/([^/]+)\/contents\/(.+)$/.exec(p);
    if (content) {
      const r = repos.find((x) => x.name === content[1]);
      const text = r?.files[decodeURIComponent(content[2] as string)];
      return text === undefined ? new Response("", { status: 404 }) : new Response(text);
    }
    // The files of a pull request: "repo#number" in pullFiles, null for a failed read
    const prFiles = /^\/repos\/example-owner\/([^/]+)\/pulls\/(\d+)\/files$/.exec(p);
    if (prFiles) {
      const list = pullFiles[`${prFiles[1]}#${prFiles[2]}`];
      return list === null ? json({ message: "Not Found" }, 404) : json(list ?? []);
    }
    if (/\/pulls$/.test(p)) {
      return json([{ number: 7, title: "chore(deps): update @ex/core to v1.4.0", html_url: "https://example.test/pr/7", head: { sha: "abc", ref: "renovate/ex-core" } }]);
    }
    if (/\/check-runs$/.test(p)) return json({ check_runs: [{ status: "in_progress", conclusion: null }] });
    if (/\/runs$/.test(p)) return json({ workflow_runs: [] });
    return json({ message: `unknown ${url}` }, 500);
  };
}

const REPOS: FakeRepo[] = [
  {
    name: "core-repo",
    files: {
      "package.json": JSON.stringify({ name: "core-monorepo", private: true }),
      "pnpm-workspace.yaml": "packages:\n  - packages/*\n  - '!packages/skip'\n",
      ".github/workflows/ci.yml": "on: push\n",
      "packages/core/package.json": JSON.stringify({ name: "@ex/core", version: "1.4.0" }),
      "packages/fresh/package.json": JSON.stringify({ name: "@ex/fresh", version: "0.1.0", dependencies: { "@ex/core": "workspace:*" } }),
      "packages/skip/package.json": JSON.stringify({ name: "@ex/skip", version: "1.0.0" }),
      "packages/core/node_modules/x/package.json": JSON.stringify({ name: "x" }),
      ".gitmodules": '[submodule "packages/linked"]\n\tpath = packages/linked\n',
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  packages/fresh:\n    dependencies:\n      '@ex/core':\n        specifier: workspace:*\n        version: link:../core\n",
    },
    links: ["packages/linked", "tools/outside"],
  },
  {
    name: "app-repo",
    files: {
      "package.json": JSON.stringify({ name: "app", private: true, dependencies: { "@ex/core": "^1.0.0" } }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '@ex/core':\n        specifier: ^1.0.0\n        version: 1.2.0\n",
    },
  },
  { name: "hidden-repo", private: true, files: { "package.json": JSON.stringify({ name: "@ex/hidden", version: "1.0.0" }) } },
  { name: "old-repo", archived: true, files: { "package.json": JSON.stringify({ name: "@ex/old", version: "1.0.0" }) } },
  { name: "empty-repo", files: {} },
  { name: "npm-repo", files: { "package.json": JSON.stringify({ name: "npm-app", private: true, devDependencies: { "@ex/core": "~1.2.0" } }), "package-lock.json": JSON.stringify({ packages: { "node_modules/@ex/core": { version: "1.2.3" } } }) } },
  { name: "docs-repo", files: { "README.md": "no package" } },
  { name: "vendor-repo", files: { "package.json": JSON.stringify({ name: "vendored-lib", version: "1.0.0" }) } },
];

describe("parse", () => {
  it("finds the kind of each specifier", () => {
    expect(parseSpec("a", "^1.0.0")).toEqual({ target: "a", kind: "registry", range: "^1.0.0" });
    expect(parseSpec("a", "workspace:*")).toMatchObject({ kind: "workspace", range: "*" });
    expect(parseSpec("a", "github:o/r#sha")).toMatchObject({ kind: "github" });
    expect(parseSpec("a", "o/r")).toMatchObject({ kind: "github" });
    expect(parseSpec("a", "git+https://x/y.git")).toMatchObject({ kind: "git" });
    expect(parseSpec("a", "file:../a")).toMatchObject({ kind: "file" });
    expect(parseSpec("a", "link:../a")).toMatchObject({ kind: "link" });
    expect(parseSpec("a", "latest")).toMatchObject({ kind: "tag", range: "latest" });
    expect(parseSpec("alias", "npm:@ex/real@^2.1.0")).toEqual({ target: "@ex/real", kind: "registry", range: "^2.1.0" });
  });

  it("matches workspace globs", () => {
    const matches = (glob: string, path: string): boolean => matchWorkspaces([glob], [path]).length === 1;
    expect(matches("packages/*", "packages/a")).toBe(true);
    expect(matches("packages/*", "packages/a/b")).toBe(false);
    expect(matches("apps/**", "apps/a/b")).toBe(true);
    expect(matches("./packages/*/", "packages/a")).toBe(true);
    expect(matchWorkspaces(["packages/*", "!packages/skip"], ["", "packages/a", "packages/skip", "packages/a/node_modules/x"])).toEqual(["packages/a"]);
  });

  it("reads pnpm and npm lockfiles", () => {
    const v9 = "lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n      a:\n        specifier: ^1.0.0\n        version: 1.2.0(b@2.0.0)\n";
    expect(parsePnpmLock(v9)).toEqual({ "": { a: "1.2.0" } });
    const old = "lockfileVersion: 5.4\nspecifiers:\n  a: ^1.0.0\ndependencies:\n  a: 1.1.0\n";
    expect(parsePnpmLock(old)).toEqual({ "": { a: "1.1.0" } });
    const twoDocs = "---\nlockfileVersion: '9.0'\nimporters:\n  .:\n    configDependencies: {}\n---\nlockfileVersion: '9.0'\nimporters:\n  packages/x:\n    dependencies:\n      a:\n        specifier: ^1.0.0\n        version: 1.3.0\n";
    expect(parsePnpmLock(twoDocs)).toEqual({ "": {}, "packages/x": { a: "1.3.0" } });
    const npmLock = JSON.stringify({ packages: { "node_modules/a": { version: "1.0.0" }, "packages/x/node_modules/a": { version: "2.0.0" } } });
    expect(parseNpmLock(npmLock, ["", "packages/x"], ["a"])).toEqual({ "": { a: "1.0.0" }, "packages/x": { a: "2.0.0" } });
  });
});

/** The copy of release-train 0.2.9, word for word: the reference of the move to `globToRegExp` of `@mark1russell7/files`. */
function copyGlobToRegExp(glob: string): RegExp {
  const start = glob.startsWith("./") ? 2 : 0;
  let end = glob.length;
  while (end > start && glob.charAt(end - 1) === "/") end -= 1;
  const g = glob.slice(start, end);
  let out = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i] as string;
    if (c === "*") {
      if (g[i + 1] === "*") {
        out += ".*";
        i++;
        if (g[i + 1] === "/") i++;
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

describe("the workspace globs of the home and the copy of release-train 0.2.9", () => {
  const globs = [
    "packages/*", "packages/**", "apps/*", "./packages/*", "packages/*/", "./packages/**/", "**", "**/*",
    "packages/*/*", "tools/?x", "packages/a.b", "packages/(x)", "packages/{a,b}", "docs", "packages/**/test", "**/test/**",
    "packages/[ab]", "/", "",
  ];
  const paths = [
    "packages", "packages/a", "packages/a/b", "packages/a/b/c", "apps/web", "apps", "tools/ax", "tools/abx", "packages/a.b",
    "packages/aXb", "packages/(x)", "packages/b", "packages/{a,b}", "packages/[ab]", "docs", "docs/x", "packages/a/test",
    "packages/test", "x/test/y", "test", "test/a",
  ];

  it("agree on each pair of a glob and a path, except the four forms where the home reads the glob as pnpm does", () => {
    const differ: string[] = [];
    let same = 0;
    for (const glob of globs) {
      for (const path of paths) {
        const home = matchWorkspaces([glob], [path]).length === 1;
        if (home === copyGlobToRegExp(glob).test(path)) same++;
        else differ.push(`${glob} ${path} ${home}`);
      }
    }
    expect(differ).toEqual([
      // `a/**` also names the folder `a`
      "packages/** packages true",
      "./packages/**/ packages true",
      // `{a,b}` is one of its parts, not the text "{a,b}"
      "packages/{a,b} packages/a true",
      "packages/{a,b} packages/b true",
      "packages/{a,b} packages/{a,b} false",
      // `**/` matches zero segments, and `**/test/**` names the folder `test` at each depth
      "**/test/** packages/a/test true",
      "**/test/** packages/test true",
      "**/test/** test true",
      // `[ab]` is one character of the set, not the text "[ab]"
      "packages/[ab] packages/a true",
      "packages/[ab] packages/b true",
      "packages/[ab] packages/[ab] false",
    ]);
    expect(same).toBe(globs.length * paths.length - 11);
  });
});

/** The function of release-train before the move to `withoutEndSlash` of `@mark1russell7/files`, word for word. */
function copyWithoutEndSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.charAt(end - 1) === "/") end -= 1;
  return text.slice(0, end);
}

/** The path of a URL after the path of the base, or null, as `accountOfPath` and `routeTemplate` had it before the move, word for word. */
function copyAfterBase(pathname: string, basePath: string): string | null {
  const prefix = basePath.replace(/\/+$/, "");
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return null;
  return pathname.slice(prefix.length);
}

describe("the end slashes of the home and the copy of release-train", () => {
  it("give the same account and the same route for each base and path of the API", () => {
    const host = "https://ghe.example.test";
    const answers = ["", "/", "/api/v3", "/api/v3/", "/api/v3//"].flatMap((base) =>
      ["/repos/ex/one", "/api/v3/repos/ex/one", "/api/v3", "/api/v30/repos/ex/one", "/", "//repos/ex/one"].map((path) => {
        const after = copyAfterBase(new URL(host + path).pathname, new URL(host + base).pathname);
        const got = [accountOfPath(host + path, new Map(), host + base), routeTemplate("GET", host + path, host + base)];
        expect([base, path, ...got]).toEqual([base, path, after === null ? null : accountOfPath(after), after === null ? null : routeTemplate("GET", host + after, host)]);
        return got[0];
      }),
    );
    expect(answers.filter((account) => account === "ex")).toHaveLength(7);
  });

  it("agree on each text with a character that is not a slash", () => {
    for (const text of ["", "a", "a/", "a//", "/a", "/a/", "//a//", "https://registry.example/", "github:ex/one/", `a${"/".repeat(5000)}`]) {
      expect(withoutEndSlash(text)).toBe(copyWithoutEndSlashes(text));
    }
  });

  it("differ for a text of slashes only: the home keeps one slash, and no workspace and no repository has that name", () => {
    expect([withoutEndSlash("/"), withoutEndSlash("//")]).toEqual(["/", "/"]);
    expect([copyWithoutEndSlashes("/"), copyWithoutEndSlashes("//")]).toEqual(["", ""]);
    expect(matchWorkspaces(["/", "//"], ["", "a", "/"])).toEqual(["/"]);
    expect(repositoryOf("//")).toBeNull();
  });
});

/** The SHA of the blob of a text, as git makes it. */
const blobSha = (text: string): string => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");

/**
 * A fetch over fakeFetch whose trees give the SHA of each blob, and that serves each blob by its SHA with its ETag. It
 * answers 304 to a matching If-None-Match, as GitHub does.
 */
function blobFetch(repos: FakeRepo[], npm: Record<string, string | null>, calls: string[]): FetchFn {
  const inner = fakeFetch(repos, npm, []);
  const texts = new Map(repos.flatMap((r) => Object.values(r.files).map((text) => [blobSha(text), text] as const)));
  return async (url, init) => {
    calls.push(url);
    const blob = /\/git\/blobs\/([0-9a-f]{40})$/.exec(new URL(url).pathname);
    if (blob) {
      const text = texts.get(blob[1] ?? "");
      if (text === undefined) return new Response("", { status: 404 });
      const etag = `"${blob[1]}"`;
      const match = (init?.headers as Record<string, string> | undefined)?.["if-none-match"] === etag;
      return match ? new Response(null, { status: 304, headers: { etag } }) : new Response(text, { headers: { etag } });
    }
    const res = await inner(url, init);
    if (!/\/git\/trees\//.test(url) || !res.ok) return res;
    const body = (await res.json()) as { tree: { path: string; type: string; sha?: string }[] };
    const files = repos.find((r) => url.includes(`/${r.name}/`))?.files ?? {};
    for (const e of body.tree) if (e.type === "blob") e.sha = blobSha(files[e.path] ?? "");
    return new Response(JSON.stringify(body), { status: res.status, headers: res.headers });
  };
}

describe("the reads of the files of a tree", () => {
  it("reads each file by its blob, and a second run with the kept answers sends no read of a file that did not change", async () => {
    const npm = { "@ex/core": "1.4.0", "@ex/skip": "1.0.0", "@ex/hidden": "1.0.0", "vendored-lib": "9.0.0" };
    const first: string[] = [];
    const store = keptStore();
    const one = await collect({ owner: "example-owner", token: "t", fetch: keptGitHubFetch(blobFetch(REPOS, npm, first), store), publicOnly: true, concurrency: 2 });
    expect(first.some((c) => c.includes("/contents/"))).toBe(false);
    const blobs = first.filter((c) => c.includes("/git/blobs/"));
    // core-repo: package.json, pnpm-workspace.yaml, two package.json files of the workspace, the lockfile. app-repo: package.json
    // and the lockfile. npm-repo: package.json and the lockfile. vendor-repo: package.json.
    expect(blobs).toHaveLength(10);

    // The gate: with the kept answers of the first run, no file of an unchanged tree costs a request.
    const second: string[] = [];
    const two = await collect({ owner: "example-owner", token: "t", fetch: keptGitHubFetch(blobFetch(REPOS, npm, second), keptStore(store.used())), publicOnly: true, concurrency: 2 });
    expect(second.filter((c) => c.includes("/git/blobs/"))).toEqual([]);
    expect(two.repos).toEqual(one.repos);

    // A changed file has a new blob: only that file is read again.
    const changed = REPOS.map((r) => r.name === "app-repo" ? { ...r, files: { ...r.files, "package.json": JSON.stringify({ name: "app", private: true, dependencies: { "@ex/core": "^1.4.0" } }) } } : r);
    const third: string[] = [];
    await collect({ owner: "example-owner", token: "t", fetch: keptGitHubFetch(blobFetch(changed, npm, third), keptStore(store.used())), publicOnly: true, concurrency: 2 });
    expect(third.filter((c) => c.includes("/git/blobs/"))).toHaveLength(1);
  });
});

describe("collect with a mocked fetch", () => {
  it("reads the repositories and plans from real-shaped responses", async () => {
    const calls: string[] = [];
    const f = fakeFetch(REPOS, { "@ex/core": "1.4.0", "@ex/skip": "1.0.0", "@ex/hidden": "1.0.0", "vendored-lib": "9.0.0" }, calls);
    const data = await collect({ owner: "example-owner", token: "t", fetch: f, publicOnly: true, concurrency: 2 });
    expect(data.repos.map((r) => r.name)).toEqual(["app-repo", "core-repo", "npm-repo", "vendor-repo"]);
    expect(data.npm["vendored-lib"]?.foreign).toBe(true);
    expect(data.npm["@ex/core"]?.foreign).toBe(false);
    expect(calls.some((c) => c.includes("hidden-repo"))).toBe(false);
    const core = data.repos.find((r) => r.name === "core-repo");
    expect(core?.manifests.map((m) => m.path)).toEqual(["", "packages/core", "packages/fresh"]);
    // Only a submodule in a folder of the workspace counts
    expect(core?.submodules).toEqual(["packages/linked"]);
    expect(data.repos.find((r) => r.name === "app-repo")?.submodules).toBeUndefined();
    // A workflow file on the default branch means that a push starts CI
    expect(core?.ci).toBe(true);
    expect(data.repos.find((r) => r.name === "app-repo")?.ci).toBe(false);
    expect(data.npm["@ex/fresh"]).toEqual({ exists: false, latest: null });

    const p = plan(buildGraph({ owner: "example-owner", repos: data.repos, npm: data.npm }));
    expect(p.actions.map((a) => [a.id, a.kind])).toEqual([
      ["new:@ex/fresh", "new-package"],
      ["update:npm-repo", "adopt-breaking"],
      ["update:app-repo", "adopt-in-range"],
    ]);
    expect(p.reposWithoutPnpmLock).toEqual(["npm-repo", "vendor-repo"]);
    expect(p.nodes.some((n) => n.name === "vendored-lib")).toBe(false);
    expect(p.repos.find((r) => r.name === "vendor-repo")?.warnings.join(" ")).toContain("another person");
    expect(summary(p)).toContain("1 new-package");

    const progress = await addProgress(p, { owner: "example-owner", token: "t", fetch: f });
    expect(progress["update:app-repo"]).toMatchObject({ state: "ci-running", url: "https://example.test/pr/7" });
  });

  it("skips the lockfile of a repository with no dependency on the owner", async () => {
    const calls: string[] = [];
    const f = fakeFetch([REPOS[0] as FakeRepo, { name: "solo", files: { "package.json": "{}", "pnpm-lock.yaml": "x" } }], {}, calls);
    await collect({ owner: "example-owner", token: null, fetch: f });
    expect(calls.some((c) => c.includes("solo/contents/pnpm-lock.yaml"))).toBe(false);
  });

  it("sums check runs", () => {
    expect(checkState([])).toBe("in-flight");
    expect(checkState([{ status: "completed", conclusion: "success" }])).toBe("ci-green");
    expect(checkState([{ status: "completed", conclusion: "failure" }])).toBe("ci-failed");
  });
});

describe("writeDb", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("reads the versions that the open pull requests set in the package.json files of the workspace", async () => {
    const f = fakeFetch(REPOS, { "@ex/core": "1.4.0" }, [], {}, {
      "core-repo#7": [
        { filename: "packages/core/package.json", patch: '@@ -1,3 +1,3 @@\n   "name": "@ex/core",\n-  "version": "1.4.0",\n+  "version": "1.5.0",' },
        { filename: "README.md", patch: '+  "version": "7.0.0",' },
        { filename: "packages/skip/package.json", patch: '+  "version": "9.0.0",' },
      ],
      "vendor-repo#7": null,
    });
    const data = await collect({ owner: "example-owner", token: null, fetch: f });
    expect(data.repos.find((r) => r.name === "core-repo")?.pulls).toEqual([{ number: 7, path: "packages/core", version: "1.5.0" }]);
    const app = data.repos.find((r) => r.name === "vendor-repo");
    expect(app?.pulls).toBeUndefined();
    expect(app?.warnings.some((w) => w.startsWith("The open pull requests could not be read: HTTP 404"))).toBe(true);
  });

  it("reads the version line of a diff and the folder of a package.json", () => {
    expect(patchVersion('+  "version": "1.2.3",')).toBe("1.2.3");
    expect(patchVersion('+\t"version": "2.0.0"')).toBe("2.0.0");
    expect(patchVersion('-  "version": "1.2.3",')).toBeNull();
    expect(patchVersion('+      "version": "1.0.0"')).toBeNull();
    expect(patchVersion(undefined)).toBeNull();
    expect([manifestFolder("package.json"), manifestFolder("packages/a/package.json"), manifestFolder("README.md")]).toEqual(["", "packages/a", null]);
  });

  it("reads the full npm document of a package only when its modified time changed since the last run", async () => {
    const inner = fakeFetch(REPOS, { "@ex/core": "1.4.0", "@ex/fresh": "0.1.0" });
    let modified = "2026-11-09T10:00:00.000Z";
    const full: string[] = [];
    const f: FetchFn = async (url, init) => {
      if (url !== `${REG}/@ex%2fcore`) return inner(url, init);
      const accept = (init?.headers as Record<string, string> | undefined)?.["accept"] ?? "";
      if (accept.includes("install-v1")) return new Response(JSON.stringify({ "dist-tags": { latest: "1.4.0" }, modified, versions: { "1.3.0": {}, "1.4.0": {} } }));
      full.push(url);
      return new Response(JSON.stringify({ time: { created: "2026-01-01T00:00:00.000Z", modified, "1.3.0": "2026-10-01T00:00:00.000Z", "1.4.0": "2026-11-09T10:00:00.000Z" } }));
    };
    const one = await collect({ owner: "example-owner", token: null, fetch: f });
    expect(one.npm["@ex/core"]?.times).toEqual({ "1.3.0": "2026-10-01T00:00:00.000Z", "1.4.0": "2026-11-09T10:00:00.000Z" });
    expect(one.npmTimes?.["@ex/core"]).toEqual({ modified, times: one.npm["@ex/core"]?.times });
    expect(full).toHaveLength(1);
    // The same modified time: the times come from the last run, with no full read.
    const two = await collect({ owner: "example-owner", token: null, fetch: f, npmTimes: one.npmTimes ?? {} });
    expect(two.npm["@ex/core"]?.times).toEqual(one.npm["@ex/core"]?.times);
    expect(full).toHaveLength(1);
    // A publish changes the modified time, so the next run reads the full document again.
    modified = "2026-11-09T12:00:00.000Z";
    const three = await collect({ owner: "example-owner", token: null, fetch: f, npmTimes: two.npmTimes ?? {} });
    expect(full).toHaveLength(2);
    expect(three.npmTimes?.["@ex/core"]?.modified).toBe(modified);
    // A package whose document has no modified time gets no entry, and npm with no times gives no field.
    expect(three.npmTimes).not.toHaveProperty("@ex/fresh");
    expect(three.npm["@ex/fresh"]).not.toHaveProperty("times");
  });

  it("reads each version on npm and the runtime ranges of the latest version", async () => {
    const inner = fakeFetch(REPOS, { "@ex/core": "1.4.0", "@ex/fresh": "0.1.0" });
    const doc = {
      "dist-tags": { latest: "1.4.0" },
      versions: { "1.4.0": { dependencies: { "@ex/base": "^2.0.0", odd: 3 }, devDependencies: { vitest: "^5.0.0" } }, "1.5.0": {} },
    };
    const f: FetchFn = async (url, init) => (url === `${REG}/@ex%2fcore` ? new Response(JSON.stringify(doc), { status: 200 }) : inner(url, init));
    const data = await collect({ owner: "example-owner", token: null, fetch: f });
    expect(data.npm["@ex/core"]).toMatchObject({ latest: "1.4.0", versions: ["1.4.0", "1.5.0"], latestDeps: { dependencies: { "@ex/base": "^2.0.0" } } });
    // A document with no versions gives no fields, as a snapshot from before them
    expect(data.npm["@ex/fresh"]).toMatchObject({ exists: true, latest: "0.1.0" });
    expect(data.npm["@ex/fresh"]).not.toHaveProperty("versions");
    expect(runtimeRanges(undefined)).toEqual({});
    expect(runtimeRanges({ peerDependencies: { "@ex/a": "^1.0.0" }, devDependencies: { "@ex/b": "^1.0.0" } })).toEqual({ peerDependencies: { "@ex/a": "^1.0.0" } });
  });

  it("writes one document for each node and action, and moves a finished action to done", async () => {
    const dir = mkdtempSync(join(tmpdir(), "release-train-"));
    dirs.push(dir);
    const f = fakeFetch(REPOS, { "@ex/core": "1.4.0" });
    const data = await collect({ owner: "example-owner", token: null, fetch: f });
    const g = publicView(buildGraph({ owner: "example-owner", repos: data.repos, npm: data.npm }));
    const p1 = plan(g);
    writeDb(dir, p1, {}, new Date("2026-01-01T00:00:00Z"));
    const actions = readdirSync(join(dir, "db", "actions")).sort();
    expect(actions).toContain(`${docId("update:app-repo")}.json`);
    expect(readdirSync(join(dir, "db", "nodes"))).toContain(`${docId("app-repo:.")}.json`);
    const summaryDoc = JSON.parse(readFileSync(join(dir, "db", "meta", "summary.json"), "utf8")) as { owner: string };
    expect(summaryDoc.owner).toBe("example-owner");

    const p2 = { ...p1, actions: p1.actions.filter((a) => a.id !== "update:app-repo"), nodes: p1.nodes.filter((n) => n.id !== "app-repo:.") };
    // The collector skipped a repository, so an action or a node that is missing did not end.
    writeDb(dir, p2, {}, new Date("2026-01-01T12:00:00Z"), true);
    expect(readdirSync(join(dir, "db", "actions")).sort()).toEqual(actions);
    expect(readdirSync(join(dir, "db", "nodes"))).toContain(`${docId("app-repo:.")}.json`);
    expect(existsSync(join(dir, "db", "done"))).toBe(false);

    writeDb(dir, p2, {}, new Date("2026-01-02T00:00:00Z"));
    expect(readdirSync(join(dir, "db", "done"))).toEqual([`${docId("update:app-repo")}.json`]);
    expect(readdirSync(join(dir, "db", "nodes"))).not.toContain(`${docId("app-repo:.")}.json`);
    expect(readdirSync(join(dir, "db", "history"))).toHaveLength(3);
  });

  it("writes an alert for red CI, keeps its first date and removes it when CI is green", async () => {
    const dir = mkdtempSync(join(tmpdir(), "release-train-"));
    dirs.push(dir);
    const data = await collect({ owner: "example-owner", token: null, fetch: fakeFetch(REPOS, { "@ex/core": "1.4.0" }) });
    const p = plan(publicView(buildGraph({ owner: "example-owner", repos: data.repos, npm: data.npm })));
    const red = { "update:app-repo": { state: "ci-failed" as const, detail: "CI fails.", url: "https://github.com/example-owner/app-repo/pull/1" } };
    const file = join(dir, "db", "alerts", `${docId("update:app-repo")}.json`);
    writeDb(dir, p, red, new Date("2026-01-01T00:00:00Z"));
    writeDb(dir, p, red, new Date("2026-01-02T00:00:00Z"));
    const alert = JSON.parse(readFileSync(file, "utf8")) as { since: string; url: string; relay: string };
    expect([alert.since, alert.url]).toEqual(["2026-01-01T00:00:00.000Z", red["update:app-repo"].url]);
    expect(alert.relay).toContain("maintainer");
    // The run skipped the repository of the alert: the alert stays. Then CI is green, and the alert ends.
    writeDb(dir, { ...p, actions: p.actions.filter((a) => a.id !== "update:app-repo") }, {}, new Date("2026-01-02T12:00:00Z"), true);
    expect(readdirSync(join(dir, "db", "alerts"))).toHaveLength(1);
    writeDb(dir, p, {}, new Date("2026-01-03T00:00:00Z"));
    expect(readdirSync(join(dir, "db", "alerts"))).toEqual([]);
  });

  it("makes document ids that the tracker site permits", () => {
    for (const id of ["@ex/core", "update:app-repo", "app-repo:.", "new:@ex/a"]) {
      expect(docId(id)).toMatch(/^[A-Za-z0-9_\-.~@+]+$/);
      expect(docId(id).endsWith(".")).toBe(false);
    }
  });
});

describe("the retries of the GitHub reads", () => {
  // This clock does not wait: it records each delay and starts the next try at once.
  const instant = (waits: number[] = []): Clock => ({
    now: () => 0,
    after: (ms, run) => {
      waits.push(ms);
      queueMicrotask(run);
      return Object.assign(() => {}, { unref: () => {} }) as ReturnType<Clock["after"]>;
    },
  });
  const noWait = () => ({ clock: instant(), random: () => 0.5 });

  it("reads the data when the first try of a read gives HTTP 500", async () => {
    const calls: string[] = [];
    const inner = fakeFetch(REPOS, { "@ex/core": "1.4.0" }, calls);
    let failed = "";
    const f: FetchFn = async (url, init) => {
      if (failed === "" && url.includes("/contents/")) {
        failed = url;
        return new Response("server error", { status: 500 });
      }
      return inner(url, init);
    };
    const lines: string[] = [];
    const data = await collect({ owner: "example-owner", token: null, fetch: f, retry: noWait(), log: (line) => lines.push(line) });
    const clean = await collect({ owner: "example-owner", token: null, fetch: fakeFetch(REPOS, { "@ex/core": "1.4.0" }) });
    expect(failed).not.toBe("");
    expect(data.repos).toEqual(clean.repos);
    expect(lines.some((line) => line.startsWith("retry 1 of 3") && line.includes("HTTP 500"))).toBe(true);
  });

  it("stops after the cap of tries, with a clear message", async () => {
    let n = 0;
    const f: FetchFn = async () => {
      n++;
      return new Response("down", { status: 503 });
    };
    const error = await collect({ owner: "example-owner", token: null, fetch: f, retry: { ...noWait(), attempts: 3 } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).message).toMatch(/^HTTP 503 for .* after 3 tries$/);
    expect(n).toBe(3);
  });

  it("does not try again after a status that does not pass with time", async () => {
    let n = 0;
    const f: FetchFn = async () => {
      n++;
      return new Response("no", { status: 403 });
    };
    const error = await collect({ owner: "example-owner", token: null, fetch: f, retry: noWait() }).catch((e: unknown) => e);
    expect((error as HttpError).status).toBe(403);
    expect((error as HttpError).message).not.toContain("tries");
    expect(n).toBe(1);
  });

  it("waits for the Retry-After of a 429, up to its cap", async () => {
    const waits: number[] = [];
    const inner = fakeFetch(REPOS, { "@ex/core": "1.4.0" });
    const answers = [
      new Response("", { status: 429, headers: { "retry-after": "2" } }),
      new Response("", { status: 429, headers: { "retry-after": "600" } }),
    ];
    const f: FetchFn = async (url, init) => (url.includes("/repos?") && answers.length > 0 ? (answers.shift() as Response) : inner(url, init));
    const data = await collect({ owner: "example-owner", token: null, fetch: f, retry: { clock: instant(waits), maxRetryAfter: 30_000 } });
    expect(data.repos.length).toBeGreaterThan(0);
    expect(waits).toEqual([2000, 30_000]);
  });

  // The first read of a run with no token is the list of the repositories of the owner. Its error gives the path.
  const LIST_PATH = "/users/example-owner/repos?type=owner&per_page=100";
  const LIST = `${API}${LIST_PATH}`;
  const nowSeconds = (): number => Math.floor(Date.now() / 1000);

  it("gives no new try after a 403 of a spent primary rate limit, because the guard of the run waits for its reset", async () => {
    const waits: number[] = [];
    const lines: string[] = [];
    const inner = fakeFetch(REPOS, { "@ex/core": "1.4.0" });
    let listReads = 0;
    const f: FetchFn = async (url, init) => {
      if (url !== LIST) return inner(url, init);
      listReads++;
      return new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(nowSeconds() + 3600) } });
    };
    const error = await collect({ owner: "example-owner", token: null, fetch: f, retry: { clock: instant(waits), maxRetryAfter: 30_000 }, log: (line) => lines.push(line) }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).message).toContain("the rate limit of the token is spent until");
    expect((error as HttpError).message).not.toContain("tries");
    expect(listReads).toBe(1);
    expect(waits).toEqual([]);
    expect(lines.some((line) => line.startsWith("retry "))).toBe(false);
  });

  it("tries again after a 403 with Retry-After, and waits for its seconds", async () => {
    const waits: number[] = [];
    const inner = fakeFetch(REPOS, { "@ex/core": "1.4.0" });
    const answers = [new Response("", { status: 403, headers: { "retry-after": "2", "x-ratelimit-remaining": "4000" } })];
    const f: FetchFn = async (url, init) => (url === LIST && answers.length > 0 ? (answers.shift() as Response) : inner(url, init));
    const data = await collect({ owner: "example-owner", token: null, fetch: f, retry: { clock: instant(waits) } });
    expect(data.repos.length).toBeGreaterThan(0);
    expect(waits).toEqual([2000]);
  });

  it("fails at once on a 403 that is not a rate limit, with no new try", async () => {
    let n = 0;
    const lines: string[] = [];
    const f: FetchFn = async () => {
      n++;
      // GitHub sends the rate limit headers with each answer. A token with reads left gets a real permission error.
      return new Response("no", { status: 403, headers: { "x-ratelimit-remaining": "4999", "x-ratelimit-reset": String(nowSeconds() + 3600) } });
    };
    const error = await collect({ owner: "example-owner", token: null, fetch: f, retry: noWait(), log: (line) => lines.push(line) }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).message).toBe(`HTTP 403 for ${LIST_PATH}`);
    expect(n).toBe(1);
    expect(lines.some((line) => line.startsWith("retry "))).toBe(false);
  });

  it("names the spent rate limit in the error", async () => {
    // 15:39:30Z rounds up to 15:40Z, so the text gives no time before the reset.
    const reset = String(Date.parse("2026-11-15T15:39:30Z") / 1000);
    let n = 0;
    const f: FetchFn = async () => {
      n++;
      return new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } });
    };
    const error = await collect({ owner: "example-owner", token: null, fetch: f, retry: { ...noWait(), attempts: 3 } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(403);
    // A spent primary limit gets no new try: the guard of the run waits for its reset (budget.ts).
    expect((error as HttpError).message).toBe(`HTTP 403 for ${LIST_PATH}: the rate limit of the token is spent until 15:40Z (x-ratelimit-reset)`);
    expect(n).toBe(1);

    const busy: FetchFn = async () => new Response("", { status: 429, headers: { "retry-after": "120" } });
    const second = await collect({ owner: "example-owner", token: null, fetch: busy, retry: { ...noWait(), attempts: 2 } }).catch((e: unknown) => e);
    expect((second as HttpError).message).toBe(`HTTP 429 for ${LIST_PATH} after 2 tries: the rate limit of GitHub asks for a wait of 120 s (retry-after)`);
  });

  it("finds a rate limit and its wait in the headers of an answer", () => {
    const now = Date.parse("2026-11-15T15:00:00Z");
    const answer = (status: number, headers: Record<string, string>) => ({ status, headers: new Headers(headers) });
    const spent = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 90) };
    expect(rateLimited(answer(403, spent))).toBe(true);
    expect(rateLimited(answer(429, { "retry-after": "5" }))).toBe(true);
    expect(rateLimited(answer(403, { "x-ratelimit-remaining": "12" }))).toBe(false);
    expect(rateLimited(answer(403, {}))).toBe(false);
    expect(rateLimited(answer(500, spent))).toBe(false);
    // Retry-After comes first. Else the wait lasts until the reset, and a reset in the past gives 0.
    expect(rateLimitWait(new Headers({ ...spent, "retry-after": "5" }), now)).toBe(5000);
    expect(rateLimitWait(new Headers(spent), now)).toBe(90_000);
    expect(rateLimitWait(new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 - 5) }), now)).toBe(0);
    expect(rateLimitWait(new Headers({ "x-ratelimit-remaining": "3", "x-ratelimit-reset": String(now / 1000 + 90) }), now)).toBeNull();
    expect(rateLimitWait(new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "soon" }), now)).toBeNull();
    expect(rateLimitText(answer(403, spent), now)).toBe("the rate limit of the token is spent until 15:02Z (x-ratelimit-reset)");
    expect(rateLimitText(answer(403, { "x-ratelimit-remaining": "0" }), now)).toBe("the rate limit of the token is spent (x-ratelimit-remaining)");
    expect(rateLimitText(answer(403, { "retry-after": "soon" }), now)).toBe("the rate limit of GitHub asks for a wait (retry-after)");
    expect(rateLimitText(answer(403, {}), now)).toBeNull();
  });

  it("tries again after a network error, and throws the last error after the cap", async () => {
    let n = 0;
    const f: FetchFn = async () => {
      n++;
      throw new TypeError("fetch failed");
    };
    await expect(collect({ owner: "example-owner", token: null, fetch: f, retry: { ...noWait(), attempts: 2 } })).rejects.toThrow("fetch failed");
    expect(n).toBe(2);
  });

  /** The error of the fetch of Node.js: the reason is only in its cause. */
  const reset = () => new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
  /** This function gives a fetch whose reads of the paths of `match` fail. */
  const lossy = (repos: FakeRepo[], match: (path: string) => boolean, fail: () => Response = () => { throw reset(); }): FetchFn => {
    const inner = fakeFetch(repos, { "@ex/core": "1.4.0" });
    return async (url, init) => (match(new URL(url).pathname) ? fail() : inner(url, init));
  };
  const run = (f: FetchFn, more: Partial<Parameters<typeof collect>[0]> = {}) => {
    const lines: string[] = [];
    return { lines, data: collect({ owner: "example-owner", token: null, fetch: f, retry: { ...noWait(), attempts: 3 }, log: (line) => lines.push(line), ...more }) };
  };
  const tree = (name: string) => `/repos/example-owner/${name}/git/trees/main`;

  it("names the method, the path and the cause of a network error in the last error", async () => {
    const list = await run(async () => { throw reset(); }).data.catch((e: unknown) => e);
    expect(list).toBeInstanceOf(NetworkError);
    expect((list as Error).message).toBe(`GET ${LIST_PATH} after 3 tries: fetch failed (ECONNRESET)`);
    const client = gitHub({ token: "t", fetch: async () => { throw reset(); } });
    await expect(client.request("PATCH", "/repos/o/r/pulls/7", {})).rejects.toThrow("PATCH /repos/o/r/pulls/7: fetch failed (ECONNRESET)");
    await expect(client.text?.("/repos/o/r/actions/jobs/1/logs")).rejects.toThrow("GET /repos/o/r/actions/jobs/1/logs: fetch failed (ECONNRESET)");
    await expect(client.graphql("query", {})).rejects.toThrow("POST /graphql: fetch failed (ECONNRESET)");
    // A body that breaks off is a network error too.
    const cut = new Response(new ReadableStream({ start: (c) => c.error(reset()) }), { status: 200 });
    await expect(gitHub({ token: "t", fetch: async () => cut }).request("GET", "/user")).rejects.toThrow("GET /user: fetch failed (ECONNRESET)");
    const cutGraphql = new Response(new ReadableStream({ start: (c) => c.error(reset()) }), { status: 200 });
    await expect(gitHub({ token: "t", fetch: async () => cutGraphql }).graphql("query", {})).rejects.toThrow("POST /graphql: fetch failed (ECONNRESET)");
    // A complete body with no JSON gives no data, as before.
    expect(await gitHub({ token: "t", fetch: async () => new Response("", { status: 200 }) }).graphql("query", {})).toEqual({ data: null, errors: [] });
  });

  it("does not change a stop of the guard of the run", async () => {
    const stop = new RateStop("The guard stops the run.", "2026-01-01T00:00:00.000Z");
    await expect(gitHub({ token: "t", fetch: async () => { throw stop; } }).request("GET", "/user")).rejects.toBe(stop);
    await expect(run(lossy(REPOS, (p) => p === tree("app-repo"), () => { throw stop; })).data).rejects.toBe(stop);
  });

  it("finds the reason in the chain of causes", () => {
    expect(networkReason(reset())).toBe("fetch failed (ECONNRESET)");
    expect(networkReason(new TypeError("fetch failed", { cause: new Error("outer", { cause: new Error("bad port") }) }))).toBe("fetch failed (bad port)");
    expect(networkReason(new TypeError("fetch failed"))).toBe("fetch failed");
    expect(networkReason("down")).toBe("down");
    const loop = new Error("again");
    loop.cause = loop;
    expect(networkReason(loop)).toBe("again");
  });

  it("skips a repository whose read fails after its retries, and names it in the log", async () => {
    const { data, lines } = run(lossy(REPOS, (p) => p === tree("app-repo")));
    const got = await data;
    expect(got.repos.map((r) => r.name)).not.toContain("app-repo");
    expect(got.repos.map((r) => r.name)).toContain("core-repo");
    const path = `${tree("app-repo")}?recursive=1`;
    expect(got.skipped).toEqual([{ name: "app-repo", private: false, reason: `GET ${path} after 3 tries: fetch failed (ECONNRESET)` }]);
    expect(lines).toContain(`skipped the repository app-repo, because a read failed: GET ${path} after 3 tries: fetch failed (ECONNRESET)`);
    expect(lines).toContain(`retry 1 of 2: fetch failed (ECONNRESET) for ${API}${path}`);
    // A run with no failed read has no such field.
    expect(await run(fakeFetch(REPOS, { "@ex/core": "1.4.0" })).data).not.toHaveProperty("skipped");
  });

  it("skips a repository with a 5xx after the retries, or with no read of its lockfile", async () => {
    const down = await run(lossy(REPOS, (p) => p === tree("app-repo"), () => new Response("down", { status: 502 }))).data;
    expect(down.skipped).toMatchObject([{ name: "app-repo", reason: expect.stringMatching(/^HTTP 502 for .* after 3 tries$/) as string }]);
    // The manifests are read, but the plan cannot know the resolved versions.
    const lock = await run(lossy(REPOS, (p) => p === "/repos/example-owner/app-repo/contents/pnpm-lock.yaml")).data;
    expect(lock.skipped).toMatchObject([{ name: "app-repo" }]);
    expect(lock.repos.map((r) => r.name)).not.toContain("app-repo");
  });

  it("fails when more repositories than the limit have a failed read, and names each one", async () => {
    const some = (n: number): FakeRepo[] => Array.from({ length: n + 1 }, (_, i) => ({ name: `repo-${i}`, files: { "package.json": JSON.stringify({ name: `p${i}`, private: true }) } }));
    const lost = (p: string): boolean => p.includes("/git/trees/") && p !== tree("repo-0");
    expect(MAX_SKIPPED_REPOS).toBe(3);
    const atLimit = await run(lossy(some(3), lost)).data;
    expect(atLimit.skipped?.map((s) => s.name)).toEqual(["repo-1", "repo-2", "repo-3"]);
    const over = await run(lossy(some(4), lost)).data.catch((e: unknown) => e);
    expect(over).toBeInstanceOf(Error);
    expect((over as Error).message).toMatch(/^The reads of 4 repositories failed, and the limit is 3: /);
    for (const name of ["repo-1", "repo-2", "repo-3", "repo-4"]) expect((over as Error).message).toContain(`${name} (GET ${tree(name)}`);
    await expect(run(lossy(some(1), lost), { maxSkipped: 0 }).data).rejects.toThrow("The reads of 1 repositories failed, and the limit is 0");
    // The limit does not hide a run that read nothing.
    await expect(run(lossy(some(1), (p) => p.includes("/git/trees/"))).data).rejects.toThrow("The run read no repository: repo-0 (");
  });

  it("tries again when the connection breaks off in the body of an answer", async () => {
    const cutBody = (): Response => new Response(new ReadableStream({ start: (c) => c.error(reset()) }), { status: 200 });
    for (const path of [tree("app-repo"), "/repos/example-owner/app-repo/contents/pnpm-lock.yaml"]) {
      const inner = fakeFetch(REPOS, { "@ex/core": "1.4.0" });
      let cuts = 0;
      const once: FetchFn = async (url, init) => (new URL(url).pathname === path && cuts++ === 0 ? cutBody() : inner(url, init));
      const got = await run(once).data;
      expect(cuts).toBe(2);
      expect(got).not.toHaveProperty("skipped");
      expect(got.repos.map((r) => r.name)).toContain("app-repo");
    }
    const each = await run(lossy(REPOS, (p) => p === tree("app-repo"), cutBody)).data;
    expect(each.skipped).toMatchObject([{ name: "app-repo", reason: expect.stringContaining("after 3 tries: fetch failed (ECONNRESET)") as string }]);
  });

  it("gives the package names of the private repositories before the first npm read", async () => {
    const inner = fakeFetch(REPOS, { "@ex/core": "1.4.0" });
    let known: readonly string[] | null = null;
    let early = 0;
    const f: FetchFn = async (url, init) => {
      if (url.startsWith(`${REG}/`) && known === null) early++;
      return inner(url, init);
    };
    await run(f, { onPrivatePackages: (names) => (known = names) }).data;
    expect(early).toBe(0);
    expect(known).toContain("@ex/hidden");
    expect(known).not.toContain("@ex/core");
  });

  it("does not skip a repository with a permission error or a rate limit", async () => {
    for (const [status, headers] of [[403, {}], [429, { "retry-after": "1" }]] as const) {
      const f = lossy(REPOS, (p) => p === tree("app-repo"), () => new Response("no", { status, headers }));
      await expect(run(f).data).rejects.toThrow(`HTTP ${status} for ${tree("app-repo")}`);
    }
  });

  it("reads the seconds and the date forms of Retry-After with retryAfterDelay of the service", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(retryAfterDelay("5", now)).toBe(5000);
    expect(retryAfterDelay("Thu, 01 Jan 2026 00:00:10 GMT", now)).toBe(10_000);
    expect(retryAfterDelay("soon", now)).toBeNull();
    expect(retryAfterDelay(null, now)).toBeNull();
  });
});

describe("nextLink", () => {
  it("gives the URL of the part with rel=\"next\"", () => {
    const header = '<https://api.example/x?page=2>; rel="next", <https://api.example/x?page=9>; rel="last"';
    expect(nextLink(header)).toBe("https://api.example/x?page=2");
  });

  it("gives null with no header, no next part or a part with no URL", () => {
    expect(nextLink(null)).toBeNull();
    expect(nextLink('<https://api.example/x?page=1>; rel="prev"')).toBeNull();
    expect(nextLink('<>; rel="next"')).toBeNull();
    expect(nextLink('https://api.example/x; rel="next"')).toBeNull();
  });

  it("reads a long header with no closing bracket in linear time", () => {
    const header = `<${"<=".repeat(200_000)}`;
    const start = performance.now();
    expect(nextLink(header)).toBeNull();
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("listRepos", () => {
  const INSTALL = "/installation/repositories?per_page=100";
  const PUBLIC = "/users/example-owner/repos?type=owner&per_page=100";
  const OWNER_LIST = "/user/repos?affiliation=owner&visibility=all&per_page=100";
  const repo = (name: string, extra: Partial<GhRepo> = {}): GhRepo => ({ name, private: false, archived: false, fork: false, default_branch: "main", owner: { login: "example-owner" }, ...extra });
  // A page read with fixed pages, which records each URL. A URL with no page throws, as a failed read of GitHub.
  const pages = (table: Record<string, { data: unknown; next?: string }>, seen: string[]): PageRead =>
    async <T>(url: string): Promise<{ data: T; next: string | null }> => {
      seen.push(url);
      const page = table[url];
      if (page === undefined) throw new HttpError(403, url);
      return { data: page.data as T, next: page.next ?? null };
    };
  const opts = (token: string | null, publicOnly = false) => ({ owner: "example-owner", token, publicOnly });

  it("gives the kind of a token from its prefix", () => {
    expect(tokenKind("ghs_abc")).toBe("installation");
    for (const token of ["ghp_abc", "github_pat_abc", "gho_abc", "ghu_abc"]) expect(tokenKind(token)).toBe("user");
    expect(tokenKind("0123456789abcdef0123456789abcdef01234567")).toBe("unknown");
    expect(tokenKind("t")).toBe("unknown");
  });

  it("lists each page of the installation of an installation token, also the private repositories", async () => {
    const seen: string[] = [];
    const read = pages({
      [INSTALL]: { data: { repositories: [repo("b"), repo("secret-app", { private: true })] }, next: `${INSTALL}&page=2` },
      [`${INSTALL}&page=2`]: { data: { repositories: [repo("a"), repo("old", { archived: true })] } },
    }, seen);
    expect((await listRepos(read, opts("ghs_x"))).map((r) => r.name)).toEqual(["a", "b", "secret-app"]);
    expect(seen).toEqual([INSTALL, `${INSTALL}&page=2`]);
  });

  it("throws the error of the installation list of an installation token, and does not read the public list", async () => {
    // The fault of 2026-11-15: a 403 of the installation list gave the public list, with no private repository
    const seen: string[] = [];
    const error = await listRepos(pages({ [PUBLIC]: { data: [repo("a")] } }, seen), opts("ghs_x")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).message).toBe(`HTTP 403 for ${INSTALL}`);
    expect(seen).toEqual([INSTALL]);
  });

  it("lists each repository of the owner with the token of the owner, and the public list with the token of another person", async () => {
    const own: string[] = [];
    const mine = await listRepos(pages({ "/user": { data: { login: "Example-Owner" } }, [OWNER_LIST]: { data: [repo("secret-app", { private: true })] } }, own), opts("gho_x"));
    expect(mine.map((r) => r.name)).toEqual(["secret-app"]);
    expect(own).toEqual(["/user", OWNER_LIST]);
    const other: string[] = [];
    const theirs = await listRepos(pages({ "/user": { data: { login: "someone-else" } }, [PUBLIC]: { data: [repo("a")] } }, other), opts("ghp_x"));
    expect(theirs.map((r) => r.name)).toEqual(["a"]);
    expect(other).toEqual(["/user", PUBLIC]);
  });

  it("throws the error of /user for the token of a person", async () => {
    const seen: string[] = [];
    const error = await listRepos(pages({ [PUBLIC]: { data: [repo("a")] } }, seen), opts("github_pat_x")).catch((e: unknown) => e);
    expect((error as HttpError).message).toBe("HTTP 403 for /user");
    expect(seen).toEqual(["/user"]);
  });

  it("finds the list of a token with no known prefix by its reads", async () => {
    const seen: string[] = [];
    const list = await listRepos(pages({ [PUBLIC]: { data: [repo("a"), repo("copy", { fork: true })] } }, seen), opts("t"));
    expect(list.map((r) => r.name)).toEqual(["a"]);
    expect(seen).toEqual(["/user", INSTALL, PUBLIC]);
  });

  it("reads only the public list with no token or with publicOnly, and publicOnly removes the private repositories", async () => {
    const seen: string[] = [];
    const read = pages({ [PUBLIC]: { data: [repo("a"), repo("secret-app", { private: true })] } }, seen);
    expect((await listRepos(read, opts("ghs_x", true))).map((r) => r.name)).toEqual(["a"]);
    expect((await listRepos(read, opts(null))).map((r) => r.name)).toEqual(["a", "secret-app"]);
    expect(seen).toEqual([PUBLIC, PUBLIC]);
  });
});

describe("runApply with a skipped repository", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // The run has the real backoff, so this test takes some seconds.
  it("keeps the state of the run before, counts the skip in the report and shows no private name", async () => {
    for (const [name, value] of [["GH_TOKEN", "example-token"], ["RELEASE_TRAIN_HASH_KEY", "example-key"], ["GITHUB_ACTIONS", ""], ["GITHUB_STEP_SUMMARY", ""]] as const) vi.stubEnv(name, value);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const dir = mkdtempSync(join(tmpdir(), "skipped-"));
    dirs.push(dir);
    const report = join(dir, "apply.json");
    const state = join(dir, "state.json");
    const kept = { modified: "2026-01-01T00:00:00.000Z", times: { "1.0.0": "2026-01-01T00:00:00.000Z" } };
    writeFileSync(state, JSON.stringify({ version: 1, npm: { "@ex/hidden": kept }, seen: { "a-key": "2026-01-01T00:00:00.000Z" }, costs: [] }));
    const inner = fakeFetch(REPOS, { "@ex/core": "1.4.0", "vendored-lib": "1.0.0" });
    const fetch: FetchFn = async (url, init) => {
      const path = new URL(url).pathname;
      if (path.includes("/hidden-repo/")) throw new TypeError("fetch failed", { cause: Object.assign(new Error("read"), { code: "ECONNRESET" }) });
      if (path === "/rate_limit") return new Response(JSON.stringify({ resources: { core: { limit: 10_000, used: 0, remaining: 10_000, reset: 1 } } }), { status: 200 });
      if (path.endsWith("/pulls") || path.includes("advisories")) return new Response("[]", { status: 200 });
      const answer = await inner(url, init);
      return answer.status === 500 ? new Response("{}", { status: 404 }) : answer;
    };
    const code = await runApply(parseArgs(["apply", "--owner", "example-owner", "--dry-run", "--no-sync", "--rate-need", "0", "--report", report, "--state", state]), { fetch });
    const text = (spy: typeof stderr): string => spy.mock.calls.map((c) => String(c[0])).join("");
    expect({ code, log: text(stderr) }).toMatchObject({ code: 0, log: expect.stringMatching(/skipped the repository .*ECONNRESET/) as string });
    expect(text(stdout)).toContain("No read: the reads of 1 repository failed, so the run did not read or change it.");
    expect(`${text(stderr)}${text(stdout)}${readFileSync(report, "utf8")}`).not.toContain("hidden");
    expect(JSON.parse(readFileSync(report, "utf8"))).toMatchObject({ skipped: 1 });
    expect(JSON.parse(readFileSync(state, "utf8"))).toMatchObject({ npm: { "@ex/hidden": kept }, seen: { "a-key": "2026-01-01T00:00:00.000Z" } });
  }, 60_000);
});

describe("runApply with a failed npm read of a private package", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("shows the request and the cause, and not the private name", async () => {
    for (const [name, value] of [["GH_TOKEN", "example-token"], ["RELEASE_TRAIN_HASH_KEY", "example-key"], ["GITHUB_ACTIONS", ""], ["GITHUB_STEP_SUMMARY", ""]] as const) vi.stubEnv(name, value);
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const inner = fakeFetch(REPOS, { "@ex/core": "1.4.0", "vendored-lib": "1.0.0" });
    const fetch: FetchFn = async (url, init) => {
      const { origin, pathname } = new URL(url);
      if (origin === REG && decodeURIComponent(pathname).includes("@ex/hidden")) throw new TypeError("fetch failed", { cause: Object.assign(new Error("read"), { code: "ECONNRESET" }) });
      if (pathname === "/rate_limit") return new Response(JSON.stringify({ resources: { core: { limit: 10_000, used: 0, remaining: 10_000, reset: 1 } } }), { status: 200 });
      const answer = await inner(url, init);
      return answer.status === 500 ? new Response("{}", { status: 404 }) : answer;
    };
    const code = await runApply(parseArgs(["apply", "--owner", "example-owner", "--dry-run", "--no-sync", "--rate-need", "0"]), { fetch });
    const log = [...err.mock.calls, ...out.mock.calls].map((c) => String(c[0])).join("");
    expect({ code, log }).toMatchObject({ code: 1, log: expect.stringMatching(/GET \/\S+: fetch failed \(ECONNRESET\)/) as string });
    expect(log).not.toContain("hidden");
  });
});

describe("runApply and the published advisories", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("finds a security update in a full dry run with no urgent name", async () => {
    vi.stubEnv("GH_TOKEN", "example-token");
    vi.stubEnv("RELEASE_TRAIN_HASH_KEY", "example-key");
    vi.stubEnv("GITHUB_ACTIONS", "");
    vi.stubEnv("GITHUB_STEP_SUMMARY", "");
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const report = join(mkdtempSync(join(tmpdir(), "advisories-")), "apply.json");
    const inner = fakeFetch(REPOS, { "@ex/core": "1.4.0", "vendored-lib": "1.0.0" });
    const asked: string[] = [];
    const answers: Record<string, unknown> = {
      "/advisories": [],
      "/repos/example-owner/core-repo/security-advisories": [
        { ghsa_id: "GHSA-aaaa-bbbb-cccc", state: "published", withdrawn_at: null, vulnerabilities: [{ package: { ecosystem: "npm", name: "@ex/core" }, vulnerable_version_range: "<= 1.3.0" }] },
      ],
      "/rate_limit": { resources: { core: { limit: 10_000, used: 0, remaining: 10_000, reset: 1 } } },
    };
    const osvRequests: string[] = [];
    // OSV has a wider copy of the advisory of GitHub, and the record of a malicious version that only OSV has.
    const osvRecords: Record<string, unknown> = {
      "GHSA-aaaa-bbbb-cccc": { ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }] },
      "MAL-2026-1": { versions: ["1.3.0", "1.2.0"] },
    };
    const osvAnswer = (path: string, init?: RequestInit): unknown => {
      const id = path.split("/").at(-1) ?? "";
      if (id !== "querybatch") return { id, affected: [{ package: { ecosystem: "npm", name: "@ex/core" }, ...(osvRecords[id] as object) }] };
      const { queries } = JSON.parse(String(init?.body)) as { queries: { package: { name: string } }[] };
      return { results: queries.map((q) => (q.package.name === "@ex/core" ? { vulns: Object.keys(osvRecords).map((key) => ({ id: key })) } : {})) };
    };
    const fetch: FetchFn = async (url, init) => {
      const path = new URL(url).pathname;
      if (url.startsWith("https://api.osv.dev/")) {
        osvRequests.push(`${url} ${String(init?.body)} ${JSON.stringify([...new Headers(init?.headers)])}`);
        return Response.json(osvAnswer(path, init));
      }
      if (path.includes("advisories")) asked.push(url);
      if (path in answers) return new Response(JSON.stringify(answers[path]), { status: 200 });
      if (/^\/repos\/example-owner\/[^/]+$/.test(path)) return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
      if (path.endsWith("/pulls")) return new Response("[]", { status: 200 });
      const answer = await inner(url, init);
      // The fake has no answer for the other reads of apply. A 500 starts the waits of the retry, so the test gives a 404.
      return answer.status === 500 ? new Response("{}", { status: 404 }) : answer;
    };
    const code = await runApply(parseArgs(["apply", "--owner", "example-owner", "--dry-run", "--no-sync", "--rate-need", "0", "--report", report]), { fetch });
    expect({ code, log: stderr.mock.calls.map((c) => String(c[0])).join("") }).toMatchObject({ code: 0, log: expect.stringContaining("GHSA-aaaa-bbbb-cccc") as string });
    const written: unknown = JSON.parse(readFileSync(report, "utf8"));
    expect(written).toMatchObject({ security: { updates: 2, advisories: expect.arrayContaining(["GHSA-aaaa-bbbb-cccc", "MAL-2026-1"]) as string[], coveredUpdates: 0, failed: 0 } });
    // The name of a private package stays out of each request.
    expect(asked).toHaveLength(2);
    expect(asked.join(" ")).not.toContain("hidden");
    // OSV gets the batch and the two records, with no token.
    expect(osvRequests).toHaveLength(3);
    expect(osvRequests.join(" ")).not.toMatch(/hidden|example-token|authorization/);
  });
});
