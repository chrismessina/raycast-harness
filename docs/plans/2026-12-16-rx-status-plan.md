# `rx status` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `rx status` lists every open item across Chris's extensions with its goal, stage and who has the next step. `rx post-merge` records when a cleanup is complete, so merged PRs drop off.

**Architecture:** One new command module (`src/commands/status.mjs`) over three small `src/status/` modules: config, local facts and GitHub facts. A pure board module turns facts into rows and sections. `rx post-merge` gains a shared destination resolver, a seventh check (`post-merge-record`) and a record module that status reads. Output goes through the existing results protocol. There is no new renderer.

**Tech Stack:** Node ESM, `node:test`, git CLI through `src/git.mjs`, GitHub through `src/pr/transport.mjs`.

**Spec:** `/Users/messina/Developer/GitHub/chrismessina/raycast-harness/docs/plans/2026-12-15-rx-status-spec.md` (v2.3, Codex PASS, Chris's answers at the end). Executors read both files.

## Global Constraints

- No `git add` / `commit` / `stash` / `checkout` / `restore` outside each task's own commit step. Commits are 1Password-signed; never `--no-gpg-sign`.
- US English in code, docs and messages.
- Each command's `docs/commands.md` section is written first (docs/commands.md §3 step 1).
- Every emitted check id is declared in `spec.checks`.
- `rx status` writes nothing; only `--setup` writes, and only `fleet.json`.
- Status's git calls pass `env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }`.
- Status reads repo state only through `repoStatePathReadOnly`.
- Text rows join fields with ` · `. Line breaks and control characters (`/[\u0000-\u001f\u007f]+/g`) become one space in every displayed field. `data.rows` keeps the raw values.
- ICEBOX threshold: more than 7 days (`> 7 * 86_400_000` ms). Closed-PR window: 30 days.
- Gates before every commit: `node --test <the task's test files>`, `npm run typecheck`, `npm run lint`. tsc and lint run unproxied (rtk config excludes them).

## Review Focus

1. **A monorepo checkout** (a parent with `extensions/<slug>` children, e.g. the sparse clone). Dirty and ahead are scoped to the extension directory (`-- .`), not the whole repo. Test in Task 4.
2. **A branch with no upstream.** It is not "ahead"; a dirty tree or a `{PR_MERGE_DATE}` entry still makes it Working. Test in Task 4.
3. **A PR whose files span more than 100 paths.** The GraphQL `files` page says `hasNextPage`, and the rest come from REST `pulls/<N>/files`. A slug past the first page is never dropped. Test in Task 5.
4. **A PR touching no `extensions/<slug>/` path** (repo tooling) or two slugs. The row's slug is `(none)` or `a+b`. A merged one never gets a guessed `--root`. Test in Task 6.
5. **Clock edges.** Exactly 7 days is not ICEBOX. Activity in the future (clock skew) counts as now. Test in Task 6.

---

### Task 1: post-merge, the shared destination and the re-run push fix

**Files:**
- Modify: `src/post-merge/push.mjs`
- Test: `test/post-merge.test.mjs`

**Interfaces:**
- Produces:
  - `resolveDestination({ top, branch }) → Promise<{ source: "upstream" | "landing", remote: string, url: string, ref: string, base: string | null } | { problem: string }>`.
    - **`upstream`** (`branch.<b>.remote` set and not `.`, `branch.<b>.merge` set): that remote's single push URL and the merge ref; `base` null.
    - **`landing`** (no upstream): the first of `main`/`master` (not `branch`) whose `.remote` is set and not `.` and whose merge ref starts with `refs/heads/`, whatever the ancestry. `base` is that local branch; `ref` is its merge ref, whose name can differ from `base`.
    - **Problems:** several push URLs or none, a `pushInsteadOf` rewrite, an ambiguous URL (`unambiguousUrl`), or no eligible base.
  - `planPush` keeps its signature. Its upstream path calls `resolveDestination` and maps each problem to the WARN message it prints today (src/post-merge/push.mjs:77–94), so every pinned message stays.
  - `landingHint` keeps its own base selection, ancestry check, N/A messages and printed commands. It does not validate push URLs, and a landing destination never authorizes a push. Only Task 2's completion test reads `source: "landing"`.

- [ ] **Step 1: Write the failing tests** in `test/post-merge.test.mjs`:
  - `"post-merge-push: a re-run after the push (remote tip = the cleanup commit) is PASS already pushed"`. Run once for real, run again. `by["post-merge-push"].verdict === "PASS"` and its message starts with `already pushed`.
  - `"resolveDestination: pushurl differs from url → the push URL"`. Set `remote.origin.pushurl` to a second bare repo; `url` equals that path.
  - `"resolveDestination: two push URLs → problem"`.
  - `"resolveDestination: no upstream, main tracks origin → landing, origin's URL and main's merge ref"`.
  - `"resolveDestination: no main, master tracks origin/trunk → landing, base master, ref refs/heads/trunk"`.
  - `"resolveDestination: landing remote with two push URLs → problem; the landing hint's N/A message is unchanged"`.
- [ ] **Step 2: Run** `node --test test/post-merge.test.mjs`. Expected: these 4 tests FAIL (the first reports `has moved past this branch`; the others have no export).
- [ ] **Step 3: Implement** `resolveDestination` and route both paths through it.
  - In `planPush`, a `tip` that equals `cleanup` (non-null) returns `{ verdict: "PASS", message: "already pushed: <url> <ref> is <sha7>", target: null }`.
  - In `run`, a PASS with `target: null` is recorded as is and nothing is pushed. The condition at `src/commands/post-merge.mjs:174` already does this.
- [ ] **Step 4: Run** `node --test test/post-merge.test.mjs`. Expected: all pass. The existing exact-message tests (no-upstream N/A, the landing commands at test/post-merge.test.mjs:997–1048, the WARNs) pass unedited.
- [ ] **Step 5: Commit** `rx post-merge: one destination resolver; a re-run after the push is already pushed`.

### Task 2: post-merge, the cleanup record

**Files:**
- Create: `src/post-merge/record.mjs`
- Modify: `src/commands/post-merge.mjs` (STEPS, `spec.checks`, `spec.state`, `spec.data`, header comment lines 14–21, `run`)
- Modify: `docs/commands.md` (§ rx post-merge: replace "It writes no repo state of its own…" with the record, add the check and data key), `docs/guide.md` (the note that `FETCH_HEAD` is overwritten), `CHANGELOG.md`
- Test: `test/post-merge.test.mjs`

**Interfaces:**
- Consumes: `resolveDestination` (Task 1); `PathPlan.repoPath` and `PathPlan.post.blob` (src/post-merge/decide.mjs).
- Produces:
  - `RECORD_DIR = "post-merge"`
  - `recordPath(root, n) → Promise<string>`: `repoStatePath(root, "post-merge", \`${n}.json\`)`. That creates only the rx base directory; `writeJsonAtomic` creates `post-merge/`.
  - `readRecord(root, n) → Promise<{ pr, mergeCommit, outcome: "complete", at } | null>`. Read-only: it uses `repoStatePathReadOnly`, returns null when absent, and throws `RxError` id `input` when malformed.
  - `writeRecord(root, rec)` (via `writeJsonAtomic`); `removeRecord(root, n)` (`rmSync` with `force`, read-only path, a no-op when absent).
  - `destinationHolds({ top, dest, rows }) → Promise<{ holds: true } | { holds: false, why: string }>`.
- New check: `"post-merge-record": { description: "the destination branch holds raycastbot's merged content for every rewritten file, recorded as complete", levels: ["PASS", "N/A", "ERROR"] }`. It is appended to `STEPS` in src/commands/post-merge.mjs **and** to the test file's own six-element `STEPS` (test/post-merge.test.mjs:29), which `pm()` checks; update the helper's comment to seven.
- New data key: `record: "{ outcome: \"complete\", at } | null"`.

- [ ] **Step 1: Write the failing tests** (spec Tests §8, one `test()` each):
  - `"post-merge-record: a real run that pushes writes complete"`. Assert `readRecord(fx.root, N)` gives `{ pr: N, mergeCommit: MERGE, outcome: "complete" }`, and the record check is PASS.
  - `"post-merge-record: a dry run writes nothing"`. The record check is N/A `dry run writes no record`; the file is absent.
  - `"post-merge-record: a stopped run removes a stale record"`. Pre-write a record; use a fixture where adopt FAILs (`upstream` differs). The file is gone and the check reads `not reached: …`.
  - `"post-merge-record: a refused push leaves no record; the retry after it lands writes complete"`.
  - `"post-merge-record: no upstream, landing commands run by hand → the next run writes complete"`. Build it as the existing landing test does (test/post-merge.test.mjs:997): a registered key, a seeded bare remote that `main` tracks, then switch to an untracked feature branch. Run, execute both printed commands, run again.
  - `"post-merge-record: monorepo compares extensions/alpha/CHANGELOG.md"`. Fixture `mono: true`, plus a remote whose root `CHANGELOG.md` holds the post content and whose `extensions/alpha/CHANGELOG.md` does not → no record.
  - `"post-merge-record: no rewrites → complete without a fetch"`. Remove the bare repo first; it still passes.
  - `"post-merge-record: a fetch failure → N/A, no record"`.
  - `"post-merge-record: the fetch moves no ref and creates no tag"`. Set `remote.origin.fetch`; tag the remote; compare `for-each-ref` before and after.
  - `"post-merge-record: two push URLs → N/A can't check the destination"`.
  - `"post-merge-record: a record write failure is ERROR under post-merge-record, and each of the seven ids is reported once"`. Make `post-merge` in the rx state dir a regular file.
- [ ] **Step 2: Run** `node --test test/post-merge.test.mjs`. Expected: every test FAILs at `pm()`'s `post-merge-record reported once` assertion (the command does not emit it yet).
- [ ] **Step 3: Implement.**
  - **`destinationHolds`** runs `git -c maintenance.auto=false -c gc.auto=0 fetch --no-tags --no-recurse-submodules --refmap= <url> <ref>` (`allowFail`; nonzero → `{ holds: false, why: "fetch failed: <stderr line 1>" }`). Then `git rev-parse --verify --quiet FETCH_HEAD:<repoPath>` for each row, comparing with `row.post.blob`.
  - **`run` gets one tail.** Every return after step 6 starts goes through a `settle(rows)` closure, which first sets `current = "post-merge-record"` so a throw inside it is reported under that id, not as a second push result:
    - under `--dry-run`: N/A, write nothing;
    - with no rows (no rewrites): write the record and PASS `complete (nothing rewritten)`;
    - when `resolveDestination` returns a problem: `removeRecord`, then N/A `can't check the destination: <problem>`;
    - when `destinationHolds` holds: `writeRecord`, then PASS `complete: <url> <ref> holds every rewritten file`;
    - otherwise: `removeRecord`, then N/A `not complete: <why>`.
  - **Early stops and the catch block** call `removeRecord` before `done(…)`, only on a real run and only once the PR number is known. Hoist `let n = null` above the `try` so the catch can see it. Wrap that removal in its own try/catch that ignores a failure, so it never replaces the original result. `done` then reports the record check as not reached.
  - **`spec.state`:** replace "writes no repo state of its own" with "writes repo/post-merge/<N>.json when the destination holds the cleanup, and removes it otherwise; the check fetches one ref, writing FETCH_HEAD and objects only".
  - **`spec.network`:** add "git fetch of the destination ref".
- [ ] **Step 4: Run** `node --test test/post-merge.test.mjs`, then the full `npm test`. Expected: all pass.
- [ ] **Step 5: Commit** `rx post-merge: record a complete cleanup when the destination holds it`.

### Task 3: `rx status --setup` and the fleet config

**Files:**
- Create: `src/status/fleet.mjs`, `src/commands/status.mjs` (spec plus the `--setup` path only)
- Modify: `docs/commands.md` (new `### rx status` section with the full contract from the spec: usage, root `none`, network, state, data, checks), `docs/guide.md` (a short "Where are we?" paragraph), `CHANGELOG.md`
- Test: `test/status.test.mjs`

**Interfaces:**
- Produces:
  - `fleetPath() → string`: `join(xdgBase("XDG_CONFIG_HOME", ".config"), "raycast-harness", "fleet.json")`.
  - `readFleet() → { parents: string[] } | null`: null when absent. Malformed JSON, or a value without a string array `parents`, throws `RxError` id `input` naming the path.
  - `updateFleet({ add: string[], remove: string[] }) → { parents: string[], path: string }`. It resolves each `--add` to an absolute path, and an `--add` that is not a directory is `ArgError`. It dedupes by realpath, keeps the given order, and writes with `writeJsonAtomic`.
  - `spec`:
    - `name: "status"`, `root: "none"`;
    - flags `--ext <slug>`, `--setup` (boolean), `--add`/`--remove` (`repeat: true`);
    - checks `status-scope`, `status-you`, `status-claude`, `status-others`, `status-reviews`, `status-icebox`, `status-github`, `status-local`, `status-setup`.
- `--add`/`--remove` without `--setup`, or `--setup` without either, is `ArgError` (the `rx mcp setup` pattern, src/commands/mcp.mjs:241–245).

- [ ] **Step 1: Write the failing tests** (spec Tests §1), under `withConfig`:
  - `"status --setup: two adds and a remove write fleet.json and print it"`
  - `"status --setup: a malformed fleet.json is ERROR input"`
  - `"status: --add without --setup is ERROR args"`
- [ ] **Step 2: Run** `node --test test/status.test.mjs`. Expected: FAIL `unknown command status`.
- [ ] **Step 3: Implement** `fleet.mjs` and the `--setup` branch of `run`. It emits PASS `status-setup` with message `saved <path>` and one detail per parent. Without `--setup`, `run` emits N/A `status-scope` `not built yet` (Task 6 replaces it).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `rx status --setup: the folders rx status scans`.

### Task 4: Local facts

**Files:**
- Create: `src/status/local.mjs`
- Test: `test/status-local.test.mjs`

**Interfaces:**
- Consumes: `readFleet` (Task 3); `readRecord` (Task 2); `readPublication`/`PUBLICATION_FILE` (src/publication.mjs); `parseChangelog`/`PLACEHOLDER` (src/changelog/parse.mjs).
- Produces:
  - `discover({ parents, cwd }) → Promise<{ checkouts: Checkout[], errors: string[] }>`.
    - It scans each parent's immediate children, plus the extension `resolveRoot({ cwd })` (src/root.mjs) finds for `cwd`, when it finds one (its `RxError` means none), and collapses duplicates by realpath.
    - A child whose `package.json` exists but won't parse produces an error string naming the path, never a skip.
  - `Checkout = { slug, path, description: string | null, changelogTop: { title, date } | null, dirty: boolean, ahead: boolean, lastActivityAt: string | null, publicationPr: number | null, records: Set<number> }`.
  - `records(path) → Set<number>`: the PRs with a readable `complete` record in `post-merge/`.
  - The Working fact: `dirty || ahead || changelogTop?.date === PLACEHOLDER`.
- Git, from the checkout directory, scoped with `-- .`:
  - dirty: `status --porcelain -z -- .`;
  - ahead: `rev-list --count @{u}..HEAD -- .` (no upstream → false);
  - last commit: `log -1 --format=%cI -- .`;
  - the changed files' mtimes from the porcelain paths.

- [ ] **Step 1: Write the failing tests** (spec Tests §2, §9, Review Focus 1–2):
  - `"discover: one level deep, slug from package.json, symlink duplicate collapsed"`
  - `"discover: an unparseable package.json is an error naming its path"`
  - `"discover: a monorepo extension's dirty state is scoped to its directory"`. Dirty a sibling extension; the target stays clean.
  - `"discover: no upstream → not ahead; a {PR_MERGE_DATE} top entry is Working"`
  - `"discover: reads complete records and the publication PR"`
  - `"discover: leaves .git byte-identical"`. Unlike post-merge's `snapshot()`, which skips `.git`, this walks `.git` recursively (names and bytes, pre-existing rx state included, e.g. a seeded `post-merge/<N>.json` and `publication.json`).
- [ ] **Step 2: Run** `node --test test/status-local.test.mjs`. Expected: FAIL (no module).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `rx status: local checkout facts`.

### Task 5: GitHub facts

**Files:**
- Create: `src/status/github.mjs`
- Test: `test/status-github.test.mjs`

**Interfaces:**
- Consumes: `transport()` (src/pr/transport.mjs): `getJson("user")` for the login, `graphql`, and `getJsonPages` for overflow files.
- Produces:
  - `readGithub({ now, publicationPrs: number[] }) → Promise<{ authored: Pr[], inbound: Pr[], errors: string[] }>`.
  - `Pr = { number, title, url, author, state: "OPEN" | "CLOSED" | "MERGED", isDraft, reviewDecision: string | null, updatedAt, mergedAt: string | null, mergeCommit: string | null, slugs: string[] }`.
  - `slugs` holds the distinct `extensions/<slug>/` first segments, sorted.
- Three GraphQL `search(type: ISSUE, first: 50, after:)` queries, each paged to `hasNextPage: false`:
  - authored open: `repo:raycast/extensions is:pr author:<login> is:open`;
  - authored closed: `… is:closed closed:>=<now − 30d, YYYY-MM-DD>`;
  - inbound: `repo:raycast/extensions is:pr is:open review-requested:<login>`.
- Each node selects `number title url state isDraft reviewDecision updatedAt mergedAt mergeCommit{oid} author{login} files(first:100){pageInfo{hasNextPage} nodes{path}}`. A `hasNextPage` on files triggers `getJsonPages("repos/raycast/extensions/pulls/<N>/files?per_page=100")`.
- `publicationPrs` not already seen are read with GraphQL `repository(owner:"raycast", name:"extensions") { pullRequest(number: $n) { …same fields… } }`, with the same file paging, so they map to `Pr` exactly like search nodes.
- A failing query adds an error string (`authored search: <message>`), and that query contributes no rows. A failing login read fails all three.

- [ ] **Step 1: Write the failing tests** with a fake transport keyed by query string:
  - `"readGithub: pages every search to the end"`
  - `"readGithub: a PR with 101 files reads the rest over REST and keeps the second slug"` (Review Focus 3)
  - `"readGithub: an authored search failure drops only its rows"`
  - `"readGithub: a publication PR older than 30 days is read by number, with its files"`
  - `"readGithub: the closed search's date is now − 30 days"` (pins the `closed:>=` qualifier for a fixed `now`)
- [ ] **Step 2: Run** `node --test test/status-github.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `rx status: GitHub facts`.

### Task 6: The board and the command

**Files:**
- Create: `src/status/board.mjs`
- Modify: `src/commands/status.mjs`
- Test: `test/status-board.test.mjs` (pure), `test/status.test.mjs` (end to end)

**Interfaces:**
- Consumes: Tasks 3–5.
- Produces:
  - `buildRows({ checkouts, authored, inbound, now }) → Row[]`.
  - `Row = { slug, slugs: string[], goal, goalSource: "pr-title" | "changelog" | "description" | "missing", item: "inbound" | "authored" | "local", stage, pr: number | null, owner: "Chris" | "Claude" | "Raycast team", action, checkout: string | null, lastActivityAt: string | null, section: "you" | "claude" | "others" | "reviews" | "icebox" }`.
  - `slug` is the display value (`a+b`, `(none)`); `slugs` is the PR's membership (a Working row has one). `--ext <x>` keeps rows whose `slugs` include `x`.
  - `clean(s: string) → string`: the control-character rule from Global Constraints.
  - `rowText(row, now) → string`, in the spec's row format. Age (`· 9d`) is shown for merged, review and icebox rows.
- The stage table, the checkout-count table and the copy come verbatim from the spec (sections "Rows" and "Which checkout").
  - Stage precedence for an open authored PR: `CHANGES_REQUESTED` → Changes requested, else `isDraft` → Draft, else Waiting on review.
  - A merged PR is a row unless any checkout with one of its slugs has a record for it in `records`.
  - A PR with zero slugs or several gets no `--root`. Its action says `Chris → pick the checkout` when several checkouts match, and `find or clone` when none do.
  - A checkout is Working only when no open authored PR names its slug.
- `lastActivityAt` is the newest of the PR's `updatedAt` and, when exactly one checkout matches, its local activity. A future time counts as `now`. Null keeps the row out of ICEBOX.
- `run` (no `--setup`):
  1. `const now = clock()` once (the `_setNowForTests` hook). `readFleet`, then `discover`, then `readGithub({ now, publicationPrs })` with the checkouts' publication PRs.
  2. `buildRows({ …, now })`.
  3. `--ext` filters by slug.
  4. Results, in this order:
     - `status-scope` (PASS; the spec's scope line, `partial` when any error);
     - the five sections (PASS with rows as details, `{ text: rowText(row, now) }`; N/A when empty, with the spec's empty and partial wording);
     - `ERROR status-github` / `ERROR status-local` per error list.
- With no fleet config, `status-scope` carries the setup hint as a detail.
- `data = { rows, partial: boolean, configured: boolean }`.
- `--ext` adds a detail line per row: `goal from <goalSource>; checkout <path>; record <yes/no>; last activity <iso>`.
- Exported test hook: `_setNowForTests(fn | null)`.

- [ ] **Step 1: Write the failing tests:**
  - `test/status-board.test.mjs`: one test per stage-table row (spec Tests §3), checkout counts 0/1/2 (§5), two items for one extension (§4), ICEBOX at exactly 7 days and at 8 days, merged and review rows at 30 days staying put, unreadable activity staying put (§6), a future timestamp, a zero-slug merged PR (Review Focus 4–5), a PR touching `a` and `b` appearing under both `--ext a` and `--ext b` with no `--root`, a merged row 9 days before a fixed `now` printing `· 9d`, and `clean` on `"a|b\nc\u0007d"` → `"a|b c d"`.
  - `test/status.test.mjs`: the partial read (§7: authored search fails → exit 2, inbound and Working rows remain, every section `(partial)`, an empty CLAUDE reads `none found (partial)`); no config → GitHub rows plus the hint, exit 0; the text/md/json parity with a title containing `|` and a newline (§10); `--ext brew` shows only brew rows plus the source lines; a full `rx status` run leaves each fixture checkout's `.git` (recursive bytes, rx state included) unchanged (spec Tests §9).
- [ ] **Step 2: Run** `node --test test/status-board.test.mjs test/status.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the two files, then `npm run check`. Expected: PASS.
- [ ] **Step 5: Run it for real** on Chris's machine: `rx status --setup --add /Users/messina/Developer/GitHub/chrismessina`, then `rx status`. Paste the raw output into the handoff. That is evidence, not "done".
- [ ] **Step 6: Commit** `rx status: where every open item stands and who moves next`.

### Task 7: The `fleet-status` skill

**Files:**
- Create: `/Users/messina/Developer/GitHub/chrismessina/raycast-extensions-skills/plugins/raycast-extensions/skills/fleet-status/SKILL.md`
- Modify: that plugin's skill index, if it lists skills (check `README.md` and the plugin manifest first).

- [ ] **Step 1:** Write SKILL.md:
  - **Frontmatter `description`** fires on "where are we", "what's next", "status of my extensions" and "rx status". It does NOT fire on a single PR's review loop (that is `raycast-pr-loop`).
  - **Body:** the spec's seven steps, with step 6 as amended on 2026-12-16 (Claude takes the step and Codex reviews it; Codex implements only on request).
- [ ] **Step 2:** Have Claude run the skill end to end against the real board from Task 6 Step 5, and paste its reply.
- [ ] **Step 3: Commit** in that repo: `fleet-status: talk through rx status and dispatch the next step`.

### Done-point

After Task 7, run `codex-gate`: a FIRST round over the branch diff from `ab132e3`, with seams named:
- post-merge record ↔ status reader;
- `resolveDestination` ↔ `planPush`/`landingHint`;
- local ↔ GitHub slug join;
- board ↔ renderers.

Then a WIDE round on the final revision. Hand Chris the hands-on steps; only he says done.
