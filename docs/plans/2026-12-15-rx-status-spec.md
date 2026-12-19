# `rx status`: spec v2

Status: draft v2.3 for Chris, 2026-12-15. This rewrites r4, which passed Codex review but was too complicated ("a little bit complicated for me"). Co-designed with Codex (`task-mxpjvxzn-uwin5g`). Codex's DESIGN review of v2 (`task-mxpk18ww-kedynq`) returned PATCH V1–V9; the recheck (`task-mxpk61oc-1735cz`) returned PATCH on cleanup completion and text sanitizing, both applied here (cleanup by a class-removing ruling). The ruling's own DESIGN round (`task-mxpk9ecy-aafshu`) returned PATCH on destination identity, path mapping and fetch bounds, applied. Recheck (`task-mxpkctkt-vcvrxe`): **PASS**. Chris answered the open questions on 2026-12-16 (end of this file). Implementation plan: `docs/plans/2026-12-16-rx-status-plan.md`. It replaces `2026-12-15-rx-steward-spec.md`.

## What it is for

Chris has many extensions in flight and loses track of what each one was for. `rx status` lists what's open: **what we're trying to achieve, where it is, and who has the next step: Chris, Claude, or someone else.** The `fleet-status` skill turns that into a conversation ("here's where we are, here's the next step") and dispatches Claude or Codex when Chris says go.

`rx status` reports facts and never judges. It does not decide whether work is ready to ship, whether a payload is stale, or whether cleanup is complete. Those judgments belong to `rx gates`, `rx stale` and `rx post-merge`. Ignoring that rule is why the steward got REDESIGN three times.

## Usage

```
rx status                            # everything open
rx status --ext <slug>               # one extension, in detail
rx status --setup --add <dir> [--add <dir>…] [--remove <dir>…]   # which folders to scan
```

- Root rule: `none`. The command works the same from any directory.
- `--setup` is a flag, not a subcommand, because rx's argument parser requires a subcommand whenever a command declares any (docs/commands.md §1, Arguments).
- `--add` and `--remove` are declared `repeat: true`. The storage and the add/remove behavior follow `rx mcp setup`.

## Where the work comes from

**Local folders.**
- Config file: `$XDG_CONFIG_HOME/raycast-harness/fleet.json` (default `~/.config/raycast-harness/fleet.json`), shaped `{ "parents": ["/abs/dir", …] }`.
- Only `--setup` writes it. Setup prints the path and the resulting list.
- Each parent's immediate children are scanned, not recursively.
- A child with a `package.json` that has a `commands` array is a checkout (the `isExtensionDir` test, src/root.mjs:12). Its slug is `package.json` `name`, never the folder name.
- A child whose `package.json` exists but can't be read or parsed is not skipped. It produces `ERROR status-local` naming the path. `isExtensionDir` itself swallows that error, so status reads the file before applying the test.
- Duplicate paths are collapsed by realpath.
- Nothing is hardcoded, so the same command works on a second Mac or for anyone else.
- With no config file:
  - status still reads GitHub, plus the extension in the cwd if there is one;
  - it prints `local folders not configured; add one with rx status --setup --add <dir>`;
  - this is not an error.

**GitHub** (`raycast/extensions`, the `gh`-authenticated account, read through the existing transport):
- **authored:** the account's open PRs, its PRs closed in the last 30 days, and any PR named by a local publication record;
- **inbound:** PRs where the account's review is requested.

Each search is read to its last page. A search that fails is an `ERROR`, and none of its rows are shown; rows from searches that succeeded stay.

An authored PR belongs to the extension(s) whose `extensions/<slug>/` files it changes. An inbound review is never attached to Chris's extensions, even when it touches one.

## Rows: one per open item

An extension can have several open items: last week's merged PR still needing cleanup, today's draft, local work not yet submitted. **Each item is its own row**, so a goal is always shown next to its own action. Rows sort by slug, which keeps an extension's items together.

```
<slug> · <goal> · <stage> <#PR> · <owner> → <next action>
```

