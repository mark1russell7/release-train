/**
 * The move of the pnpm install of a workflow to the shared action `setup-pnpm` of the template, for the sync rule
 * `setup-pnpm`. A step `pnpm/action-setup` has no second try: a stalled fetch of pnpm fails its job. The shared action
 * installs pnpm, starts it, and tries one more time. The rule `setup-pnpm` of `@mark1russell7/conventions` breaks on
 * each step of the old form, and it has no fix.
 *
 * This module finds the steps in the YAML nodes, and changes the text line by line, so each other line and each comment
 * stays. It imports nothing from `sync.ts`, so `sync.ts` can import it.
 */
import semver from "semver";
import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Pair, type YAMLMap } from "yaml";

/** The path of the shared action in the template. */
export const SETUP_PNPM_ACTION = ".github/actions/setup-pnpm";

/** The action of the old form, with the separator of its ref. */
const OLD_ACTION = "pnpm/action-setup@";

/** A `uses:` line of the old form. The groups: the text before the value, the end of the line. */
const OLD_LINE = /^(\s*(?:-\s+)?(?:uses|"uses"|'uses')\s*:\s*)["']?pnpm\/action-setup@.*?(\r?)$/;

/** The input of {@link moveSetupPnpm}. */
export interface SetupPnpmInput {
  /** The text of the workflow. */
  readonly text: string;
  /** The value after `uses:` of the new step, with its commit. */
  readonly uses: string;
  /** This function reads a file of the repository, or gives null. */
  read(path: string): Promise<string | null>;
}

/** The result of {@link moveSetupPnpm}. */
export interface SetupPnpmMove {
  readonly text: string;
  /** The count of the steps that moved. */
  readonly moved: number;
  /** One reason for each step that stays, with its line. */
  readonly stays: readonly { readonly line: number; readonly reason: string }[];
}

/** The change of the lines of one step: a new text for a line, or null to delete it. */
type LineEdits = Map<number, string | null>;

/** This function gives the pair of a map with the key `key`, or undefined. */
export function pairOf(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find((item) => isScalar(item.key) && item.key.value === key);
}

/** This function gives the source text of a scalar value of a map, or undefined. The source keeps `10.10`, which is 10.1 as a number. */
function scalarSourceOf(map: YAMLMap, key: string): string | undefined {
  const value = pairOf(map, key)?.value;
  return isScalar(value) ? (value.source ?? String(value.value)) : undefined;
}

/** This function gives the `steps` list of each job, with the maps only. */
function stepsOf(root: unknown): YAMLMap[][] {
  const jobs = isMap(root) ? pairOf(root, "jobs")?.value : undefined;
  if (!isMap(jobs)) return [];
  return jobs.items.flatMap(({ value: job }) => {
    const steps = isMap(job) ? pairOf(job, "steps")?.value : undefined;
    return isSeq(steps) ? [steps.items.filter((step): step is YAMLMap => isMap(step))] : [];
  });
}

/** This function tells if a step puts the repository itself into the workspace folder. */
function checksOut(step: YAMLMap): boolean {
  if (scalarSourceOf(step, "uses")?.startsWith("actions/checkout@") !== true) return false;
  const inputs = pairOf(step, "with")?.value;
  return !isMap(inputs) || (pairOf(inputs, "repository") === undefined && pairOf(inputs, "path") === undefined);
}

/**
 * This function gives the reason that the input `version` cannot go, or null. The shared action reads the version from
 * the field `packageManager` of a `package.json`. So the file must be in the workspace before the step, and its
 * version must be a version of the input.
 */
async function versionStays(version: string, manifest: string, before: readonly YAMLMap[], read: SetupPnpmInput["read"]): Promise<string | null> {
  if (!before.some(checksOut)) return "no step before it checks out the repository, so `package.json` is not there to give the version";
  let field: unknown;
  try {
    field = (JSON.parse((await read(manifest)) ?? "null") as { packageManager?: unknown } | null)?.packageManager;
  } catch {
    field = undefined;
  }
  const pinned = typeof field === "string" ? /^pnpm@([^+]+)/.exec(field)?.[1] : undefined;
  if (pinned === undefined) return `\`${manifest}\` has no field \`packageManager\` with a version of pnpm`;
  if (semver.validRange(version) !== null && semver.satisfies(pinned, version)) return null;
  return `its \`version\` is \`${version}\`, and \`packageManager\` of \`${manifest}\` gives \`${pinned}\``;
}

/** This function gives the changes of the input lines of a step, or the reason that the step stays. */
async function inputEdits(step: YAMLMap, before: readonly YAMLMap[], lines: readonly string[], lineOf: (offset: number) => number, read: SetupPnpmInput["read"]): Promise<LineEdits | string> {
  const edits: LineEdits = new Map();
  const pair = pairOf(step, "with");
  if (pair === undefined) return edits;
  const inputs = pair.value;
  if (isScalar(inputs) && inputs.value === null) return edits;
  if (!isMap(inputs) || inputs.flow === true) return "its `with` is not a block of one input on each line";
  const rows: { readonly key: string; readonly value: string; readonly line: number }[] = [];
  for (const { key, value } of inputs.items) {
    if (!isScalar(key) || !isScalar(value) || !key.range || !value.range) return "an input of its `with` is not one value";
    const line = lineOf(key.range[0]);
    if (lineOf(value.range[1]) !== line) return `its input \`${String(key.value)}\` has more than one line`;
    rows.push({ key: String(key.value), value: value.source ?? String(value.value), line });
  }
  const manifest = rows.find((row) => row.key === "package_json_file")?.value ?? "package.json";
  let kept = 0;
  for (const row of rows) {
    if (row.key === "package_json_file") {
      kept += 1;
      edits.set(row.line, (lines[row.line] ?? "").replace("package_json_file", "package-json-file"));
    } else if (row.key === "version") {
      const reason = await versionStays(row.value, manifest, before, read);
      if (reason !== null) return reason;
      edits.set(row.line, null);
    } else if (row.key === "run_install" && ["false", "null", "~", ""].includes(row.value)) {
      edits.set(row.line, null);
    } else return `the shared action has no input for its \`${row.key}: ${row.value}\``;
  }
  // With no input left, the key `with` and the comments between the inputs go too.
  if (kept === 0 && isScalar(pair.key) && pair.key.range) {
    const first = lineOf(pair.key.range[0]);
    if (/^\s*-\s/.test(lines[first] ?? "")) return "its first key is `with`";
    const last = Math.max(first, ...rows.map((row) => row.line));
    for (let line = first; line <= last; line += 1) edits.set(line, null);
  }
  return edits;
}

/**
 * This function moves each step `pnpm/action-setup` of a workflow to the shared action. It drops `run_install: false`,
 * and a `version` that agrees with the field `packageManager`. It renames `package_json_file`. A step with another
 * input stays with a reason, and so does a step whose outputs the workflow reads.
 */
export async function moveSetupPnpm({ text, uses, read }: SetupPnpmInput): Promise<SetupPnpmMove> {
  if (!text.includes(OLD_ACTION)) return { text, moved: 0, stays: [] };
  const counter = new LineCounter();
  const doc = parseDocument(text, { lineCounter: counter });
  if (doc.errors.length > 0) return { text, moved: 0, stays: [{ line: 1, reason: "the file does not parse as YAML" }] };
  const lines = text.split("\n");
  const lineOf = (offset: number): number => counter.linePos(offset).line - 1;
  const all: LineEdits = new Map();
  const stays: { line: number; reason: string }[] = [];
  let moved = 0;
  for (const steps of stepsOf(doc.contents)) {
    for (const [index, step] of steps.entries()) {
      const value = pairOf(step, "uses")?.value;
      if (!isScalar(value) || !value.range || typeof value.value !== "string" || !value.value.startsWith(OLD_ACTION)) continue;
      const line = lineOf(value.range[0]);
      const match = OLD_LINE.exec(lines[line] ?? "");
      const id = scalarSourceOf(step, "id");
      if (match === null || step.flow === true) stays.push({ line: line + 1, reason: "the step is not a block of one key on each line" });
      else if (id !== undefined && text.includes(`steps.${id}.outputs.`)) stays.push({ line: line + 1, reason: `the workflow reads the outputs of the step \`${id}\`` });
      else {
        const edits = await inputEdits(step, steps.slice(0, index), lines, lineOf, read);
        if (typeof edits === "string") {
          stays.push({ line: line + 1, reason: edits });
          continue;
        }
        moved += 1;
        for (const [at, next] of edits) all.set(at, next);
        all.set(line, `${match[1] ?? ""}${uses} # main${match[2] ?? ""}`);
      }
    }
  }
  if (moved === 0) return { text, moved, stays };
  const out = lines.flatMap((line, index) => {
    const next = all.get(index);
    return next === undefined ? [line] : next === null ? [] : [next];
  });
  return { text: out.join("\n"), moved, stays };
}
