import type { AccountOf } from "./accounts.ts";
import { pool } from "./collect.ts";
import type { GitHub } from "./github.ts";
import { TEMPLATE_REPO, inSurface, pinSurface, pinsOf } from "./sync.ts";

/** The most age of a change of the template that a pin misses, in milliseconds. It is the limit of the release lag. */
export const PIN_LIMIT_MS: number = 2 * 24 * 60 * 60 * 1000;

/** The most template commits that the run reads after one pin to find its first change. */
export const PIN_WALK = 60;

/** One pinned commit of the template in one workflow file, with a change of its surface that the pin does not have. */
export interface PinRow {
  repo: string;
  private: boolean;
  /** The workflow file of the repository. */
  file: string;
  /** The pinned commit of the template. */
  sha: string;
  /** The files of the template that the workflow file pins at this commit. */
  paths: string[];
  /** The count of the commits of the template on `main` after the pin. */
  behind: number;
  /** The first commit of the template after the pin that changes the surface of a pinned file. */
  firstChange: { sha: string; title: string; at: string };
  /** True when the run stopped at `PIN_WALK`, so the change is older than `firstChange`. */
  partial: boolean;
  ageDays: number;
  /** True when the age is over `PIN_LIMIT_MS`. */
  over: boolean;
}

/** A repository or a pin that the run could not read. */
export interface PinUnread {
  repo: string;
  private: boolean;
  detail: string;
}

/** The input of `pinRows`. */
export interface PinInput {
  /** The account of the template. A pin is a `uses:` line of `<owner>/template`. */
  owner: string;
  gh: GitHub;
  /** This function gives the account of each repository. The default is `owner` for each repository. */
  accountOf?: AccountOf;
  /** The repositories to read. The run reads no pin of the template itself. */
  repos: readonly { name: string; private: boolean }[];
  /** The default branch of each repository. */
  branches: ReadonlyMap<string, string>;
  /** The time of the run, in milliseconds. */
  now: number;
  concurrency?: number;
}

interface CommitInfo {
  sha: string;
  commit: { message: string; committer: { date: string } };
}

interface CompareAnswer {
  status: string;
  total_commits?: number;
  commits?: CommitInfo[];
  files?: { filename: string; previous_filename?: string }[];
}

interface TreeAnswer {
  repository: {
    object: { entries?: { name: string; type: string; object?: { text?: string | null; isBinary?: boolean | null } | null }[] } | null;
  } | null;
}

/** The query of the workflow files of a repository: one read gives the name and the text of each file. */
const WORKFLOWS_QUERY = `query($owner: String!, $name: String!, $expr: String!) {
  repository(owner: $owner, name: $name) {
    object(expression: $expr) {
      ... on Tree { entries { name type object { ... on Blob { text isBinary } } } }
    }
  }
}`;

/** A workflow file is a YAML file directly in `.github/workflows`. */
const WORKFLOW_NAME = /^[^/]+\.ya?ml$/;

/** GitHub lists at most this count of files in one compare answer. */
const COMPARE_FILES = 300;

const DAY = 24 * 60 * 60 * 1000;
const days = (ms: number): number => Math.round((ms / DAY) * 10) / 10;

/** This function gives one cache of a read for each key. */
function cached<T>(read: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const done = new Map<string, Promise<T>>();
  return (key) => {
    let p = done.get(key);
    if (p === undefined) {
      p = read(key);
      done.set(key, p);
    }
    return p;
  };
}

/**
 * This function gives each pin of the template that misses a change of its surface. The surface is the set of template
 * paths that the pinned workflow or action reads (`pinSurface`), as the sync reads it. A change of the docs of the template
 * thus gives no row. The age of a row starts at the first commit after the pin that changes the surface.
 *
 * On 12-03, 18 repositories pinned `ci.yml` up to 130 commits before the pin of `release.yml`, and no report named them.
 * A failed read gives an unread entry, and a commit with unknown files counts as a change. So a fault gives no silent pass.
 */
