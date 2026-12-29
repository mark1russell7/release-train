// All job names in these tests are made up. The owner is the owner of the template, because the conventions check names it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { runSummaryForms } from "./cli.ts";
import type { GhResponse, GitHub } from "./github.ts";
import { SUMMARY_FORMS, formGaps, formMatcher, formValues, formsOver, formsSummary, jqStrings, readTemplateForms, shellForms, summaryResult, templateAction } from "./summary-forms.ts";
import type { TemplateForms } from "./summary-forms.ts";
import { readCheck } from "./version-fix.ts";

const OWNER = "mark1russell7";
const SHA = "0123456789abcdef0123456789abcdef01234567";

/** A sample value for each value of a form. */
const SAMPLE: Readonly<Record<string, string>> = { job: "site", $id: "site", result: "failure", $r: "failure", "$l.result": "failure", $sha: "abc1234", "$l.check": "test (node 26)", "$l.run": "42" };
const sampleOf = (form: string): string => form.replace(/\{([^{}]+)\}/g, (_m, name: string) => SAMPLE[name] ?? "x");

// The shapes of the summary jobs of the template: the step of CI OK in ci.yml, and the action gate-summary with its jq file.
const CI_YML = `name: CI
on:
  pull_request:
jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test
  site:
    runs-on: ubuntu-latest
    steps:
      - run: echo "::error::this job is not a summary job"
  ci-ok:
    name: CI OK
    if: \${{ !cancelled() }}
    needs: [ci, site]
    runs-on: ubuntu-latest
    steps:
      - name: Each job passed
        env:
          NEEDS: \${{ toJSON(needs) }}
          ALLOW_SKIP: "site"
        run: |
          echo "$NEEDS" | jq -r 'to_entries[] | "\\(.key) \\(.value.result)"' > results
          if [ ! -s results ]; then echo "::error::no job in needs"; exit 1; fi
          while read -r job result; do
            case "$result" in
              success) ;;
              skipped) case " $ALLOW_SKIP " in *" $job "*) ;; *) echo "::error::$job was skipped, and ALLOW_SKIP does not name it" ;; esac ;;
              *) echo "::error::$job: $result" ;;
            esac
          done < results
`;

const SECURITY_YML = `name: Security
on:
  pull_request:
jobs:
  security-ok:
    name: Security OK
    runs-on: ubuntu-latest
    steps:
      - run: echo "::error::a scan fails"
`;

const ACTION_YML = `name: gate-summary
runs:
  using: composite
  steps:
    - name: The kind of the gate
      shell: bash
      run: |
        case "$GATE" in
          mutation) echo "The kind of the gate is $GATE." ;;
          *) echo "::error title=gate-summary::The input gate is $GATE. Give mutation, property, speed or rigs." ;;
        esac
    - name: Each job of the gate passed
      shell: bash
      run: |
        result="$(jq -s --arg check "$check" -f "$GITHUB_ACTION_PATH/last.jq" "$checks")"
        printf '%s' "$NEEDS" | jq -r --argjson last "$last" -f "$GITHUB_ACTION_PATH/summary.jq" > verdict
        if grep -q '^FAIL' verdict; then
          grep '^FAIL' verdict | sed 's/^FAIL /::error::/'
          exit 1
        fi
`;

const SUMMARY_JQ = `# Output: one line for each job, "ok <job>: <why>" or "FAIL <job>: <why>".
to_entries as $jobs
| if ($jobs | length) == 0 then "FAIL needs: the summary job has no job in needs"
  else
    $jobs[]
    | .key as $id | .value.result as $r
    | if $id == $changes then
        if $r == "success" then "FAIL \\($id): no output match (\\(.value.outputs.match // "none"))"
        else "FAIL \\($id): \\($r)" end
      elif $r == "success" then "ok \\($id): success"
      elif $r == "skipped" and ($last | has($id)) then
        $last[$id] as $l
        | (($l.sha // "") | .[0:7]) as $sha
        | if $l.result == "error" then "FAIL \\($id): skipped, and the check runs of \\($sha) cannot be read: \\($l.why // "no reason")"
          else "FAIL \\($id): skipped, and the last result of \\"\\($l.check)\\" on \\($sha) is \\($l.result) (run \\($l.run))" end
      else "FAIL \\($id): \\($r)" end
  end
`;

