# release-train

The release train reads the npm packages of the GitHub account `mark1russell7`. It makes the dependency graph of these packages and a plan of the next releases and updates.

Stage 1 only reads. Stage 2 (`apply`) opens a pull request for each update of the current wave. Stage 3 (the template sync, also in `apply`) keeps the files from the template repository current in each repository. The train does not publish to npm itself: the release workflow of each repository publishes.

## What it reads

- The repositories of the account. It skips archived repositories and forks.
- The root `package.json` of each repository, and each workspace package of `pnpm-workspace.yaml`.
- `pnpm-lock.yaml` or `package-lock.json`, for the resolved versions.
- The `latest` version of each package on the npm registry, each version under each tag, and the runtime ranges of `latest`.
- The open pull requests of each repository with a version, and the versions that their diffs set.

A package is a `package.json` with a name and without `"private": true`. An edge is a dependency on a package of the account.

The prefix of `GH_TOKEN` gives the list of the repositories. An installation token (`ghs_`) reads the list of its installation. The token of the owner reads each repository of the owner. Another token reads the public repositories. A failed read of the list stops the command, because a different list is not a correct answer.

### A failed read

- A read of GitHub gets up to 4 tries. A network error, a 5xx and a rate limit with `retry-after` start a new try. The read of the body is a part of each try.
- The last error names the method, the path, the count of tries and the cause, for example `fetch failed (ECONNRESET)`.
- When a read of one repository fails after its tries, the run skips that repository. The log names it with the error. The report and the summary give the count.
- When more than 3 repositories fail (`MAX_SKIPPED_REPOS`), the run fails and names each one. A run that read no repository also fails.
- A rate limit and a permission error are not faults of one repository, so they do not skip it.
- A run with a skip has no complete plan. So it closes no pull request for a missing update, and `--write-db` moves no action to `done`. The state of the skipped repository stays.
- The plan can have other changes than an open pull request of the train, or no update for it. Then the pull request keeps its changes and waits. The report names it. Only a security update replaces the changes.
- Such a pull request does not merge in that run, because a release in flight can hold its ranges.
- The template sync also waits, because the Renovate days need the files of each repository.
- The gate of the command `lag` fails when a repository has no read, because its lag is not known.

### Several accounts

The home account (`--owner`) has the template, the npm scope and the GitHub App of the train. Each other account (`--also-owner <account>`, one or more times) has only repositories.

- `GH_TOKEN` is the token of the home account. `GH_TOKENS` is a JSON object with the token of each other account, for example `{"other-org": "ghs_..."}`.
- Each request to GitHub gets the token of the account in its path. A clone and a push of a repository get only the token of its account.
- The name of a repository is its key in the plan, the state and the reports. A name in two accounts stops the command with an error.
- The pins of the template, the shared workflows and the scope of the packages stay in the home account.
- The train does not read an account with no token. The log, the report and the summary show "No read" for it, not a pass. The other accounts continue.
- A public read (`--public-only`) needs no token of the other account, so it uses the home token.
- `train.yml` gives the other account in `ALSO_OWNER`. A second step makes a token of the App for that account. When the App has no installation there, that step fails, and the summary shows "No read".

## The actions of the plan

| Action | When |
|---|---|
| `new-package` | The package is not on npm. Only the owner can make a new package. |
| `release` | The version on `main` is newer than npm, or a dependency range of the package changes. |
| `adopt-in-range` | The range lets the newest version in, but the lockfile holds an older version. A lockfile update is sufficient. |
| `adopt-breaking` | The newest version is outside the range. The range must change. |

Each repository gets one combined action of each kind. The plan puts the actions in a topological sequence and shows each cycle.

### The version gate

- A version on `main` that npm has already, under a tag that is not `latest`, is taken. Its publish fails, so the plan blocks the release.
- An open pull request that sets a version of a `package.json` must set a new version. Only one open pull request can set it.
- A version of an open pull request that `main` or npm has already, or that two pull requests set, is taken too. This rule also covers private packages.
- The plan counts each taken version in `counts.taken` and gives the reason in `taken`. The gate keeps the count at 0.
- pnpm writes a real range in place of `workspace:^` at the publish. The plan reads that range from the latest version on npm.
- When that range does not cover the next version of the dependency, the dependent gets a cascade release in the same plan.
- The plan counts each such range in `counts.behind` and lists it in `behind`.
- A cascade release takes the first free version. npm can have a newer version under another tag.

## Use

```sh
GH_TOKEN=$(gh auth token) pnpm --filter @release-train/release-train plan
node packages/release-train/src/bin.ts plan --json
node packages/release-train/src/bin.ts plan --write-db <folder>
```

- `--public-only` removes each private repository from the output.
- `--out <file>` writes the full plan as JSON.
- `--no-progress` does not read the pull requests and the release runs.

## The site

The site at <https://mark1russell7.github.io/release-train/> is a plan explorer. The package `packages/site` bundles `graph.ts` and `plan.ts` of the library, so the page plans with the same code as the CLI.

- The page shows eight made-up packages. Change a bump, a provenance or a `github:` specifier. The page then shows the new plan in waves.
- `pages.yml` builds the site on each pull request and checks it in a browser. A push to `main` deploys it.

## CI

`plan.yml` computes the plan every 6 hours and on a manual start. It keeps `plan.json` as a workflow artifact. It uses the default token, so it sees only public repositories.

## Stage 2: apply

`apply` makes the plan again from the real state, then changes the repositories. It keeps no state between runs.

- It applies only the items that are ready. npm has the target version of such an item, and nothing holds it. Refer to "A partial update".
- Each repository gets one branch `release-train/update` and one combined pull request. Only a red update with a breaking step gets more branches. Refer to "A breaking step goes apart". A next run updates that branch and does not open a second pull request.
- A breaking adoption changes the range to a caret range of the new version (`^x.y.z`).
- The lockfile comes from the package manager of the repository. For pnpm, the train sets each range to the exact target version and starts `pnpm install --lockfile-only`. Then it sets each range to its final value (the old range, or the new caret range) and starts the install again, and a check with `--frozen-lockfile` must pass. For npm, it uses `npm install` and `npm update` with `--package-lock-only`. The train does not write a lockfile itself.
- The train does not use `pnpm update`, because it also updates the dependencies of each package. A dependency with a `github:` specifier and no commit gets the newest commit when pnpm resolves the lockfile. The pull request body lists such changes under "Other lockfile changes".
- pnpm 11 and later refuse a version that is younger than `minimumReleaseAge` (1 day by default, from `pnpm-workspace.yaml` or `.npmrc`). The train leaves out such a version and adds it in a later run. When each version of a repository is too young, the repository waits, and the train closes its open pull request with a mark. The train opens again a pull request that it closed itself, but not one that a person closed.
- The registry can list a new version some minutes before its tarball is ready. Before the train builds a branch, it sends a `HEAD` request to the tarball of each new version and waits for the answer 200 (`tarballs.ts`). It waits at most 150 seconds between the requests of one tarball, and one time in a run for each version. When a tarball is still not ready, the repository waits for the next run. Its open pull request stays as it is. The held cause is `tarball`.
- The train updates the packages of the owner (`@<owner>/*` and `@procedures/*`), so their new versions must not wait. The train puts these two scopes into `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` and removes each entry that they cover (for example `@<owner>/name@1.0.2`). The wait stays for all other packages. A repository that uses pnpm 11 or later and has no `pnpm-workspace.yaml` gets a new file with only this setting. The change goes into the combined pull request. A repository with no update gets a pull request with only this change.
- The body of the pull request tells each change, the reason, and each other lockfile change. It has the label `release-train`.
- Only the train merges its pull requests. It turns off the native auto-merge of GitHub, and it merges a green pull request in a later run.
- Before a merge, the train compares the branch with the default branch. Under the strict rule, a branch that is behind gets a new build from the default branch, with a new install, and CI runs again. A merge of two lockfile changes can give a lockfile with no entry for a version, with no git conflict. The one exception is the rule of the next item. The strict rule and the candidate rules both use it. Refer to "The candidate rules".
- A green branch of the train or of the template sync can merge while it is behind, with no new build (`behind-merge.ts`). Each of these facts must hold:
  - The commit of the merge base is 24 hours old or newer. The count of the commits behind is no limit. A busy default branch can take 100 commits in one hour.
  - The commits behind change no `package.json`, lockfile, `.npmrc` or `pnpm-workspace.yaml` in any folder, and no file in `.github/workflows/`. GitHub cuts a list of files at 300 files. Then the train finds the changed files in the git trees of the merge base and of the default branch. It reads the trees one folder at a time, 200 trees at most. Two folders with the same sha have the same files, so the read stops there. A failed read, or a change past the limit, counts as a change.
  - GitHub can merge the branch, and the first parent of its test merge commit is the current head of the default branch.
