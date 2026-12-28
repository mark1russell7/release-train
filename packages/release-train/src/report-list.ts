import semver from "semver";
import { parse } from "yaml";
import type { Accounts } from "./accounts.ts";
import { hashName } from "./apply.ts";
import { accountsGitHub, pageRead } from "./github.ts";
import type { GitHub, TreeAnswer } from "./github.ts";
import { listAccounts, pool } from "./collect.ts";
import type { FetchFn } from "./collect.ts";
import { parseNpmLock, parsePnpmLock } from "./parse.ts";
import { lockedReports } from "./report-move.ts";
import { API_REPORT_PACKAGE, API_SCRIPT } from "./report-steps.ts";
import { TEMPLATE_REPO } from "./sync.ts";
import { DEP_TYPES } from "./types.ts";
import type { DepType } from "./types.ts";

/** The first version of api-report with the command `api-report semver`. */
export const FIRST_SEMVER = "0.7.0";

/** The step of the shared CI that starts `api-report semver`, at one commit of the template. */
export interface BumpStep {
  /** The first day on which the step fails, as `YYYY-MM-DD`. Null: the step names no day, so it fails from the start. */
  readonly failsFrom: string | null;
  /** True when the step reads the help text, so an api-report with no command `semver` gives a notice and no error. */
  readonly readsHelp: boolean;
}

/** What the shared CI at the pin of a repository does with its locked api-report. */
export type StepEffect =
  /** The step fails from its day, because the locked version has no command `semver`. */
  | "fails"
  /** The step gives a notice: the locked version has no command `semver`. */
  | "notice"
  /** The step checks the version bump. */
  | "checks"
  /** The pinned commit of the template has no such step. */
  | "absent"
  /** The step does not start: the repository gives the shared CI a list of scripts with no `check:api`, or it has no such script. */
  | "skipped";

/** One repository of the list. */
export interface ReportRow {
  readonly repo: string;
  readonly private: boolean;
  /**
   * `open`: a locked version is below the target. `moved`: each locked version is at the target or over it.
   * `home`: the repository holds api-report itself. `none`: the repository does not lock api-report.
   */
  readonly state: "open" | "moved" | "home" | "none";
  /** The locked versions on the default branch. */
  readonly locked: readonly string[];
  /** The step at the pin of the repository. Null: the state is `home` or `none`, or no workflow uses the shared CI. */
  readonly step: { readonly pin: string; readonly effect: StepEffect; readonly failsFrom: string | null } | null;
}

/** A list of the repositories with their locked api-report. */
export interface ReportList {
  /** The version that each repository must lock, or a later one. */
  readonly target: string;
  readonly rows: readonly ReportRow[];
  /** The repositories and accounts that the run could not read. */
  readonly unread: readonly { readonly repo: string; readonly private: boolean; readonly detail: string }[];
}

