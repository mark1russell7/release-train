import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { readFirst } from "./first.ts";
import { endWarnings, extensionFaults, holdsOfFile, readHolds } from "./holds.ts";
import type { HoldReading, LagHold } from "./holds.ts";
import { applyHolds, lagOver, lagReport, lagSummary } from "./lag.ts";
import type { LagReport } from "./lag.ts";
import { accountOfRepos, authorizationOf, needShares, parseTokens, runAccounts, type Accounts } from "./accounts.ts";
import { apply, applySummary, busyRunners, hashName, MAX_PUSHES, noReadLine, pendingVersions, publicReport, redactName, skippedLine } from "./apply.ts";

export { redactName };
import type { ApplyReport } from "./apply.ts";
import { addCost, addSpent, budgetGate, DEFAULT_PART, DEFAULT_WAIT_MINUTES, goOnUrgent, needOfRuns,
  needOfScope, rateGuard, spentOfSamples } from "./budget.ts";
import { collect, listAccounts, pool } from "./collect.ts";
import type { FetchFn } from "./collect.ts";
import { writeDb } from "./db.ts";
import { buildGraph, publicView } from "./graph.ts";
import { plan } from "./plan.ts";
import type { Plan } from "./plan.ts";
import { accountsGitHub, type GitHub, gitHub, pageRead, readRateLimit } from "./github.ts";
import { moveCheck, moveSummary } from "./move.ts";
import { addProgress } from "./progress.ts";
import type { Progress } from "./progress.ts";
import { publicRanges, rangesOver, rangesSummary, readApps } from "./ranges.ts";
import { awaitRelease, dispatchReleased } from "./release.ts";
import { takeReplaced } from "./urgent.ts";
import { needStarts, readState } from "./state.ts";
import { SYNC_RULES, apiFiles, releaseInFlight, renovateDays, syncFacts, syncRepo, syncSummary } from "./sync.ts";
import type { SyncPlanItem, WorkflowsMode } from "./sync.ts";
import { backfillTags, checkWriteWindow, defaultSince, ghCommand, tagRepos, tagsSummary, validDate } from "./tags.ts";
import { formsOver, formsSummary, readTemplateForms } from "./summary-forms.ts";
import { versionFixRun, versionFixSummary } from "./version-fix.ts";
import { gitUpdater } from "./workspace.ts";
import type { RunFn } from "./workspace.ts";
import { RateStop, requestMeter } from "./meter.ts";
import { keptGitHubFetch, keptSecretProblem, openTrainKept, sealTrainKept } from "./kept.ts";
import type { KeptRun } from "./kept.ts";
import type { RangeReads } from "./ranges-reads.ts";

/** The options of the command line. */
export interface CliOptions {
  command: string;
  /** The home account: it has the template, the npm scope and the App of the train. */
  owner: string;
  /**
   * The other accounts with repositories of the train (`--also-owner`). The variable `GH_TOKENS` gives their tokens. An
   * account with no token is not read, except in a public run.
   */
  alsoOwners: string[];
  json: boolean;
  out: string | null;
  writeDb: string | null;
  publicOnly: boolean;
  progress: boolean;
  /** `apply`: this option shows the changes and changes nothing. */
  dryRun: boolean;
  /** `apply`: the run changes only these repositories. */
  only: string[] | null;
  /** `apply`: the file for the report without private names. */
  report: string | null;
  /** `apply`: the author of the commits, as "Name <email>". */
  author: string | null;
  /** `apply` and `ranges`: this option shows the names of the private repositories in the output. */
  showPrivate: boolean;
  /** `apply`: the run starts the release workflows that start only by hand, and merges their version pull requests. */
  releaseDispatch: boolean;
  /** `apply`: after a red CI, each breaking step of a repository gets its own pull request (break-apart.ts). */
  breakApart: boolean;
  /** `apply`: the repositories whose breaking adoptions carry a cascade release, or "all". */
  cascade: string[] | "all";
  /** `await-release`: the maximum time of the wait, in minutes. */
  minutes: number;
  /** `plan` and `apply`: this option is false with `--no-sync`. Then the run does not sync the template files. */
  sync: boolean;
  /** `plan` and `apply`: can the GitHub App change workflow files? `auto`: the first push that GitHub refuses tells. */
  workflows: WorkflowsMode;
  /** `apply`: the most branches that one run pushes, for the update pushes and the sync pushes together. */
  maxPushes: number;
  /**
   * `apply`: the GitHub requests that a run needs at its start. With fewer requests, the run waits for the reset or stops.
   * 0 turns off the gate. Null: the need comes from the last full applies in the state file (`needOfRuns`).
   */
  rateNeed: number | null;
  /** `apply`: the part of the hourly limit of each token that the train uses, above 0 and at most 1 (`DEFAULT_PART`). */
  ratePart: number;
  /** `apply` and `ranges`: the longest wait for the reset of the rate limit, in minutes. */
  rateWait: number;
  /** `ranges`: the most requests of the run, to GitHub and to npm together. */
  maxRequests: number;
  /** `apply`: the public packages with a security fix. Their updates go first and pass the limit of pushes. */
  urgent: string[] | null;
  /** `apply`: the run takes the urgent names of each run that it replaced. Only a live run sets this option. */
  takeReplaced: boolean;
  /** `tags`: the start date, as `YYYY-MM-DD`. The command does not examine a version from before it. */
  since: string;
  /** `tags`: this option makes the missing releases. Without it, the command makes no write. */
  write: boolean;
  /** `lag` and `ranges`: the command exits with 1 when a row is over its limit, or when `ranges` has a part with no read. */
  gate: boolean;
  /** `lag`, `holds`, `apply` and `ranges`: the file of the holds. */
  holds?: string;
  /** `ranges`: the file of the app list. */
  apps?: string;
  /** `apply`: the file of the first list (first.ts). The items of its repositories go first in the push queue. */
  first?: string;
  /** `apply`: the state file of the train. The run reads it at the start and writes it at the end. */
  state?: string;
  /**
   * `apply` and `ranges`: the sealed file of the kept answers of the GitHub API, and for `ranges` of npm too. The run opens it at the start and seals it at the end. The
   * secret of the seal is the environment variable RELEASE_TRAIN_KEPT_KEY. With no usable secret, the run keeps no answer.
   */
  kept?: string;
  /** `lag`: a saved report. The command then reads no repository. */
  fromReport?: string;
  /** `holds`: the earlier file of the holds. */
  before?: string;
  /** `lag`, `holds` and `ranges`: the time of the run, for a test. */
  now?: Date;
  /** `move-check`: the npm name of the package that moves. */
  packageName?: string;
  /** `move-check`: the version on npm before the move. */
  from?: string;
  /** `report-move`: the folder of the checkout. The default is the folder of the shell. */
  dir?: string;
  /** `move-check`: the version on npm after the move, or the path of a tarball file. `report-move`: the new range of api-report. */
  to?: string;
  /** `move-check`: the repository after the move, as `owner/name`. */
  repo?: string;
  /** `move-check`: more fields of `package.json` that the move can change. */
  allowFields: string[];
  /** `move-check`: the files whose bytes the move can change. */
  allowFiles: string[];
}