- GitHub computes the mergeable state in the background, so a null state is no answer. The train reads it again, up to 5 times, 10 seconds apart. After 5 null reads, the branch gets a new build, and the detail gives the code `mergeable-unknown`.
- Each merge of a branch that is behind gets the label `release-train:merged-behind`. For 7 days, each later run reads the CI of its merge commit. A red merge commit on a green first parent gets a revert pull request, the label `release-train:reverted` and a comment. The train does not merge the revert. A person reads the cause first.
- The option `behindMerge: null` of `apply` turns this rule off in each mode. Each branch that is behind then gets a new build.
- A branch can change a file in `.github/workflows/`. Then it does not merge while a run of the release workflow on the default branch is queued, waits or is in progress. The run tags the commit of its version, and GitHub refuses that tag (HTTP 403) when a merge changed a workflow file before it. The train merges in a later run, after the release.
- A repository publishes when its default branch has `.github/workflows/release.yml`. In such a repository, a merge needs a passed release check on the head commit. The check is a check run `release-check`, or `<job> / release-check` of a caller of `reusable-ci.yml` of the template. The check starts the release build on the commit of the pull request. Thus a merge cannot stop the release of the default branch. An example: an update changes a shipped file, and its version is already on npm. A skipped check passes only in a private repository, where `reusable-ci.yml` runs it only with the input `release-check-private`. When GitHub does not tell if the repository publishes, the merge waits. The held cause is `release-check`.
- A repository can declare merge gates in its root `package.json`, in the field `releaseTrain.mergeGates`. A gate holds a merge until a system of the owner says that the change is safe. For example, a computer can set the commit status `install-fits` when the install of a lockfile change fits in its memory.

  ```json
  "releaseTrain": { "mergeGates": [{ "files": ["pnpm-lock.yaml"], "status": "install-fits", "maxAgeMinutes": 10 }] }
  ```

  - `files` is a list of path patterns from the root. In a pattern, `*` stands for any text, also a `/`. `status` is the context of a commit status. `maxAgeMinutes` is a whole number from 1 to 1440.
  - A merge that changes a file of a gate needs that status on the head commit. The status must be `success`, and at most `maxAgeMinutes` old. A missing or old status holds the merge, so a gate with no writer gives no pass.
  - The train reads the gates from the default branch, once in a run. A failed read or a wrong entry holds each merge of the repository. A list of files that GitHub cut holds each merge that a gate can cover.
  - The writer of a status uses only `pending` and `success`. The train reads `pending` as CI that runs. It reads `failure` as failed CI, and adds the label `release-train:blocked`.
  - The cause of the hold is `merge-gate`. The rule applies to the strict rule, to the candidate rules and to the label `train-merge`.
- When CI fails, the pull request stays open with the label `release-train:blocked`. In the mode `one-candidate`, the label `release-train:retry` gives one new build.
- A commit of another author on the branch of an open pull request holds the push. A new build from the default branch drops that commit, so the train keeps the branch. It writes one comment for each head of the branch, and it merges the pull request at green CI with the commit. To get a new build, remove the commit from the branch, or add the label `release-train:retry` in the mode `one-candidate`. A commit of the train has the git email or the GitHub user of `--author`. When GitHub does not list each commit of the branch, the push waits too.
- When the train cannot act on an open pull request, it writes the reason in one comment on that pull request. It edits the comment when the reason changes. The public report of a private repository gives only the state. Thus this comment is the place where the reason is readable, and only by the readers of the repository. The names of the other private repositories in the reason become their hashes. The comment stays when the error ends.
- When a rule holds the next push until a time, the train writes one wait note on the pull request. The note gives the rule, the reason and the time. Examples are the pace of R3 and the backoff of R5. The train edits the note when the wait changes, and the note stays when the wait ends. Its mark is `<!-- release-train:wait rule=R3 code=pace-wait until=<time> -->`, so a program can read the wait. A run with `only=<repo>` passes the pace.
- A pull request of another author with the label `train-merge` (for example a Renovate pin of a workflow action) merges by the same rules. A merge by Renovate or by the auto-merge of GitHub does not wait for a release run, so the train merges these pull requests. It takes only a branch of the same repository into the default branch, and it does not delete the branch. A Renovate branch that is behind gets a tick in its rebase box, so Renovate rebases it and CI runs again. This step comes after the releases of the run.
- A green branch of the same repository can be behind, with no conflict and no rebase box. The train merges the default branch into it (the update-branch API), and CI starts again. That merge counts as a push in the limit of the run. It takes its turn by the time of the last push of the head, in one order with the pushes. Only a conflict gets a line for the author.
- The train closes its pull request when the plan has no update for the repository.
- The train does not open a pull request again when a person closed one with the same changes.

```sh
GH_TOKEN=<token> node packages/release-train/src/bin.ts apply --dry-run
node packages/release-train/src/bin.ts apply --only <repo> --report apply.json
```

- `--dry-run` shows the pull requests and changes nothing. It counts the pushes as a real run does, so it shows the same repositories as `waiting`. Only a clone tells that an update changes no file, so such a repository counts as a push in a dry run.
- `--only <repo>` changes only the given repositories (comma-separated).
- `--report <file>` writes the report without private names.
- `--author "Name <email>"` sets the author of the commits.
- `--show-private` shows the private names in the output. Do not use it in CI.
- `--cascade <repos>` sets the repositories (comma-separated) whose breaking adoptions carry a release, or `all` (the default). In other repositories with a release, the items that change a published range wait.
- `--release-dispatch` starts the release workflows that start only by hand. Refer to "Releases".
- `--break-apart` splits a red update, so each breaking step gets its own pull request. Refer to "A breaking step goes apart".
- `--max-pushes <n>` is the most branches that one run pushes (default 5). The update branches and the sync branches share this limit. The other repositories get `waiting`, and a later run pushes them.
- `--urgent <packages>` names public packages with a security fix (comma-separated). Refer to "An urgent update".
- `--first <file>` names the file of the first list. Refer to "The first list".
- `--rate-need <n>` is a fixed count of GitHub requests that a run needs at its start. With no value, the need comes from the last full applies. `0` turns off the gate. Refer to "The rate budget".
- `--rate-part <part>` is the part of the hourly limit of each token that the train uses, above 0 and at most 1 (default 0.5). Refer to "The rate budget".
- `--rate-wait <minutes>` is the longest wait for the reset of the rate limit (default 20). Refer to "The rate budget".

### A breaking step goes apart

One pull request has all updates of a repository. A breaking step (a MAJOR, or a MINOR before 1.0.0) can need a code change that the train cannot make. Then each other update of the repository waits behind it.

The measure of 2026-12-22 read the 2,291 update pull requests of the 30 days before it. 53 of them were red for more than a day. 42 of these 53 (79 %) had a breaking step, and 56 % of all pull requests had one. 25 had two breaking steps or more. This is an upper limit, because a red pull request with a breaking step can be red for another reason.

With `--break-apart`, the train splits an update after its CI failed (`break-apart.ts`):

- Each breaking step gets a branch `release-train/break-<package>` and its own pull request. The other updates stay on `release-train/update`, and they merge on green.
- A green update stays in one pull request, because each branch starts one more CI run.
- Packages of one set stay together. The breaking steps that change a published range stay together too, with the version bump of their release. Refer to "A partial update".
- The pull request of a breaking step has the text of the changelog between the two versions, when a section has a break mark. The marks are `### Breaking` and "has breaking changes". A public repository gets no text of a private package.
- To correct a breaking step, add a commit to its branch. The train keeps that commit, as on each of its branches.
- When the red update already has a commit of another author, the train does not split it.
- The steps stay apart while one of their pull requests is open. After that, the next update is one pull request again.
- The train closes the pull request of a step that the plan no longer has.

### A partial update

An adopt action of the plan has all the items of one repository. One item with a target that is not on npm does not stop the other items. The train sends the ready items, and a later run sends the items that wait. The plan does not change, so the action stays in its wave and keeps its waits.

An item waits in these three cases:

- npm does not have its target version.
- It is in one set with an item that waits. A peer range joins two packages. A runtime `workspace:` range also joins them, because npm gets an exact version of it. The sets include packages that the repository does not use itself. A `workspace:` range in `devDependencies` joins nothing, and a range of a private app joins nothing.
- It changes a published range, and the release of the repository cannot go with it. Read the rule below.

The plan does not group items by set. The train reads the sets from the edges of the plan. All items of one package in a repository go together or wait together, so the lockfile keeps one version of the package.

**The rule for a package with a release of its own.** A release is one action of a repository, and a repository can fix the versions of its packages together. So the train keeps these items together: the items of a public repository that change a runtime range of a package with a release action.

- They go in one pull request with the version bump when npm has each target and the release waits for no other action.
- When one of these items waits, or the release is blocked, waits for another action or has its cascade off, all of them wait. No package publishes before a dependency that it must carry, and the wave and cascade order stay.
- A lockfile item and an item in `devDependencies` change nothing on npm, so they do not wait for the release.
- The train publishes no package of a private repository, so this rule does not apply there.

One branch stays the design, except for a breaking step that goes apart. A later run makes the update again from the default branch, with a new fingerprint, and it pushes to the open pull request. The train does not close the pull request for this. When no item can go, the repository is in the waiting list and an open pull request still merges on green.

The body of the pull request gives the names of the packages that wait. The report gives only the count, in the field `held`, and the summary has one line for all repositories. A private repository stays a count or a hash.

### The pace of the pushes

One new version of a package that most repositories use changes approximately 35 repositories. The pace stops such a version from starting CI in all of them in one run.

