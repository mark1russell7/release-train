import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { apiLevel, changesetBumps, checkBump } from "@mark1russell7/api-report";
import type { Bump } from "@mark1russell7/api-report";
import { isRecord } from "@mark1russell7/optional/read";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import semver from "semver";
import { parseNpmLock, parsePnpmLock } from "./parse.ts";
import { changesetText } from "./release.ts";
import { compareReports } from "./report-form.ts";
import type { RealLine, ReportChange } from "./report-form.ts";
import { API_REPORT_PACKAGE, API_SCRIPT, errorLines, readScripts, referencePages, reportFile, reportSteps, tail } from "./report-steps.ts";
import type { ReportStep } from "./report-steps.ts";
import { DEP_TYPES, UPDATE_SCRIPT } from "./types.ts";
import type { DepType, LockKind, Resolved } from "./types.ts";
import { changesetName, CREDENTIAL_NAME, lockChanges, startCommand } from "./workspace.ts";
import type { RunFn } from "./workspace.ts";

/** The range that the move writes. The version 0.7.0 is the first version with the command `api-report semver`. */
export const REPORT_RANGE = "^0.7.3";

/** The input of `moveReports`. */
export interface ReportMoveInput {
  /** The folder of the checkout. It has no change before the move. */
  readonly dir: string;
  /** The new range of api-report, for example `^0.7.3`. */
  readonly range: string;
}

/** One range that the move writes. */
export interface MovedRange {
  /** The `package.json` file, relative to the root of the checkout. */
  readonly file: string;
  readonly type: DepType;
  readonly from: string;
  readonly to: string;
}

/** One report that the move writes again. */
export interface MovedReport {
  readonly file: string;
  /** The name of the package. */
  readonly package: string;
  /** The version of the package in its `package.json` file. */
  readonly version: string | null;
  /** True when the old report and the new report have different forms. */
  readonly formMoved: boolean;
  /** The numbers of the lines of the new report that only the form changed. */
  readonly formLines: readonly number[];
  /** The lines that name a real change of the public API. */
  readonly realLines: readonly RealLine[];
  readonly changes: readonly ReportChange[];
  /** The bump that the pending changesets of the default branch name for the package. */
  readonly pending: Bump;
  /** The bump that the real changes need. It is `none` with no real change. */
  readonly needed: Bump;
}

/** A real change of the public API that no release named. */
export interface ReportFinding {
  readonly package: string;
  readonly version: string | null;
  readonly file: string;
  readonly needed: Bump;
  readonly pending: Bump;
  readonly changes: readonly ReportChange[];
}

/** The result of the move of one checkout. */
export interface ReportMove {
  /**
   * `moved`: the checkout has the new range, the new reports and its change note. `already`: each range has the version.
   * `unfit`: the tool does not work for this repository, and it changed nothing. `failed`: a step failed.
   */
  readonly status: "moved" | "already" | "unfit" | "failed";
  /** The reason of `unfit` and `failed`. */
  readonly reason: string | null;
  /** The command that failed. */
  readonly step: string | null;
  /** The package manager and its version, for example `pnpm@12.30.1`. */
  readonly manager: string | null;
  readonly ranges: readonly MovedRange[];
  /** The locked versions of api-report before and after the move. */
  readonly locked: { readonly from: readonly string[]; readonly to: readonly string[] };
  /** The other direct dependencies whose locked version changed with the lockfile. */
  readonly otherLocks: readonly { readonly path: string; readonly dep: string; readonly from: string | null; readonly to: string | null }[];
  readonly reports: readonly MovedReport[];
  readonly findings: readonly ReportFinding[];
  /** The change note that the move wrote. Null: the repository has no Changesets, or the move did not come so far. */
  readonly note: { readonly file: string; readonly kind: "empty" | "named" } | null;
  /**
   * The files that the root script `release-train:update` changed or made. The train starts this script after each update, and
   * CI can hold its files to the installed version. So the move keeps them.
   */
  readonly updated: readonly string[];
  /** The files that the build changed: tracked files and files of the update script. The move restored each one, because it changes no code. */
  readonly restored: readonly string[];
  /** The `package.json` files of no package of the lockfile that name api-report, for example of a test. The move does not change them. */
  readonly outside: readonly string[];
  /** The new files that git does not ignore and that the move did not write. The move does not delete them. */
  readonly left: readonly string[];
}

/** The parts of the move that are not data. */
export interface ReportMoveDeps {
  readonly run?: RunFn;
  readonly env?: NodeJS.ProcessEnv;
  readonly log?: (line: string) => void;
}

