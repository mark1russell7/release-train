import { ACTIONS_COMMIT, parseWorkflow, summaryJob } from "@mark1russell7/conventions";
import { escapeRegExp } from "@mark1russell7/text";
import { parse as parseYaml } from "yaml";
import { TREE_QUERY } from "./github.ts";
import type { GitHub, TreeAnswer } from "./github.ts";
import { TEMPLATE_REPO } from "./sync.ts";

/**
 * The error lines of the summary jobs of the template. A summary job `<Name> OK` needs each job of its workflow, and it
 * fails when a job fails. The version fix reads each error line of a failed check. A line with the result of another
 * job is an aggregate, because the version fix reads that job on its own. Each other line stops the fix.
 *
 * The template is the one source of these lines. The table `SUMMARY_FORMS` gives the decision for each form, and
 * `readTemplateForms` reads the forms of the template from GitHub. A form with no row fails the gate of `summary-forms`.
 */

/** The results of a job of GitHub Actions. */
export const RESULT = "(?:success|failure|cancelled|skipped|timed_out|action_required|startup_failure)";

/** The kind of a form: the result of another job, or a fault of the summary job itself. */
export type FormKind = "result" | "fault";

/** One error form of a summary job of the template. */
export interface SummaryForm {
  /**
   * The text of the form. A part in braces is a value: `{job}` is a variable of a shell script, `{$id}` is an
   * interpolation of jq.
   */
  form: string;
  kind: FormKind;
  /** The file of the template that writes the form. */
  source: string;
}

const CI_YML = ".github/workflows/ci.yml";
const GATE_SUMMARY = ".github/actions/gate-summary";

/**
 * The decision for each error form of the summary jobs of the template. Before this table, the version fix read the
 * line "site was skipped, and ALLOW_SKIP does not name it" as another error (metrograph-labs/capacity#68). The form
 * of gate-summary with "the last result of" had the same fault.
 */
export const SUMMARY_FORMS: readonly SummaryForm[] = [
  { form: "{job}: {result}", kind: "result", source: CI_YML },
  { form: "{job} was skipped, and ALLOW_SKIP does not name it", kind: "result", source: CI_YML },
  { form: "no job in needs", kind: "fault", source: CI_YML },
  { form: "{$id}: {$r}", kind: "result", source: `${GATE_SUMMARY}/summary.jq` },
  { form: '{$id}: skipped, and the last result of "{$l.check}" on {$sha} is {$l.result} (run {$l.run})', kind: "result", source: `${GATE_SUMMARY}/summary.jq` },
  { form: '{$id}: no output match ({.value.outputs.match // "none"})', kind: "fault", source: `${GATE_SUMMARY}/summary.jq` },
  { form: '{$id}: skipped, and the check runs of {$sha} cannot be read: {$l.why // "no reason"}', kind: "fault", source: `${GATE_SUMMARY}/summary.jq` },
  { form: "needs: the summary job has no job in needs", kind: "fault", source: `${GATE_SUMMARY}/summary.jq` },
  { form: "The input gate is {GATE}. Give mutation, property, speed or rigs.", kind: "fault", source: `${GATE_SUMMARY}/action.yml` },
];

/** A job id or a job name. */
const JOB = "[\\w./() -]{1,100}";

/** The pattern of each value of a result form. A result form with a value that has no pattern gets no matcher. */
const VALUES: Readonly<Record<string, string>> = {
  job: JOB,
  $id: JOB,
  result: RESULT,
  $r: RESULT,
  "$l.result": RESULT,
  $sha: "[0-9a-f]{0,40}",
  "$l.check": '[^"]{1,200}',
  "$l.run": "\\w{1,40}",
};

/** A value of a form: a part in braces. */
const VALUE = /\{([^{}]+)\}/g;

/** The longest line that a matcher reads. */
const LINE_MAX = 2000;

/** This function gives the names of the values of a form, in order. */
export function formValues(form: string): string[] {
  return [...form.matchAll(VALUE)].map((m) => m[1] ?? "");
}

/** This function gives the matcher of a form, or null when a value of the form has no pattern. */
export function formMatcher(form: string): RegExp | null {
  let source = "";
  let at = 0;
  for (const m of form.matchAll(VALUE)) {
    const pattern = VALUES[m[1] ?? ""];
    if (pattern === undefined) return null;
    source += escapeRegExp(form.slice(at, m.index)) + `(?:${pattern})`;
    at = m.index + m[0].length;
  }
  return new RegExp(`^${source}${escapeRegExp(form.slice(at))}$`);
}