- Each push starts approximately 6 jobs in its repository, and all repositories of the account share 40 runners. So 5 pushes start approximately 30 jobs.
- An update push waits only for `--max-pushes`. A sync push also waits while 30 or more jobs run on the account. The account has so many jobs for most of a day, so that gate on an update push stops the train in silence. When the list of runs is not readable, a sync push waits only for the limit.
- A branch that gets a new commit counts. A branch that has its changes on the current default branch needs no push. It does not wait, and the train merges or blocks its pull request.
- At the limit, the train does not clone. A repository that waits has no cost, and an open pull request still merges on green or gets the blocked label. The next run reads the plan again, so it pushes the newest versions and skips the versions between.
- The update pushes, the sync pushes and the merges into labeled pull requests are in one queue. The key of each item is the start of its wait, and the oldest key goes first.
- An item of a repository on the first list goes before all other items. An urgent update is the exception. Refer to "The first list".
- A push that finishes work in flight goes before the keys. Its open pull request has green CI and is behind its base, so one push lets it merge.
- A merge into a labeled pull request is always such an item. Without this rule, new work with an older key took the full limit, and a green branch waited for hours.
- The key of an open pull request is the time of its last push. That time is the committer date of the head commit, because each push of the train makes a new commit. A label or a comment does not change that time. A pushed pull request goes to the end.
- A repository with no open sync pull request waits from the date of the template commit that it needs.
- An update with no pull request waits from the start of its need. That is the npm publish time of the first version above the version in the lockfile. A need with no publish time waits from the first run that saw it (see "The state of the train").
- An item that another action waits for gets the oldest key of the open pull requests of those actions, direct or indirect. Each item of an update waits for no action, so the pace cannot put a later wave first.
- Items with the same key take the order of a rotation, which moves one place every 30 minutes.
- An urgent update goes before each other item, and it does not count in the limit.
- Each run pushes a prefix of this order. An item with place Q at its arrival goes within floor((Q - 1 + M) / L) + 1 runs. M is the count of later items that go first. Such an item is on the first list, is a finishing item, or has an older key. L is the limit. The tests check both rules with fast-check.
- `--max-pushes 0` lets a run only merge or block.

At the default, 35 repositories need 7 runs, approximately 3.5 hours, when the sync takes no pushes. A `released` event adds a run.

### The candidate rules

The candidate rules decide when a train branch gets a push, a merge or a wait. They apply to the update branch `release-train/update` and to the sync branch `release-train/template`. The open pull request of a branch is its candidate. Only one candidate is on each branch at a time.

The problem is a repository whose default branch gets a commit every few minutes. Under the strict rule, each green branch of that repository is behind at the next run. The train builds it again, CI starts again, and the branch does not merge.

The policy is data: `CANDIDATE_POLICY` in `candidate-policy.ts`. The function `decide` gives the decision from the facts. It has no I/O and no clock. It asks only for the fact that its next step needs, so the train reads only that fact.

- R0, the yield: a green candidate waits while the workflows of other branches are in progress or queued. A workflow run that is older than 6 hours does not count. The candidate waits for 24 hours at most from the start of its pull request.
- R1, no preemption: the train does not push while CI of the candidate is in progress. An urgent update is the exception. A workflow run that is older than 6 hours does not count as in progress.
- R2, staleness: a green candidate is stale when GitHub cannot merge it. A green candidate that is behind is stale also when the rule of `behind-merge.ts` refuses its merge. The strict rule uses the same rule, so one rule decides in each mode.
- R3, the pace: a new push waits `clamp(cost / rate, 1 h, 24 h)` after the last push of the branch. An urgent update and `--only` pass the pace.
- R4, a red default branch: the head of the default branch is red in the checks of the candidate. Then a green candidate that is behind gets a new build. R3 paces this push.
- R5, a red candidate: the train builds it again only for three reasons. They are a new plan, the label `release-train:retry`, or a moved default branch after the backoff.

The rule of `behind-merge.ts` does not look at the files that the candidate changes. An install file or a workflow file in the commits behind makes the candidate stale, also when the candidate does not change that file. The CI of the candidate did not run with that install. An older form of R2 compared only the files of the candidate, and it could merge such a branch.

The cost of R3 is the CI minutes of the last candidate. For a public repository, the cost is the runner minutes, at a rate of 5 minutes an hour. For a private repository, the cost is the billed minutes, at a rate of 1 minute an hour. Each job is rounded up, a Windows job counts 2 times and a macOS job counts 10 times. A job of zero length costs 0. The last candidate is the newest pull request of the branch, open or closed, so the train keeps no new state.

The backoff of R5 is `clamp(2^(attempt - 1) h, 1 h, 24 h)` after the last push, and the pace must also permit the push. The label `release-train:retry` gives one new build, and then the train removes the label. A retry label waits for the end of CI.

For R4, the train reads the CI result of the head of the default branch. Only the workflows of the head of the candidate count. A workflow that runs only on the default branch, for example a release workflow, does not count.

A red head gives a new build of the candidate on the default branch, and not a wait. So a candidate that has the fix of the default branch gets one new build and then merges. R3 paces the push, and R5 holds a red result, so the cost has a limit. A head that is pending or green goes on to the merge.

A commit with no CI result is "no read" in the log, and it does not count as green. An empty set of workflows of the candidate, or a failed read, also gives "no read". The train reads these facts only for a green candidate that is behind. The value is for one candidate, because two train branches of a repository can run different workflows.

The field `redMainBound` sets a bound on the red train merges of the last 30 days. At the bound or more, the strict rule comes back for a candidate that is behind. The count uses the same workflows of the candidate. The bound is null, so the rule has no bound, and the train does not read the count.

A change of the plan on a green update candidate merges first when the change is monotone. Monotone: each item of the candidate is in the plan with the same version or a newer version. Else the new plan replaces the candidate, so a held item or a removed item does not merge. A missing or empty items mark is "no read", and "no read" is not monotone.

A change of the plan on a green sync candidate also merges first when the change is monotone. Monotone for a sync: each file change of the candidate is in the plan with the same kind (write, remove or install). The content of a written file can differ, because the next sync writes the newer content. So a sync whose pins move at each commit of the template merges, and a file that the plan stops changing does not merge. A missing or empty files mark is "no read".

The body of each pull request has the mark `<!-- release-train:attempt=N -->`, after the fingerprint mark. The body of an update also has a mark with its items. The body of a sync has the mark `<!-- release-train:files=... -->` with its file changes. The number in the mark counts the builds of the same plan that follow a red result. A new plan, or a build after a green result or a result that is not known, starts at 1. A missing or damaged `attempt` mark counts as 1.

The field `mode` of the policy has three values. The default is `one-candidate` with the share 0.25:

- `strict`: the train acts by the strict rule and reads no fact of the candidate rules.
- `shadow`: the train acts by the strict rule. It also reads the facts, logs the decision next to the strict action and counts each pair in the summary. Each decision has a code: a short fixed id of the step that made it, for example `green-behind`, `main-red` or `pace-wait`. The log of a private repository has its hash label and the code, but no reason.
  - Two cases that have the same rule also have different codes. The code of a candidate that is stale by the rule of `behind-merge.ts` is `behind-` and the code of that rule. For example, a changed lockfile gives `behind-blocked-file`, and an old merge base gives `behind-too-old`. A merge of a candidate that is behind with no read of the default branch gives `green-behind-main-no-read`, and a merge with a read gives `green-behind`.
  - The log line of a pair is `<label>: candidate rules (<kind>): strict <action>, candidate <action> by <rule> [<code>]: <reason>.`. The line of a private repository stops after the code.
  - The table of the pairs in the summary has the columns strict rule, candidate rules, rule, code and count. In the report, each row of `candidates.pairs` is `{ today, next, rule, code, count }`.
  - A pair goes into the table only when the candidate rules can decide differently from the strict rule. A merge of the default branch into a candidate starts CI, so it counts as a strict push.
  - A cause outside the rules can hold the strict action first. These causes come from the run: the push limit, busy runners, a young version and an open release run. A missing release check, a merge gate, a skip and an error are causes too. Then the decision goes into a second table, "Held by the run before the rules", with its cause. For a held branch with no candidate, the run reads no fact.
  - The log line of a held branch is `<label>: candidate rules (<kind>): held by <cause> before the rules, candidate <action> by <rule> [<code>]: <reason>.`. The line of a private repository stops after the code. The line of a branch with no fact read stops after `not read`.
- `one-candidate`: the default mode. The train acts on the decision. The field `share` selects a part of the repositories, by a hash of the label of the log. A repository below the share gets this mode. Only this mode makes the label `release-train:retry` and tells it in the body.
  - The default share is 0.25. The repositories above the share stay in the mode `shadow` as the control group. Their log lines and tables do not change.
  - The log line of an applied decision is `<label>: candidate rules (<kind>): acted <action> by <rule> [<code>], result <state>, held by <cause>: <reason>.`. The part `, held by <cause>` is there only when a cause stopped the decision. The line of a private repository stops before the reason.
  - A failed read of the facts gives the line `<label>: candidate rules (<kind>): acted not read, result <state>.`.
  - The record keeps the last decision of the run. After a refused merge, it is the second decision.
  - The causes of this mode are the causes of the mode `shadow`, and also `merge-failed`. `merge-failed`: GitHub refused the merge of a candidate, and no push follows. A dry run gives the result `planned` and no cause.
  - The summary has a third table, "Applied decisions", with the columns decision, rule, code, held by, result and count. An empty value shows as `-`. In the report, each row of `candidates.acted` is `{ action, rule, code, held, state, count }`, sorted by count from high to low.
  - The field `candidates.share` of the report is the share of the policy. The summary line is `Candidate rules (mode <mode>, share <share>): <A> decisions applied, <N> decisions compared, <M> held by the run before the rules, <K> GitHub requests for their facts.`.

