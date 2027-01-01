import { apiModel, byCode, classifyReports, diffLines, parseDeclarations, statementsOf } from "@mark1russell7/api-report";
import type { ApiChangeKind, DiffLine } from "@mark1russell7/api-report";

/*
 * The two forms of an API report. Before 0.6.0, api-report named a declaration by its file: `dist/index.d.ts#grid`.
 * Since 0.6.0, it names a declaration by its first export path: `.#grid`. Three more details changed with it:
 *
 * - A chunk of a bundler was `html.chunk` in the text of a declaration, and it is `chunk`.
 * - Each file had its own ambient declarations, and now each entry has one group for each label.
 * - Since 0.7.0, an integer literal is in decimal digits: `0x10` is `16`.
 *
 * A comparison of two raw reports thus shows a change of each export. This module writes an old report in the new
 * form first. Then each line that still differs is a change of the public API.
 */

/** The line that starts the declarations of a report. */
const DECLARATIONS = "## Declarations";

/** The heading of an entry with names. The first group is the subpath of the entry. */
const ENTRY_HEADING = /^## (\.\S*?)(?: \(.*\))?: names$/;

/** The line of an exported name: a type mark, the name, the key and the kind. */
const NAME_LINE = /^(type )?(.+?): (\S+)(?: \((namespace|external)\))?$/;