| Item | Stage | Fact | Goal | Owner → next action |
|---|---|---|---|---|
| Inbound review | Review requested | The account's review is requested | PR title | Chris → have Claude review it (`review-pr`), or push back on the approach |
| Authored PR | Changes requested | Open, `reviewDecision` is `CHANGES_REQUESTED` | PR title | Claude → address the requested changes |
| Authored PR | Draft | Open draft | PR title | Claude → run `raycast-pr-loop` (it decides when to hand Chris the ready-for-review click) |
| Authored PR | Waiting on review | Open, not a draft | PR title | Raycast team → review |
| Authored PR | Merged | Merged, and no cleanup record for it in its checkout (below) | PR title | Claude → `rx post-merge <N> --root <checkout>` |
| Authored PR | Closed | Closed without merging, in the last 30 days | PR title | Chris → resume or retire it |
| Local work | Working | A checkout with no open authored PR, but with uncommitted changes, commits ahead of its tracking ref, or a `{PR_MERGE_DATE}` CHANGELOG entry | the top CHANGELOG title if it is still `{PR_MERGE_DATE}`, else `package.json` `description` labeled `[purpose]`, else `goal missing` | Claude → read the goal and HANDOFF.md, propose the next step (`goal missing`: Chris → name the change in CHANGELOG.md) |

**Which checkout.** An action that needs a checkout depends on how many checkouts have the PR's slug:

| Checkouts with that slug | Action |
|---|---|
| exactly one | names it with `--root` |
| none | `Claude → find or clone the <slug> checkout, then rx post-merge <N>` |
| several | `Chris → pick the checkout (<paths>)` |

Status never guesses a checkout.

**What stays off the board:**
- a checkout with no open PR and no local work (it is counted in the scope line);
- a merged PR whose checkout holds a `complete` cleanup record for it.

**To fix a goal,** Chris edits its source: the PR title, or the CHANGELOG entry or description. `--ext` shows which source each goal came from. There is no separate goal store.

## Sections

| Section | Holds |
|---|---|
| **YOU** | Rows owned by Chris (not review requests) |
| **CLAUDE** | Rows owned by Claude |
| **OTHERS** | Rows waiting on someone outside the three of us |
| **REVIEW REQUESTS** | Inbound reviews |
| **ICEBOX** | Working, Draft, Changes-requested and Closed rows whose last observed activity is more than 7 days old |

**What never goes to ICEBOX.** Merged rows (cleanup owed) and review requests (someone is waiting on Chris). However old they get, they stay in their own section, with their age shown. ICEBOX means "gone cold". The skill calls it cold, not done or abandoned.

**Last observed activity** is the newest of:
- the PR's `updatedAt`;
- the checkout's last commit time;
- the modification time of its changed files.

It's an approximation and is labeled that way. A row whose activity can't be read stays out of ICEBOX.

There is no UNKNOWN section. A fact status can't settle becomes an ordinary action (`pick the checkout`, `name the goal`). A read that fails is an `ERROR`.

Codex owns no rows. It is Claude's second engine: Claude runs its steps with a Codex review (the `codex-gate` skill), so a row that says `Claude →` includes that review. Codex implements a step only when Chris asks for it.

## Output: the existing protocol, unchanged

Each section is one result, and its rows are that result's `details`. The text, md and json renderers stay as they are.

```
$ rx status
PASS  status-scope    7 open items across 6 extensions · 14 checkouts in 1 folder · GitHub read in full
PASS  status-you      YOU · 1
       fetch · Resume interrupted downloads · Closed #30990 · Chris → resume or retire it
PASS  status-claude   CLAUDE · 3
       brew · Reliable tap installs · Draft #31022 · Claude → run raycast-pr-loop
       brew · Read cask caveats · Merged #30871 · 9d · Claude → rx post-merge 30871 --root /Users/messina/…/brew
       instagram · Download complete carousels · Working · Claude → read HANDOFF.md, propose the next step
PASS  status-others   OTHERS · 1
       otty · Activate Otty reliably · Waiting on review #31055 · Raycast team → review
PASS  status-reviews  REVIEW REQUESTS · 1
       #31040 (karakeep, by someone-else) · Add collection filtering · Chris → have Claude review it, or push back
PASS  status-icebox   ICEBOX · 1
       bookface · Open profiles directly · Draft #30811 · 12d · Claude → run raycast-pr-loop
```

- **PASS** means the section's sources were read. It never means the work passed anything.
- **An empty section** is `N/A` (`nothing waiting on Claude`).
- **A source that failed** adds `ERROR status-github` or `ERROR status-local`, naming what wasn't read, and the exit is 2. While any source has failed:
  - the scope line says `partial`;
  - each section's message ends `(partial)`;
  - an empty section says `none found (partial)`, never "nothing waiting".