export async function pinRows(i: PinInput): Promise<{ rows: PinRow[]; unread: PinUnread[] }> {
  const base = `/repos/${i.owner}/${TEMPLATE_REPO}`;
  const unread: PinUnread[] = [];
  const compare = cached((sha) => i.gh.request<CompareAnswer>("GET", `${base}/compare/${sha}...main`).then((r) => r.data));
  const filesOf = cached((sha) =>
    i.gh
      .request<{ files?: { filename: string; previous_filename?: string }[] }>("GET", `${base}/commits/${sha}`)
      .then((r) => (r.data?.files ? r.data.files.flatMap((x) => (x.previous_filename ? [x.filename, x.previous_filename] : [x.filename])) : null)),
  );
  // The surface of a pin comes from the text on `main`, as in `pinsStale`. So one rule decides in the sync and here.
  const textOnMain = cached((path) =>
    i.gh
      .request<{ content?: string }>("GET", `${base}/contents/${path}?ref=main`)
      .then((r) => (r.data?.content !== undefined ? Buffer.from(r.data.content, "base64").toString("utf8") : null)),
  );

  const workflowsOf = async (repo: { name: string; private: boolean }): Promise<Map<string, string> | null> => {
    const branch = i.branches.get(repo.name);
    if (branch === undefined) {
      unread.push({ repo: repo.name, private: repo.private, detail: "The run has no default branch of this repository." });
      return null;
    }
    const account = (i.accountOf ?? (() => i.owner))(repo.name);
    const answer = await i.gh.graphql<TreeAnswer>(WORKFLOWS_QUERY, { owner: account, name: repo.name, expr: `${branch}:.github/workflows` }, account);
    if (answer.data?.repository == null) {
      unread.push({ repo: repo.name, private: repo.private, detail: `GitHub did not give the workflow files: ${answer.errors.join("; ") || "no data"}.` });
      return null;
    }
    const texts = new Map<string, string>();
    for (const entry of answer.data.repository.object?.entries ?? []) {
      if (entry.type !== "blob" || !WORKFLOW_NAME.test(entry.name)) continue;
      const text = entry.object?.text;
      if (typeof text === "string") texts.set(`.github/workflows/${entry.name}`, text);
      else unread.push({ repo: repo.name, private: repo.private, detail: `GitHub gave no text of .github/workflows/${entry.name}.` });
    }
    return texts;
  };

  const rowOf = async (repo: { name: string; private: boolean }, file: string, sha: string, paths: string[]): Promise<PinRow | null> => {
    const answer = await compare(sha);
    if (answer === null) {
      unread.push({ repo: repo.name, private: repo.private, detail: `GitHub did not compare the pin ${sha.slice(0, 7)} of ${file} with main of the template.` });
      return null;
    }
    if (answer.status === "identical" || answer.status === "behind") return null;
    const surfaces = await Promise.all(paths.map(async (p) => pinSurface(p, p.startsWith(".github/actions/") ? null : await textOnMain(p))));
    // An unknown surface is the whole template, so each change counts.
    const surface = surfaces.some((s) => s === null) ? null : surfaces.flatMap((s) => s ?? []);
    const counts = (files: readonly string[] | null): boolean => files === null || surface === null || files.some((x) => inSurface(x, surface));
    const listed = (answer.files ?? []).flatMap((x) => (x.previous_filename ? [x.filename, x.previous_filename] : [x.filename]));
    if (listed.length < COMPARE_FILES && !counts(listed)) return null;

    const listedCommits = answer.commits ?? [];
    const walk = listedCommits.slice(0, PIN_WALK);
    let first: CommitInfo | undefined;
    for (const c of walk) {
      if (counts(await filesOf(c.sha))) {
        first = c;
        break;
      }
    }
    const allRead = listedCommits.length <= PIN_WALK && (answer.total_commits ?? 0) <= listedCommits.length;
    if (first === undefined && allRead) return null;
    const shown = first ?? walk[walk.length - 1];
    if (shown === undefined) return null;
    const at = shown.commit.committer.date;
    const age = i.now - Date.parse(at);
    return {
      repo: repo.name,
      private: repo.private,
      file,
      sha,
      paths,
      behind: answer.total_commits ?? listedCommits.length,
      firstChange: { sha: shown.sha, title: shown.commit.message.split("\n")[0] ?? "", at },
      partial: first === undefined,
      ageDays: days(age),
      over: age > PIN_LIMIT_MS,
    };
  };

  const repos = i.repos.filter((r) => r.name !== TEMPLATE_REPO);
  const perRepo = await pool(repos, i.concurrency ?? 6, async (repo) => {
    const texts = await workflowsOf(repo);
    if (texts === null) return [];
    // One row for each file and pinned commit: the pins of one file at one commit share their age.
    const groups = new Map<string, { file: string; sha: string; paths: Set<string> }>();
    for (const [file, text] of texts) {
      for (const pin of pinsOf(text, i.owner)) {
        const key = `${file}@${pin.sha}`;
        const group = groups.get(key) ?? { file, sha: pin.sha, paths: new Set<string>() };
        group.paths.add(pin.path);
        groups.set(key, group);
      }
    }
    const rows: PinRow[] = [];
    for (const g of groups.values()) {
      const row = await rowOf(repo, g.file, g.sha, [...g.paths].sort());
      if (row !== null) rows.push(row);
    }
    return rows;
  });
  const rows = perRepo.flat().sort((a, b) => b.ageDays - a.ageDays || a.repo.localeCompare(b.repo) || a.file.localeCompare(b.file));
  return { rows, unread: unread.sort((a, b) => a.repo.localeCompare(b.repo)) };
}
