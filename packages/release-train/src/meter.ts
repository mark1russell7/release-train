// The count of the GitHub API requests of a run, by part of the run and by kind of request.
// The App of the train has 10,200 requests an hour, and a run spends thousands. These counts show which part spends them.
import type { FetchFn } from "./collect.ts";

/** The count of the requests of one kind, for example `GET /repos/:repo/pulls`. */
export interface RequestKind {
  kind: string;
  count: number;
}

/** The counts of the GitHub API requests of a run. The report has no names, so it stays public. */
export interface RequestCounts {
  /** The REST requests of each part of the run. GitHub counts them in the rate limit `core`. */
  byPart: Record<string, number>;
  /** The GraphQL requests. GitHub counts them in a separate rate limit. */
  graphql: number;
  /** The kinds of REST requests with the most requests, most first. */
  top: RequestKind[];
}

/** A counter of the requests that go through its `fetch`. */
export interface RequestMeter {
  /** This function counts each request to the GitHub API in the part that is current, then gives the answer of the inner `fetch`. */
  readonly fetch: FetchFn;
  /** This function sets the part of the run that gets the next requests. */
  part(name: string): void;
  /** This function gives the counts, with the `top` kinds of requests. */
  counts(top?: number): RequestCounts;
}

/** The kinds of requests that the report lists. */
export const TOP_KINDS = 10;

/** The path segments after which the rest of the path is a file path or a ref, not a kind. */
const REST_IS_PATH = new Set(["contents", "trees", "blobs", "ref", "refs", "compare", "branches"]);

/**
 * This function gives the kind of a request to the GitHub API: the method and the path with no names, numbers or SHAs.
 * For example, `GET /repos/:repo/contents/:path`. A URL of another host gives null.
 */
export function requestKind(method: string, url: string, apiBase = "https://api.github.com"): string | null {
  if (!url.startsWith(`${apiBase}/`)) return null;
  const parts = url.slice(apiBase.length).split(/[?#]/, 1)[0]!.split("/").filter((p) => p !== "");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i]!;
    if ((p === "repos" || p === "users" || p === "orgs") && i === 0) {
      out.push(p, p === "repos" ? ":repo" : ":owner");
      i += p === "repos" ? 2 : 1;
      continue;
    }
    if (REST_IS_PATH.has(p)) {
      out.push(p);
      if (i + 1 < parts.length) out.push(":path");
      break;
    }
    out.push(/^\d+$/.test(p) ? ":n" : /^[0-9a-f]{40}$/i.test(p) ? ":sha" : /^[a-z][a-z0-9_-]*$/.test(p) ? p : ":name");
  }
  return `${method.toUpperCase()} /${out.join("/")}`;
}

/** This function makes a counter of the GitHub API requests that go through `inner`. The first part is `start`. */
export function requestMeter(inner: FetchFn = (u, i) => fetch(u, i), apiBase = "https://api.github.com"): RequestMeter {
  let current = "start";
  const byPart = new Map<string, number>();
  const byKind = new Map<string, number>();
  let graphql = 0;
  return {
    fetch: (url, init) => {
      const kind = requestKind(init?.method ?? "GET", url, apiBase);
      // GitHub does not count a read of the rate limit.
      if (kind === "POST /graphql") graphql += 1;
      else if (kind !== null && kind !== "GET /rate_limit") {
        byPart.set(current, (byPart.get(current) ?? 0) + 1);
        byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
      }
      return inner(url, init);
    },
    part: (name) => {
      current = name;
    },
    counts: (top = TOP_KINDS) => ({
      byPart: Object.fromEntries(byPart),
      graphql,
      top: [...byKind]
        .map(([kind, count]) => ({ kind, count }))
        .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind))
        .slice(0, top),
    }),
  };
}

/** This function gives the line of the counts for the summary of a run. */
export function requestLine(c: RequestCounts): string {
  const parts = Object.entries(c.byPart);
  const total = parts.reduce((sum, [, n]) => sum + n, 0);
  const each = parts.map(([part, n]) => `${part} ${n}`).join(", ");
  const top = c.top.slice(0, 3).map((k) => `${k.kind} ${k.count}`).join(", ");
  return `GitHub requests of the run: ${total} REST (${each || "none"}), ${c.graphql} GraphQL. Most: ${top || "none"}.`;
}