/** The GraphQL query of the files of one repository: the lockfile, the root package.json and the workflow files. */
export const REPORT_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pnpm: object(expression: "HEAD:pnpm-lock.yaml") { ...file }
    npm: object(expression: "HEAD:package-lock.json") { ...file }
    root: object(expression: "HEAD:package.json") { ...file }
    object(expression: "HEAD:.github/workflows") {
      ... on Tree { entries { name type object { ... on Blob { text isBinary } } } }
    }
  }
}
fragment file on Blob { text isTruncated oid }`;

interface FileAnswer {
  text?: string | null;
  isTruncated?: boolean;
  oid?: string;
}
type ReportAnswer = { repository: ({ pnpm: FileAnswer | null; npm: FileAnswer | null; root: FileAnswer | null } & NonNullable<TreeAnswer["repository"]>) | null };

/** The name of the step in the shared CI. */
const STEP_NAME = "Version bump of the API change";

interface Workflow {
  jobs?: Record<string, { uses?: unknown; with?: Record<string, unknown>; steps?: { name?: unknown; run?: unknown; env?: Record<string, unknown> }[] } | null>;
}

/** This function reads the step of the version bump from the text of the shared CI. It gives null when the text has no such step. */
export function bumpStep(text: string): BumpStep | null {
  for (const job of Object.values((parse(text) as Workflow | null)?.jobs ?? {})) {
    const step = job?.steps?.find((item) => item.name === STEP_NAME);
    if (step === undefined) continue;
    const day = step.env?.["FAILS_FROM"];
    // The step before the repair reads only the exit code of `semver --help`, and an old version answers it with 0
    return { failsFrom: typeof day === "string" ? day : null, readsHelp: /\[\[[^\n]*semver --help[^\n]*==[^\n]*api-report semver/.test(String(step.run ?? "")) };
  }
  return null;
}

/** One call of the shared CI: the pinned commit, and if the call runs the script `check:api`. */
export interface CiCall {
  readonly pin: string;
  readonly runs: boolean;
}

/** This function gives each call of the shared CI in the workflows of a repository. */
export function ciCalls(workflows: readonly string[], owner: string): CiCall[] {
  const prefix = `${owner}/${TEMPLATE_REPO}/.github/workflows/reusable-ci.yml@`;
  return workflows.flatMap((text) =>
    Object.values((parse(text) as Workflow | null)?.jobs ?? {}).flatMap((job) => {
      if (typeof job?.uses !== "string" || !job.uses.startsWith(prefix)) return [];
      const scripts = job.with?.["scripts"];
      // With no list, the shared CI runs its default list, and that list has check:api
      return [{ pin: job.uses.slice(prefix.length), runs: typeof scripts !== "string" || scripts.split(/\s+/).includes(API_SCRIPT) }];
    }),
  );
}

/** This function tells what the step does with the locked versions of a repository. */
export function stepEffect(step: BumpStep | null, locked: readonly string[]): StepEffect {
  if (step === null) return "absent";
  if (locked.every((version) => semver.valid(version) !== null && semver.gte(version, FIRST_SEMVER))) return "checks";
  return step.readsHelp ? "notice" : "fails";
}

/** The input of `listReports`. */
export interface ReportListInput {
  /** The account of the template. */
  readonly owner: string;
  readonly target: string;
  readonly publicOnly: boolean;
}

/** The parts of the list that are not data: the accounts with their tokens, the network and the log. */
export interface ReportListDeps {
  readonly accounts: Accounts;
  readonly fetch?: FetchFn;
  readonly log?: (line: string) => void;
  /** This function gets each repository of the accounts before the first read of one. */
  readonly onRepos?: (repos: readonly { readonly name: string; readonly private: boolean }[]) => void;
}

type RootManifest = Partial<Record<DepType, Record<string, string>>> & { scripts?: Record<string, unknown> };

/** The sequence of the effects for a repository with more than one pin: the worst one first. */
const EFFECTS: readonly StepEffect[] = ["fails", "notice", "checks", "absent", "skipped"];

/**
 * This function reads the locked api-report of each repository on its default branch. It also reads the step of the version
 * bump at the commit of the shared CI that the repository pins. It makes one GraphQL read for each repository, and one REST read for
 * each different pin. It makes no write.
 */
export async function listReports(input: ReportListInput, deps: ReportListDeps): Promise<ReportList> {
  const clients = accountsGitHub(deps.accounts, deps.fetch ? { fetch: deps.fetch } : {});
  const listed = await listAccounts(deps.accounts, (account) => pageRead(clients.of(account)), { publicOnly: input.publicOnly, ...(deps.log ? { log: deps.log } : {}) });
  deps.onRepos?.(listed.repos);
  const unread: { repo: string; private: boolean; detail: string }[] = listed.noRead.map((account) => ({ repo: account, private: false, detail: "The account has no token, so the run does not read its repositories." }));

  const steps = new Map<string, Promise<BumpStep | null>>();
  const stepAt = (ref: string): Promise<BumpStep | null> => {
    const known = steps.get(ref);
    if (known !== undefined) return known;
    const read = clients.gh.request<{ content?: string }>("GET", `/repos/${input.owner}/${TEMPLATE_REPO}/contents/.github/workflows/reusable-ci.yml?ref=${encodeURIComponent(ref)}`).then((answer) => {
      if (answer.data?.content === undefined) throw new Error(`GitHub did not give the shared CI at ${ref.slice(0, 7)} (HTTP ${answer.status}).`);
      return bumpStep(Buffer.from(answer.data.content, "base64").toString("utf8"));
    });
    steps.set(ref, read);
    return read;
  };

  const rows = await pool(listed.repos, 6, async (repo): Promise<ReportRow | null> => {
    try {
      return await rowOf(repo, repo.account, clients.of(repo.account), input, stepAt);
    } catch (error) {
      unread.push({ repo: repo.name, private: repo.private, detail: error instanceof Error ? error.message : String(error) });
      return null;
    }
  });
  return { target: input.target, rows: rows.filter((row) => row !== null), unread: unread.sort((a, b) => a.repo.localeCompare(b.repo)) };
}

/** This function gives the full text of a file. GitHub cuts a large text in GraphQL, so the function then reads the blob. */
async function fullText(file: FileAnswer, gh: GitHub, path: string): Promise<string> {
  if (typeof file.text === "string" && file.isTruncated !== true) return file.text;
  const answer = await gh.request<{ content?: string }>("GET", `${path}/git/blobs/${file.oid ?? ""}`);
  if (answer.data?.content === undefined) throw new Error(`GitHub did not give the lockfile (HTTP ${answer.status}).`);
  return Buffer.from(answer.data.content, "base64").toString("utf8");
}

/** This function reads one repository and gives its row. */
async function rowOf(repo: { readonly name: string; readonly private: boolean }, account: string, gh: GitHub, input: ReportListInput, stepAt: (ref: string) => Promise<BumpStep | null>): Promise<ReportRow> {
  const base = { repo: repo.name, private: repo.private };
  const answer = await gh.graphql<ReportAnswer>(REPORT_QUERY, { owner: account, name: repo.name }, account);
  const files = answer.data?.repository;
  if (files == null) throw new Error(`GitHub did not give the files: ${answer.errors.join("; ") || "no data"}.`);
  if (typeof files.root?.text !== "string") return { ...base, state: "none", locked: [], step: null };
  const manifest = JSON.parse(files.root.text) as RootManifest;
  const lock = files.pnpm ?? files.npm;
  const text = lock === null ? null : await fullText(lock, gh, `/repos/${account}/${repo.name}`);
  const resolved = text === null ? {} : files.pnpm !== null ? parsePnpmLock(text) : parseNpmLock(text, [""], [API_REPORT_PACKAGE]);
  const locked = lockedReports(resolved);
  // A repository with a workspace link holds the source of api-report, so it has no version of npm to raise
  if (locked.some((version) => version.startsWith("link:")) || DEP_TYPES.some((type) => manifest[type]?.[API_REPORT_PACKAGE]?.startsWith("workspace:"))) return { ...base, state: "home", locked, step: null };
  if (locked.length === 0) {
    // CI of such a repository installs a version that no file names, so the list cannot tell if it is open
    if (DEP_TYPES.some((type) => manifest[type]?.[API_REPORT_PACKAGE] !== undefined)) throw new Error("The root package.json names api-report, and no lockfile of the default branch has its version.");
    return { ...base, state: "none", locked, step: null };
  }
  const open = locked.some((version) => semver.valid(version) === null || semver.lt(version, input.target));

  const texts = (files.object?.entries ?? []).flatMap((entry) => (/\.ya?ml$/.test(entry.name) && typeof entry.object?.text === "string" ? [entry.object.text] : []));
  // The step itself starts only when the script check:api starts api-report
  const runs = /\bapi-report\b/.test(String(manifest.scripts?.[API_SCRIPT] ?? ""));
  const calls = await Promise.all(
    ciCalls(texts, input.owner).map(async (call): Promise<NonNullable<ReportRow["step"]>> => {
      if (!runs || !call.runs) return { pin: call.pin, effect: "skipped", failsFrom: null };
      const step = await stepAt(call.pin);
      return { pin: call.pin, effect: stepEffect(step, locked), failsFrom: step?.failsFrom ?? null };
    }),
  );
  const [worst] = calls
    .sort((a, b) => EFFECTS.indexOf(a.effect) - EFFECTS.indexOf(b.effect) || (a.failsFrom ?? "").localeCompare(b.failsFrom ?? ""));
  return { ...base, state: open ? "open" : "moved", locked, step: worst ?? null };
}

/** This function gives the list with a hash in place of each private name, for a public log. */
export function publicReports(list: ReportList, key: string): ReportList {
  const hide = <T extends { readonly repo: string; readonly private: boolean }>(row: T): T => (row.private ? { ...row, repo: hashName(row.repo, key) } : row);
  return { ...list, rows: list.rows.map(hide), unread: list.unread.map(hide) };
}

/** This function tells if a repository is open, or if the run could not read one. */
export const reportsOpen = (list: ReportList): boolean => list.unread.length > 0 || list.rows.some((row) => row.state === "open");

/** This function gives the text of the effect for a person. */
function effectText(step: ReportRow["step"]): string {
  if (step === null) return "no call of the shared CI";
  const pin = `pin \`${step.pin.slice(0, 7)}\``;
  if (step.effect === "fails") return `fails ${step.failsFrom === null ? "now" : `from ${step.failsFrom}`} (${pin})`;
  if (step.effect === "notice") return `gives a notice, no check (${pin})`;
  if (step.effect === "skipped") return `does not start, because the CI runs no \`check:api\` (${pin})`;
  return step.effect === "checks" ? `checks the bump (${pin})` : `has no step (${pin})`;
}

/** This function gives the list as Markdown text. The open repositories come first, with the nearest day at the top. */
export function reportsSummary(list: ReportList): string {
  const count = (state: ReportRow["state"]): number => list.rows.filter((row) => row.state === state).length;
  const day = (row: ReportRow): string => (row.step?.effect === "fails" ? (row.step.failsFrom ?? "") : "9999");
  const open = list.rows.filter((row) => row.state === "open").sort((a, b) => day(a).localeCompare(day(b)) || a.repo.localeCompare(b.repo));
  const lines = ["## The version of api-report in each repository", "", `Open: ${open.length}. Moved to ${list.target} or later: ${count("moved")}. Home: ${count("home")}. With no api-report: ${count("none")}. No read: ${list.unread.length}.`];
  if (open.length > 0) {
    lines.push("", "| Repository | Locked | The step of the version bump |", "| --- | --- | --- |");
    for (const row of open) lines.push(`| ${row.repo} | ${row.locked.join(", ")} | ${effectText(row.step)} |`);
  }
  for (const { repo, detail } of list.unread) lines.push("", `No read of ${repo}: ${detail}`);
  return lines.join("\n");
}
