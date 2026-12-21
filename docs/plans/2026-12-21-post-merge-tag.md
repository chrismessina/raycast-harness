# rx post-merge: move the publish tag once the cleanup matches the Store

**Problem.** `ray publish` (@raycast/api 2.16.2, `checking for new contributions`): when the PR branch is not on the fork and the fork clone has no matching `__raycast_latest_pull_ext/<name>__` tag, it checks out the local `__raycast_latest_publish_ext/<name>__` (`publishTag`, `src/publish-tag.mjs`) in the developer's checkout, copies the Store's `extensions/<name>/` over it (skipping `PUBLISH_SKIPS` names at any depth; adding and overwriting, never deleting; dereferencing symlinks), runs `git add .` and stops with "some contributions are available" when `git status --porcelain=2` shows a change. After a merge, raycastbot's rewrites are on the Store but not in the tag's tree, so the next submission stops even after `rx post-merge` adopted them (Bookface, 2026-12-20). The pull tag lives in ray's fork clone, not the checkout; it is left alone.

## The step: `post-merge-tag`, the last step

It runs after `post-merge-record`, so it can never stop the push or the record. It never FAILs or ERRORs: every refusal and every git failure is WARN, so the run's exit code is what it was without it. It is `N/A not reached` whenever the record step was not reached.

**Target T.** The cleanup commit: this run's, or HEAD when `qualifyHead` accepts it. Under `--dry-run` with a planned commit, T is virtual: HEAD's tree with the planned `ADOPT`/`STAMP` entries (`post` mode and blob) overlaid, its parent HEAD, shown as "the planned cleanup commit". With no cleanup commit, T is HEAD. Moving the tag to a HEAD with newer commits removes those commits from the range ray and `rx scan` read; the PASS detail says so.

**Store view.** `git ls-tree -r` of `extensions/<name>/` at the cache's HEAD, read in step 3 under the published-copy lock, minus every path with a `PUBLISH_SKIPS` segment.

**Invariant T1.** The tag moves only to a commit that holds every Store file byte for byte: same path, same blob, same executable bit, a regular file on both sides. That is what the tag has to mean for ray's overlay to change nothing. T1 does not promise that ray's whole check passes.

**Match.** A view V matches when, for every Store entry: the Store entry is a regular file; V holds a regular file at `<prefix>/<path>` with the same blob and executable bit; and no ancestor directory of that path is a file or symlink in V. Ignore rules are not consulted, and files only in V do not matter (ray's copy never deletes).

**Out of scope: git's add-time conversions** (filters, `ident`, `text`/`eol`/`crlf`, encodings, `core.autocrlf`, `core.safecrlf`). When a conversion changes a Store file's bytes, ray's `git add .` can stage a difference even from a tag that holds those exact bytes. Accepted risk (review G6-01): the move can introduce such a stop where the old tag would have passed, for example with a committed CRLF file that a later commit marks `text`. The cost is a stopped submission, undone by moving the local tag back to the commit its message names. The step does not detect it, and its messages claim only the match. Checked 2026-12-20: of 66 extension checkouts, none has a `.gitattributes`, an `info/attributes`, a line-ending or conditional-include setting, or a committed CR blob; the one global filter (Git LFS) is selected by no attribute.

**Ruling after rounds 3 to 5.** Three mechanisms for predicting `git add` were tried and withdrawn: listing attributes (r2 and r3 each found more), `hash-object --path` (r4), and rehearsing ray's check in a temp worktree (r5: split indexes, hooks, conditional includes). All served a stronger T1, "only to a commit ray's check accepts", which no property of the tag can guarantee. `conversion()` and its tests are removed.

**Verdicts, first match wins:**
- `N/A raycastbot rewrote nothing` (no rewritten path, so no published copy was read).
- `N/A <name> is not published` (no Store view).
- `N/A no publish tag` (none in the checkout; seeding one is the ship skill's procedure).
- `N/A the publish tag already matches the published copy` (the tag's commit matches).
- `WARN <T> does not match the published copy: <path> (<why>); the publish tag stays at <old7>`.
- `WARN the publish tag (<old7>) is not an ancestor of <T>; not moved`.
- `PASS would move the publish tag from <old7> to <T>` under `--dry-run`, nothing written.
- `PASS moved the publish tag from <old7> to <T7>; run rx gates again, since the receipt names the old tag`.
- `WARN the publish tag moved while rx ran; not moved` (CAS refused), `WARN could not move the publish tag: <git's message>`.

**The write.** An annotated tag object from `git mktag` (object T, type commit, tag name, tagger `git var GIT_COMMITTER_IDENT`, message `rx post-merge #<N>: moved from <old sha>; the commit holds every file the Store publishes`), then `git update-ref refs/tags/<tag> <new object> <old raw ref value>`. Ancestry uses the peeled commit; the CAS uses the raw ref value, so a lightweight old tag works too. Never signed, like ray's own tag. A refused update leaves an unreachable tag object, as the commit step's validate phase already may (docs/commands.md, Phases).

**Data.** `tag: { name, from, to } | null`, set only when the tag moved.

## Also
- Eight steps everywhere they are enumerated (header comment, spec, docs, tests' `STEPS`).
- `docs/commands.md` § rx post-merge: the step and its verdicts. `CHANGELOG.md` Fixed item.
- rx's outcome names become code in the `post-merge-adopt` description and the `files` data schema (the plugin's `markers` rule; see the strategy note).

## Tests (new behavior seen failing first)
1. Apply: the tag on the submitted commit, adoption commits the rewrites → PASS moved; the new tag is annotated, points at the cleanup commit and names the old target; a lightweight old tag moves too.
2. Dry run: PASS would move to the planned cleanup commit; refs and objects unchanged.
3. Store-only file absent from T, or T behind the Store → WARN, tag unchanged.
4. A Store file that is a symlink in T → WARN, tag unchanged.
5. Old tag not an ancestor of T → WARN.
6. Tag already matches → N/A; no tag → N/A.
7. A locked tag ref (`refs/tags/<tag>.lock`) → WARN; push and record ran and passed; exit code 0.
8. Every-step-once and not-reached assertions cover the eighth step.
