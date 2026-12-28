/**
 * The line that passes a repository secret from a caller to the shared CI of the template, for the sync rule
 * `private-names-secret`. A called workflow reads a secret only when its caller passes it. Without the line, the step
 * "Private names of the change" of the shared CI has no list, and it examines nothing.
 *
 * GitHub refuses a call that passes a secret which the called workflow does not declare, so the run does not start.
 * Thus this module adds the line only when the called workflow declares the secret at the pinned commit.
 *
 * This module finds the jobs in the YAML nodes, and only inserts text, so each other line and each comment stays. It
 * handles only the name of a secret, not its value. It imports nothing from `sync.ts`, so `sync.ts` can import it.
 */
import { isMap, isScalar, isSeq, LineCounter, parseDocument, type YAMLMap } from "yaml";
import { pairOf } from "./setup-pnpm.ts";

/** The secret with the private name list of the shared CI (`CI.md` of the template). */
export const PRIVATE_NAMES_SECRET = "CONVENTIONS_PRIVATE_NAMES";

/** The shared CI of the template, whose step "Private names of the change" reads the secret. */
export const SHARED_CI = "reusable-ci.yml";

/** The input of {@link passSecret}. */
export interface CallerSecretInput {
  /** The text of the workflow. */
  readonly text: string;
  /** The name of the secret. */
  readonly secret: string;
  /** The start of the `uses` value of a call, with the `@` before the ref. */
  readonly call: string;
  /** This function tells if the called workflow declares the secret at a ref. It gives null when the workflow is not known. */
  declares(ref: string): Promise<boolean | null>;
}

/** One call that gets no line. */
export interface CallerSecretStay {
  readonly job: string;
  /**
   * `old-pin`: the called workflow does not declare the secret at the ref. `no-read`: the called workflow is not known.
   * `form`: a person must add the line, because of `reason`.
   */
  readonly kind: "old-pin" | "no-read" | "form";
  /** The ref of the call. It is empty when the file does not parse. */
  readonly ref: string;
  readonly reason: string;
}

/** The result of {@link passSecret}. */
export interface CallerSecretMove {
  readonly text: string;
  /** The jobs that got the line. */
  readonly added: readonly string[];
  /** The calls that pass no secret and got no line. */
  readonly stays: readonly CallerSecretStay[];
}

/** This function tells if a workflow text declares a secret in `on.workflow_call.secrets`. */
export function declaresSecret(text: string, secret: string): boolean {
  const root = parseDocument(text).contents;
  const on = isMap(root) ? pairOf(root, "on")?.value : undefined;
  const call = isMap(on) ? pairOf(on, "workflow_call")?.value : undefined;
  const secrets = isMap(call) ? pairOf(call, "secrets")?.value : undefined;
  return isMap(secrets) && pairOf(secrets, secret) !== undefined;
}

/**
 * This function tells if a workflow starts only as a called workflow. Its secrets are then only the ones that its own
 * caller passes, so a line in this file alone gives an empty value.
 */
function onlyCalled(root: unknown): boolean {
  const on = isMap(root) ? pairOf(root, "on")?.value : undefined;
  if (isMap(on)) return on.items.length === 1 && pairOf(on, "workflow_call") !== undefined;
  const names = isSeq(on) ? on.items : [on];
  return names.length === 1 && isScalar(names[0]) && names[0].value === "workflow_call";
}

/** This function gives the end of a node in the text, or undefined for a node with no place. */
function endOf(node: unknown): number | undefined {
  return (node as { range?: readonly number[] | null } | null | undefined)?.range?.[1];
}

/** This function gives the offset at the end of the line of `offset`, before the line break. */
function lineEnd(text: string, offset: number): number {
  // A block scalar ends after its line break. Its last line is the line before.
  const from = offset > 0 && text[offset - 1] === "\n" ? offset - 1 : offset;
  const feed = text.indexOf("\n", from);
  const end = feed < 0 ? text.length : feed;
  return text[end - 1] === "\r" ? end - 1 : end;
}

/** The place of a new line in a job: the offset, and the lines with their indent. */
interface Insertion {
  readonly at: number;
  readonly lines: readonly string[];
}

/**
 * This function gives the place of the secret line in a caller job. It gives null when the job passes the secret already,
 * and a reason when the form of the job is not safe to change.
 */