/** This function reads the arguments of the command line. */
export function parseArgs(argv: readonly string[]): CliOptions {
  const o: CliOptions = {
    command: "plan",
    owner: "mark1russell7",
    alsoOwners: [],
    json: false,
    out: null,
    writeDb: null,
    publicOnly: false,
    progress: true,
    dryRun: false,
    only: null,
    report: null,
    author: null,
    showPrivate: false,
    releaseDispatch: false,
    breakApart: false,
    minutes: 20,
    cascade: "all",
    sync: true,
    workflows: "auto",
    maxPushes: MAX_PUSHES,
    rateNeed: null,
    ratePart: DEFAULT_PART,
    rateWait: DEFAULT_WAIT_MINUTES,
    maxRequests: MAX_RANGE_REQUESTS,
    urgent: null,
    takeReplaced: false,
    since: defaultSince(),
    write: false,
    gate: false,
    allowFields: [],
    allowFiles: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value.`);
      return v;
    };
    if (a === "--json") o.json = true;
    else if (a === "--out") o.out = value();
    else if (a === "--write-db") o.writeDb = value();
    else if (a === "--owner") o.owner = value();
    else if (a === "--also-owner") o.alsoOwners = [...o.alsoOwners, ...value().split(",").map((x) => x.trim()).filter(Boolean)];
    else if (a === "--public-only") o.publicOnly = true;
    else if (a === "--no-progress") o.progress = false;
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--only") o.only = [...(o.only ?? []), ...value().split(",").map((x) => x.trim()).filter(Boolean)];
    else if (a === "--urgent") o.urgent = [...(o.urgent ?? []), ...value().split(",").map((x) => x.trim()).filter(Boolean)];
    else if (a === "--report") o.report = value();
    else if (a === "--author") o.author = value();
    else if (a === "--show-private") o.showPrivate = true;
    else if (a === "--release-dispatch") o.releaseDispatch = true;
    else if (a === "--break-apart") o.breakApart = true;
    else if (a === "--minutes") o.minutes = Number(value());
    else if (a === "--no-sync") o.sync = false;
    else if (a === "--take-replaced") o.takeReplaced = true;
    else if (a === "--write") o.write = true;
    else if (a === "--gate") o.gate = true;
    else if (a === "--holds") o.holds = value();
    else if (a === "--apps") o.apps = value();
    else if (a === "--first") o.first = value();
    else if (a === "--state") o.state = value();
    else if (a === "--kept") o.kept = value();
    else if (a === "--from-report") o.fromReport = value();
    else if (a === "--before") o.before = value();
    else if (a === "--package") o.packageName = value();
    else if (a === "--from") o.from = value();
    else if (a === "--to") o.to = value();
    else if (a === "--dir") o.dir = value();
    else if (a === "--repo") o.repo = value();
    else if (a === "--allow-field") o.allowFields.push(value());
    else if (a === "--allow-file") o.allowFiles.push(value());
    else if (a === "--now") {
      const v = new Date(value());
      if (Number.isNaN(v.getTime())) throw new Error("--now needs a time.");
      o.now = v;
    }
    else if (a === "--since") {
      const v = value().trim();
      if (!validDate(v)) throw new Error(`--since needs a date of the form YYYY-MM-DD, not ${v}.`);
      o.since = v;
    }
    else if (a === "--max-pushes") {
      const v = Number(value());
      if (!Number.isInteger(v) || v < 0) throw new Error(`--max-pushes needs a whole number of 0 or more.`);
      o.maxPushes = v;
    }
    else if (a === "--max-requests") {
      const v = Number(value());
      if (!Number.isInteger(v) || v < 1) throw new Error(`--max-requests needs a whole number of 1 or more.`);
      o.maxRequests = v;
    }
    else if (a === "--rate-need") {
      const v = Number(value());
      if (!Number.isInteger(v) || v < 0) throw new Error(`--rate-need needs a whole number of 0 or more.`);
      o.rateNeed = v;
    }
    else if (a === "--rate-part") {
      const v = Number(value());
      if (!(v > 0 && v <= 1)) throw new Error(`--rate-part needs a number above 0 and at most 1.`);
      o.ratePart = v;
    }
    else if (a === "--rate-wait") {
      const v = Number(value());
      if (!Number.isFinite(v) || v < 0) throw new Error(`--rate-wait needs a number of minutes of 0 or more.`);
      o.rateWait = v;
    }
    else if (a === "--workflows") {
      const v = value().trim();
      if (v !== "auto" && v !== "yes" && v !== "no") throw new Error(`--workflows needs auto, yes or no, not ${v}.`);
      o.workflows = v;
    }
    else if (a === "--cascade") {
      const v = value().trim();
      o.cascade = v === "all" ? "all" : v.split(",").map((x) => x.trim()).filter(Boolean);
    }
    else if (a !== undefined && !a.startsWith("-")) o.command = a;
    else throw new Error(`Unknown option ${a}.`);
  }
  if (o.write) checkWriteWindow(o.since);
  return o;
}

/**
 * This function gives the urgent names of a run: its own names, and the names of each run that it replaced. A failed read
 * does not stop the run. The function writes a warning, so a person sees that a replaced run can have urgent names.
 */
async function urgentNames(o: CliOptions, gh: GitHub, log: (l: string) => void): Promise<string[] | null> {
  const repo = process.env["GITHUB_REPOSITORY"];
  const self = Number(process.env["GITHUB_RUN_ID"]);
  if (!o.takeReplaced || repo === undefined || !Number.isInteger(self)) return o.urgent;
  try {
    const taken = await takeReplaced(gh, repo, self);
    if (taken.names.length === 0) return o.urgent;
    const line = `Urgent names from the replaced runs ${taken.runs.join(", ")}: ${taken.names.join(", ")}.`;
    log(line);
    const summaryFile = process.env["GITHUB_STEP_SUMMARY"];
    if (summaryFile) appendFileSync(summaryFile, `\n${line}\n`);
    return [...new Set([...(o.urgent ?? []), ...taken.names])];
  } catch (e) {
    log(`::warning::The run cannot read the replaced runs, so it takes no urgent names from them: ${e instanceof Error ? e.message : String(e)}`);
    return o.urgent;
  }
}

/** This function gives the options of `apply` for the pace of the pushes. */
export function paceOptions(o: Pick<CliOptions, "maxPushes" | "urgent">): { maxPushes: number; urgent: string[] | null } {
  return { maxPushes: o.maxPushes, urgent: o.urgent };
}

/** This function gives a short text summary of the plan. */
export function summary(p: Plan, progress: Readonly<Record<string, Progress>> = {}): string {
  const c = p.counts;
  const lines = [
    `Release train plan for ${p.owner} at ${p.generatedAt}`,
    `${c.repos} repositories, ${c.packages} packages, ${c.edges} edges`,
    `Actions: ${c.actions["new-package"]} new-package, ${c.actions.release} release, ${c.actions["adopt-breaking"]} adopt-breaking, ${c.actions["adopt-in-range"]} adopt-in-range`,
    `Nodes: ${Object.entries(c.nodes).map(([k, v]) => `${v} ${k}`).join(", ")}`,
    `Flags: ${c.flags} git/file/link specifiers, ${c.blockingFlags} block a release`,
    `Versions: ${c.taken} not free, ${c.behind} published ranges behind`,
    `Kept: ${c.kept} exact ranges kept on purpose, ${c.keepFaults} keeps that keep nothing`,
  ];
  for (const t of p.taken) lines.push(`taken: ${t.name}@${t.version} (${[t.repo, ...t.pulls.map((n) => `#${n}`)].join(" ")}). ${t.why}`);
  for (const k of p.kept) lines.push(`kept: ${k.repo}/${k.path || "."} keeps ${k.dep}@${k.range} in ${k.type}. ${k.reason}`);
  for (const fault of p.keepFaults) lines.push(`keep fault: ${fault}`);
  for (const b of p.behind) lines.push(`behind: ${b.name} has ${b.dep}@${b.range} on npm, but ${b.dep} goes to ${b.version}. ${b.name} gets a cascade release in ${b.repo}.`);
  if (p.cycles.length > 0) lines.push(`Cycles: ${p.cycles.map((cy) => `${cy.packages.join(" <-> ")}${cy.runtime ? " (runtime)" : " (dev)"}`).join("; ")}`);
  if (p.actionCycles.length > 0) lines.push(`Action cycles: ${p.actionCycles.map((cy) => cy.join(" <-> ")).join("; ")}`);
  if (p.reposWithoutPnpmLock.length > 0) lines.push(`No pnpm lockfile: ${p.reposWithoutPnpmLock.join(", ")}`);
  lines.push("", "Next actions:");
  for (const a of p.actions.slice(0, 15)) {
    const pr = progress[a.id];
    const state = pr && pr.state !== "todo" ? ` [${pr.state}]` : "";
    const block = a.blocked ? " [BLOCKED]" : "";
    const wait = a.dependsOn.length > 0 ? ` (after ${a.dependsOn.join(", ")})` : "";
    lines.push(`${String(a.order).padStart(3)}. w${a.wave} ${a.kind.padEnd(14)} ${a.repo}${block}${state}${wait}`);
    lines.push(`       ${a.why}`);
  }
  if (p.actions.length > 15) lines.push(`  ... and ${p.actions.length - 15} more`);
  for (const w of p.warnings.slice(0, 10)) lines.push(`warning: ${w}`);
  return lines.join("\n");
}

/**
 * This function gives the accounts of a run: the home account with its token, and each account of `--also-owner` with its
 * token from `GH_TOKENS`.
 */
export function accountsOf(o: Pick<CliOptions, "owner" | "alsoOwners">, homeToken: string | null, env: NodeJS.ProcessEnv = process.env): Accounts {
  return runAccounts(o.owner, homeToken, o.alsoOwners, parseTokens(env["GH_TOKENS"]));
}

function token(): string | null {
  const env = process.env["GH_TOKEN"] ?? process.env["GITHUB_TOKEN"];
  if (env) return env;
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * This function gives the key of the hashes of the private names, from the environment.
 * It refuses a PEM private key, because a public hash must not depend on the key that signs the app tokens.
 * In GitHub Actions, it refuses an empty key: a hash with no key gives each private name to a dictionary attack.
 */
export function hashKey(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const key = env["RELEASE_TRAIN_HASH_KEY"] ?? "";
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(key)) {
    throw new Error("RELEASE_TRAIN_HASH_KEY holds a PEM private key. Give it a separate random key.");
  }
  if (key === "" && env["GITHUB_ACTIONS"] === "true") {
    throw new Error("RELEASE_TRAIN_HASH_KEY is empty. In GitHub Actions, the hashes of the private names need a secret key.");
  }
  return key;
}

/** This function gives the hash key for a run, or null after it writes the reason. A run that shows the private names needs no key. */
function runKey(o: Pick<CliOptions, "showPrivate">): string | null {
  if (o.showPrivate) return "";
  try {
    return hashKey();
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return null;
  }
}

/** This function reads an author of the form "Name <email>". */
export function parseAuthor(text: string | null): { name: string; email: string } {
  const lt = text?.indexOf("<") ?? -1;
  const gt = text?.lastIndexOf(">") ?? -1;
  const name = text && lt > 0 ? text.slice(0, lt).trim() : "";
  const email = text && gt > lt + 1 ? text.slice(lt + 1, gt).trim() : "";
  return name && email ? { name, email } : { name: "release-train", email: "release-train@users.noreply.github.com" };
}

/** This function replaces each given name in a text with its hash. A longer name goes first. */
export function redactNames(text: string, names: Iterable<string>, key: string): string {
  let t = text;
  for (const n of [...names].sort((a, b) => b.length - a.length)) t = redactName(t, n, hashName(n, key));
  return t;
}

/** This function starts the command line. */
export async function main(argv: readonly string[]): Promise<number> {
  const o = parseArgs(argv);
  if (o.command === "await-release") return runAwait(o);
  if (o.command === "tags") return runTags(o);
  if (o.command === "lag") return runLag(o);
  if (o.command === "ranges") return runRanges(o);
  if (o.command === "week") return runWeek(o);
  if (o.command === "report-move") return runReportMove(o);
  if (o.command === "report-list") return runReportList(o);
  if (o.command === "holds") return runHolds(o);
  if (o.command === "move-check") return runMoveCheck(o);
  if (o.command === "version-fix") return runVersionFix(o);
  if (o.command === "summary-forms") return runSummaryForms(o);
  if (o.command !== "plan" && o.command !== "apply") {
    process.stderr.write(`Unknown command ${o.command}. The commands are "plan", "apply", "await-release", "tags", "lag", "ranges", "week", "report-move", "report-list", "holds", "move-check", "version-fix" and "summary-forms".\n`);
    return 2;
  }
  return o.command === "apply" ? runApply(o) : runPlan(o);
}

/**
 * The summary-forms command: it reads the error forms of the summary jobs of the template from GitHub. It gives each form
 * with no row in `SUMMARY_FORMS`. With `--gate`, a form with no row, a part that it cannot read, or no form gives the exit
 * code 1.
 */
export async function runSummaryForms(o: Pick<CliOptions, "owner" | "gate" | "json" | "out">, gh: GitHub = gitHub({ token: token() })): Promise<number> {
  const read = await readTemplateForms(gh, o.owner);
  if (o.out) writeFileSync(o.out, `${JSON.stringify(read, null, 2)}\n`);
  process.stdout.write(o.json ? `${JSON.stringify(read, null, 2)}\n` : `${formsSummary(read)}\n`);
  return o.gate && formsOver(read) ? 1 : 0;
}

/**
 * The version-fix command: it reads the open pull requests of the repositories of the token. When the release check of an
 * automated dependency update fails only because a version is on npm, the command adds the PATCH (version-fix.ts).
 * `--dry-run` shows the decisions and changes nothing. Its output gives each private repository only as a hash, with no
 * package name. In GitHub Actions, it also masks the private names.
 */
async function runVersionFix(o: CliOptions): Promise<number> {
  const tok = token();
  if (!tok) {
    process.stderr.write("version-fix needs a token in GH_TOKEN.\n");
    return 2;
  }
  const inActions = process.env["GITHUB_ACTIONS"] === "true";
  const key = runKey(o);
  if (key === null) return 2;
  const secrets = new Set<string>();
  const redact = (text: string): string => (o.showPrivate ? text : redactNames(text, secrets, key));
  const log = (l: string): void => void process.stderr.write(`${redact(l)}\n`);
  try {
    const accounts = accountsOf(o, tok);
    const clients = accountsGitHub(accounts);
    const gh = clients.gh;
    const listed = await listAccounts(accounts, (account) => pageRead(clients.of(account)), { publicOnly: false, log });
    const all = listed.repos;
    for (const r of all.filter((x) => x.private)) {
      if (secrets.has(r.name)) continue;
      secrets.add(r.name);
      if (inActions) process.stdout.write(`::add-mask::${r.name}\n`);
    }
    const repos = all.filter((r) => o.only === null || o.only.includes(r.name)).map((r) => ({ name: r.name, private: r.private, account: r.account }));
    log(`version fix: ${repos.length} repositories, ${repos.filter((r) => r.private).length} of them private${o.dryRun ? ", dry run" : ""}`);
    const author = parseAuthor(o.author);
    const rows = await versionFixRun({
      gh,
      owner: o.owner,
      repos,
      fixer: o.dryRun ? null : gitUpdater({ owner: o.owner, token: tok, accounts, accountOf: accountOfRepos(o.owner, repos), author }),
      // The login of the App is the name of its commit author, for example "name[bot]".
      trainLogin: o.author === null ? null : author.name,
      log,
      label: (repo, priv) => (priv && !o.showPrivate ? hashName(repo, key) : repo),
    });
    const text = redact(`${versionFixSummary(rows, o.dryRun)}${listed.noRead.length > 0 ? `\n${noReadLine(listed.noRead)}` : ""}`);
    const summaryFile = process.env["GITHUB_STEP_SUMMARY"];
    if (summaryFile) appendFileSync(summaryFile, ["", "```", text, "```", ""].join("\n"));
    process.stdout.write(`${text}\n`);
    return rows.some((r) => r.action === "error") ? 1 : 0;
  } catch (e) {
    process.stderr.write(`${redact(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  }
}

async function runPlan(o: CliOptions): Promise<number> {
  const tok = token();
  const log = (l: string): void => void process.stderr.write(`${l}\n`);
  const accounts = accountsOf(o, tok);
  const data = await collect({ owner: o.owner, token: tok, accounts, publicOnly: o.publicOnly, log });
  let graph = buildGraph({ owner: o.owner, repos: data.repos, npm: data.npm, warnings: data.warnings });
  if (o.publicOnly) graph = publicView(graph);
  const p = plan(graph);
  const progress = o.progress ? await addProgress(p, { owner: o.owner, token: tok, accounts }) : {};
  const sync = o.sync ? await planSync(p, accounts, o.workflows, log) : null;
  const noRead = data.noRead ?? [];
  const skipped = data.skipped?.length ?? 0;
  const full = { ...p, progress, ...(sync ? { sync } : {}), ...(noRead.length > 0 ? { noRead } : {}), ...(skipped > 0 ? { skipped } : {}) };
  if (o.out) writeFileSync(o.out, `${JSON.stringify(full, null, 2)}\n`);
  if (o.writeDb) writeDb(o.writeDb, p, progress, new Date(), skipped > 0);
  const text = `${summary(p, progress)}${noRead.length > 0 ? `\n${noReadLine(noRead)}` : ""}${skipped > 0 ? `\n${skippedLine(skipped)}` : ""}${sync ? `\n${syncSummary(sync)}` : ""}`;
  process.stdout.write(o.json ? `${JSON.stringify(full, null, 2)}\n` : `${text}\n`);
  return 0;
}

/** This function gives the template sync of each repository of a plan, with no change: the dry run of the sync. */
async function planSync(p: Plan, accounts: Accounts, workflows: WorkflowsMode, log: (l: string) => void): Promise<SyncPlanItem[] | null> {
  const gh = accountsGitHub(accounts).gh;
  const facts = await syncFacts({ gh, owner: p.owner });
  if (!facts) {
    log("Template sync: the template is not readable.");
    return null;
  }
  const pending = pendingVersions(p);
  const read = await pool(p.repos, 6, async (r) => ({ repo: r.name, files: await apiFiles(gh, r.account ?? p.owner, r.name) }));
  const filesOf = new Map(read.map((x) => [x.repo, x.files]));
  const runFacts = { ...facts, renovateDay: await renovateDays(read, facts) };
  const items = await pool(p.repos, 6, async (r): Promise<SyncPlanItem | null> => {
    const files = filesOf.get(r.name) ?? null;
    if (!files) return null;
    const result = await syncRepo(files, { ...runFacts, repo: r.name, account: r.account, releaseInFlight: releaseInFlight(r.name, pending), private: r.private }, SYNC_RULES, workflows !== "no");
    return { repo: r.name, private: r.private, result };
  });
  return items.filter((i): i is SyncPlanItem => i !== null);
}

/** The parts of the command `apply` that a test replaces. */
export interface ApplyDeps {
  /** The `fetch` of the run. The default is the global `fetch`. */
  fetch?: FetchFn;
  /** This function gives the current time, in milliseconds after the epoch. The default is `Date.now`. */
  now?: () => number;
  /** This function waits for a time in milliseconds. The default timer keeps the Node process alive (budget.ts). */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The apply command: it plans with all repositories of the token, then applies the adoptions of the current wave.
 * Its output and its report give each private repository only as a hash. In GitHub Actions, it also masks the private names.
 *
 * - Before the first read of a repository, the gate of the rate budget waits for the reset or stops the run (budget.ts).
 * - A stop gives the exit code 0. The run still writes the report, so the next steps of `train.yml` can read it.
 * - The meter counts each GitHub request of the run by its route (meter.ts). The report and the summary give the counts.
 * - After the gate, the guard does the step of the gate before each request, on the headers of each answer (budget.ts).
 *   A stop of the guard ends the run as a stop of the gate.
 */
export async function runApply(o: CliOptions, deps: ApplyDeps = {}): Promise<number> {
  const tok = token();
  if (!tok) {
    process.stderr.write("apply needs a token in GH_TOKEN.\n");
    return 2;
  }
  const inActions = process.env["GITHUB_ACTIONS"] === "true";
  const key = runKey(o);
  if (key === null) return 2;
  const secrets = new Set<string>();
  const hide = (names: Iterable<string>): void => {
    for (const n of names) {
      if (!n || secrets.has(n)) continue;
      secrets.add(n);
      if (inActions) process.stdout.write(`::add-mask::${n}\n`);
    }
  };
  const redact = (text: string): string => {
    return o.showPrivate ? text : redactNames(text, secrets, key);
  };
  const log = (l: string): void => void process.stderr.write(`${redact(l)}\n`);
  const now = deps.now ?? Date.now;
  // The end of each run: the report without private names, the step summary and the summary on standard output.
  const finish = (report: ApplyReport): number => {
    const out = o.showPrivate ? report : publicReport(report, key);
    const text = redact(applySummary(out));
    if (o.report) writeFileSync(o.report, `${redact(JSON.stringify(out, null, 2))}\n`);
    const summaryFile = process.env["GITHUB_STEP_SUMMARY"];
    if (summaryFile) appendFileSync(summaryFile, ["", "```", text, "```", ""].join("\n"));
    process.stdout.write(`${text}\n`);
    return 0;
  };
  // The end of a run that the guard stopped. The `try` block sets it after the gate.
  let guardStop: ((stop: RateStop) => Promise<number>) | null = null;
  // The kept answers of the run, and if the run was complete. The `finally` block seals them.
  let kept: KeptRun | null = null;
  // A GET pinned to a commit with a kept answer sends no request (kept.ts, pinnedToCommit). The meter does not see it.
  let pinnedAnswers = 0;
  let keptComplete = false;
  const keptSecret = process.env["RELEASE_TRAIN_KEPT_KEY"] ?? "";
  try {
    const accounts = accountsOf(o, tok);
    const read = o.state === undefined ? null : readState(o.state);
    if (read?.note) log(read.note);
    // A fixed --rate-need wins. Else the need comes from the costs of the last full applies in the state, scaled to --only.
    const runNeed = o.rateNeed !== null ? { need: o.rateNeed, note: null } : needOfScope(needOfRuns(read?.state.costs ?? []), o.only?.length ?? null);
    if (runNeed.note !== null) log(runNeed.note);
    // The meter counts each GitHub request of the run by its route. Each part of the run that takes a fetch gets its fetch.
    const meter = requestMeter(deps.fetch);
    // The kept answers (kept.ts) sit between the guard and the meter: the meter counts each real 304, and GitHub does not
    // count a 304 against the rate limit. A run with no usable secret goes on with no store.
    if (o.kept !== undefined) {
      const problem = keptSecretProblem(keptSecret);
      if (problem !== null) log(`kept answers: off, because ${problem}`);
      else {
        kept = await openTrainKept(o.kept, keptSecret);
        log(kept.note ?? `kept answers: ${kept.opened.length} from the run before`);
      }
    }
    const keptOrMeter = kept === null ? meter.fetch : keptGitHubFetch(meter.fetch, kept.store, undefined, () => void pinnedAnswers++);
    // This client has no guard. The gate, the urgent names at a stop of the gate and the reads of the rate limit use it.
    const gh0 = gitHub({ token: tok, fetch: meter.fetch });
    // The gate reads the rate limit (GitHub does not count GET /rate_limit). With too few requests left, it waits for the
    // reset on a timer that keeps Node alive, or it gives a stop. Its last read is the read at the start of the run.
    // The read is only the first value of the live budget: the meter adds the headers of each answer to the tracker.
    // The requests of the runs before this run in each window of the home token. With them, the gate counts only the use of
    // the train against its part. Thus a second run in a window goes when the two runs fit in the part.
    const spentBefore = read?.state.spent;
    // The windows of the state with the requests of this run. Each end of a run with a state file writes them.
    const spentNow = () => addSpent(spentBefore ?? [], spentOfSamples(meter.samples(), meter.rate.token(authorizationOf(tok))), now());
    const keepSpent = (): void => {
      if (o.state !== undefined && read !== null) writeFileSync(o.state, `${JSON.stringify({ ...read.state, spent: spentNow() })}
`);
    };
    const gate = await budgetGate({
      need: runNeed.need,
      part: o.ratePart,
      ...(spentBefore ? { spent: spentBefore } : {}),
      maxWaitMs: o.rateWait * 60_000,
      read: () => readRateLimit(gh0),
      tracker: meter.rate,
      credential: authorizationOf(tok),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    });
    let gateRecord = gate.record;
    log(gateRecord.note);
    let urgent: string[] | null | undefined;
    if (gateRecord.outcome === "stop") {
      urgent = await urgentNames(o, gh0, log);
      if (urgent === null || urgent.length === 0) {
        if (inActions) process.stdout.write(`::notice::${gateRecord.note}\n`);
        // The state file keeps its data, with the requests of this run in their windows. The step "Wait for a release" reads
        // the report: it has no version in flight.
        keepSpent();
        return finish({
          owner: o.owner,
          at: new Date(now()).toISOString(),
          dryRun: o.dryRun,
          results: [],
          inFlight: [],
          rateLimit: { start: gate.read, end: await readRateLimit(gh0), routes: meter.routes(), outside: meter.outside(), samples: meter.samples(), refusals: meter.refusals(), gate: gateRecord },
        });
      }
      gateRecord = goOnUrgent(gateRecord);
      log(gateRecord.note);
    }
    // The share of the need of each token. Before the lists of the repositories, the home token has the full need, as at the
    // gate, and each other token needs only a window that is not spent. The lists give the share of each account.
    const home = authorizationOf(tok);
    let shareOf = (credential: string): number => (credential === home ? 1 : 0);
    // The guard checks each request after the gate on the live budget of its token. An urgent run needs no budget, only a
    // window that is not spent. A run that waited at the gate does not wait again (budget.ts).
    const guard = rateGuard(keptOrMeter, {
      tracker: meter.rate,
      need: gateRecord.outcome === "urgent" ? 0 : runNeed.need,
      share: (credential) => shareOf(credential),
      part: o.ratePart,
      ...(spentBefore ? { spent: spentBefore, home } : {}),
      maxWaitMs: o.rateWait * 60_000,
      waited: gateRecord.outcome === "waited",
      log,
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    });
    // One client for each account with a token: each request takes the token of the account in its path.
    const gh = accountsGitHub(accounts, { fetch: guard.fetch }).gh;
    // The reads of the rate limit at the start and at the end give the GitHub requests of the run. A failed read is no read.
    const rateStart = gate.read;
    const rateReport = async (): Promise<NonNullable<ApplyReport["rateLimit"]>> => ({
      start: rateStart,
      end: await readRateLimit(gh0),
      routes: meter.routes(),
      outside: meter.outside(),
      samples: meter.samples(),
      refusals: meter.refusals(),
      gate: gateRecord,
      guard: guard.record(),
    });
    // A stop of the guard before the plan: the data is not complete, so the run makes no write. As at a stop of the gate,
    // the state file keeps its data with the requests of this run, and the report has no version in flight.
    const stopEarly = async (stop: RateStop): Promise<number> => {
      keepSpent();
      if (inActions) process.stdout.write(`::notice::${stop.message}\n`);
      return finish({ owner: o.owner, at: new Date(now()).toISOString(), dryRun: o.dryRun, results: [], inFlight: [], rateLimit: await rateReport() });
    };
    guardStop = stopEarly;
    const data = await collect({
      owner: o.owner,
      token: tok,
      accounts,
      fetch: guard.fetch,
      log,
      onRepos: (repos) => {
        hide(repos.filter((r) => r.private).map((r) => r.name));
        shareOf = needShares(accounts, repos);
      },
      onPrivatePackages: hide,
      ...(read ? { npmTimes: read.state.npm } : {}),
    });
    // The collection turns a failed read of a repository into a warning, so a stop of the guard can end it without a throw.
    const collected = guard.stopped();
    if (collected) return await stopEarly(collected);
    const skipped = data.skipped ?? [];
    const graph = buildGraph({ owner: o.owner, repos: data.repos, npm: data.npm, warnings: data.warnings });
    hide(graph.importers.filter((i) => i.repoPrivate).map((i) => i.name ?? ""));
    const p = plan(graph);
    // Without a state file the train keeps no first sight of a need, so the run gives no start for a need with no publish time.
    const starts = read ? needStarts(data.npm, read.state.seen, (o.now ?? new Date()).toISOString(), (k) => hashName(k, key)) : null;
    // The sync need of each listed repository stays in the state, also in a run with no sync or with --only.
    starts?.keepSync([...data.repos, ...skipped].map((r) => r.name));
    const accountOf = accountOfRepos(o.owner, data.repos);
    // The updater writes the commits with this author, and apply reads it to find a commit of another author on a branch.
    const author = parseAuthor(o.author);
    const updater = gitUpdater({ owner: o.owner, token: tok, accounts, accountOf, author, fetch: guard.fetch, log });
    const facts = o.sync ? await syncFacts({ gh, owner: o.owner, fetch: guard.fetch }) : null;
    const urgentList = urgent !== undefined ? urgent : await urgentNames(o, gh, log);
    const planned = guard.stopped();
    if (planned) return await stopEarly(planned);
    // From here, apply keeps the report so far at a stop of the guard. Thus a stop that comes out of apply is an error.
    guardStop = null;
    const report = await apply({
      owner: o.owner,
      plan: p,
      gh,
      updater,
      sync: o.sync ? { updater, facts, workflows: o.workflows, ...(starts ? { starts: starts.sync } : {}) } : null,
      ...paceOptions({ ...o, urgent: urgentList }),
      advisories: async (targets) => {
        const { callAdvisories } = await import("./advisories-procedure.ts");
        return callAdvisories(targets, { gh, osv: { fetch: guard.fetch, log } });
      },
      runnersBusy: busyRunners(gh, accountOf, data.repos.map((r) => r.name)),
      dryRun: o.dryRun,
      skipped: skipped.length,
      only: o.only,
      releaseDispatch: o.releaseDispatch,
      breakApart: o.breakApart,
      cascade: o.cascade,
      holds: applyHolding(o, log),
      first: applyFirst(o, log),
      log,
      label: (repo, priv) => (priv && !o.showPrivate ? hashName(repo, key) : repo),
      ...(starts ? { needSince: (u) => starts.since(u.repo, u.items) } : {}),
      author,
    });
    report.rateLimit = await rateReport();
    if ((data.noRead ?? []).length > 0) report.noRead = data.noRead ?? [];
    if (skipped.length > 0) report.skipped = skipped.length;
    // A stop of the guard during the writes keeps the report: each write before the stop is in it.
    const applied = guard.stopped();
    if (applied && inActions) process.stdout.write(`::notice::${applied.message}\n`);
    if (o.state !== undefined && starts) {
      // A full apply is a live run of all repositories that the guard did not stop. Only its count goes into the need.
      // GitHub does not count an answer 304 against the rate limit, so the need does not count it either.
      const requests = meter.routes().reduce((sum, r) => sum + r.count - r.notModified, 0);
      const prior = read?.state.costs ?? [];
      const costs = !o.dryRun && o.only === null && !applied ? addCost(prior, requests) : prior;
      // A skipped repository has no need and no package in this run, so its entries of the state before stay.
      const before = skipped.length > 0 ? read?.state : undefined;
      const npm = { ...before?.npm, ...data.npmTimes };
      const seen = { ...before?.seen, ...starts.seen() };
      writeFileSync(o.state, `${JSON.stringify({ version: 1, npm, seen, costs, spent: spentNow() })}\n`);
      const c = starts.counts();
      log(`need starts: ${c.npm} from npm, ${c.state} from the state, ${c.sync} sync waits from the state`);
    }
    // A complete run asked for each answer that it needs again, so the store keeps only the entries of this run.
    keptComplete = o.only === null && !applied && skipped.length === 0;
    return finish(report);
  } catch (e) {
    if (e instanceof RateStop && guardStop !== null) return await guardStop(e);
    process.stderr.write(`${redact(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  } finally {
    if (kept !== null && o.kept !== undefined) {
      try {
        const sealed = await sealTrainKept(o.kept, kept, keptSecret, keptComplete);
        const merged = keptComplete ? "" : ", with the entries of the run before";
        log(`kept answers: sealed ${sealed.entries} entries, ${Math.ceil(sealed.bytes / 1024)} KiB${merged}; ${pinnedAnswers} pinned to a commit with no request`);
      } catch (error) {
        // The next run then opens the file of the cache before, or none. A failed seal does not fail the run.
        log(`kept answers: the seal failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

/**
 * The tags command: it finds each published version with no git tag, and with `--write` it makes each missing release.
 * Its output gives each private repository and package only as a hash. `--dry-run` wins over `--write`.
 */
/**
 * The lag command: it reports each change with no release and each red pull request of the train. It also reports each
 * pin of the template that misses a change. It makes no write.
 * With `--gate`, a row over its limit with no hold, or a fault of the holds, gives the exit code 1.
 */
async function runLag(o: CliOptions): Promise<number> {
  const read = o.fromReport === undefined ? await readLag(o) : (JSON.parse(readFileSync(o.fromReport, "utf8")) as LagReport);
  const report = o.holds === undefined ? read : applyHolds(read, holdsFromFile(o.holds, o.now ?? new Date()));
  if (o.out) writeFileSync(o.out, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(o.json ? `${JSON.stringify(report, null, 2)}\n` : `${lagSummary(report)}\n`);
  return o.gate && lagOver(report) ? 1 : 0;
}

/**
 * The most requests of one run of `ranges`. On 2026-12-29, a run with no kept answers sent 1,479 requests for 67 public
 * repositories and 217 packages. The daily run also reads the private ones, one third more repositories, so it
 * sends approximately 2,000 requests. The limit is two times that count, so only a run with a fault gets to it.
 */
export const MAX_RANGE_REQUESTS = 4000;

/** The parts of the command `ranges` that a test replaces. */
export interface RangesCliDeps {
  /** The `fetch` of the run. The default is the global `fetch`. */
  fetch?: FetchFn;
  /** The token of the home account. The default comes from the environment or from `gh`. */
  token?: string | null;
}

/**
 * The ranges command: it lists each range that excludes the newest npm version of a package of the owner (ranges.ts). It is
 * the command line of the procedure `train.ranges`. It makes no write.
 *
 * Its output and its log give each private repository only as a hash, except with `--show-private`. With `--gate`, the
 * exit code is 1 when a range misses an old repair with no hold, or when a part has no read. A failed run gives the exit code 1
 * also with no `--gate`. The files of the apps and of the holds are input data.
 */
export async function runRanges(o: CliOptions, deps: RangesCliDeps = {}): Promise<number> {
  const key = runKey(o);
  if (key === null) return 2;
  const secrets = new Set<string>();
  const hide = (names: Iterable<string>): void => {
    for (const name of names) {
      if (secrets.has(name)) continue;
      secrets.add(name);
      // A mask goes to stderr. A workflow can send stdout to a file, and that file must have no name.
      if (process.env["GITHUB_ACTIONS"] === "true") process.stderr.write(`::add-mask::${name}\n`);
    }
  };
  const redact = (text: string): string => (o.showPrivate ? text : redactNames(text, secrets, key));
  const log = (line: string): void => void process.stderr.write(`${redact(line)}\n`);
  let reads: RangeReads | null = null;
  let complete = false;
  try {
    const { openRangeReads } = await import("./ranges-reads.ts");
    reads = await openRangeReads({
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      maxRequests: o.maxRequests,
      need: o.rateNeed ?? 0,
      part: o.ratePart,
      maxWaitMs: o.rateWait * 60_000,
      kept: o.kept,
      secret: process.env["RELEASE_TRAIN_KEPT_KEY"] ?? "",
      log,
    });
    // The procedure client loads only for this command, so the other commands start as fast as before.
    const { callRanges } = await import("./ranges-procedure.ts");
    const now = o.now ?? new Date();
    const report = await callRanges(
      {
        owner: o.owner,
        publicOnly: o.publicOnly,
        now: now.toISOString(),
        apps: o.apps === undefined ? [] : readApps(JSON.parse(readFileSync(o.apps, "utf8"))),
        holds: o.holds === undefined ? { holds: [], faults: [] } : holdsFromFile(o.holds, now),
      },
      {
        // A hold can name a private repository by its hash, also in a run that shows the names. That run needs the same key.
        label: (repo) => hashName(repo, o.showPrivate ? hashKey() : key),
        accounts: accountsOf(o, deps.token === undefined ? token() : deps.token),
        fetch: reads.fetch,
        log,
        onRepos: (repos) => hide(repos.filter((r) => r.private).map((r) => r.name)),
        onPrivatePackages: hide,
      },
    );
    complete = report.skipped === 0;
    const shown = o.showPrivate ? report : publicRanges(report, key);
    const json = `${redact(JSON.stringify(shown, null, 2))}\n`;
    if (o.out) writeFileSync(o.out, json);
    const summary = `${redact(rangesSummary(shown))}\n`;
    const summaryFile = process.env["GITHUB_STEP_SUMMARY"];
    if (summaryFile) appendFileSync(summaryFile, summary);
    process.stdout.write(o.json ? json : summary);
    return o.gate && rangesOver(report) ? 1 : 0;
  } catch (e) {
    process.stderr.write(`${redact(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  } finally {
    await reads?.close(complete);
  }
}

/**
 * The week command: it gives the measure of the last week of the train. It is the command line of the procedure `train.week`.
 * It makes no write. The measure has no name of a repository. A failed read gives the exit code 1 and no numbers. `--now` does
 * the same, because a search gives no past state.
 */
export async function runWeek(o: CliOptions, deps: RangesCliDeps & { now?: () => number } = {}): Promise<number> {
  try {
    if (o.now) throw new Error("The command week measures the present state only, so it takes no --now.");
    const { callWeek } = await import("./week-procedure.ts");
    const { trainWeekSummary } = await import("./train-week-read.ts");
    const week = await callWeek(
      { publicOnly: o.publicOnly },
      { accounts: accountsOf(o, deps.token === undefined ? token() : deps.token), ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.now ? { now: deps.now } : {}) },
    );
    const json = `${JSON.stringify(week, null, 2)}\n`;
    if (o.out) writeFileSync(o.out, json);
    process.stdout.write(o.json ? json : `${trainWeekSummary(week)}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

/** The parts of `runReportMove` that a test replaces. */
export interface ReportMoveCliDeps {
  run?: RunFn;
}

/** This function starts the command `report-move`. It gives 1 for a failed move, for a repository that does not fit and for a finding. */
export async function runReportMove(o: CliOptions, deps: ReportMoveCliDeps = {}): Promise<number> {
  try {
    const { callReportMove } = await import("./reports-procedure.ts");
    const { REPORT_RANGE, reportMoveSummary } = await import("./report-move.ts");
    const move = await callReportMove({ dir: resolve(o.dir ?? "."), range: o.to ?? REPORT_RANGE }, { ...(deps.run ? { run: deps.run } : {}), log: (line) => void process.stderr.write(`${line}\n`) });
    const json = `${JSON.stringify(move, null, 2)}\n`;
    if (o.out) writeFileSync(o.out, json);
    process.stdout.write(o.json ? json : `${reportMoveSummary(move)}\n`);
    return (move.status === "moved" && move.findings.length === 0) || move.status === "already" ? 0 : 1;
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

/** This function starts the command `report-list`. With `--gate`, it gives 1 for an open repository and for a repository with no read. */
export async function runReportList(o: CliOptions, deps: RangesCliDeps = {}): Promise<number> {
  const key = runKey(o);
  if (key === null) return 2;
  const secrets = new Set<string>();
  const redact = (text: string): string => (o.showPrivate ? text : redactNames(text, secrets, key));
  try {
    const { callReportList } = await import("./reports-procedure.ts");
    const { FIRST_SEMVER, publicReports, reportsOpen, reportsSummary } = await import("./report-list.ts");
    const list = await callReportList(
      { owner: o.owner, target: o.to ?? FIRST_SEMVER, publicOnly: o.publicOnly },
      {
        accounts: accountsOf(o, deps.token === undefined ? token() : deps.token),
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        log: (line) => void process.stderr.write(`${redact(line)}\n`),
        onRepos: (repos) => {
          for (const repo of repos.filter((item) => item.private)) {
            secrets.add(repo.name);
            // A mask goes to stderr. A workflow can send stdout to a file, and that file must have no name.
            if (process.env["GITHUB_ACTIONS"] === "true") process.stderr.write(`::add-mask::${repo.name}\n`);
          }
        },
      },
    );
    const shown = o.showPrivate ? list : publicReports(list, key);
    const json = `${redact(JSON.stringify(shown, null, 2))}\n`;
    if (o.out) writeFileSync(o.out, json);
    const summary = `${redact(reportsSummary(shown))}\n`;
    const summaryFile = process.env["GITHUB_STEP_SUMMARY"];
    if (summaryFile) appendFileSync(summaryFile, summary);
    process.stdout.write(o.json ? json : summary);
    return o.gate && reportsOpen(list) ? 1 : 0;
  } catch (e) {
    process.stderr.write(`${redact(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  }
}

/**
 * This function gives the valid holds for the command `apply`. A hold with a fault holds nothing, so its update goes. The
 * run writes the fault, and the lag gate fails on it.
 */
export function applyHolding(o: Pick<CliOptions, "holds" | "now">, log: (line: string) => void): readonly LagHold[] {
  if (o.holds === undefined) return [];
  const reading = holdsFromFile(o.holds, o.now ?? new Date());
  for (const fault of reading.faults) log(`A fault of the holds: ${fault}`);
  return reading.holds;
}

/**
 * This function gives the repositories of the first list for the command `apply`. An entry with a fault has no effect, and
 * the run writes the fault. A file that the command cannot read is a fault, and the run goes on with no first list.
 */
export function applyFirst(o: Pick<CliOptions, "first" | "now">, log: (line: string) => void): string[] {
  if (o.first === undefined) return [];
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(o.first, "utf8"));
  } catch (error) {
    log(`A fault of the first list: the file ${o.first} gives this error: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
  const reading = readFirst(value, o.now ?? new Date());
  for (const fault of reading.faults) log(`A fault of the first list: ${fault}`);
  return reading.repos.map((r) => r.repo);
}

/** This function reads the file of the holds. A file that the command cannot read is a fault, so it does not hide a row. */
function holdsFromFile(file: string, now: Date): HoldReading {
  try {
    return readHolds(JSON.parse(readFileSync(file, "utf8")), now);
  } catch (error) {
    return { holds: [], faults: [`The file ${file} of the holds gives this error: ${error instanceof Error ? error.message : String(error)}`] };
  }
}

/**
 * The holds command: it examines the file of the holds, and with `--before` it examines each change of a date. A hold that
 * ends in `HOLD_WARN_DAYS` days or less gives a warning and no fault. In GitHub Actions, the warning is an annotation and a
 * line of the job summary.
 */
function runHolds(o: CliOptions): number {
  if (o.holds === undefined) {
    process.stderr.write("The command holds needs --holds <file>.\n");
    return 2;
  }
  const now = o.now ?? new Date();
  const reading = holdsFromFile(o.holds, now);
  const before = o.before === undefined ? [] : holdsOfFile(JSON.parse(readFileSync(o.before, "utf8")));
  const faults = [...reading.faults, ...extensionFaults(before, reading.holds)];
  const warnings = endWarnings(reading.holds, now);
  const inActions = process.env["GITHUB_ACTIONS"] === "true";
  for (const fault of faults) process.stderr.write(`${fault}\n`);
  for (const warning of warnings) process.stdout.write(inActions ? `::warning::${warning}\n` : `Warning: ${warning}\n`);
  const summaryFile = process.env["GITHUB_STEP_SUMMARY"];
  if (summaryFile && warnings.length > 0) appendFileSync(summaryFile, `## Holds that end soon\n\n${warnings.map((line) => `- ${line}`).join("\n")}\n`);
  process.stdout.write(`${reading.holds.length} valid holds, ${warnings.length} that end soon, ${faults.length} faults.\n`);
  return faults.length === 0 ? 0 : 1;
}

/** This function reads the lag from the repositories and npm. */
async function readLag(o: CliOptions): Promise<LagReport> {
  const tok = token();
  const log = (l: string): void => void process.stderr.write(`${l}\n`);
  const accounts = accountsOf(o, tok);
  const data = await collect({ owner: o.owner, token: tok, accounts, publicOnly: o.publicOnly, log });
  const graph = buildGraph({ owner: o.owner, repos: data.repos, npm: data.npm, warnings: data.warnings });
  const noRead = data.noRead ?? [];
  const report = await lagReport({
    owner: o.owner,
    gh: accountsGitHub(accounts).gh,
    accountOf: accountOfRepos(o.owner, data.repos),
    accounts: [accounts.home, ...accounts.others.filter((a) => !noRead.includes(a))],
    packages: graph.packages,
    branches: new Map(data.repos.map((r) => [r.name, r.defaultBranch])),
    publicOnly: o.publicOnly,
    repos: data.repos.map((r) => ({ name: r.name, private: r.private })),
    log,
  });
  const skipped = data.skipped?.length ?? 0;
  return { ...report, ...(noRead.length > 0 ? { noRead } : {}), ...(skipped > 0 ? { skipped } : {}) };
}

async function runTags(o: CliOptions): Promise<number> {
  const key = runKey(o);
  if (key === null) return 2;
  const secrets = new Set<string>();
  const redact = (text: string): string => (o.showPrivate ? text : redactNames(text, secrets, key));
  const log = (l: string): void => void process.stderr.write(`${redact(l)}\n`);
  try {
    const tok = token();
    const data = await collect({
      owner: o.owner,
      token: tok,
      accounts: accountsOf(o, tok),
      publicOnly: o.publicOnly,
      log,
      onRepos: (repos) => {
        for (const r of repos) if (r.private) secrets.add(r.name);
      },
      onPrivatePackages: (names) => {
        for (const name of names) secrets.add(name);
      },
    });
    const graph = buildGraph({ owner: o.owner, repos: data.repos, npm: data.npm, warnings: data.warnings });
    for (const p of graph.packages) if (p.repoPrivate) secrets.add(p.name);
    const skipped = data.skipped?.length ?? 0;
    const tags = await backfillTags({
      owner: o.owner,
      repos: tagRepos(data.repos, graph.packages, o.only),
      gh: ghCommand,
      since: o.since,
      write: o.write && !o.dryRun,
      log,
    });
    const report = { ...tags, ...(skipped > 0 ? { skipped } : {}) };
    const json = `${redact(JSON.stringify(report, null, 2))}\n`;
    if (o.out) writeFileSync(o.out, json);
    process.stdout.write(o.json ? json : `${redact(tagsSummary(report))}\n`);
    return report.rows.some((r) => r.state === "failed" || r.state === "error") ? 1 : 0;
  } catch (e) {
    process.stderr.write(`${redact(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  }
}

/**
 * The move-check command: the gate of a move of a package to another repository. It exits with 1 on a fault,
 * and with 2 on a missing option.
 */
export async function runMoveCheck(o: CliOptions, check: typeof moveCheck = moveCheck): Promise<number> {
  if (!o.packageName || !o.from || !o.to || !o.repo) {
    process.stderr.write("move-check needs --package <name> --from <version> --to <version or file.tgz> --repo <owner/name>.\n");
    return 2;
  }
  try {
    const report = await check({ name: o.packageName, from: o.from, to: o.to, repo: o.repo, allowFields: o.allowFields, allowFiles: o.allowFiles });
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (o.out) writeFileSync(o.out, json);
    process.stdout.write(o.json ? json : `${moveSummary(report)}\n`);
    return report.pass ? 0 : 1;
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

/** The most tries of the dispatch of the `released` event: the first try, and one try after the reset of the rate limit. */
const DISPATCH_ATTEMPTS = 2;

/**
 * The most wait for a rate limit before the dispatch tries again. The job of the train stops after 60 minutes
 * (`train.yml`), and the wait for npm before the dispatch can use 15 of them (`--minutes 15`).
 */
const DISPATCH_MAX_WAIT_MS = 15 * 60_000;

/**
 * The await-release command: it reads the versions in flight from the apply report and waits until npm has one of them.
 * Then it sends the `released` event of `repository_dispatch` to the repository of the train, so the next wave starts.
 * When a rate limit refuses the event, the command waits for the reset and tries again (`dispatchReleased`).
 */
async function runAwait(o: CliOptions): Promise<number> {
  if (!o.report) {
    process.stderr.write("await-release needs --report <file>.\n");
    return 2;
  }
  const report = JSON.parse(readFileSync(o.report, "utf8")) as { dryRun?: boolean; inFlight?: { name: string; version: string }[] };
  const inFlight = report.inFlight ?? [];
  if (report.dryRun || inFlight.length === 0) {
    process.stdout.write("No release is in flight.\n");
    return 0;
  }
  const published = async (name: string, version: string): Promise<boolean> => {
    const res = await fetch(`https://registry.npmjs.org/${name.replaceAll("/", "%2F")}/${encodeURIComponent(version)}`, { headers: { accept: "application/json" } });
    return res.ok;
  };
  const first = await awaitRelease({
    inFlight,
    published,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    maxMs: Math.max(0, o.minutes) * 60_000,
    intervalMs: 30_000,
  });
  if (!first) {
    process.stdout.write(`npm has no version in flight after ${o.minutes} minutes. The next scheduled run continues.\n`);
    return 0;
  }
  const tok = token();
  const repo = process.env["GITHUB_REPOSITORY"] ?? `${o.owner}/release-train`;
  const sent = await dispatchReleased({
    send: () =>
      fetch(`https://api.github.com/repos/${repo}/dispatches`, {
        method: "POST",
        headers: { authorization: `Bearer ${tok ?? ""}`, accept: "application/vnd.github+json", "content-type": "application/json" },
        body: JSON.stringify({ event_type: "released", client_payload: { name: first.name, version: first.version } }),
      }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    attempts: DISPATCH_ATTEMPTS,
    maxWaitMs: DISPATCH_MAX_WAIT_MS,
  });
  const version = `${first.name}@${first.version}`;
  if (sent.ok) {
    process.stdout.write(`npm has ${version}. The train starts the next wave${sent.tries > 1 ? ` (the dispatch passed at try ${sent.tries})` : ""}.\n`);
    return 0;
  }
  const tries = sent.tries > 1 ? ` after ${sent.tries} tries` : "";
  if (sent.limit !== null) {
    // The next scheduled run starts the wave. A red run here tells only that the rate limit of the App is spent.
    process.stdout.write(`::warning::npm has ${version}, but GitHub refused the dispatch (HTTP ${sent.status}${tries}): ${sent.limit}. The next scheduled run starts the next wave.\n`);
    return 0;
  }
  process.stderr.write(`npm has ${version}, but the dispatch failed (HTTP ${sent.status}${tries})${sent.message ? `: ${sent.message}` : ""}.\n`);
  return 1;
}