const LAST_JQ = `# Output: the last result of the check, or {result: "none"}.
[ .[] | select(.name == $check) ] | if length == 0 then { result: "none" } else last end
`;

// A test of the action gate-summary needs a job and uses the action, but it is not a summary job.
const ACTIONS_TEST_YML = `name: Actions test
on:
  pull_request:
jobs:
  changes:
    runs-on: ubuntu-latest
    steps:
      - run: echo changes
  gate-summary-last:
    needs: changes
    runs-on: ubuntu-latest
    steps:
      - id: read
        uses: ./.github/actions/gate-summary
        with:
          needs: "{}"
      - run: echo "::error title=gate-summary::A read error did not fail the summary"
  actions-ok:
    name: Actions OK
    needs: [changes, gate-summary-last]
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/gate-summary
        with:
          needs: \${{ toJSON(needs) }}
`;

type Folders = Record<string, Record<string, string>>;

const TEMPLATE: Folders = {
  ".github/workflows": { "ci.yml": CI_YML, "security.yml": SECURITY_YML, "actions-test.yml": ACTIONS_TEST_YML, "README.md": "echo \"::error::not a workflow\"" },
  ".github/actions/gate-summary": { "action.yml": ACTION_YML, "summary.jq": SUMMARY_JQ, "last.jq": LAST_JQ },
};

/** This function gives a GitHub client that answers from the folders of the template at one commit. */
function templateGitHub(folders: Folders, opts: { sha?: string | null } = {}): GitHub & { exprs: string[] } {
  const sha = opts.sha === undefined ? SHA : opts.sha;
  const exprs: string[] = [];
  return {
    exprs,
    async request<T>(_method: string, path: string): Promise<GhResponse<T>> {
      if (path === `/repos/${OWNER}/template/commits/main` && sha !== null) return { status: 200, ok: true, data: { sha } as unknown as T, message: null };
      return { status: 404, ok: false, data: null, message: "Not Found" };
    },
    async graphql<T>(_query: string, variables: Record<string, unknown>): Promise<{ data: T | null; errors: string[] }> {
      const expr = String(variables["expr"]);
      exprs.push(expr);
      const [at, path] = expr.split(":");
      const files = at === sha && path !== undefined ? folders[path] : undefined;
      if (files === undefined) return { data: { repository: { object: null } } as unknown as T, errors: [] };
      const entries = Object.entries(files).map(([name, text]) => ({ name, type: "blob", object: { text, isBinary: false } }));
      return { data: { repository: { object: { entries } } } as unknown as T, errors: [] };
    },
  };
}

const withFile = (folders: Folders, folder: string, name: string, text: string): Folders => ({ ...folders, [folder]: { ...folders[folder], [name]: text } });