/** The line of a group of ambient declarations. The groups are the place and the label. A label can have spaces. */
const AMBIENT_LINE = /^ambient: ([^#]+)#(declare global|declare module .+|export as namespace .+)$/;

/** The key of the old form: a declaration file, `#` and a name. A key of the new form starts with a subpath. */
const OLD_KEY = /^(?!\.[/:#~])[^#]*\.d\.[cm]?ts#/;

/** The relative path of a chunk in a module specifier: the old form has the label of the chunk. */
const CHUNK_PATH = /(\bimport\(\s*|\bfrom\s+|\bmodule\s+)(["'])(\.{1,2}\/(?:[^"']*\/)?)[^"'/]*\.chunk\d*(?=(?:\.[cm]?js)?\2)/g;

/** A name that the bundler changed: the name, `$` and a number. */
const NUMBERED_NAME = /\$\d+$/;

/** This function replaces the label of each chunk with the word of the new form. */
const chunkWord = (text: string): string => text.replace(CHUNK_PATH, "$1$2$3chunk");

/** One name of an entry in a report. */
interface NameLine {
  readonly kind: "name";
  readonly entry: number;
  readonly name: string;
  readonly key: string;
  readonly isType: boolean;
  readonly of: "declaration" | "namespace" | "external";
}

/** One ambient group of an entry in a report. */
interface AmbientLine {
  readonly kind: "ambient";
  readonly entry: number;
  readonly label: string;
  readonly key: string;
}

/** Any other line. It has the same text in the two forms. */
interface PlainLine {
  readonly kind: "plain";
  readonly text: string;
}

/** The lines of a report before its declarations, and the declarations by key. */
interface ReportParts {
  readonly head: readonly (NameLine | AmbientLine | PlainLine)[];
  /** The label of each entry with names: its subpath, and a number for a subpath that occurs again. */
  readonly entries: readonly string[];
  readonly declarations: ReadonlyMap<string, string>;
  /** False when the report has no part with declarations. */
  readonly hasDeclarations: boolean;
}

function partsOf(report: string): ReportParts {
  const lines = report.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n");
  const at = lines.indexOf(DECLARATIONS);
  const head: (NameLine | AmbientLine | PlainLine)[] = [];
  const entries: string[] = [];
  const counts = new Map<string, number>();
  let inNames = false;
  for (const line of at === -1 ? lines : lines.slice(0, at)) {
    if (line.startsWith("## ")) {
      const subpath = ENTRY_HEADING.exec(line)?.[1];
      inNames = subpath !== undefined;
      if (subpath !== undefined) {
        const count = (counts.get(subpath) ?? 0) + 1;
        counts.set(subpath, count);
        entries.push(count === 1 ? subpath : `${subpath}~${count}`);
      }
    }
    const entry = entries.length - 1;
    const ambient = inNames ? AMBIENT_LINE.exec(line) : null;
    const name = inNames && ambient === null && !line.startsWith("#") ? NAME_LINE.exec(line) : null;
    if (ambient !== null) head.push({ kind: "ambient", entry, label: ambient[2] ?? "", key: `${ambient[1] ?? ""}#${ambient[2] ?? ""}` });
    else if (name !== null) head.push({ kind: "name", entry, name: name[2] ?? "", key: name[3] ?? "", isType: name[1] !== undefined, of: (name[4] as "namespace" | "external" | undefined) ?? "declaration" });
    else head.push({ kind: "plain", text: line });
  }
  const declarations = new Map(Object.entries(apiModel(report, "").declarations).map(([key, { text }]) => [key, text]));
  return { head, entries, declarations, hasDeclarations: at !== -1 };
}

/** This function writes the statements of one declaration as the new version writes them: with integers in decimal digits. */
function declarationText(key: string, text: string): string {
  const chunked = chunkWord(text);
  try {
    const { locals, ambient } = parseDeclarations(chunked, key);
    const own = locals.get(key.slice(key.indexOf("#") + 1)) ?? [...ambient.values()].flat();
    return own.length === 0 ? chunked : own.join("\n");
  } catch {
    // The parser throws for a statement that it does not know. The text then stays, and a difference shows.
    return chunked;
  }
}

/**
 * This function gives the key of each declaration and namespace of an old report in the new form, by its old key. The
 * rules are the rules of api-report 0.6.0. The first entry gives the key. In that entry, a name outside a namespace wins,
 * then the name of the declaration, then the sort order.
 */
function newKeys({ head, entries }: ReportParts): ReadonlyMap<string, string> {
  const keys = new Map<string, string>();
  for (const [entry, label] of entries.entries()) {
    const own = head.filter((line): line is NameLine => line.kind === "name" && line.entry === entry);
    const spaces = own.filter((line) => line.of === "namespace").map((line) => `${line.name}.`);
    const best = new Map<string, { readonly name: string; readonly local: string; readonly depth: number; readonly renamed: number }>();
    for (const { name, key, of } of own) {
      if (of === "external" || keys.has(key)) continue;
      const local = key.slice(key.indexOf("#") + 1);
      const next = { name, local, depth: spaces.filter((space) => name.startsWith(space)).length, renamed: local.replace(NUMBERED_NAME, "") === name ? 0 : 1 };
      const known = best.get(key);
      if (known === undefined || (next.depth - known.depth || next.renamed - known.renamed || byCode(next.name, known.name)) < 0) best.set(key, next);
    }
    for (const [key, { name, local }] of best) keys.set(key, local === name ? `${label}#${local}` : `${label}:${name}#${local}`);
  }
  return keys;
}

/** This function is true when a report names its declarations by their files, as api-report did before 0.6.0. */
export function isOldForm(report: string): boolean {
  const { head } = partsOf(report);
  return head.some((line) => line.kind !== "plain" && !(line.kind === "name" && line.of === "external") && OLD_KEY.test(line.key));
}

/**
 * This function writes a report in the form of api-report 0.7. A report in that form stays as it is. The result for an old
 * report is the text that the new version gives for the same API.
 */
export function canonicalReport(report: string): string {
  const parts = partsOf(report);
  const old = isOldForm(report);
  const keys = old ? newKeys(parts) : new Map<string, string>();
  const declarations = new Map<string, string>();
  const lines: string[] = [];
  /** The key of each ambient group, by its label and its text: a later entry with the same group names the first one. */
  const groups = new Map<string, string>();
  const done = new Set<number>();
  for (const line of parts.head) {
    if (line.kind === "plain") lines.push(line.text);
    else if (line.kind === "name") {
      const key = line.of === "external" ? line.key : (keys.get(line.key) ?? line.key);
      lines.push(`${line.isType ? "type " : ""}${line.name}: ${key}${line.of === "declaration" ? "" : ` (${line.of})`}`);
      const text = line.of === "declaration" ? parts.declarations.get(line.key) : undefined;
      if (text !== undefined && !declarations.has(key)) declarations.set(key, declarationText(line.key, text));
    } else if (!old) {
      lines.push(`ambient: ${line.key}`);
      declarations.set(line.key, declarationText(line.key, parts.declarations.get(line.key) ?? ""));
    } else if (!done.has(line.entry)) {
      done.add(line.entry);
      const labels = new Map<string, Set<string>>();
      for (const own of parts.head) {
        if (own.kind !== "ambient" || own.entry !== line.entry) continue;
        const label = chunkWord(own.label);
        const texts = labels.get(label) ?? new Set();
        for (const statement of statementsOf(parts.declarations.get(own.key) ?? "")) texts.add(declarationText(own.key, statement));
        labels.set(label, texts);
      }
      for (const [label, texts] of [...labels].sort(([a], [b]) => byCode(a, b))) {
        const text = [...texts].sort(byCode).join("\n");
        const key = groups.get(`${label}\n${text}`) ?? `${parts.entries[line.entry] ?? ""}#${label}`;
        groups.set(`${label}\n${text}`, key);
        declarations.set(key, text);
        lines.push(`ambient: ${key}`);
      }
    }
  }
  if (parts.hasDeclarations) {
    // The blank line before the heading is a plain line of the head
    lines.push(DECLARATIONS);
    for (const key of [...declarations.keys()].sort(byCode)) lines.push("", `### ${key}`, declarations.get(key) ?? "");
  }
  return `${lines.join("\n")}\n`;
}

/** One line of a report that names a real change of the public API. */
export interface RealLine {
  /** `-` is a line of the old report in the new form, and `+` is a line of the new report. */
  readonly sign: "-" | "+";
  /** The number of the line in its text. The first line is 1. */
  readonly line: number;
  readonly text: string;
}

/** One real change of the public API between two reports. */
export interface ReportChange {
  readonly change: ApiChangeKind;
  /** The subpath of the entry, or `bin` for a command. It is empty when no entry has the change. */
  readonly subpath: string;
  /** The exported name, or the label of an ambient declaration. It is empty for a whole entry. */
  readonly name: string;
}

/** The comparison of two reports of one package. */
export interface ReportComparison {
  /** True when the old report and the new report have different forms. */
  readonly formMoved: boolean;
  /** The numbers of the lines of the new report that only the form or the white space changed. */
  readonly formLines: readonly number[];
  /** The lines that name a real change. */
  readonly realLines: readonly RealLine[];
  /** The real changes, by entry and name. It is empty exactly when `realLines` is empty. */
  readonly changes: readonly ReportChange[];
}

/** This function gives the changed lines of a diff, each with its number in the text of its side. */
function changedLines(diff: readonly DiffLine[]): RealLine[] {
  let before = 0;
  let after = 0;
  const lines: RealLine[] = [];
  for (const { kind, text } of diff) {
    if (kind !== "+") before += 1;
    if (kind !== "-") after += 1;
    if (kind !== " ") lines.push({ sign: kind, line: kind === "-" ? before : after, text });
  }
  return lines;
}

/**
 * This function gives the number of each line of `after` that `before` does not have. Each line of `before` counts for one
 * equal line. The place of a line has no effect. A line diff is wrong here, because the form changes many lines of a large
 * report. Above its limit of changes, `diffLines` replaces the whole text.
 */
function newLines(before: readonly string[], after: readonly string[]): number[] {
  const left = new Map<string, number>();
  for (const line of before) left.set(line, (left.get(line) ?? 0) + 1);
  return after.flatMap((line, at) => {
    const count = left.get(line) ?? 0;
    if (count === 0) return [at + 1];
    left.set(line, count - 1);
    return [];
  });
}

/** This function gives the changes of the ambient declarations. `classifyReports` does not read them, because a label can have spaces. */
function ambientChanges(base: ReportParts, head: ReportParts): ReportChange[] {
  const groupsOf = (parts: ReportParts): Map<string, { subpath: string; name: string; text: string }> =>
    new Map(
      parts.head
        .filter((line): line is AmbientLine => line.kind === "ambient")
        .map((line) => {
          const subpath = parts.entries[line.entry] ?? "";
          return [`${subpath}\n${line.label}`, { subpath, name: line.label, text: parts.declarations.get(line.key) ?? "" }] as const;
        }),
    );
  const [before, after] = [groupsOf(base), groupsOf(head)];
  const changes: ReportChange[] = [];
  for (const [id, { subpath, name, text }] of before) {
    const next = after.get(id);
    if (next === undefined) changes.push({ change: "removed", subpath, name });
    else if (next.text !== text) changes.push({ change: "changed", subpath, name });
  }
  for (const [id, { subpath, name }] of after) if (!before.has(id)) changes.push({ change: "added", subpath, name });
  return changes;
}

/** A string, or white space outside a string. The first group is the string. */
const SPACE = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\s+/g;

/** A character of a word. White space between two words has a meaning, and white space next to a mark has none. */
const WORD = /[\w$\u0080-\uffff]/;

/** This function gives the text of a declaration with no white space that has no meaning. A text with a template stays as it is. */
function tight(text: string): string {
  if (text.includes("`")) return text;
  return text.replace(SPACE, (found, string: string | undefined, at: number) => string ?? (WORD.test(text.charAt(at - 1)) && WORD.test(text.charAt(at + found.length)) ? " " : ""));
}

/**
 * This function gives the report `base` with the white space of the report `head`, in each declaration that has no other
 * difference. A comment in a source file leaves a space in a report, so a new comment changes a line and no API.
 */
function withSpaces(base: string, head: string): string {
  const next = partsOf(head).declarations;
  let result = base;
  for (const [key, text] of partsOf(base).declarations) {
    const other = next.get(key);
    if (other !== undefined && other !== text && tight(other) === tight(text)) result = result.replace(`\n### ${key}\n${text}`, () => `\n### ${key}\n${other}`);
  }
  return result;
}

/**
 * This function compares the committed report of a package with its new report. It writes the two reports in one form, so
 * a line that only the form or the white space changed is not a real change. A caller that finds a real change has a change of the public API.
 */
export function compareReports(before: string, after: string): ReportComparison {
  const head = canonicalReport(after);
  const base = withSpaces(canonicalReport(before), head);
  const linesOf = (text: string): string[] => text.replace(/\r\n/g, "\n").split("\n");
  const realLines = changedLines(diffLines(linesOf(base), linesOf(head)));
  const realAdded = new Set(realLines.filter((line) => line.sign === "+").map((line) => line.line));
  const formLines = newLines(linesOf(before), linesOf(after)).filter((line) => !realAdded.has(line));
  const changes: ReportChange[] = [...classifyReports(base, head).map(({ change, subpath, name }) => ({ change, subpath, name })), ...ambientChanges(partsOf(base), partsOf(head))];
  // A line outside the names is a change too, for example a file of an entry with no declarations
  if (changes.length === 0 && realLines.length > 0) changes.push({ change: "changed", subpath: "", name: "" });
  return { formMoved: isOldForm(before) !== isOldForm(after), formLines, realLines, changes: realLines.length === 0 ? [] : changes };
}