The facts cost GitHub requests, all with GET. CI costs 3, mergeable 1, behind 1, the runs of other branches 2 and the last push 1 or 2. The rule of a branch that is behind costs 1 or 2: a new read of the pull request and its test merge commit. A cut list of files adds the reads of the git trees. The cost of the last candidate is 1 request, plus 1 for each of its workflow runs. The default branch costs 2 requests after the CI read: its head commit and the runs of that commit. With a bound, it costs 2 more requests for the closed pull requests, plus 1 for each train merge in the window. The run keeps each response, and the summary gives the count of the requests.

Each result with the state `merged` has the field `mergedBehind` in the report. It is the count of the commits of the default branch that were not in the branch at the merge. Null tells that the train has no read. The strict rule merges only at 0. The field is a count, so the report keeps it for a private repository.

The run also reads `GET /rate_limit` at the start and at the end. The summary and the report give the limit, the used count at the start and at the end, the count left and the reset time. A failed read shows "no read" and does not stop the run.

### The rate budget

The token of the GitHub App has 10,200 requests in one hour. On 2026-11-15, one run used 73 to 9,768 requests, and the median was approximately 2,600. Three runs used the full limit, and the run after each one failed. Thus each run has a gate and a meter.

The gate (`src/budget.ts`) reads the rate limit before the first read of a repository. GitHub does not count this read.

- The train uses only a part of the limit of each token (`--rate-part`, default 0.5). The rest of each window stays for the other users of the token. These are the runs that a release starts, and the one more read of a decision in the mode one-candidate. These requests are the reserve, and they do not count as left.
- The state file keeps the requests that the train sent in each window that has not reset. Only these requests count against the part. The requests of the other users count against the reserve. When the others use more than the reserve, the rest comes out of the part. On 2026-11-24, a run found 4,246 requests used, and 2,282 of them were of the run before. Before this count, the gate counted all 4,246 against the part, and the run stopped.
- A state file with no windows (a lost cache, or a state of a version before 0.5.4) counts each used request against the part.
- When the count left to the train is the need or more, the run goes on. The need is not more than the part of the limit. The next section tells the need.
- When fewer requests are left and the reset comes in `--rate-wait` minutes or less (default 20), the run waits until the reset plus 15 seconds. Then it reads the limit again and goes on. The timer of the wait keeps the Node process alive, so the run does not end during the wait.
- When the reset comes later, the run stops with a note and the exit code 0. It writes the report with no result, so the next steps of the workflow can read it. A run with urgent names does not stop, because only the title of a run holds them.
- When the read fails, the run goes on.

The need of a run follows the runs before it:

- The state file (`--state`) keeps the GitHub requests of the last 20 full applies. A full apply is a live run of all repositories that the guard did not stop.
- With 5 or more such runs, the need is the worst run plus the spread of the runs, up to the next 100. Thus the need follows the growth of the train.
- With fewer runs, the need is 6000. That value was approximately the 90th percentile of the runs of 2026-11-15.
- `--rate-need` sets a fixed need.

On 2026-11-17, 51 full applies used 2,406 to 2,986 requests. The fixed need of 6000 then stopped the third run of each hour at once.

On 2026-11-21, four runs in one hour used 8,053 of 10,750 requests (0.75), because each run saw enough requests left for its own need. Since version 0.5.0, a run goes only when the used requests of its window and its need stay at or below half of the limit. With a need of approximately 3,000 requests, this holds the run after the first one in a window. With a need of 0 (no gate, or a run with urgent names), the train keeps no reserve.

The job of `train.yml` stops after 60 minutes. The longest of 60 runs before 2026-11-15 took 31 minutes, with the wait for a release. Thus the default wait of 20 minutes and such a run stay below 60 minutes.

The meter (`src/meter.ts`) counts each GitHub request of the run by its route. A route is the method and the path, and each segment that is not a word of the API becomes a placeholder, for example `GET /repos/{owner}/{repo}/pulls/{number}`. Thus a route has no name of a repository, a branch or a file. The meter counts the answers 304 and the failures, and each try of a retry. It does not count `GET /rate_limit` and the requests to npm. The report (`rateLimit.routes`) and the summary give the routes, with the largest count first.

After the gate, the guard does the same step before each request, on the headers of the answers. Each token has a rate limit of its own, so the guard keeps the windows of each token apart. A window holds the answers of one token with one limit whose resets are in one minute. Each token needs only its share of `--rate-need`: the share of the repositories of its accounts. The gate reads only the home token. Each sample of the report (`rateLimit.samples`) has the number of its token, and the number holds no part of the token.

Some steps still use the strict rule in each mode. They are the open update pull request of a repository that waits for a release, the pull requests with the label `train-merge` and the releases.

### The state of the train

The workflow keeps a state file from one run to the next in the Actions cache (`--state train-state.json`).

- The state has the npm publish times of each package. A run reads the full npm document of a package only when its `modified` time changed. Usually 0 to 3 packages change in 30 minutes, so a run reads 0 to 3 full documents. A run with no state reads all of them once.
- The state has the first run that saw each need with no publish time. The key of such a need is a hash with the secret key, so the state has no private name.
- A missing or broken state does not stop a run. The run writes a note in the log and starts the state again.
- With no state, a need with no publish time waits from the start of the run. The log has a line for each such update, and the summary has their count.

### The first list

The other tiers of the queue do not know the value of the work. Many green branches are behind, so the finishing tier is large. On 12-03, a green update of the repository with the top priority waited 4 hours.

The file `train-first.json` in the root of this repository holds the first list. The workflow `Train` gives it with `--first`.

```json
{ "first": [{ "repo": "account/name", "reason": "The reason in plain words.", "until": "2026-12-07" }] }
```

- Each item of a repository on the list goes before the finishing items and the keys. The order in the list has no effect.
- The items of the list still wait for `--max-pushes` and for all other checks.
- Only a public repository of the plan counts, because the log of a run is public. A private name has no effect, and the log gives only the count.
- `until` is the last day of the entry in UTC, at most 14 days after the run. The owner sets the list again from the current priority, so an old priority does not stay.
- An entry with a fault has no effect, and the log of the run gives the fault. A fault is a missing or wrong field, or a second entry of a repository. A date in the past or too far ahead is also a fault.

### An urgent update

An update goes first when the train finds a security fix in it, or when a person names its package.

**The train finds the fix.** Each run reads the published advisories of the public packages that its ready updates change. An update is urgent when an advisory covers the version that the repository has, and does not cover the new version.