/** A stop of the move with its reason. `unfit` is a repository that the tool does not support. */
class Stop extends Error {
  readonly status: "unfit" | "failed";
  readonly step: string | null;
  constructor(status: "unfit" | "failed", reason: string, step: string | null = null) {
    super(reason);
    this.status = status;
    this.step = step;
  }
}

type Manifest = Partial<Record<DepType, Record<string, string>>> & { name?: unknown; version?: unknown; packageManager?: unknown };

const manifestAt = (file: string): Manifest => JSON.parse(readFileSync(file, "utf8")) as Manifest;

/** This function reads a `package.json` file. It gives null for a file that is no JSON object. */
function manifestOf(file: string): Manifest | null {
  try {
    const value: unknown = manifestAt(file);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** This function gives the lines of an output of git. */
const linesOf = (text: string): string[] => text.split("\n").filter((line) => line !== "");

/**
 * This function writes a new range in the text of a `package.json` file. It changes only that range, so the format of the
 * file stays. It gives null when the result has a second difference, for example for a name that occurs in two sections.
 */
export function setRange(text: string, moves: readonly Pick<MovedRange, "type" | "from" | "to">[], dep: string = API_REPORT_PACKAGE): string | null {
  const wanted = JSON.parse(text) as Manifest;
  let next = text;
  for (const { type, from, to } of moves) {
    const section = wanted[type];
    if (section?.[dep] !== from) return null;
    section[dep] = to;
    // The text of the pair, with any space around the colon
    const key = JSON.stringify(dep);
    const value = JSON.stringify(from);
    for (let at = next.indexOf(key); at !== -1; at = next.indexOf(key, at + 1)) {
      const pair = /^\s*:\s*/.exec(next.slice(at + key.length));
      const start = at + key.length + (pair?.[0].length ?? 0);
      if (pair === null || !next.startsWith(value, start)) continue;
      next = `${next.slice(0, start)}${JSON.stringify(to)}${next.slice(start + value.length)}`;
      break;
    }
  }
  return JSON.stringify(JSON.parse(next)) === JSON.stringify(wanted) ? next : null;
}

/** This function tells what the move does with one specifier of api-report: write the new range, keep it, or stop with a reason. */
export function rangeAction(spec: string, range: string): "move" | "keep" | { readonly unfit: string } {
  if (spec.startsWith("workspace:")) return { unfit: "the repository holds api-report itself, so its range is workspace:" };
  if (semver.validRange(spec) === null) return { unfit: `the specifier ${spec} is not a range of versions` };
  const from = semver.minVersion(spec);
  const to = semver.minVersion(range);
  return from !== null && to !== null && semver.gte(from, to) ? "keep" : "move";
}

/** This function gives the direct dependencies of a lockfile by folder. */
function resolvedOf(kind: LockKind, text: string): Resolved {
  if (kind === "pnpm") return parsePnpmLock(text);
  const packages = Object.keys((JSON.parse(text) as { packages?: Record<string, unknown> }).packages ?? {}).filter((path) => !path.includes("node_modules"));
  return parseNpmLock(text, packages, [API_REPORT_PACKAGE]);
}

/** This function gives each locked version of api-report, sorted, with no version two times. */
export function lockedReports(resolved: Resolved): string[] {
  const versions = new Set(Object.values(resolved).flatMap((deps) => (deps[API_REPORT_PACKAGE] === undefined ? [] : [deps[API_REPORT_PACKAGE]])));
  return [...versions].sort((a, b) => (semver.valid(a) !== null && semver.valid(b) !== null ? semver.compare(a, b) : a < b ? -1 : 1));
}

/** This function gives the texts of the pending changesets of a checkout, or null when the repository has no Changesets. */
function pendingNotes(dir: string): string[] | null {
  const folder = join(dir, ".changeset");
  if (!existsSync(join(folder, "config.json"))) return null;
  return readdirSync(folder)
    .filter((file) => file.endsWith(".md") && file.toLowerCase() !== "readme.md")
    .map((file) => readFileSync(join(folder, file), "utf8"));
}

/** This function gives the text of the change note of the move. */
function noteText(findings: readonly ReportFinding[]): string {
  if (findings.length === 0) return changesetText([], "The reports of the public API have the form of api-report 0.7. The public API does not change.");
  const packages = findings.flatMap(({ package: name, needed }) => (needed === "none" ? [] : [{ name, type: needed }]));
  return changesetText(packages, "The report of the public API names a change that no release named.");
}

/**
 * This function moves one checkout to a new version of api-report. It writes the range, the lockfile, each report and the
 * change note, and then it runs the check. It changes no code: a tracked file that the build changes goes back to its text.
 * Only the root script `release-train:update` of the repository can write other files, and the result names them. It makes no
 * commit. After a failed step the checkout keeps its changes, so a person can see them.
 */
export async function moveReports(input: ReportMoveInput, deps: ReportMoveDeps = {}): Promise<ReportMove> {
  const { dir, range } = input;
  const start = deps.run ?? startCommand;
  const log = deps.log ?? ((): void => undefined);
  // A build of the checkout is code of the checkout, so no child command gets a token, as in the train
  const env: NodeJS.ProcessEnv = { CI: "true", GIT_TERMINAL_PROMPT: "0" };
  for (const [name, value] of Object.entries(deps.env ?? process.env)) if (!CREDENTIAL_NAME.test(name) && !name.startsWith("GIT_CONFIG_") && !(name in env)) env[name] = value;
  /** This function starts one command in a span of its own. It gives the output, or it stops the move. */
  const run = async (cmd: string, args: readonly string[]): Promise<string> => {
    const step = `${cmd} ${args.join(" ")}`;
    return trace.getTracer("release-train").startActiveSpan(`${cmd} ${args[0] ?? ""}`.trim(), { attributes: { "process.executable.name": cmd } }, async (span) => {
      try {
        const result = await start(cmd, args, { cwd: dir, env });
        span.setAttribute("process.exit.code", result.code);
        if (result.code === 0) return result.stdout;
        span.setStatus({ code: SpanStatusCode.ERROR });
        const lines = errorLines(`${result.stdout}\n${result.stderr}`).slice(0, 5).join("\n");
        throw new Stop("failed", lines === "" ? tail(result.stderr || result.stdout, 500) || `exit ${result.code}` : lines, step);
      } finally {
        span.end();
      }
    });
  };
  const state = { manager: null as string | null, ranges: [] as MovedRange[], from: [] as string[], to: [] as string[], otherLocks: [] as ReportMove["otherLocks"], reports: [] as MovedReport[], findings: [] as ReportFinding[], note: null as ReportMove["note"], updated: [] as string[], restored: [] as string[], outside: [] as string[], left: [] as string[] };
  const result = (status: ReportMove["status"], reason: string | null = null, step: string | null = null): ReportMove => ({ status, reason, step, manager: state.manager, ranges: state.ranges, locked: { from: state.from, to: state.to }, otherLocks: state.otherLocks, reports: state.reports, findings: state.findings, note: state.note, updated: state.updated, restored: state.restored, outside: state.outside, left: state.left });

  try {
    const root = join(dir, "package.json");
    if (!existsSync(root)) throw new Stop("unfit", "the checkout has no package.json file at its root");
    const kind: LockKind = existsSync(join(dir, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(dir, "package-lock.json")) ? "npm" : "none";
    if (kind === "none") throw new Stop("unfit", "the checkout has no lockfile of pnpm or npm");
    const lockfile = kind === "pnpm" ? "pnpm-lock.yaml" : "package-lock.json";
    if ((await run("git", ["status", "--porcelain"])).trim() !== "") throw new Stop("unfit", "the checkout has changes. Commit them or use a new worktree");
    const tracked = linesOf(await run("git", ["ls-files"]));

    const before = resolvedOf(kind, readFileSync(join(dir, lockfile), "utf8"));
    const moves = new Map<string, MovedRange[]>();
    let named = 0;
    for (const file of tracked.filter((path) => basename(path) === "package.json")) {
      const manifest = manifestOf(join(dir, file));
      // A broken file of a test is no package
      if (manifest === null) continue;
      // The install and the lockfile do not read the manifest of a test or a template, so its range is not of the move
      if (before[file === "package.json" ? "" : file.slice(0, -"/package.json".length)] === undefined) {
        if (DEP_TYPES.some((type) => manifest[type]?.[API_REPORT_PACKAGE] !== undefined)) state.outside.push(file);
        continue;
      }
      for (const type of DEP_TYPES) {
        const from = manifest[type]?.[API_REPORT_PACKAGE];
        if (from === undefined) continue;
        named += 1;
        const action = rangeAction(from, range);
        if (typeof action === "object") throw new Stop("unfit", `${file}: ${action.unfit}`);
        if (action === "move") moves.set(file, [...(moves.get(file) ?? []), { file, type, from, to: range }]);
      }
    }
    if (named === 0) throw new Stop("unfit", "no package of the lockfile names api-report");
    if (DEP_TYPES.every((type) => manifestAt(root)[type]?.[API_REPORT_PACKAGE] === undefined)) throw new Stop("unfit", "the root package.json does not name api-report, so the command does not start there. A package uses it as a library, and its own tests hold that use");
    state.from = lockedReports(before);
    state.to = state.from;
    if (moves.size === 0) return result("already");

    // The lockfile must come from the version that the repository names, because each version writes it in its own way
    const field = manifestAt(root).packageManager;
    const wanted = typeof field === "string" ? /^([a-z]+)@(\d[^+]*)/.exec(field) : null;
    if (wanted === null || wanted[1] !== kind) throw new Stop("unfit", `the root package.json names no version of ${kind} in the field packageManager`);
    const version = (await run(kind, ["--version"])).trim();
    state.manager = `${kind}@${version}`;
    if (version !== wanted[2]) throw new Stop("failed", `the repository names ${kind} ${wanted[2]}, and this computer starts ${version}`, `${kind} --version`);

    const report = reportFile(root);
    const isReport = (file: string): boolean => file === report || file.endsWith(`/${report}`);
    const reports = tracked.filter((file) => isReport(file) && existsSync(join(dir, file)));
    const old = new Map(reports.map((file) => [file, readFileSync(join(dir, file), "utf8")]));

    for (const [file, items] of moves) {
      const text = setRange(readFileSync(join(dir, file), "utf8"), items);
      if (text === null) throw new Stop("failed", `the tool cannot write the range in ${file}`);
      writeFileSync(join(dir, file), text);
      state.ranges.push(...items);
    }
    const pages = referencePages(root);
    const own = (file: string): boolean => moves.has(file) || file === lockfile || isReport(file) || pages.has(file);
    const dirty = async (): Promise<string[]> => [...linesOf(await run("git", ["diff", "--name-only"])), ...linesOf(await run("git", ["ls-files", "--others", "--exclude-standard"]))];
    const steps = reportSteps(dir, { lockKind: kind }, reports);
    const take = async ([cmd, args]: ReportStep): Promise<void> => {
      log(`${cmd} ${args.join(" ")}`);
      await run(cmd, args);
    };
    /** This function gives the bytes of a file, or null when the file is not there. */
    const bytesOf = (file: string): Buffer | null => (existsSync(join(dir, file)) ? readFileSync(join(dir, file)) : null);
    // The update script needs the install (the first two steps), and the build needs the files of the script
    for (const step of steps.slice(0, 2)) await take(step);
    if (typeof readScripts(root)?.[UPDATE_SCRIPT] === "string") {
      const known = new Set(await dirty());
      await take([kind, ["run", UPDATE_SCRIPT]]);
      state.updated = (await dirty()).filter((file) => !known.has(file) && !own(file));
    }
    const wrote = new Map(state.updated.map((file) => [file, bytesOf(file)]));
    for (const step of steps.slice(2)) await take(step);
    const after = resolvedOf(kind, readFileSync(join(dir, lockfile), "utf8"));
    state.to = lockedReports(after);
    state.otherLocks = lockChanges(before, after, new Set()).filter((change) => change.dep !== API_REPORT_PACKAGE).map(({ path, dep, from, to }) => ({ path, dep, from, to }));

    // Only the ranges, the lockfile, the reports, the pages of the reports and the files of the update script stay changed
    const changed = linesOf(await run("git", ["diff", "--name-only"]));
    const added = linesOf(await run("git", ["ls-files", "--others", "--exclude-standard"]));
    state.restored = changed.filter((file) => !own(file) && !wrote.has(file));
    if (state.restored.length > 0) await run("git", ["checkout", "--quiet", "--", ...state.restored]);
    // A file of the update script goes back to the text of the script, and not to the text of the commit
    for (const [file, bytes] of wrote) {
      const now = bytesOf(file);
      if (bytes === null ? now === null : now?.equals(bytes) === true) continue;
      if (bytes === null) rmSync(join(dir, file));
      else writeFileSync(join(dir, file), bytes);
      state.restored.push(file);
    }
    state.left = added.filter((file) => !own(file) && !wrote.has(file));

    const notes = pendingNotes(dir);
    const pending = changesetBumps(notes ?? []);
    for (const file of [...changed, ...added].filter((path) => isReport(path) && existsSync(join(dir, path)))) {
      const manifest = manifestAt(join(dir, file.slice(0, -report.length), "package.json"));
      const name = typeof manifest.name === "string" ? manifest.name : file;
      const packageVersion = typeof manifest.version === "string" ? manifest.version : null;
      const bump = pending.get(name) ?? "none";
      const text = old.get(file);
      if (text === undefined) {
        // A first report has no earlier report, so it names no change
        state.reports.push({ file, package: name, version: packageVersion, formMoved: false, formLines: [], realLines: [], changes: [], pending: bump, needed: "none" });
        continue;
      }
      const compared = compareReports(text, readFileSync(join(dir, file), "utf8"));
      // No type check runs here, so a changed export counts as a break
      const check = checkBump(apiLevel(compared.changes, []), packageVersion ?? "0.0.0", bump);
      state.reports.push({ file, package: name, version: packageVersion, formMoved: compared.formMoved, formLines: compared.formLines, realLines: compared.realLines, changes: compared.changes, pending: bump, needed: check.needed });
      if (!check.ok) state.findings.push({ package: name, version: packageVersion, file, needed: check.needed, pending: bump, changes: compared.changes });
    }

    if (notes !== null) {
      const fingerprint = createHash("sha256").update(`${range}\n${state.reports.map((item) => item.file).join("\n")}`).digest("hex");
      const file = `.changeset/${changesetName((name) => existsSync(join(dir, ".changeset", name)), fingerprint)}`;
      writeFileSync(join(dir, file), noteText(state.findings));
      state.note = { file, kind: state.findings.length === 0 ? "empty" : "named" };
    }

    // The script is what CI starts, so the move starts the script and not a command that is almost the same
    if (typeof readScripts(root)?.[API_SCRIPT] === "string") await run(kind, ["run", API_SCRIPT]);
    else {
      log(`The root package.json has no script ${API_SCRIPT}, so CI does not run the check.`);
      const [cmd, args] = steps.at(-1) as (typeof steps)[number];
      await run(cmd, args.map((arg) => (arg === "update" ? "check" : arg)));
    }
    return result("moved");
  } catch (error) {
    if (error instanceof Stop) return result(error.status, error.message, error.step);
    throw error;
  }
}

/** This function gives a name of a change for a person: the entry and the export. */
const nameOf = ({ subpath, name }: ReportChange): string => (subpath === "" ? "the text of the report" : name === "" ? `the entry \`${subpath}\`` : `\`${name}\` of \`${subpath}\``);

/** This function gives the result of a move as Markdown text. */
export function reportMoveSummary(move: ReportMove): string {
  const lines = ["## The move of api-report", ""];
  if (move.status === "unfit") lines.push(`The tool does not work for this repository: ${move.reason}.`);
  else if (move.status === "failed") lines.push(`The move stopped${move.step === null ? "" : ` at \`${move.step}\``}: ${move.reason}`);
  else if (move.status === "already") lines.push(`Each range has the version. The lockfile has api-report ${move.locked.from.join(", ")}.`);
  else {
    lines.push(`The lockfile moves from api-report ${move.locked.from.join(", ") || "no version"} to ${move.locked.to.join(", ")}, with ${move.manager}.`, "");
    lines.push("| Report | Lines of the form | Lines of a real change |", "| --- | --- | --- |");
    for (const item of move.reports) lines.push(`| \`${item.file}\` | ${item.formLines.length} | ${item.realLines.length} |`);
    lines.push("");
    if (move.findings.length === 0) lines.push("No report has a real change of the public API that no release named.");
    for (const { package: name, version, needed, changes } of move.findings) {
      lines.push(`- ${name} ${version ?? "with no version"} needs a ${needed.toUpperCase()} bump: ${changes.map((change) => `${change.change} ${nameOf(change)}`).join(", ")}.`);
    }
    lines.push("", move.note === null ? "The repository has no Changesets, so the move wrote no change note." : `The change note is \`${move.note.file}\` (${move.note.kind}).`);
  }
  if (move.otherLocks.length > 0) lines.push("", `Other locked versions changed: ${move.otherLocks.map(({ path, dep, from, to }) => `${dep} ${from ?? "none"} to ${to ?? "none"} in ${path || "."}`).join(", ")}.`);
  if (move.updated.length > 0) lines.push("", `The script ${UPDATE_SCRIPT} of the repository wrote these files: ${move.updated.map((file) => `\`${file}\``).join(", ")}. Read them before the commit.`);
  if (move.restored.length > 0) lines.push("", `The build changed these files, and the move restored them: ${move.restored.map((file) => `\`${file}\``).join(", ")}.`);
  if (move.outside.length > 0) lines.push("", `These files are of no package of the lockfile, and the move did not change them: ${move.outside.map((file) => `\`${file}\``).join(", ")}.`);
  if (move.left.length > 0) lines.push("", `The build made these files, and git does not ignore them: ${move.left.map((file) => `\`${file}\``).join(", ")}.`);
  return lines.join("\n");
}
