// All names in these tests are made up. No test uses the network.
import { describe, expect, it } from "vitest";
import { requestKind, requestLine, requestMeter } from "./meter.ts";

const API = "https://api.github.com";

describe("requestKind", () => {
  it("gives the method and the path with no names, numbers or SHAs", () => {
    expect(requestKind("get", `${API}/repos/ex/secret-app/pulls?state=open&per_page=100`)).toBe("GET /repos/:repo/pulls");
    expect(requestKind("GET", `${API}/repos/ex/secret-app/pulls/42/reviews`)).toBe("GET /repos/:repo/pulls/:n/reviews");
    expect(requestKind("GET", `${API}/repos/ex/a/commits/${"a1".repeat(20)}/check-runs`)).toBe("GET /repos/:repo/commits/:sha/check-runs");
    expect(requestKind("GET", `${API}/users/ex/repos?type=owner`)).toBe("GET /users/:owner/repos");
    expect(requestKind("GET", `${API}/installation/repositories?page=2`)).toBe("GET /installation/repositories");
  });

  it("ends the kind at a file path, a ref or a branch, so a name in it does not show", () => {
    expect(requestKind("GET", `${API}/repos/ex/a/contents/packages/secret-lib/package.json?ref=main`)).toBe("GET /repos/:repo/contents/:path");
    expect(requestKind("GET", `${API}/repos/ex/a/git/trees/main?recursive=1`)).toBe("GET /repos/:repo/git/trees/:path");
    expect(requestKind("PATCH", `${API}/repos/ex/a/git/refs/heads/train/secret-lib`)).toBe("PATCH /repos/:repo/git/refs/:path");
    expect(requestKind("GET", `${API}/repos/ex/a/branches/train/secret-lib/protection`)).toBe("GET /repos/:repo/branches/:path");
  });

  it("hides a path segment that is not a plain word", () => {
    expect(requestKind("GET", `${API}/repos/ex/a/actions/workflows/release.yml/runs`)).toBe("GET /repos/:repo/actions/workflows/:name/runs");
  });

  it("gives null for a URL of another host", () => {
    expect(requestKind("GET", "https://registry.npmjs.org/@ex%2fcore")).toBeNull();
    expect(requestKind("GET", "https://api.github.com.example.org/repos/ex/a")).toBeNull();
  });
});

describe("requestMeter", () => {
  it("counts the REST requests of each part, and the GraphQL requests apart", async () => {
    const seen: string[] = [];
    const meter = requestMeter(async (url) => {
      seen.push(url);
      return new Response("{}");
    });
    await meter.fetch(`${API}/rate_limit`);
    meter.part("collect");
    await meter.fetch(`${API}/repos/ex/a/pulls`);
    await meter.fetch(`${API}/repos/ex/b/pulls`);
    await meter.fetch("https://registry.npmjs.org/@ex%2fcore");
    meter.part("apply");
    await meter.fetch(`${API}/repos/ex/a/pulls/7/merge`, { method: "PUT" });
    await meter.fetch(`${API}/graphql`, { method: "POST", body: "{}" });

    expect(seen).toHaveLength(6);
    const counts = meter.counts();
    expect(counts.byPart).toEqual({ collect: 2, apply: 1 });
    expect(counts.graphql).toBe(1);
    expect(counts.top).toEqual([
      { kind: "GET /repos/:repo/pulls", count: 2 },
      { kind: "PUT /repos/:repo/pulls/:n/merge", count: 1 },
    ]);
    expect(meter.counts(1).top).toHaveLength(1);
  });

  it("gives the line of the summary", () => {
    const line = requestLine({ byPart: { collect: 1200, apply: 1500 }, graphql: 3, top: [{ kind: "GET /repos/:repo/pulls", count: 900 }] });
    expect(line).toBe("GitHub requests of the run: 2700 REST (collect 1200, apply 1500), 3 GraphQL. Most: GET /repos/:repo/pulls 900.");
    expect(requestLine({ byPart: {}, graphql: 0, top: [] })).toBe("GitHub requests of the run: 0 REST (none), 0 GraphQL. Most: none.");
  });
});
