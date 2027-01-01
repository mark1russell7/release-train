# The roadmap of release-train

This file gives the items of the release train and their status. The Status page of the site reads the table. `README.md` tells how each stage works.

## The items

| ID | Item | Status | Links |
| --- | --- | --- | --- |
| RT1 | Stage 1: a read-only graph of the packages and a plan of the next releases | Done | `f7c99d0` |
| RT2 | Stage 2: `apply` opens one update pull request for each repository of the current wave | Done | #2 |
| RT3 | The live train: `train.yml` starts on a schedule | Done | #4 |
| RT4 | Cascade releases in the update pull request | Done | #10, #11 |
| RT5 | Stage 3: the template sync keeps the files from the template current | Done | #13 |
| RT6 | The sync pushes wait for the shared runners | Done | #44 |
| RT7 | The train moves a repository only to a version that its own `release.yml` built | Done | #49 |
| RT8 | The site: the README, the Releases page and the Status page on GitHub Pages | Done | #74 |
| RT9 | The site: a plan explorer that runs the planner of the library in the browser | Done | #79 |
| RT10 | The update pushes obey the limit of pushes, and an urgent update passes it | Done | #93 |
| RT11 | An urgent package passes the age rule with its exact version | Done | #95 |
| RT12 | The tag backfill: a published version with no tag gets its release from a local run | Done | #97 |
| RT13 | A run sends the ready items of a repository, and only the other items wait | Done | #98 |
| RT14 | The first API report builds each package when the root has no script `build`, and a failure keeps its reason | Done | #101 |
| RT15 | A run takes the urgent names of each run that it replaced, so an urgent dispatch is not lost | Done | #102 |
| RT16 | The command `lag` reports each change with no release and each red train pull request, and a daily workflow holds the limits | Done | #104 |
| RT17 | The command `lag` reads the `files` list of a package, and a `docs` or `style` commit does not start its clock | Done | #105 |
| RT18 | A hold with a reason, a link and a date keeps the gate able to fail on another package, and a flip test holds this | Done | #111 |
| RT19 | An update that moves `api-report` writes the reports in the same commit, so a new form of a report does not stop the update | Done | #114 |
| RT20 | A hold can name a dependent repository, and the train then sends no update of that package to that repository | Done | #115 |
| RT21 | The version gate: a taken version blocks its release, two open pull requests cannot set one version, and a published workspace range that falls behind gets a cascade release | In progress | #140 |
| RT22 | One candidate at a time on each train branch: the rules R0 to R5 as one pure policy with data. Since 0.3.0, the rules act for a share of 0.25 of the repositories, and the others stay in the mode `shadow` | In progress | #160 |
| RT23 | The version fix: when an automated dependency update changes the shipped files and keeps a version that npm has, the train adds the PATCH. The dry run of 2026-11-13 planned 10 fixes, and each one agreed with the release check of its pull request. Since then, VERSION_FIX_LIVE is "true" | Done | #164, #166 |
| RT24 | The release-check gate: in a repository that publishes, the train merges only after a release check passed on the head commit (a skipped check passes only in a private repository). On 2026-11-13 the train merged an update with no release check in its CI, and the release of the default branch stopped | In progress | |
| RT25 | The rate budget: a meter counts the GitHub requests of each run by route, and a gate at the start waits for the reset or stops the run with the exit code 0 when too few requests are left. On 2026-11-15, three runs used the full limit of 10,200, and the run after each one failed | In progress | |
| RT26 | A green branch of the train that is a few commits behind merges with no new build. The commits behind must change no install or workflow file, and the merge read of GitHub must be clean on the current head. A red merge commit gets a revert pull request. In a busy repository, each new build took approximately 45 minutes, and the default branch moved again in that time | In progress | |
| RT27 | The candidate rules (R2) use the same check of the commits behind as RT26, so one rule decides in each mode. A cut list of files is read in the git trees for both rules | Done | |
| RT28 | A push that finishes a green pull request goes first in the queue of a run. On 12-03, the template sync took 5 of 5 pushes in two runs, and a green update that was 33 commits behind waited | Done | #283 |
| RT29 | The first list: the owner names the repositories whose items go first in the push queue, each with a reason and a last day. On 12-03, a green update of the top-priority repository waited 4 hours behind items with an older key | Done | #284 |
| RT30 | The limit of a green branch that is behind is the age of its merge base, not a count of commits. A branch whose commits behind all came after its build started merges, and the rule of the files stays. On 12-03, a busy private repository took 113 commits in one hour. A branch of 20 commits behind or fewer did not occur in a run every 30 minutes, so each green build got a new build | Done | #298 |
| RT31 | The strict rule waits for a branch that is behind while its CI runs, as R1 of the candidate rules. A red CI, a CI that is stuck for more than 6 hours, or a branch past the limit of behind-merge.ts still gets a new build. On 12-03, the strict rule built a branch of a public repository again while its labs were not done. Each new build threw the labs away | Done | #287 |
| RT32 | The strict rule merges a green sync branch before it pushes a newer plan of the template, and keeps a build that runs. A red branch, or a hold of the release check or of a merge gate, still gets the push. On 12-03, 18 sync pull requests were open, the oldest since 11-17. In 18 repositories, the pin of `ci.yml` was up to 130 commits older than the pin of `release.yml`. The first run after the fix merged 5 green sync pull requests before a push | Done | #289 |
| RT33 | The same rule for an update branch: a green update merges before a push of newer versions, and a build that runs is kept | Planned | |
| RT34 | The command `lag` reports each pin of the template that misses a change of its surface for more than 2 days. The daily workflow `lag.yml` fails on such a pin. The first run read 76 pins with a missed change, and 3 were over 2 days | Done | #291 |
| RT35 | The train merges a green version pull request of changesets also when the release workflow starts on a push. On 12-03, the version pull requests of docker-sqlite and highways were green for 10 to 20 hours, and the lag gate failed on both packages | Done | |
| RT36 | A pull request of the train that fails only the check `release-window` gets a new run of that check after the release run ends. On 12-03, client#852 stayed red for 1.3 days after the release run ended | Planned | |
| RT37 | A check run that is queued or in progress for more than 6 hours is stuck. Its workflow run can be complete. On 12-05, three pull requests of the train waited 5 to 7 days for such a check run | Done | #302 |
| RT38 | The train pushes each branch of a private repository one time a day at most, with all updates in one batch. A private repository always gets the candidate rules. On 12-06, fleet had 30 train runs in one day | Done | #305 |
| RT39 | The template sync moves each workflow step `pnpm/action-setup` to the shared action `setup-pnpm`, which tries a failed install one more time. The conventions check fails on the old step since 2026-12-21 | In progress | |
| RT40 | After a red CI, each breaking step of a repository gets its own pull request, with the break text of the changelog, and the other updates merge without it. In the 30 days before 2026-12-22, 53 of 2,291 updates were red for more than a day, and 42 of the 53 had a breaking step | In progress | |
| RT41 | The train finds a security update by itself. An update that takes a repository out of a published advisory goes first, and it passes the limit of pushes. The advisories come from GitHub and from OSV. The plan tells the reason, and it tells a new version that an advisory still covers | In progress | #347 |
| RT42 | The template sync writes the import policy of each home into `spaces.json` and turns on the option `spaces` of `boundaries`. The policies come from the site of canon. The first run on each home is left | In progress | |
| RT43 | The weekly measure: the open update pull requests, their age, the repositories behind and the time to a merge, as one pure function. The command `week` and the procedure `train.week` read the pull requests, and `measureTrainWeek` takes the reads as parameters | Done | |
| RT44 | The command `ranges` lists each peer range and each dev range that excludes the newest npm version of a package of the owner. Its daily run waits for the workflow in `notes/ranges-workflow.patch` | In progress | |
| RT45 | The command `ranges` reads the normal dependencies of each app too. A repair that a range misses for more than 3 days fails the gate, and a hold gives the reason of a range that stays. A row tells if the range misses only repairs, a feature or a break. The run keeps its answers and has a limit of requests. The daily run waits for the workflow of RT44 | In progress | |
| RT46 | The command `ranges` writes the result of each check and each stop as a record with the trace, through `@mark1russell7/otel-ts`. This part is complete. The telemetry test of `ranges` uses the shared capture of `@mark1russell7/rigor-testkit`. The tests of `report-move` and `report-list` then use it too. The lockfile has no `rigor-testkit` yet | Planned | |
| RT47 | The template sync writes the line that passes the secret `CONVENTIONS_PRIVATE_NAMES` to the shared CI, in each caller of a public repository. A read of 2026-12-28 found no old pin, and 66 calls in 62 repositories with no line | In progress | |
| RT48 | The template sync is a procedure, as `train.ranges` is. Each run gives a span, and a count of each rule and state, with no name of a private repository | Planned | |
| RT49 | The command `report-move` moves one checkout to api-report 0.7: the range, the lockfile, the reports, the change note and the check. It lists each real change of the public API that no release named. The command `report-list` gives the open repositories and the day on which their shared CI step fails. Their procedures are `train.reports.move` and `train.reports.list` | In progress | |