- **Exit** is 0 otherwise, however much is waiting. Pending work is never a `FAIL`.
- **In text,** fields are joined with ` · `. Line breaks and control characters in every displayed field become spaces, whatever its source (GitHub, package.json, CHANGELOG, a path); nothing else is escaped. `data.rows` keeps the raw values. md escapes details through the existing `escapeMarkdown`.
- **`data.rows`** carries the same rows as fields (`slug, goal, goalSource, item, stage, pr, owner, action, checkout, lastActivityAt, section`) for the skill.

`rx status --ext brew` shows the same rows for that one extension, plus each row's goal source, checkout path, cleanup record and last observed activity.

## Cleanup record: a small change to `rx post-merge`

Status can't tell whether cleanup happened, so the command that does it says so. It does that with one test at the end of every real run, not a verdict for each way a run can end.

**Ruling (Codex DESIGN v2 r3, `task-mxpk61oc-1735cz`).** Deciding "complete" from post-merge's many endings missed cases twice:
- **r2:** a re-run after a successful push;
- **r3:** a retry after a refused push, which shows the files as `ALREADY`, and a cleanup Chris landed by hand following the printed commands.

**The rule.** At the end of every real run that didn't stop early, post-merge looks at the destination itself and asks one thing: does the destination branch now hold the merged content for every file raycastbot rewrote?

**Which destination.** One resolver, shared by the push plan and this test. It returns the effective push URL plus the fully qualified ref, whether or not pushing is allowed:
- the tracked branch's push URL and merge ref, as `planPush` (src/post-merge/push.mjs) checks today;
- for the landing-hint path (`landingHint`), the push URL and ref its printed command would write to.
- **When it can't resolve one destination** (several push URLs, a `pushInsteadOf` rewrite, no eligible landing base), there is no record, and post-merge says the destination can't be checked. It never falls back to `origin`'s fetch URL, upstream Raycast, or a remote HEAD.

**How it checks.**
- **The fetch:** `git fetch --no-tags --no-recurse-submodules --refmap= <url> <ref>`. That writes only `FETCH_HEAD` and objects. No branch, tracking ref or tag moves, and maintenance is suppressed with `-c maintenance.auto=false -c gc.auto=0`, the pair `src/upstream.mjs:264` already passes for the upstream cache.
- **The comparison:** each rewrite path is mapped to the repository through the local repo prefix (`localRepo().prefix`, src/post-merge/sides.mjs:31). That gives root paths for a standalone mirror and `extensions/<slug>/…` in a monorepo. Each path's tree-entry blob at `FETCH_HEAD` is compared with that rewrite's `post.blob`. The Raycast merge commit itself is never needed in the mirror.
- **A missing ref, a failed fetch, or an unavailable object** means no record.
- **No rewrites.** When raycastbot rewrote nothing, the answer is yes without a fetch.

**The record.** When the answer is yes, post-merge writes `post-merge/<N>.json` in that checkout's repo state:

```json
{ "pr": 31010, "mergeCommit": "<sha>", "outcome": "complete", "at": "<ISO>" }
```

**Anything else writes no record and removes a stale one:**
- a no;
- a fetch that fails;
- a run that stopped early.

The board then keeps saying `Claude → rx post-merge <N>`, and post-merge's own output says what's next, including a step only Chris can take, such as registering the signing key. Status never translates it. A dry run writes nothing.

**Contract updates.** post-merge's `spec.state` (src/commands/post-merge.mjs:56) and docs/commands.md both say it "writes no repo state of its own". Both change to name the record and the `FETCH_HEAD`/object writes. The guide notes that `FETCH_HEAD` is overwritten. A test with a stale record now expects it to be removed. Dry-run snapshots are unchanged.

**Why this removes the class.** Every ending is judged by the same fact: what the destination holds. So these all come out right with no per-ending logic:
- a pushed cleanup;
- a re-run after a push;
- a manual landing;
- an amended commit that was pushed;
- a refused push.

It costs one fetch of a single ref per real run. It also makes the r2 "remote tip equals C" push fix unnecessary for the record. That fix stays worth doing so a re-run doesn't report "moved past", but the board no longer depends on it.

**Locality.** The record lives in one checkout. A second Mac's checkout runs `rx post-merge` once, and the same test writes its record.

## What else stays