describe("the table of the summary forms", () => {
  it("has each form one time, and a matcher for each result form", () => {
    expect(new Set(SUMMARY_FORMS.map((f) => f.form)).size).toBe(SUMMARY_FORMS.length);
    for (const f of SUMMARY_FORMS.filter((x) => x.kind === "result")) expect(formMatcher(f.form), f.form).not.toBeNull();
  });

  it("reads a sample of each result form as an aggregate, and a sample of each fault form as another error", () => {
    for (const f of SUMMARY_FORMS) {
      const line = sampleOf(f.form);
      expect(summaryResult(line), f.form).toBe(f.kind === "result");
      const reading = readCheck({ name: "Gate OK", annotations: ["Process completed with exit code 1.", line] });
      if (f.kind === "result") expect(reading, f.form).toEqual({ unshipped: [], missing: [], aggregate: true, api: [], other: [], crash: null });
      else expect(reading.other, f.form).toEqual([line]);
    }
  });

  it("reads each result form with any job, check and run as an aggregate, and a fault form never as a result", () => {
    const job = fc.stringMatching(/^[a-z][\w./() -]{0,40}$/);
    const result = fc.constantFrom("success", "failure", "cancelled", "skipped", "timed_out", "action_required", "startup_failure");
    const check = fc.stringMatching(/^[^"\n]{1,60}$/);
    const sha = fc.stringMatching(/^[0-9a-f]{7}$/);
    const run = fc.stringMatching(/^\d{1,10}$/);
    fc.assert(
      fc.property(job, result, check, sha, run, fc.string({ maxLength: 40 }), (j, r, c, s, n, why) => {
        expect(summaryResult(`${j}: ${r}`)).toBe(true);
        expect(summaryResult(`${j} was skipped, and ALLOW_SKIP does not name it`)).toBe(true);
        expect(summaryResult(`${j}: skipped, and the last result of "${c}" on ${s} is ${r} (run ${n})`)).toBe(true);
        expect(summaryResult(`${j}: skipped, and the check runs of ${s} cannot be read: ${why}`)).toBe(false);
        expect(summaryResult(`${j}: no output match (${why})`)).toBe(false);
      }),
      { seed: 1210 },
    );
  });

  it("matches only the whole line, and only the values of a result", () => {
    expect(summaryResult("site: failure")).toBe(true);
    expect(summaryResult("site: failed")).toBe(false);
    expect(summaryResult("site: failure and more")).toBe(false);
    expect(summaryResult('site: skipped, and the last result of "test" on abc1234 is neutral (run 42)')).toBe(false);
    expect(summaryResult(`site: skipped, and the last result of "${"x".repeat(5000)}" on abc1234 is failure (run 42)`)).toBe(false);
    expect(formMatcher("{job}: {unknown}")).toBeNull();
    expect(formValues('{$id}: no output match ({.value.outputs.match // "none"})')).toEqual(["$id", '.value.outputs.match // "none"']);
  });
});

describe("the readers of the scripts", () => {
  it("gives each string of a jq file with its interpolations, and skips the comments", () => {
    expect(jqStrings('# "FAIL <job>: <why>"\n"FAIL \\($id): \\($r)"')).toEqual(["FAIL {$id}: {$r}"]);
    expect(jqStrings('"a \\"\\($l.check)\\" b (\\(.x // "none"))"')).toEqual(['a "{$l.check}" b ({.x // "none"})']);
    expect(jqStrings('"a#b" # "c"\n"d\\(f("e)"))"')).toEqual(["a#b", 'd{f("e)")}']);
    expect(() => jqStrings('"no end')).toThrow(/no end/);
  });

  it("gives the error forms of a shell script, and each error that it cannot read", () => {
    const s = shellForms(`echo "::error::$job: \${result}"\necho '::error::a fixed text'\necho "::error file=a.ts,line=1::the \\"quoted\\" $name"\ngrep '^BAD' out | sed "s/^BAD /::error::/"\njq -f "$GITHUB_ACTION_PATH/a.jq"\nprintf '::error::%s\\n' "$x"`);
    expect(s.forms).toEqual(["{job}: {result}", 'the "quoted" {name}', "a fixed text"]);
    expect(s.prefixes).toEqual(["BAD "]);
    expect(s.jqFiles).toEqual(["a.jq"]);
    expect(s.unread).toEqual([`printf '::error::%s\\n' "$x"`]);
  });

  it("gives the name of an action of the template from a uses value", () => {
    expect(templateAction("./.github/actions/gate-summary", OWNER)).toBe("gate-summary");
    expect(templateAction("Mark1Russell7/template/.github/actions/gate-summary@abc # main", OWNER)).toBe("gate-summary");
    expect(templateAction("other/template/.github/actions/gate-summary", OWNER)).toBeNull();
    expect(templateAction("actions/checkout", OWNER)).toBeNull();
  });
});

describe("readTemplateForms", () => {
  it("reads each form of the summary jobs of the template at one commit, and each form has a row", async () => {
    const gh = templateGitHub(TEMPLATE);
    const read = await readTemplateForms(gh, OWNER);
    expect(read.sha).toBe(SHA);
    expect(read.unread).toEqual([]);
    expect(new Set(read.forms.map((f) => f.form))).toEqual(new Set(SUMMARY_FORMS.map((f) => f.form)));
    // Only a job with needs and a name with " OK" is a summary job: the job site and the job Security OK give no form.
    expect(read.forms.map((f) => f.form)).not.toContain("this job is not a summary job");
    expect(read.forms.map((f) => f.form)).not.toContain("a scan fails");
    expect(read.forms.map((f) => f.form)).not.toContain("A read error did not fail the summary");
    // The summary job of the conventions check names the action gate-summary, so the run reads that action.
    expect(read.forms.filter((f) => f.file.includes("gate-summary/summary.jq")).length).toBeGreaterThan(0);
    expect(gh.exprs.every((e) => e.startsWith(`${SHA}:`))).toBe(true);
    expect(formGaps(read.forms)).toEqual([]);
    expect(formsOver(read)).toBe(false);
    expect(formsSummary(read)).toContain("0 have no row");
  });

  it("fails the gate for a new form of the template with no row", async () => {
    const changed = withFile(TEMPLATE, ".github/workflows", "ci.yml", CI_YML.replace('echo "::error::$job: $result"', 'echo "::error::$job ended with $result"'));
    const read = await readTemplateForms(templateGitHub(changed), OWNER);
    expect(formGaps(read.forms)).toEqual([{ form: "{job} ended with {result}", file: ".github/workflows/ci.yml (CI OK)" }]);
    expect(formsOver(read)).toBe(true);
    expect(formsSummary(read)).toContain("`{job} ended with {result}`");
    expect(formsSummary(read)).toContain("`{job}: {result}` (result)");
    const jq = withFile(TEMPLATE, ".github/actions/gate-summary", "summary.jq", `${SUMMARY_JQ}\n| "FAIL \\($id): a new fault"`);
    expect(formGaps((await readTemplateForms(templateGitHub(jq), OWNER)).forms).map((f) => f.form)).toEqual(["{$id}: a new fault"]);
  });

  it("fails the gate for each part that it cannot read", async () => {
    const noCommit = await readTemplateForms(templateGitHub(TEMPLATE, { sha: null }), OWNER);
    expect(noCommit.sha).toBeNull();
    expect(noCommit.unread[0]).toMatch(/no commit of main/);
    expect(formsOver(noCommit)).toBe(true);

    const noJq = withFile(TEMPLATE, ".github/actions/gate-summary", "summary.jq", '"ok"');
    expect((await readTemplateForms(templateGitHub(noJq), OWNER)).unread).toEqual(['.github/actions/gate-summary/action.yml changes "FAIL " into an error, and no jq file of the step gives a line with it.']);

    // An action file with a YAML fault gives no step, so the reader reports the fault and its place.
    const badYaml = withFile(TEMPLATE, ".github/actions/gate-summary", "action.yml", "name: gate-summary\nname: again\n");
    const faults = (await readTemplateForms(templateGitHub(badYaml), OWNER)).unread;
    expect(faults).toHaveLength(1);
    expect(faults[0]).toMatch(/^\.github\/actions\/gate-summary\/action\.yml has a fault: \{"line":2,/);

    // An action that is not composite gives no step, so its error forms are not in the read.
    const using = withFile(TEMPLATE, ".github/actions/gate-summary", "action.yml", "name: gate-summary\nruns:\n  using: Composite\n  steps:\n    - run: echo \"::error::a new fault\"\n");
    expect((await readTemplateForms(templateGitHub(using), OWNER)).unread).toEqual(['.github/actions/gate-summary/action.yml gives no step, and its runs.using is "Composite".']);

    const printf = withFile(TEMPLATE, ".github/workflows", "ci.yml", CI_YML.replace('echo "::error::no job in needs"', "printf '::error::%s\\n' none"));
    expect((await readTemplateForms(templateGitHub(printf), OWNER)).unread).toEqual([".github/workflows/ci.yml (CI OK) writes an error that the reader cannot read: if [ ! -s results ]; then printf '::error::%s\\n' none; exit 1; fi"]);

    const noAction = Object.fromEntries(Object.entries(TEMPLATE).filter(([path]) => path !== ".github/actions/gate-summary"));
    const gone = await readTemplateForms(templateGitHub(noAction), OWNER);
    expect(gone.unread).toEqual(["GitHub gave no files of .github/actions/gate-summary: no data."]);
    expect(formsOver(gone)).toBe(true);
  });

  it("fails the gate when it finds no form", () => {
    const empty: TemplateForms = { owner: OWNER, sha: SHA, forms: [], unread: [] };
    expect(formsOver(empty)).toBe(true);
    expect(formsSummary(empty)).toContain("A read with no form fails the gate.");
  });
});

describe("the command summary-forms", () => {
  it("gives the exit code 1 with --gate only for a form with no row", async () => {
    const o = { owner: OWNER, gate: true, json: true, out: null };
    expect(await runSummaryForms(o, templateGitHub(TEMPLATE))).toBe(0);
    const changed = withFile(TEMPLATE, ".github/workflows", "ci.yml", CI_YML.replace("no job in needs", "the job list is empty"));
    expect(await runSummaryForms(o, templateGitHub(changed))).toBe(1);
    expect(await runSummaryForms({ ...o, gate: false }, templateGitHub(changed))).toBe(0);
  });
});
