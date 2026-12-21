# rx post-merge: close a PR after a later release

**Problem.** `decidePath` requires the published file now (`pub`) to be raycastbot's merge-time rewrite (`post`). The next release changes `CHANGELOG.md`, so `rx post-merge <N>` FAILs forever, writes no record, and `rx status` keeps the PR when the later release was someone else's (it already drops an older PR once a later one by the same author merges). Reproduced on `github` #34945, whose HEAD equals `pub`.

**Rule.** A path is settled when local HEAD holds what is published now. rx writes nothing for it, and the record is written only when the destination holds it too.

## Changes

1. `src/post-merge/decide.mjs`: a new outcome `SUPERSEDED`, and a new `PathPlan` field `want: Side | null`, the side a finished cleanup holds at this path. `want` is `pub` for `SUPERSEDED` and `post` for every other outcome.
   - The row sits after the type, parent and unmerged checks and before `changed upstream after the merge`: `cacheRoot !== null && !sameSide(pub, post) && sameSide(head, pub)`.
   - It returns before `post`'s bytes are read and before the conversion checks, since nothing is written. `bytes` stays null; index and work are the user's, as for `ALREADY`.
   - `pub` and `head` both absent is `SUPERSEDED` with `want` null: a later release deleted the file (a replaced screenshot) and the checkout did too.
   - `pub` = `post` never reaches this row, so every existing outcome is unchanged.
2. `src/post-merge/record.mjs`, `missingAt`: compare with `r.want`, not `r.post`. Read the side with `treeSide(top, commit, repoPath)`, which returns null for an absent path and throws on a bad commit; compare blob ids only, as now. The `not complete` messages say `the merged <path>` for `post` and `the published <path>` for `SUPERSEDED`, including a file the destination should no longer hold (`still holds <path>, which a later release removed`).
3. `src/post-merge/push.mjs`, `qualifyHead`: the last loop (paths HEAD's cleanup commit left unchanged) compares with `r.want`. Otherwise a run that superseded one path and adopted another, then failed to push, could never retry. The per-entry check of what the commit changed keeps `pre` → `post`.
4. `src/commands/post-merge.mjs`: the adopt summary gains `, <n> superseded by a later release`, only when n > 0, so existing messages do not change; the check description and data schema list `SUPERSEDED`. The PASS record text stays "holds every rewritten file" when nothing is superseded and is "holds every rewritten file, as published now" otherwise.
5. `docs/commands.md` § rx post-merge: the outcome table row, the data schema, the push and record steps' use of `want`, and the **Conversion** and canonical-bytes paragraphs (a superseded path exits before both; every other outcome keeps them). `src/status/board.mjs` `isSettled` and the board table: the policy stays (a later merge by the same author settles the older PR), but its stated reason, that post-merge refuses the older one forever, is no longer true; it becomes: the later cleanup covers it. `CHANGELOG.md`: a `## Unreleased` Fixed item.

## Unchanged on purpose

- HEAD ≠ `pub` and `pub` ≠ `post` still FAILs. That is a checkout behind upstream, and the guard is right.
- A checkout whose `CHANGELOG.md` has a new committed entry on top of the published one still FAILs. That is a separate gap.
- A refused run converges on re-run only while the published copy is unchanged. When another release lands in between, HEAD ≠ `pub` and the run refuses until the checkout is synced.
- `ADOPT` and `STAMP` still write only `post`, and only when it is still published.

## Tests (1–8 are new behavior, each seen failing first; 9–12 are guards that must hold before and after)

1. Later release, HEAD = `pub`, dry run: exit 0, `SUPERSEDED`, nothing to commit.
2. The same, real run, pushed: record `complete`.
3. The same with no remote: record `complete`.
4. HEAD = `pub` locally, the remote behind: N/A `not complete`, no record.
5. One path superseded, one `ALREADY`: PASS, both counted.
6. One superseded, one `ADOPT`, push refused by a hook, then retried: the retry pushes and records.
7. A later release removed the PNG and HEAD has too: `SUPERSEDED`, record; with the remote still holding it: not complete.
8. In a monorepo, a superseded deletion is judged at the extension's path, not a root file of the same name. A path with a git filter is still `SUPERSEDED`. An all-superseded real run leaves refs, index, files and the remote as they were.
9. HEAD = `pre`, or HEAD = `post`, with `pub` ≠ `post`: FAIL, no record.
10. An unpublished extension with the path absent locally: FAIL, no record.
11. A symlink on disk or an unmerged entry still refuses before the new row.
12. A refused mixed push, then another release: FAIL, nothing pushed, no record.

Then typecheck, lint, the full suite, and dry runs on `github` #34945 and `raycast-github-repository-search` #34595.