- Status writes nothing; only `--setup` writes.
- Repo state is read with `repoStatePathReadOnly`.
- Git runs with `GIT_OPTIONAL_LOCKS=0`.
- Requests use the existing transport and its timeouts.

## The `fleet-status` skill

The skill lives at `raycast-extensions-skills/plugins/raycast-extensions/skills/fleet-status/SKILL.md`. It isn't called `status`, because Claude Code already has a built-in `/status`.

1. Run `rx status --json`. Read `data` even on exit 2, and say in one sentence what wasn't read.
2. Add the Claude and Codex jobs that are running, matched to a row only by an exact PR number or checkout path.
3. For the row it recommends, read the goal source and HANDOFF.md.
4. Say: "We're trying to achieve X; we're at Y; Z's next step is A." Give one recommendation, then at most two short lines on other items.
5. Present ICEBOX as gone cold, not done.
6. When Chris says go, Claude takes the named step and has Codex review it, per `codex-gate`. Codex implements only when Chris asks. Inbound reviews go to `review-pr`, which also weighs whether the requested feature fits or could be done better another way.
7. Never mark a PR ready for review. That click is always Chris's.

## Invariants

1. Status reports facts and never re-derives another command's verdict.
2. Only `--setup` writes; `rx status` writes nothing.
3. Every row has a goal (or a request for one), an owner and a concrete action, all about that same item.
4. A fact that can't be read never implies done, inactive, or nothing to do.
5. No action names a checkout or a PR that status had to guess.
6. Text, md and json carry the same results and exit code, using the shared renderers.

## Tests (red first, fake transport, temp checkouts)

1. Config:
   - `--setup` with two `--add` and one `--remove` writes the file and prints it;
   - no config gives GitHub rows plus the hint, exit 0;
   - a malformed config is `ERROR input`.
2. Discovery:
   - children are scanned one level deep;
   - the slug comes from `package.json`;
   - a symlinked duplicate is collapsed;
   - a checkout with no PR and no local work stays off the board;
   - an unparseable `package.json` gives `ERROR status-local` naming its path.
3. Each stage-table row, one fixture each, with the expected section, goal, owner and action.
4. Two items for one extension:
   - a merged-uncleaned PR plus local work gives two rows, each goal next to its own action;
   - an inbound review touching one of Chris's slugs gives a REVIEW REQUESTS row and changes nothing about Chris's rows.
5. Checkout counts: zero gives "find or clone", one gives `--root <path>`, two give "pick the checkout".
6. ICEBOX:
   - a draft at 7 vs 8 days;
   - a merged row and a review request at 30 days stay in CLAUDE and REVIEW REQUESTS, with their ages;
   - unreadable activity stays put.
7. Partial reads:
   - the authored search fails → `ERROR status-github`, exit 2;
   - the inbound rows and local Working rows remain;
   - every section is labeled `(partial)`;
   - an empty CLAUDE says `none found (partial)`.
8. Cleanup record:
   - `complete` takes the row off;
   - no record keeps `rx post-merge`;
   - a failed real run removes a stale record;
   - a dry run writes none;
   - the record is written exactly when every rewrite path's blob at the fetched destination equals the merge commit's;
   - destination resolution: `pushurl` differs from `url` → the push URL is the one checked; two push URLs → no record, "can't check";
   - path mapping: a monorepo checkout compares `extensions/<slug>/CHANGELOG.md`, never a root `CHANGELOG.md`;
   - the fetch moves no tracking ref and creates no tag (fixture with `remote.origin.fetch` configured and a tag on the remote);
   - covered cases: a push refused then retried with files `ALREADY` (no record until the destination holds the content); a feature-branch run whose printed landing commands were then run by hand (the next run writes `complete`); no rewrites (`complete`, no fetch); a fetch failure (no record).
9. Read-only: the checkouts' git state and rx state dirs are byte-identical after a run.
10. Text with a PR title containing `|` and a newline, and a local `package.json` description containing a newline, each print on one line. md escapes it. json carries it raw. All three have the same exit code.

## Answers (Chris, 2026-12-16)

1. **Default owner:** Claude. Codex is not a separate owner; Claude consults it as reviewer because two engines catch more than one.
2. **Layout:** the standard results layout for v1. A richer terminal UI is a v2 idea; Chris pointed at https://tui-sdk.dev/ (not yet evaluated).
3. **ICEBOX exceptions:** accepted. Merged rows and review requests never go cold.
