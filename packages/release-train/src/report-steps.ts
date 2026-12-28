// The steps that write the API reports of a checkout: the install, the build as CI does it, and `api-report update`. The
// train uses them for an update of api-report, and the command `report-move` uses them for one checkout.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LockKind } from "./types.ts";

/** One command of a step: the program and its arguments. */
export type ReportStep = readonly [string, readonly string[]];

/** The root script that checks the API reports. */
export const API_SCRIPT = "check:api";

/**
 * This function gives the arguments of `pnpm` that build the packages of the API reports and the packages that they depend
 * on. A package with no report does not build. An example is a site: its build can read the history of git, and the clone of
 * the train has one commit. With no report file, or with a report of the root package, each package builds.
 * @param files - The files of the reports on the default branch, relative to the root of the clone, with `/`.
 * @param report - The path of the report in a package folder, for example `test/api/public-api.txt`.
 */
export function reportBuildArgs(files: readonly string[], report: string): string[] {
  const each = ["-r", "--if-present", "run", "build"];
  const folders = new Set<string>();
  for (const file of files) {
    if (!file.endsWith(`/${report}`)) return each;
    folders.add(file.slice(0, -report.length - 1));
  }
  if (folders.size === 0) return each;
  return ["-r", "--if-present", ...[...folders].sort().flatMap((folder) => ["--filter", `{${folder}}...`]), "run", "build"];
}

/**
 * This function gives the arguments of `api-report` that write the reports that the script `check:api` compares.
 * A script `api-report check <folders and options>` gives `update` with the same folders and options. With no
 * folder, `api-report` reads the globs of the workspace, and these can leave out the root package. Logger names only
 * `site` in its workspace, and its script is `api-report check .`. For any other form, the function gives `update`.
 */
export function apiReportUpdateArgs(script: string | undefined): string[] {
  const match = /^\s*api-report\s+check((?:\s+[\w./@:=*!-]+)*)\s*$/.exec(script ?? "");
  if (match === null) return ["update"];
  return ["update", ...(match[1] ?? "").trim().split(/\s+/).filter((part) => part !== "")];
}

/** The report of a package, when the repository names no other file. */
export const API_REPORT = "test/api/public-api.txt";
/** The package of the reports. A new version can change the form of each report. */
export const API_REPORT_PACKAGE = "@mark1russell7/api-report";

/** This function gives the last characters of an output. */
export function tail(s: string, n = 800): string {
  const t = s.trim();
  return t.length > n ? `...${t.slice(-n)}` : t;
}

/**
 * This function gives the lines of a tool output that tell a failure. A line that names an error stays. When that
 * line ends with a colon, the indented lines below it stay too, because they hold the reason (`api-report` prints so).
 */
export function errorLines(text: string): string[] {
  const kept: string[] = [];
  let heading = false;
  for (const line of text.split("\n")) {
    const named = /error/i.test(line);
    heading = (heading && /^\s+\S/.test(line)) || (named && line.trimEnd().endsWith(":"));
    if (named || heading) kept.push(line);
  }
  return kept;
}

/** This function reads the scripts of a package.json. It gives undefined when the file has none or does not parse. */
export function readScripts(file: string): Record<string, unknown> | undefined {
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as { scripts?: Record<string, unknown> }).scripts;
  } catch {
    return undefined;
  }
}

/** The options of an install of npm that starts no install script and prints no advice. */
const QUIET_INSTALL: readonly string[] = ["--ignore-scripts", "--no-audit", "--no-fund"];

/**
 * This function gives the steps that write the API reports: the lockfile, the install, the build as CI does it, and `api-report update`.
 * With the files of the reports on the default branch, a pnpm build with no root script builds only their packages.
 */
export function reportSteps(dir: string, u: { readonly lockKind: LockKind }, reports: readonly string[] = []): readonly ReportStep[] {
  return [
    u.lockKind === "npm" ? ["npm", ["install", "--package-lock-only", ...QUIET_INSTALL]] : ["pnpm", ["install", "--lockfile-only"]],
    ...reportBuildSteps(dir, u, reports),
  ];
}

/** This function gives the steps of `reportSteps` that do not change the lockfile: the install, the build and `api-report update`. */
export function reportBuildSteps(dir: string, u: { readonly lockKind: LockKind }, reports: readonly string[] = []): readonly ReportStep[] {
  const manifest = join(dir, "package.json");
  const npm = u.lockKind === "npm";
  const workspaces = (JSON.parse(readFileSync(manifest, "utf8")) as { workspaces?: unknown }).workspaces !== undefined;
  const eachBuild: readonly ReportStep[] = npm ? (workspaces ? [["npm", ["run", "build", "--workspaces", "--if-present"]]] : []) : [["pnpm", reportBuildArgs(reports, reportFile(manifest))]];
  const scripts = readScripts(manifest);
  const check = scripts?.[API_SCRIPT];
  const update = apiReportUpdateArgs(typeof check === "string" ? check : undefined);
  return [
    npm ? ["npm", ["ci", ...QUIET_INSTALL]] : ["pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"]],
    ...(typeof scripts?.["build"] === "string" ? [[npm ? "npm" : "pnpm", ["run", "build"]] as const] : eachBuild),
    npm ? ["npm", ["exec", "--", "api-report", ...update]] : ["pnpm", ["exec", "api-report", ...update]],
  ];
}

/** This function gives the path of a report inside a package: the file that the repository names, or the default. */
export function reportFile(manifest: string): string {
  const config = (JSON.parse(readFileSync(manifest, "utf8")) as { apiReport?: { report?: unknown } }).apiReport?.report;
  return typeof config === "string" ? config.replace(/^\.\//, "") : API_REPORT;
}

/** This function gives the reference pages that `api-report update` writes from the reports, from the root `package.json`. */
export function referencePages(manifest: string): Set<string> {
  const pages = (JSON.parse(readFileSync(manifest, "utf8")) as { apiReport?: { pages?: unknown } }).apiReport?.pages;
  const files = (Array.isArray(pages) ? pages : []).map((page) => (page as { reference?: unknown } | null)?.reference);
  return new Set(files.filter((file): file is string => typeof file === "string").map((file) => file.replace(/^\.\//, "")));
}