function insertionOf(text: string, job: YAMLMap, name: { readonly indent: number }, uses: number, secret: string, columnOf: (offset: number) => number): Insertion | string | null {
  const line = `${secret}: \${{ secrets.${secret} }}`;
  const pair = pairOf(job, "secrets");
  const first = job.items[0]?.key;
  if (job.flow === true || !isScalar(first) || !first.range) return "the job is not a block of one key on each line";
  const indent = columnOf(first.range[0]);
  const inner = " ".repeat(indent + Math.max(indent - name.indent, 1));
  if (pair === undefined) return { at: lineEnd(text, uses), lines: [`${" ".repeat(indent)}secrets:`, `${inner}${line}`] };
  const block = pair.value;
  if (isScalar(block) && block.value === "inherit") return null;
  // An empty key has a null with no text. A null with a text (`~`) cannot have a line below it.
  if (block === null || (isScalar(block) && block.value === null && !block.source)) {
    const key = endOf(pair.key);
    return key === undefined ? "its key `secrets` has no place in the text" : { at: lineEnd(text, key), lines: [`${inner}${line}`] };
  }
  if (!isMap(block)) return "the value of its key `secrets` is not a block of names";
  if (pairOf(block, secret) !== undefined) return null;
  const last = block.items.at(-1);
  const start = isScalar(block.items[0]?.key) ? block.items[0].key.range?.[0] : undefined;
  const end = endOf(last?.value) ?? endOf(last?.key);
  if (block.flow === true || start === undefined || end === undefined) return "its key `secrets` is not a block of one name on each line";
  return { at: lineEnd(text, end), lines: [`${" ".repeat(columnOf(start))}${line}`] };
}

/**
 * This function makes each call of a shared workflow pass a secret by its name. A job with no `secrets` gets the block after
 * its `uses` line. A job with a block gets one more line at the end of the block. A job that passes the secret, by name
 * or with `secrets: inherit`, stays as it is. So a second run changes nothing.
 *
 * The line has the name, not `inherit`. Thus the called workflow gets no other secret, and the line also works for a call
 * across two accounts, which cannot inherit.
 */
export async function passSecret({ text, secret, call, declares }: CallerSecretInput): Promise<CallerSecretMove> {
  if (!text.includes(call)) return { text, added: [], stays: [] };
  const counter = new LineCounter();
  const doc = parseDocument(text, { lineCounter: counter });
  if (doc.errors.length > 0) return { text, added: [], stays: [{ job: "", kind: "form", ref: "", reason: "the file does not parse as YAML" }] };
  const columnOf = (offset: number): number => counter.linePos(offset).col - 1;
  const jobs = isMap(doc.contents) ? pairOf(doc.contents, "jobs")?.value : undefined;
  const nested = onlyCalled(doc.contents);
  const added: string[] = [];
  const stays: CallerSecretStay[] = [];
  const insertions: Insertion[] = [];
  for (const { key, value: job } of isMap(jobs) ? jobs.items : []) {
    const uses = isMap(job) ? pairOf(job, "uses")?.value : undefined;
    if (!isMap(job) || !isScalar(key) || !key.range || !isScalar(uses) || !uses.range || typeof uses.value !== "string" || !uses.value.startsWith(call)) continue;
    const name = String(key.value);
    const ref = uses.value.slice(call.length);
    const insertion = insertionOf(text, job, { indent: columnOf(key.range[0]) }, uses.range[1], secret, columnOf);
    if (insertion === null) continue;
    const declared = await declares(ref);
    if (declared === null) stays.push({ job: name, kind: "no-read", ref, reason: "the called workflow is not known" });
    else if (!declared) stays.push({ job: name, kind: "old-pin", ref, reason: "the called workflow does not declare the secret" });
    else if (nested) stays.push({ job: name, kind: "form", ref, reason: "the file starts only as a called workflow, so its own caller must pass the secret too" });
    else if (typeof insertion === "string") stays.push({ job: name, kind: "form", ref, reason: insertion });
    else {
      insertions.push(insertion);
      added.push(name);
    }
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let out = text;
  // The last place comes first, so the offsets of the other places stay correct.
  for (const { at, lines } of insertions.sort((a, b) => b.at - a.at)) out = `${out.slice(0, at)}${lines.map((l) => `${eol}${l}`).join("")}${out.slice(at)}`;
  return { text: out, added, stays };
}