- The train reads two lists of GitHub: the global list of reviewed advisories, and the published advisories of the repository of each package. Thus a fix goes first from the time when a maintainer publishes the advisory.
- The train also reads the public database of [OSV](https://osv.dev), which has the records of malicious packages too. One batch query gives the ids, and one request gives each record.
- A request holds only the names of public packages and public repositories. The requests to OSV have no key and no version.
- The procedure `train.advisories` does the reads. It sends a span, the counts of the reading and a log record.
- `@mark1russell7/package-id` tells if a range covers a version. The train does not use a range that it cannot read, and the summary counts it.
- A withdrawn advisory has no effect.
- A fix with no published advisory is not visible to the train. Publish the advisory in the repository of the package, or name the package.
- The age rule stays for such an update, because no person named the version.
- The pull request gives the link of each advisory, its level and the first good version. The summary gives the same facts for public repositories, and only the count for private ones.
- An advisory that also covers the new version does not make the update urgent. The summary has a line `Still covered` for it.
- A read that fails, is late or is not complete gives a warning, and the update then goes in its usual order. The read of OSV ends after 30 seconds at most.
- A name of a person wins: the update is then urgent also when no advisory asks for it.
- A run that stops at the rate budget reads no advisories. The next run finds the fix.

**A person names the package.** Use it for a fix with no advisory. A run from the schedule or from a `released` event has no urgent names of a person.

```sh
gh workflow run train.yml -R <owner>/release-train -f dry-run=false -f urgent=<package>
```

You can also start the workflow `Train` on the Actions page of this repository. Set `dry-run` to false, because its default is true. Give only public names, because GitHub shows the inputs. The name of a private package has no effect.

- The update goes first in the run, and it goes before the sync.
- The update does not wait for `--max-pushes`, and it does not use the count of the run. The train has no other limit here, so a popular package starts CI in all its repositories at once.
- The push carries each other change of the update branch of that repository.
- All other checks stay: the wave order, `--only`, `--cascade` and the provenance check. A closed pull request of a person and the Yarn and submodule skips also stay.
- CI and the checks of each repository stay too. The train still merges only on green, in a later run.
- The wave order stays, so an item that waits for a release does not go. Give each package of the chain to go fast, and start a new run after each release.
- The age rule stays for each package that you do not name. The scopes `@<owner>/*` and `@procedures/*` have no wait in a repository whose settings exclude them.
- A named package outside these scopes gets one entry in `minimumReleaseAgeExclude` of each repository with an age rule. The entry has the exact version, for example `fix@1.0.1`, so a newer version waits again. The pull request tells it.
- A later run with no urgent names merges the pull requests, and it paces each push that is still due.
- One run can wait while another run operates. A newer run replaces the run that waits. The newer run then takes the urgent names from the title of the replaced run, and the step summary tells it.
- The newer run gives the names to all repositories, also when the replaced run had `only`.
- A person who cancels a run that waits gets the same result as a replacement: the next run takes its names.
- The summary has a line `Urgent` with the count and the states. Another line gives the count of the names that change no ready update.

## Releases

When a dependency gets a new version outside the range of a dependent (a new major version, or a new minor version before `1.0.0`), the range of the dependent changes. The dependent must then have a new release too, else its users do not get the change. The train puts this release into the same pull request as the range change.

- The release type comes from the public types of the dependent. The train reads the typed files (`.d.ts` and TypeScript sources) of the version of the dependent on npm.
- When these files name the changed dependency (for example `from "@scope/dep"`), the types of the dependency can reach the users, so the change breaks the API. A change of a peer range also breaks the API. When npm gives no typed files, the case is not clear, so the change counts as a break of the API.
- When the files do not name the dependency, the release is a patch.
- A break of the API gives MINOR before `1.0.0` and MAJOR after.
- A repository with changesets (`.changeset/config.json`) gets a changeset file `.changeset/release-train-<fingerprint>.md`. The name is new on each update, so the Changesets check of the pull request sees it. This is also true when the default branch still has an unreleased changeset of an earlier run. Another repository gets the new version in `package.json`.
- After the new version, the train starts the `version` script of the package, as `npm version` does. The script gets the packages, but no git credentials. The script changes the other copies of the version, for example a `VERSION` constant or a registry entry. When the script fails, the update fails.
- After the install of each update, the train starts the root script `release-train:update` of `package.json`, when the repository has one. Also an update inside the range starts it. The script writes again the files that come from the installed packages, for example a data file of an engine. It gets the packages, but no git credentials. Its changed and new files go into the commit of the train. When the script fails, the update fails.
- The train adds each new file of the script by name. The step log and the pull request list these files, so a person can find a file that does not belong there. For a private repository, the step log gives only the count.
- The plan keeps the names of these scripts for each repository (`hooks`). A dry run tells which scripts each update starts: the `version` script of each package that releases, then `release-train:update`.
- When the repository has Prettier, each file that the train changed gets the format of the repository. The lockfiles stay.
- The body of the pull request has a table "Releases" with each package, its version, the release type and the reason.
- A private repository gets the pull request, but its packages are not published.
- When the release of the dependent is blocked, its range change waits too. Refer to "A partial update".

After the merge, the release workflow of the repository publishes the new version with OIDC. Some release workflows start only by hand (for example with changesets: one start makes the version pull request, and one start after its merge publishes). With `--release-dispatch`, the train merges a green version pull request (branch `changeset-release/main`) and starts such a workflow when CI on `main` is green. A release workflow that starts on a push also opens a version pull request for its changesets, and it publishes only after that merge. So the train merges a green version pull request in each release mode. This needs the permission Actions: write of the GitHub App.

The report of `apply` lists the versions in flight. Such a version is on `main` of a public repository, and npm does not have it. Its release workflow starts on a push and its last run did not fail, or the workflow is active, or the train started it. The command `await-release --report <file> --minutes <n>` checks npm every 30 seconds. When npm has one of these versions, it sends the `released` event to the train, and the next wave starts at once.

When CI of a train pull request fails, the pull request gets the label `release-train:blocked`. `plan --write-db` then writes an alert into the collection `alerts` of the tracker. The maintainer tells the role that owns the repository.

## Tag backfill

The job `tag` of a release run uses the workflow token. GitHub refuses that token (HTTP 403) when the workflow files of the commit differ from the workflow files of each branch. A published version then has no git tag and no GitHub release. The token of the owner has the `workflow` scope, so a local run can do this step. The workflow files of the repositories do not change.

```sh
node packages/release-train/src/bin.ts tags
node packages/release-train/src/bin.ts tags --since 2026-11-01 --only <repo>
node packages/release-train/src/bin.ts tags --write
```

The command reads the packages of the plan, their versions on npm and the tags of each repository. It starts `gh` with an argument list and no shell. A default run makes no write. It shows each version with no tag and its state.

`--write` refuses a start date that is older than 14 days. A dry run reads older dates. The rule for a local run with the token of the owner is in `CLAUDE.md`.

| State | Meaning |
|---|---|
| `missing` | The commit of the version is on the default branch. `--write` makes the release. |
| `created` | The run made the release. |
| `failed` | The run did not make the release. The line tells the reason. |
| `no-commit` | npm names no commit, or npm names two different commits. The version gets no tag. |
| `off-branch` | The commit is not on the default branch. The version gets no tag. |
| `young` | The version is younger than one hour, and a release run of its commit is not done, so that run can still make the tag. When each release run of the commit is done (for example, GitHub refused its tag), the version does not wait. |
| `no-tag-job` | The `release.yml` of the repository has no tag job. Such a repository makes no tags on purpose. |
| `error` | A read failed, so the version has no decision. The exit code is 1. |

- The name of the tag follows the rule of `RELEASING.md`: `v<version>` in a repository with one published package, else `<name>@<version>`. A tag of the other form also counts, because a repository can get a second package later. This hides five versions. `polite-crawler-mcp` 0.2.0 to 0.2.4 have no tag of their own. The tags `v0.2.0` to `v0.2.4` of the repository `crawler` count for them.
- The commit comes only from npm: the field `gitHead` of the version, or the commit of its provenance. The provenance must name the repository by its ID. Without one of these two, the version gets no tag.
- The text of the release is the section of the version in the `CHANGELOG.md` at that commit. Without a section, the text is one line with a link to npm. This is the rule of `scripts/release/tags.ts` of the template.
- Each release gets `--latest=false`, so an old version does not become the latest release. A version with a hyphen gets `--prerelease`.
- `--since <YYYY-MM-DD>` sets the start date. The default is 14 days before today, in UTC. An older date also works. `--dry-run` wins over `--write`.
- npm data decides the window first, so a package with no version in the window starts no `gh` process. Each repository gets one read of its tags. The output gives the count of `gh` processes.
- `--only`, `--public-only`, `--show-private`, `--json` and `--out <file>` work as in the other commands. The output gives each private name only as a hash.

## Release lag

A change on the default branch helps a user only after a release. The command `lag` finds each change with no release.

```sh
node packages/release-train/src/bin.ts lag
node packages/release-train/src/bin.ts lag --public-only --gate --out lag.json
```

The command makes no write. It reports these items:

| Item | Limit | Meaning |
|---|---|---|
| A kept version | 2 days | The source differs from the latest version, and the version number on the default branch is the same. No release starts. |
| A pending changeset | 2 days | A kept version, and a changeset on the default branch raises it. The release waits for the release workflow of the repository. |
| A missing release | 2 days | The default branch has a new version, and npm does not have it. |
| A red train pull request | 1 day | An open pull request of the train has a failed check. |
| A pin of the template that misses a change | 2 days | A workflow file pins a template commit, and a later commit of the template changes a file that the pin reads. |

The `files` list of the package tells which changes count. The source of a package that lists a build folder also counts. A list with a wildcard, or no list, gives a read of the file names only. A commit of the type `docs` or `style` does not start the clock. The run reads the commits of the folder of the package, so a busy repository does not hide the first change.

- The published commit comes from npm: the provenance of the version, or its `gitHead`. A package with neither goes to the list "Not read".
- A file counts when its name is in the package. Tests, texts, sites and the settings of tools do not count. The command reads names only, so a file that the package does not publish can count.
- A `package.json` counts when a field that a user gets changes, as `dependencies` or `exports`. A change of `devDependencies` or `scripts` does not count.
- The age of a red pull request starts at its first block. A merge closes a train pull request, so a new head does not reset this age.
- The age starts at the first commit after the release that changes such a file. The command reads at most 60 commits of each package. Then the age shows "over".
- A changeset raises a package when its front matter names the package, or names a package of the same `fixed` group of `.changeset/config.json`. The row then names the changeset files. A `linked` group does not count, because it raises only the packages that a changeset names. A failed read of the changesets keeps the reason "a kept version". The reason does not change the gate.
- A row under its limit is in the report too, so a kept version shows on its first day.
- `--gate` gives the exit code 1 when a row is over its limit with no hold. The workflow `lag.yml` uses this option once each day, so a lag makes the workflow red.
- A pin reads its surface, as the template sync does: the shared workflow, its `sparse-checkout` paths, or the folder of an action. A change of the docs of the template gives no row. The age starts at the first commit after the pin that changes the surface. The command reads at most 60 commits after each pin.
- The command reads the workflow files of each repository with one GraphQL read. A failed read goes to the list "Not read". The command reads no pin of the template itself.
- `--public-only`, `--json` and `--out <file>` work as in the other commands. Without `--public-only`, the output has private names. So a run without it stays on a local computer.

### Holds

A release can wait on purpose. Without a hold, the gate then stays red, and a new package over the limit gives no new signal. The file `lag-holds.json` lists each hold.

```json
{ "holds": [{ "package": "@scope/name", "reason": "Why the release waits.", "ruling": "https://example.com/decision", "until": "2026-11-07" }] }
```

- `lag --holds <file>` reads the list. A held row does not fail the gate. It keeps its days in the report, and it reads as held, not as passed.
- `until` is the last day of the hold in UTC. The date is at most 14 days after the run.
- A hold with no reason, no `https` link or no date gives a fault, and so does a date in the past. A fault fails the gate, and that hold holds nothing.
- A hold warns before it ends. From 3 days before its date through that date, the hold gives a warning and no fault (`HOLD_WARN_DAYS`).
  - The command `holds` writes the warning as an annotation and as a line of the job summary.
  - The lag report lists the warning under "Holds that end soon".
  - So the end of a hold is visible before the check fails on each pull request.
- A hold with no row over the limit is in the report. It gives no fault.
- A later date needs a new reason. `holds --holds <file> --before <file>` examines this, and the workflow `lag-holds.yml` starts it on each pull request.
- A hold with the field `repo` names a dependent repository. While it stands, `apply --holds <file>` sends no update of that package to that repository, and each package that must move with it stays too. An open pull request of the train that has only held packages does not merge. The same package goes to each other repository.
- A hold with `repo` says nothing about the release of the package, so it holds no row of the gate. A held update has no row, and the report lists the hold apart. A hold with a fault holds nothing, so its update goes, and the gate fails on the fault.
- `lag-flip.ts` is the flip test. In one job, a new package over the limit fails while another is held. A date in the past fails, and a held row alone passes. A hold 3 days before its date passes with a warning. The workflows `lag.yml` and `lag-holds.yml` start it.
- `--from-report <file>` reads a saved report in place of the repositories, and `--now <time>` sets the time of the run. The flip test uses both.

### Ranges that exclude the newest version

A user gets a new version only when the range of the dependency accepts it. Before 1.0.0, a new MINOR is outside each caret range. So `^0.11.1` does not accept 0.12.0, and `^0.11.1 || ^0.12.0` accepts it.

```sh
node packages/release-train/src/bin.ts ranges
node packages/release-train/src/bin.ts ranges --apps range-apps.json --holds range-holds.json --gate --out ranges.json
```

The command reads the `package.json` files on GitHub and the versions on npm. It makes no write.

- It lists each peer range and each dev range that excludes the newest version. A row names the package, the range and that version.
- `--apps <file>` gives the app list. The command then reads the normal dependencies of each app too, because no release of a package moves them.
- A repair is a version with a PATCH above 0, for example 0.75.1. A version with the PATCH 0, for example 0.75.0, is also a repair when its change notes have a patch entry.
- The row gives the oldest repair that the range misses, and its age since the publish. The oldest repair is the first row.
- The column "It misses" tells what the missed versions hold: only repairs, a feature or a break. The command reads it from the `CHANGELOG.md` of the package. A version with no change notes gives "unknown".
- Before 1.0.0, a minor entry is a break. A feature is then a patch entry, so the notes cannot tell it from a repair.
- A repair older than 3 days fails the gate (`REPAIR_LIMIT_DAYS`). A new MINOR with no repair gives a row, and it does not fail the gate.
- `--holds <file>` gives the reason of a range that stays. A held row does not fail the gate, and the report shows its reason, its link and its last day.
- The step of a row tells if the range misses a new MAJOR, a new MINOR or only a PATCH.
- A `workspace:` specifier has no range in the repository. The command then reads the peer range of the latest published version, and the row has the note "on npm".
- An exact range with a reason in `releaseTrain.keep` goes to the list "Kept on purpose". A commit on GitHub or a dist-tag goes to the list "Specifiers with no range".
- `--gate` gives the exit code 1 for a repair over the limit with no hold, and for a fault of the holds.
- It also gives this code when the run cannot read a part: a package on npm, a repository, an account or an app. A `package.json` that does not parse and lost change notes are such parts too. A run that compares no range fails too.
- `--kept <file>` keeps the answers of GitHub and npm for the next run, with a seal from `RELEASE_TRAIN_KEPT_KEY`. The next run then reads only what changed.
- `--max-requests <n>` is the most requests of the run, to GitHub and npm together. The default is 4,000. A run over the limit stops with the exit code 1 and no report.
- `--rate-need`, `--rate-part` and `--rate-wait` work as in the command `apply`, but the default need is 0. The run then waits only for a spent rate limit.
- The output and the log show each private repository only as a hash. `--show-private` shows the names, so a run with it stays on a local computer.
- `--public-only`, `--json`, `--out <file>` and `--now <time>` work as in the command `lag`.

The file `range-apps.json` lists the apps. Each entry has a `repo` and an optional `path`. The text `*` means each repository of the run, so the public file names no private app. An entry with no `path` means each `package.json` of the repository that is not on npm.

```json
{ "apps": [{ "repo": "*" }, { "repo": "name", "path": "packages/site" }] }
```

The file `range-holds.json` has the format of `lag-holds.json`, and each hold needs the field `repo`. The two files are apart, because a hold with `repo` in `lag-holds.json` also stops the updates of the train. For a private repository, write the hash that the report shows. A local run matches this hash only with the same `RELEASE_TRAIN_HASH_KEY`. The `ruling` is the link to the open item with the reason.

The command is the command line of the procedure `train.ranges` (`ranges-procedure.ts`). Its input and its output are data with a schema. Each call makes a span, a log record and the histogram `release_train.procedure.duration` through the API of OpenTelemetry. The gauge `release_train.ranges` has the count of the ranges by state. The gauge `release_train.ranges.missed` has the count by what they miss. The gauge `release_train.ranges.oldest_repair` has the highest age in days. The command starts no SDK, so it sends nothing by itself.

### The move of api-report

The shared CI has a step that compares the version bump of a pull request with its API change. The step starts `api-report semver`, and api-report has this command since 0.7.0. A new version also writes each report in a new form. So a raise of the range alone fails the check of the reports.

```sh
node packages/release-train/src/bin.ts report-list
node packages/release-train/src/bin.ts report-move --dir ../some-checkout
```

`report-list` reads the lockfile of each repository on its default branch. It lists each repository with a version below 0.7.0. The table also tells what the step does at the pinned commit of the shared CI:

- `fails`: the step fails from the day in the table. The step reads only the exit code of an old api-report.
- `notice`: the step gives a notice and no check.
- `skipped`: the repository gives the shared CI a list of scripts with no `check:api`, so the step does not start. A new api-report does not change that.
- `absent`: the pinned commit has no such step.

`--gate` gives the exit code 1 for an open repository and for a repository with no read. The options `--public-only`, `--also-owner`, `--show-private`, `--json` and `--out <file>` work as in the command `ranges`.

`report-move` moves one checkout with no changes. It makes no commit. It changes no code of a package, but the script of step 3 can:

1. It writes the range `^0.7.3` in each `package.json` that names api-report. `--to <range>` gives another range.
2. It updates the lockfile with the version of pnpm or npm that the repository names. Another version stops the move.
3. It starts the root script `release-train:update` after the install, when the repository has one. The train starts the same script. The move keeps the files of the script and names each one, and a failure of the script stops the move.
4. It builds the packages and writes the reports, with the steps that the train uses for an update of api-report.
5. It restores each tracked file that the build changed, and it names each one.
6. It writes an empty changeset when no public API changes. A repository with no Changesets gets no note.
7. It runs the script `check:api`, as CI does. With no such script, it runs `api-report check`.

The command then compares each old report with its new report. It writes the old report in the new form first. A line that is then equal changed only by the form. White space outside a string is a part of the form, because a new comment in the source leaves a space in the report. Each other line is a real change of the public API.

The table gives two counts for each report. The lines of the form are the new lines that the old report does not have. A real change stays in its own column, also when a line only moves.

A real change with no changeset, or with a bump that is too small, is a finding. The output names the package, its version and the needed bump. A finding and a failed step give the exit code 1. After a failed step, the checkout keeps its changes.

The command does not move these repositories. The output gives the reason, and the checkout stays as it was:

- the repository of api-report itself
- a repository with a specifier that is no version range, for example `catalog:`
- a repository whose root `package.json` does not name api-report, or does not name the version of its package manager

The pull request of the move changes the key of each export. The step of the version bump reads that as a break, so the step warns before its day and fails from it. Merge each move before that day.

The commands are the command lines of the procedures `train.reports.move` and `train.reports.list` (`reports-procedure.ts`). Each call makes a span, the histogram `release_train.procedure.duration` and log records in its trace. A move makes one span for each command, and it counts the moves by status and the findings. A list gives the gauge `release_train.report_repositories` for each state.

### The weekly measure

The function `trainWeek` tells if the packages stay current. It takes the open and the merged pull requests of the train, and it reads no clock. It gives these numbers:

- The count of the open pull requests, their median age and their maximum age. `overLimit` counts each one older than 2 days.
- The count of the repositories with an open pull request.
- The count of the merges in the week, and the median time from the opening to the merge.

An age is null, not 0, when no pull request gives one. `mergedComplete` is false when the search did not give each merge. The function `trainWeekDue` tells if the last measure is a week old.

The command `week` reads the pull requests and gives the measure:

```sh
node packages/release-train/src/bin.ts week --json
```

- `measureTrainWeek` takes the two reads as parameters, so a test or a different source needs no GitHub. `searchTrainPrs` is the read through the search of GitHub.
- The search gives at most 1000 pull requests. `openComplete` and `mergedComplete` are false when there are more.
- A failed read gives the exit code 1 and no numbers. A different account with no token does the same, except with `--public-only`.
- The measure is for the time of the call. A search gives no past state, so the option `--now` gives the exit code 1.
- The options `--also-owner`, `--public-only`, `--json` and `--out <file>` work as in the command `ranges`. The measure has no name of a repository.

The command is the command line of the procedure `train.week` (`week-procedure.ts`). Each call makes a span with one child span for each read, and one log record. The gauges are `release_train.week.pull_requests`, `release_train.week.repositories_behind`, `release_train.week.age` and `release_train.week.merge_time`.

## The gate of a move

A package can move to another repository with its npm name. The command `move-check` examines the release after the move against the last release before it.

```sh
node packages/release-train/src/bin.ts move-check --package @scope/name --from 0.1.8 --to 0.1.9 --repo owner/new-home
node packages/release-train/src/bin.ts move-check --package @scope/name --from 0.1.8 --to out/name-0.1.9.tgz --repo owner/new-home --json --out move.json
```

The move passes only when each line is true:

- Each file of the tarball has the same bytes, except `package.json`. A changed, added or removed file is a fault.
- In `package.json`, only `version`, `repository`, `gitHead`, `homepage` and `bugs` change. The command compares the values, not the order of the keys.
- The `repository` of the new `package.json` names `--repo`. The command reads the `owner/name`, `github:`, https, git and ssh forms.
- The SLSA provenance of the new release on npm names `--repo`.

More rules:

- The command downloads each release from npm and examines its `sha512` integrity. A tarball that does not agree stops the command.
- For a trial before the release, `--to` can name a tarball file. The name of the file ends in `.tgz`.
- npm has no provenance of a file. So the report lists that check as not done.
- `--allow-field <field>` and `--allow-file <path>` accept one more change. Use each option once for each name. The report lists each accepted change.
- The report gives the version, the repository, the integrity and the provenance of each side, the files and the faults. `--json` and `--out <file>` give it as JSON.
- The exit code is 0 on a pass, 1 on a fault or an error, and 2 on a missing option.
- The command does not compare the test results. The new repository starts its tests and its API report in its own CI.

## Stage 3: template sync

The template sync keeps the files from the repository `template` current in each other repository. Each rule is data in `SYNC_RULES` (`src/sync.ts`): an id, a reason and a check that gives the edits. To add a rule, add an object to this list.

- `retired`: the rule deletes each retired file of the template (`RETIRED_FILES` of conventions), for example `.github/workflows/ai-review.yml` and `AI-REVIEW.md`. The rule `retired-files` of conventions breaks on these files, and it has no fix. When a workflow line or a script of `package.json` names a retired file, the file stays and the rule asks for a hand. The rule comes first, so no later rule changes a file that it deletes.
- `pins`: each `uses: <owner>/template/<path>@<sha>` line in `.github/workflows/` moves to the commit of the pins, with the comment `# main`. The commit of the pins is the oldest first-parent commit of `main` with the surface of the head (at most 30 steps back). Thus a docs commit of the template does not change it, and an open sync pull request gets no new push. While a version is in flight, `release.yml` keeps its pins. A version is in flight when npm does not have the version of a `package.json` yet. A pending changeset does not hold the pins: it is a later version. A path that the template does not have stays and goes under "Needs a hand". The pins move only when the surface of a pin changed since its commit. The surface of a shared workflow is its file and the `sparse-checkout` paths of its checkouts of the template. The surface of an action is its folder. Thus a change of the docs of the template moves no pin and starts no CI in each repository. All pins of a repository move together. When the change or the text of a workflow is not known, the pins move. Examples are a compare of 300 files or more, and a checkout with no `sparse-checkout`.
  - The permission gate (`permissions.ts`) examines each move before the push. GitHub refuses a called workflow that asks for more permissions than its caller job grants, and the run stops at its start (`startup_failure`).
  - The gate reads each called shared workflow at the new commit, with its nested calls. It compares the `permissions` of each called job with the `permissions` of the caller job, or else of the caller workflow. `write` covers `read`, and `read-all` and `write-all` set each scope. A called job with no `permissions` gets the block of its file, or asks for nothing.
  - When one called job asks for more, no pin of the repository moves. The rule is held, and each gap goes under "Needs a hand" with the caller job, the called workflow and the missing scopes. The cause of the hold is `permissions`, and an open sync pull request with only these pins closes.
  - A caller with no `permissions` gets the default of the repository, which the train does not read. The gate does not examine such a call. An action (`.github/actions/`) has no permissions.
- `private-names-secret`: each job of a public repository that calls `reusable-ci.yml` passes the secret `CONVENTIONS_PRIVATE_NAMES` (`src/caller-secret.ts`). Without the line, the step `Private names of the change` of the shared CI has no list, and it examines nothing.
  - A job with no `secrets` gets the block after its `uses` line. A job with a block gets one more line at the end of the block. Each other line of the file stays.
  - A job that passes the secret, by name or with `secrets: inherit`, does not change.
  - GitHub refuses a call that passes a secret which the called workflow does not declare. So the rule reads `reusable-ci.yml` at the pinned commit. With an old pin, the line comes in the same pull request as the move of the pin. When the pin does not move, the line waits too, and "Changes that wait" names the job and the old pin.
  - A form that the rule cannot change safely goes under "Needs a hand". Examples are `secrets: {}`, and a file that starts only as a called workflow: its own caller must pass the secret too.
  - The rule reads and writes only the name of the secret. The owner sets its value in each repository. With no value, the step shows "no read" and passes.
- `setup-pnpm`: each step `pnpm/action-setup` in `.github/workflows/` becomes the shared action `setup-pnpm` of the template, at the commit of the pins (`src/setup-pnpm.ts`). The shared action starts the pnpm that it installs, and it tries one more time.
  - The rule deletes `run_install: false`, and a `version` that agrees with the field `packageManager`. It renames `package_json_file` to `package-json-file`.
  - A step that the rule cannot change safely stays and goes under "Needs a hand". Examples are another input, a `version` that does not agree, a step before the checkout, and a step in a composite action.
  - While a version is in flight, `release.yml` keeps its step. The rule does not change a global npm install of pnpm in a script: the conventions check reports it.
- `release-scripts`: when `release.yml` uses `reusable-release-build.yml` at a template commit that contains template#50, the rule deletes `scripts/release/`. When a workflow or a script of `package.json` still refers to `scripts/release`, the folder stays and the rule asks for a hand.
- `template-cli`: when the script `package` starts the copy `packages/cli/`, the rule deletes the copy. It sets the scripts `package` and `template` to the published CLI, and adds the dev dependency `@<owner>/template-cli`. The package manager updates the lockfile, as for an update. The copy stays when its package is not private, or when another file still uses it.
- `coverage`: this rule is for a pnpm repository. A workspace package (or the root) can have a test script that starts Vitest. When that package and the root have no `@vitest/coverage-v8`, the rule adds it to the root dev dependencies. It uses the range of `vitest`. The action `coverage` of the template finds it there. The package manager updates the lockfile. When the packages name different ranges of `vitest`, the rule changes nothing and asks for a hand. It does the same when the range is not a version range (for example `catalog:`).
- `renovate-day`: a repository with the shared Renovate preset gets its own weekday in the `schedule` of `renovate.json`. With no such file and no `renovate.json5`, the rule changes `.github/renovate.json`. Thus the weekly Renovate pull requests of all repositories do not wait for the same runners.
- `callers`: a `release.yml` that does not use `reusable-release-build.yml`, or a `ci.yml` that does not use `reusable-ci.yml`, goes under "Needs a hand". This rule changes nothing.
- `site-config`: a repository that deploys a site with `reusable-pages.yml` gets the form of the rule `site-check-in-ci` of conventions.
  - The site values of the call go into `.github/site.json`, and the call gives none.
  - The deploy workflow does not start on `pull_request` or `pull_request_target`.
  - A new job of `ci.yml` uses `reusable-pages-check.yml` with `contents: read`, and `CI OK` needs it. A `ci.yml` with no `CI OK` gets one, with the action `gate-summary`.
  - The new job is `site`. When `ci.yml` has a job `site` of its own, the new job is `site-check`, and the old job stays.
  - The rule compares the config of the file with the config of the old inputs (`resolveSiteConfig`). When they differ, the rule changes nothing.
  - The move waits while the root `package.json` gives `@mark1russell7/conventions` before 0.42.0. The rule `roadmap-parses` of those versions reads the roadmap only in the Pages workflow, so after the move it fails each pull request. The update of the conventions check ends the wait.
  - A form that the rule cannot change safely goes under "Needs a hand". Examples are an expression of the workflow in a site value, a `ci.yml` with no `CI OK` and a job `ci-ok`, and two deploys.
- `spaces`: a repository with a `.dependency-cruiser.ts` gets its import policy from the spaces of canon (`src/spaces.ts`). A space is a set of repositories with the same guards.
  - The run reads the policies from `https://metrograph-labs.github.io/canon/data/spaces.json`. With no policy of the repository, the rule changes nothing. When the site does not answer, the rule waits, and an open pull request stays open. A policy with a wrong form goes under "Needs a hand".
  - The policy goes into `spaces.json` at the root. The config gives it to the option `spaces` of `boundaries()`. The check of the boundaries then refuses an import from a space with fewer guards, unless a vet permits the exact version.
  - The rule waits while the lockfile has `@mark1russell7/boundaries` before 0.4.2. Those versions do not have the option.
  - The rule holds while a workspace package has a run-time dependency that the policy refuses. Each such dependency goes under "Needs a hand". Canon gets a vet of the version, or the package loses the dependency. A refused dev dependency does not hold the rule. When a source file imports it, the check of the pull request is red.
  - A config with two calls of `boundaries()`, or with its own value of `spaces`, goes under "Needs a hand".

A rule writes a JSON file in the layout of Prettier, so the check `prettier --check` of the repository passes on it (`formatJson`). It keeps the indent and the line ends of the file. `package.json`, `package-lock.json` and `composer.json` get the layout of `JSON.stringify`, as with the parser `json-stringify` of Prettier. In another JSON file, an array goes on one line when it has no object and fits in the `printWidth`. The `printWidth` comes from the Prettier config of the repository, and it is 80 when no config sets it.

### The kept answers

The workflow also keeps the answers of the GitHub API from one run to the next in the Actions cache (`--kept train-kept.sealed`, `src/kept.ts`). Most GET requests of a run read files and lists that did not change since the run before.

- A GET of the API sends the validators of its kept answer (`If-None-Match`, `If-Modified-Since`). When the resource did not change, GitHub answers 304, and the run reads the kept body. GitHub does not count a 304 against the rate limit.
- The store and the conditional fetch come from `polite-crawler/api` (`keptFetch`, `keptStore`, `sealKept`, `openKept`). The kept fetch is between the guard and the meter, so the meter counts each real 304 (`notModified` of each route).
- The need of a run does not count the answers 304, because GitHub does not count them.
- Some GET answers are fixed by a full commit SHA in the URL (`pinnedToCommit`). These are a blob, a tree or a commit by its SHA, a compare of two SHAs, and a file with `ref=<sha>`. When such a GET has a kept answer, it sends no request, not even a conditional one. The status and the check runs of a commit change, so they are not pinned. The log of the run gives the count of these answers.
- The run reads each `package.json`, `pnpm-workspace.yaml` and lockfile by the SHA of its blob (`git/blobs/{sha}`), not by the branch. The SHA comes from the tree of the default branch. So a file that did not change since the run before costs no request. Each file is also the file of the tree that the run read. A file that is not in the tree costs no request. The test "the reads of the files of a tree" holds this gate: a second run over an unchanged fixture sends no read of a file.
- The cache of this public repository can be read by others, and a kept answer of a private repository holds its body. So the file is sealed with AES-256-GCM. The key comes from the secret `RELEASE_TRAIN_KEPT_KEY` by HKDF with the label `release-train-kept/1`. The workflow gives it the value of `RELEASE_TRAIN_HASH_KEY`: the label gives the seal a key of its own.
- After a complete run, the store has only the answers that the run used. A run that stopped early (a stop of the gate or the guard, `--only`, an error) also keeps the answers of the run before.
- A missing file, a file that does not open, or a secret with fewer than 16 bytes does not stop a run. The run writes a note in the log and reads each answer in full.

The rules do not change the repository `template`. Each repository gets one branch `release-train/template` and one pull request with the label `release-train`, apart from the update pull request. The body tells each change and its reason, the changes that wait, and the problems that need a hand. The fingerprint in the body stops a push when the changes are the same. It covers the text of each change, the content of each written file and each removed path. Thus a new content, for example from a fix of the train, gives a new build of the open pull request. CI, the label `release-train:blocked`, the merge on green and the close follow the rules of the update pull request.

GitHub refuses a change to a workflow file from an App without the permission Workflows: write. Until the App has this permission, the rules `pins`, `private-names-secret` and `release-scripts` wait. The rule `retired` also waits when it deletes a workflow. The pull request and the summary tell "The change waits for the Workflows permission of the App." The other rules work. The run does not fail.

- `--no-sync` turns off the template sync.
- `--state <file>` reads the state of the train at the start of the run and writes it at the end.
- `--kept <file>` opens the sealed kept answers at the start of the run and seals them at the end. The secret is `RELEASE_TRAIN_KEPT_KEY`.
- `--workflows auto|yes|no` tells if the App can change workflow files. With `auto` (the default), the train tries, and when GitHub refuses the push, it pushes again without the workflow changes.
- `plan` lists the sync actions of each repository and the count for each rule.

## The version fix

An automated dependency update can change the shipped files of a package and keep a version that npm has. Then the release check of the template fails with "The release skips a version that is on npm". In a repository with Changesets, the changeset check fails. The command `version-fix` adds the missing PATCH (`src/version-fix.ts`).

```sh
node packages/release-train/src/bin.ts version-fix --owner <owner> --author "<name> <email>" --dry-run
```

- The command reads the open pull requests of each repository of the token. It acts only on the Renovate groups `npm-patch`, `npm-minor`, `npm-dev-minor` and `lock-file-maintenance`, and on an update of the train that is not a breaking adoption. A 0.x minor update, a major update, the template sync and a pull request of a person stay as they are.
- It acts only when CI of the head is complete. Each failed check must give the message of the release check or of the changeset check, or only the results of other jobs. When the annotations of a job give only its last line, the command reads the log of the job. Each other error stops the fix.
- A repository with `.changeset/config.json` gets one patch changeset. Another repository gets the PATCH of the version on npm in `package.json`, and a section in `CHANGELOG.md` when the file exists. The `version` script of the package starts, as for a release of the cascade. The command refuses a PATCH that npm has, or a PATCH that is not greater than the `latest` version on npm.
- On the branch `renovate/lock-file-maintenance`, a failed `check:api` does not stop the fix. The command builds the packages and writes the API report again with `api-report update`. The report goes into the commit of the PATCH, with each reference page of `apiReport.pages`.
- The report goes into the commit only when it differs in generated names, for example `Rect` and `Rect$1` (`onlyGeneratedNames`). Each report must declare its form of the name, or the two forms must have a number. Each old name must have one new name in the full file. A removed export, a new export or a changed declaration is a change of the API. Then the command commits nothing, also no PATCH, and the check stays red for a person.
- A failed build and a failed `api-report update` also stay for a person. A failed install does not, and the next run tries it again.
- A comment on the pull request tells the cause and names the head. The next run reads the comment and does not build that head again. To start the build again, remove the comment.
- The fix is one commit of the App on the head branch, pushed with no force. Its message has one trailer line for each package (`Release-Train-Version-Fix:`). A second run reads the trailers in the commits of the pull request and does not raise a version two times. When the head has a new commit, the command does nothing.
- When the train builds its branch again, the update keeps each fix of the head commit. It keeps a version while the default branch has the old version and npm does not have the new one. Thus the next run does not push the branch back without the fix. The body of the pull request shows the fix under "Version fix".
- The command writes one log line for each open pull request. It gives a private repository only as a hash, with no package name and no detail.

### The summary forms

A summary job of the template (a job with a name that ends in " OK") writes one error line for each job that did not pass. The version fix reads such a line as the result of another job. The table `SUMMARY_FORMS` (`src/summary-forms.ts`) has one row for each error form of a summary job, with its kind:

- `result`: the result of another job. The version fix continues.
- `fault`: a fault of the summary job. The version fix stops.

The template is the one source of the forms. The command `summary-forms` reads the forms from GitHub, at one commit of `main` of the template:

```sh
node packages/release-train/src/bin.ts summary-forms --owner <owner> --gate
```

- It reads each workflow with `parseWorkflow` of `@mark1russell7/conventions`, and the summary job that `summaryJob` of the conventions check writes.
- It reads each action of the template that a summary job uses, and the jq files of the action.
- With `--gate`, it fails on a form with no row, on a part that it cannot read, and on a read with no form.
- The job `summary-forms` of `lag.yml` runs it each day. When it fails, add a row for the new form to `SUMMARY_FORMS`.

## The train workflow

`train.yml` starts every 30 minutes, on a manual start and on the `released` event of `repository_dispatch`. It makes a token of the GitHub App `mark1russell7-release-train` with `actions/create-github-app-token`. Pull requests with that token start CI in the repositories.

- Only `git clone`, `git fetch` and `git push` get the token of the App. The package managers, the scripts of the repositories and the other git commands get no token.
- The train removes each variable with `TOKEN`, `SECRET` or `_KEY` in its name from the environment of each command. It also removes the settings `RELEASE_TRAIN_*`.
- A script of a repository gets the repository, the commit, the branch and the folder of its clone in `GITHUB_REPOSITORY`, `GITHUB_SHA`, `GITHUB_REF` and `GITHUB_WORKSPACE`. It gets no file of the job of the train: no `GITHUB_ENV`, `GITHUB_PATH`, `GITHUB_OUTPUT` or `GITHUB_STEP_SUMMARY`.
- A manual start has the inputs `dry-run` (default true), `only`, `cascade` and `urgent`. Give only public names to `only`, `cascade` and `urgent`, because GitHub shows the inputs.
- The schedule and `repository_dispatch` change repositories only when `LIVE` in `train.yml` is `"true"`. It is `"true"` since 2026-10-25. Set it to `"false"` to stop the train.
- The log, the step summary and the artifact `apply` give each private repository only as a count or a hash. The run also masks each private name in the log.
- The hash uses the secret `RELEASE_TRAIN_HASH_KEY`, a separate random key. In Actions, the run stops when the key is empty. It also stops on a PEM private key.
- After `apply`, the step "Version fix" starts `version-fix` with the same dry-run rule and `only`. A failure of this step does not stop the run.
- After `apply`, the step "Wait for a release" waits up to 15 minutes for a version in flight.
- `CASCADE` in `train.yml` gives the value of `--cascade`.
- The run starts release workflows only when `RELEASE_DISPATCH` in `train.yml` is `"true"`.
- The run does the template sync only when `SYNC` in `train.yml` is `"true"` (the default). The step "Check the Workflows permission of the App" asks for a token with the permission Workflows: write, and gives `--workflows yes` or `--workflows no` to `apply`.