const RESULT_MATCHERS: readonly RegExp[] = SUMMARY_FORMS.filter((f) => f.kind === "result").flatMap((f) => {
  const m = formMatcher(f.form);
  return m === null ? [] : [m];
});

/** This function tells if a line is a result form of a summary job of the template. */
export function summaryResult(line: string): boolean {
  return line.length <= LINE_MAX && RESULT_MATCHERS.some((m) => m.test(line));
}

/** An error form that the template gives, and the file that gives it. */
export interface FoundForm {
  form: string;
  file: string;
}

/** The error forms of a script, and the parts of the script that the reader cannot read. */
export interface ScriptForms {
  forms: string[];
  /** The prefixes of the lines that the script changes into errors, for example `FAIL ` in `sed 's/^FAIL /::error::/'`. */
  prefixes: string[];
  /** The files of jq that the script reads from the folder of its action. */
  jqFiles: string[];
  /** The lines of the script that write an error in a form that the reader cannot read. */
  unread: string[];
}

const ECHO_DOUBLE = /\becho\s+"::error(?: [^:"\n]*)?::((?:[^"\\\n]|\\.)*)"/g;
const ECHO_SINGLE = /\becho\s+'::error(?: [^:'\n]*)?::([^'\n]*)'/g;
const SED_PREFIX = /\bsed\s+(["'])s\/\^([^/]+)\/::error::\/\1/g;
const JQ_FILE = /-f\s+"?(?:\$GITHUB_ACTION_PATH|\$\{GITHUB_ACTION_PATH\}|\$\{\{\s*github\.action_path\s*\}\})\/([\w.-]+)"?/g;

/** This function gives the text of a double-quoted shell word. A variable gives its name in braces. */
function shellText(raw: string): string {
  return raw.replace(/\\(.)|\$\{(\w+)\}|\$(\w+)/g, (_m, escaped: string | undefined, braced: string | undefined, bare: string | undefined) =>
    escaped !== undefined ? escaped : `{${braced ?? bare ?? ""}}`,
  );
}

/**
 * This function reads the error forms of a shell script: each `echo "::error::<text>"`, and each `sed` that changes a
 * prefix into an error. Each other part of the script that writes `::error` is unread, so a new mechanism fails the gate.
 */
export function shellForms(run: string): ScriptForms {
  const out: ScriptForms = { forms: [], prefixes: [], jqFiles: [], unread: [] };
  const read: [number, number][] = [];
  for (const m of run.matchAll(ECHO_DOUBLE)) {
    out.forms.push(shellText(m[1] ?? ""));
    read.push([m.index, m.index + m[0].length]);
  }
  for (const m of run.matchAll(ECHO_SINGLE)) {
    out.forms.push(m[1] ?? "");
    read.push([m.index, m.index + m[0].length]);
  }
  for (const m of run.matchAll(SED_PREFIX)) {
    out.prefixes.push(m[2] ?? "");
    read.push([m.index, m.index + m[0].length]);
  }
  for (const m of run.matchAll(JQ_FILE)) out.jqFiles.push(m[1] ?? "");
  for (const m of run.matchAll(/::error/g)) {
    if (read.some(([from, to]) => m.index >= from && m.index < to)) continue;
    const start = run.lastIndexOf("\n", m.index) + 1;
    const end = run.indexOf("\n", m.index);
    out.unread.push(run.slice(start, end < 0 ? run.length : end).trim());
  }
  return out;
}

/**
 * This function gives each string of a jq file, with each interpolation `\(expr)` as `{expr}`. It skips the comments.
 * A string with no end throws.
 */
export function jqStrings(text: string): string[] {
  const out: string[] = [];
  const n = text.length;
  const interpolation = (start: number): [string, number] => {
    let depth = 0;
    for (let j = start; j < n; ) {
      const c = text[j];
      if (c === '"') {
        j = str(j)[1];
        continue;
      }
      if (c === "(") depth++;
      else if (c === ")") {
        if (depth === 0) return [text.slice(start, j).trim(), j + 1];
        depth--;
      }
      j++;
    }
    throw new Error("An interpolation of the jq file has no end.");
  };
  const str = (start: number): [string, number] => {
    let s = "";
    for (let j = start + 1; j < n; ) {
      const c = text[j];
      if (c === '"') return [s, j + 1];
      if (c === "\\") {
        const d = text[j + 1] ?? "";
        if (d === "(") {
          const [expr, end] = interpolation(j + 2);
          s += `{${expr}}`;
          j = end;
          continue;
        }
        s += d === "n" ? "\n" : d === "t" ? "\t" : d;
        j += 2;
        continue;
      }
      s += c ?? "";
      j++;
    }
    throw new Error("A string of the jq file has no end.");
  };
  for (let i = 0; i < n; ) {
    const c = text[i];
    if (c === "#") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? n : nl + 1;
    } else if (c === '"') {
      const [s, end] = str(i);
      out.push(s);
      i = end;
    } else i++;
  }
  return out;
}

/** The result of `readTemplateForms`. */
export interface TemplateForms {
  owner: string;
  /** The commit of the template that the run read, or null when the run cannot read it. */
  sha: string | null;
  forms: FoundForm[];
  /** The parts of the template that the run cannot read. Each one fails the gate. */
  unread: string[];
}

/** This function gives the name of an action of the template from a `uses` value, or null for another action. */
export function templateAction(uses: string, owner: string): string | null {
  const path = uses.split("@")[0] ?? "";
  const m = /^(?:\.\/|([^/]+)\/([^/]+)\/)\.github\/actions\/([\w.-]+)$/.exec(path);
  if (m === null) return null;
  if (m[1] !== undefined && (m[1].toLowerCase() !== owner.toLowerCase() || m[2] !== TEMPLATE_REPO)) return null;
  return m[3] ?? null;
}

/** The text of the summary job that the conventions check writes. The run reads it with the reader of the workflows. */
function writtenSummaryJob(): string {
  const job = summaryJob({ jobIndent: "  ", unit: "  ", id: "gate-ok", name: "Gate OK", needs: ["gate"], allow: [], grouped: true, commit: ACTIONS_COMMIT });
  return ["name: Gate", "on: pull_request", "jobs:", "  gate:", "    runs-on: ubuntu-latest", "    steps:", "      - run: echo gate", ...job, ""].join("\n");
}

/**
 * This function reads the error forms of the summary jobs of the template, at one commit of its default branch. It reads
 * the workflows of the template and the summary job that the conventions check writes, each with the reader of the
 * workflows. Then it reads each action of the template that a summary job uses, with its jq files.
 */
export async function readTemplateForms(gh: GitHub, owner: string): Promise<TemplateForms> {
  const out: TemplateForms = { owner, sha: null, forms: [], unread: [] };
  const head = await gh.request<{ sha?: string }>("GET", `/repos/${owner}/${TEMPLATE_REPO}/commits/main`);
  const sha = head.data?.sha;
  if (typeof sha !== "string") {
    out.unread.push(`GitHub gave no commit of main of ${owner}/${TEMPLATE_REPO} (HTTP ${head.status}).`);
    return out;
  }
  out.sha = sha;
  const folder = async (path: string): Promise<Map<string, string> | null> => {
    const answer = await gh.graphql<TreeAnswer>(TREE_QUERY, { owner, name: TEMPLATE_REPO, expr: `${sha}:${path}` }, owner);
    const entries = answer.data?.repository?.object?.entries;
    if (entries === undefined) {
      out.unread.push(`GitHub gave no files of ${path}: ${answer.errors.join("; ") || "no data"}.`);
      return null;
    }
    const texts = new Map<string, string>();
    for (const e of entries) if (e.type === "blob" && typeof e.object?.text === "string") texts.set(e.name, e.object.text);
    return texts;
  };

  const actions = new Set<string>();
  const readScript = (run: string, file: string): ScriptForms => {
    const s = shellForms(run);
    for (const form of s.forms) out.forms.push({ form, file });
    for (const line of s.unread) out.unread.push(`${file} writes an error that the reader cannot read: ${line}`);
    return s;
  };
  const readWorkflow = (file: string, text: string): void => {
    const parsed = parseWorkflow(file, text);
    for (const fault of parsed.faults) out.unread.push(`${file} has a fault: ${JSON.stringify(fault)}`);
    // A summary job has the name "<Name> OK" and needs other jobs. A test of the action gate-summary is not a summary job.
    for (const job of parsed.jobs) {
      if (job.needs.length === 0 || !job.name.endsWith(" OK")) continue;
      for (const step of job.steps) {
        const s = readScript(step.run, `${file} (${job.name})`);
        for (const prefix of s.prefixes) out.unread.push(`${file} (${job.name}) changes "${prefix}" into an error, and the reader reads that only in an action.`);
        const action = templateAction(step.uses, owner);
        if (action !== null) actions.add(action);
      }
    }
  };

  const workflows = await folder(".github/workflows");
  for (const [name, text] of workflows ?? []) if (/\.ya?ml$/.test(name)) readWorkflow(`.github/workflows/${name}`, text);
  readWorkflow("the summary job of the conventions check", writtenSummaryJob());

  const done = new Set<string>();
  for (let next = [...actions]; next.length > 0; next = [...actions].filter((a) => !done.has(a))) {
    for (const action of next) {
      done.add(action);
      const path = `.github/actions/${action}`;
      const files = await folder(path);
      if (files === null) continue;
      const yml = files.get("action.yml") ?? files.get("action.yaml");
      if (yml === undefined) {
        out.unread.push(`${path} has no action.yml.`);
        continue;
      }
      let steps: unknown[] = [];
      try {
        const doc = parseYaml(yml) as { runs?: { steps?: unknown } } | null;
        const raw = doc?.runs?.steps;
        steps = Array.isArray(raw) ? (raw as unknown[]) : [];
      } catch (e) {
        out.unread.push(`${path}/action.yml does not parse: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      for (const step of steps) {
        const run = typeof (step as { run?: unknown }).run === "string" ? (step as { run: string }).run : "";
        const uses = typeof (step as { uses?: unknown }).uses === "string" ? (step as { uses: string }).uses : "";
        const inner = templateAction(uses, owner);
        if (inner !== null) actions.add(inner);
        const s = readScript(run, `${path}/action.yml`);
        for (const prefix of s.prefixes) {
          let found = 0;
          for (const jq of s.jqFiles) {
            const text = files.get(jq);
            if (text === undefined) {
              out.unread.push(`${path}/action.yml reads ${jq}, and the folder has no such file.`);
              continue;
            }
            try {
              for (const t of jqStrings(text)) {
                if (!t.startsWith(prefix)) continue;
                out.forms.push({ form: t.slice(prefix.length), file: `${path}/${jq}` });
                found++;
              }
            } catch (e) {
              out.unread.push(`${path}/${jq} does not lex: ${e instanceof Error ? e.message : String(e)}`);
            }
          }
          if (found === 0) out.unread.push(`${path}/action.yml changes "${prefix}" into an error, and no jq file of the step gives a line with it.`);
        }
      }
    }
  }
  return out;
}

/** This function gives each form of the template with no row in `SUMMARY_FORMS`. Each form comes once. */
export function formGaps(found: readonly FoundForm[], table: readonly SummaryForm[] = SUMMARY_FORMS): FoundForm[] {
  const known = new Set(table.map((f) => f.form));
  const seen = new Set<string>();
  const gaps: FoundForm[] = [];
  for (const f of found) {
    if (known.has(f.form) || seen.has(f.form)) continue;
    seen.add(f.form);
    gaps.push(f);
  }
  return gaps;
}

/** This function tells if the forms fail the gate: a form with no row, a part that the run cannot read, or no form. */
export function formsOver(r: TemplateForms, table: readonly SummaryForm[] = SUMMARY_FORMS): boolean {
  return r.unread.length > 0 || r.forms.length === 0 || formGaps(r.forms, table).length > 0;
}

/** This function gives the Markdown summary of a read of the forms. */
export function formsSummary(r: TemplateForms, table: readonly SummaryForm[] = SUMMARY_FORMS): string {
  const gaps = formGaps(r.forms, table);
  const at = r.sha === null ? "no commit" : r.sha.slice(0, 12);
  const distinct = new Set(r.forms.map((f) => f.form));
  const lines = [
    "## Summary forms",
    "",
    `The template ${r.owner}/${TEMPLATE_REPO} at ${at} gives ${distinct.size} error forms of its summary jobs. ${gaps.length} have no row in SUMMARY_FORMS, and ${r.unread.length} parts are not read.`,
  ];
  if (r.forms.length === 0) lines.push("", "The run found no form. A read with no form fails the gate.");
  if (gaps.length > 0) {
    lines.push("", "### Forms with no row", "", "Add each form to SUMMARY_FORMS in summary-forms.ts, as a result of another job or as a fault.", "");
    for (const g of gaps) lines.push(`- \`${g.form}\` (${g.file})`);
  }
  if (r.unread.length > 0) {
    lines.push("", "### Not read", "");
    for (const u of r.unread) lines.push(`- ${u}`);
  }
  const old = table.filter((f) => !distinct.has(f.form));
  if (old.length > 0 && r.forms.length > 0) {
    lines.push("", "### Rows that the template does not give now", "", "An old pin can give these forms, so they stay. They do not change the gate.", "");
    for (const f of old) lines.push(`- \`${f.form}\` (${f.kind})`);
  }
  return lines.join("\n");
}
