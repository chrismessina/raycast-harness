# Release workflows: no privileged job runs third-party code

**Problem.** In every release workflow (rx's own `release.yml`, the shared `npm-library-release.yml`, the four libraries' `publish.yml`), one job runs `npm ci` and the test suite, which is third-party code, and later steps in the same job hold `GH_TOKEN` or the job holds `id-token: write`. Code that runs earlier in a job can persist things for later steps: rewrite scripts on disk, set `BASH_ENV`, or write to `$GITHUB_ENV`. And `id-token: write` lets any step in the job request an OIDC token, which npm trusted publishing exchanges for an upload credential. Scoping `GH_TOKEN` to single steps (`cf7a67a`) does not close this. No release has run through the affected workflows yet.

**Design history.** Rounds 1–3 of the Codex design review moved the build's tarball into a privileged upload job and validated it there. Each round found a new way for npm to read the archive differently from the validator: an aliased `package.json`, manifest fields, and node-tar skipping bad headers and parsing their bodies as entries. Under the door rule this is a two-way door (internal to the pipelines, reversible, no change to how a release is started), so this revision changes the boundary instead of adding a fourth guard: **the build's archive never reaches npm.** Trusted tooling packs from a trusted checkout, and the only builder output that crosses is compiled `dist/` files, as data.

## Rules

1. **Unprivileged jobs.** A job that runs `npm ci`, the build or the tests has `permissions: contents: read` only, and no secrets.
2. **Privileged jobs** (`contents: write`, `actions: write` or `id-token: write`) run only trusted release tooling: the pinned GitHub actions (checkout, setup-node with caching off, upload/download-artifact), the runner's `git` and `gh`, the npm CLI (installed globally with `--ignore-scripts`), and harness scripts that import only Node built-ins. They never run `npm ci` or anything from `node_modules`, and every npm command that could run lifecycle scripts gets `--ignore-scripts`.
3. **An upstream output is a hint, never proof.** A privileged job recomputes its own plan from a fresh checkout, the workflow's inputs, and its own `git`/`npm view` observations, and fails if the upstream job's outputs disagree. The only allowed difference is the two transitions in rx's `finish` job (section 3). Outputs are validated against exact enums (`phase`, `tag=yes|no`) and reach shell only through `env:`, quoted, never through `${{ }}` inside `run:`.
4. **What gets packed comes from the trusted checkout.** The privileged upload job runs `npm publish --ignore-scripts` from its own fresh checkout at `GITHUB_SHA`. So `package.json` (name, version, `publishConfig`, `files`), every tracked file, and the `gitHead` npm records all come from reviewed source. The command is explicit: `--registry https://registry.npmjs.org/ --access public --provenance --tag <latest|next>`, with the dist-tag derived by the privileged job (`next` when the version contains `-`).
5. **The only builder output that crosses is `dist/`, as data.**
   - The build job writes `dist/` into `dist.tar` (plain, not gzipped) with a dependency-free harness script, `scripts/dist-archive.mjs pack`. It holds regular files only, with paths relative to `dist/`.
   - The privileged job downloads that one artifact into `$RUNNER_TEMP/dist`, outside the checkout. Then `scripts/dist-archive.mjs unpack` from the trusted harness reads it with its own parser.
   - `unpack` fails unless every header:
     - has a valid checksum;
     - has typeflag `0`;
     - has an empty `linkname`;
     - has an octal size;
     - names a path with no empty, `.` or `..` segment, no leading `/` and no backslash;
     - appears once.
   - It also fails unless everything after the end marker is zeros.
   - It writes each file under the checkout's `dist/` with `O_CREAT|O_EXCL`, mode `0644`, never following a symlink. `dist/` is gitignored, so a fresh checkout has none.

   Only our own parser ever reads `dist.tar`, so no other tar reader's recovery behavior matters. npm then packs `dist/` by the trusted `files` rules.

**Residual, accepted.** A compromised dependency can still poison the compiled code in `dist/`. That was true before trusted publishing too. The rules remove its access to credentials, shell execution in privileged jobs, the manifest, the registry, the dist-tag and release authorization. They do not remove its influence on the code it compiled.

## 1. Library `publish.yml` (logger, kit, downloader, faker)

The trigger, the `if: github.event_name == 'release' || github.ref_type == 'tag'` guard and the concurrency stay as they are.

- **job `build`** (`contents: read`):
  - checkout with `persist-credentials: false`;
  - setup-node 24;
  - the existing `npm ci`, build and tests;
  - the tag-against-version check;
  - the three-way already-published check, as output `already`;
  - the harness at the pinned SHA (see below), then `dist-archive.mjs pack`;
  - upload-artifact `dist`.
- **job `upload`** (`needs: build`; `contents: read`, `id-token: write`; `ubuntu-latest`):
  - checkout at `GITHUB_SHA` with no credentials;
  - the tag-against-version check again, and the already-published check again (`npm view`). It skips with success if the version is listed, fails if `already` disagrees, and fails on an unknown result;
  - setup-node 24 with caching off;
  - `npm install -g --ignore-scripts npm@11.19.1`;
  - the harness checkout at the pinned SHA;
  - download artifact `dist`, `dist-archive.mjs unpack`, then rule 4's `npm publish`.

  **The harness pin.** `publish.yml` is not a reusable workflow, so it checks out the harness at a commit SHA written into the file, with no credentials, and verifies the checked-out `HEAD` equals it. Changing `dist-archive.mjs` means bumping that SHA in four repos.

  **Build scripts.** Logger and faker build in `prepack`, so a plain `npm publish` would rebuild. `--ignore-scripts` skips that, and the unpacked `dist/` is what ships. That is the tested output, as before.

  Trusted publishing still sees the workflow file `publish.yml`.

## 2. Shared `npm-library-release.yml`

`scripts/lib-release.mjs` and `scripts/ci-commit.mjs` already import only Node built-ins. Both jobs check out `${{ job.workflow_repository }}` at `${{ job.workflow_sha }}`, the revision of this reusable workflow, not `main`. Each fails if that SHA is empty or not 40 hex characters, or if the checked-out `HEAD` differs.

- **job `test`** (`contents: read`):
  - checkout at `GITHUB_SHA` with no credentials, and the origin/main-tip check;
  - the harness checkout;
  - setup-node, then `npm ci`;
  - the plan, as outputs `phase` and `tag`;
  - when `prepare`: bump, then the library's test command.
- **job `release`** (`needs: test`; always on `ubuntu-latest`, since it installs nothing; `contents: write` and `actions: write`, the most the caller stub grants):
  - a fresh checkout at `GITHUB_SHA` with no credentials, and the origin/main-tip check again;
  - the harness checkout;
  - setup-node with caching off, and no `npm ci`;
  - the plan again (rule 3);
  - when `prepare`: bump, then the commit through the API. Across UTC midnight the CHANGELOG date can differ from the tested tree's, which is accepted;
  - when `continue`: the release-commit check, from this job's own checkout;
  - then the three ensure steps (tag, GitHub release, dispatch of `publish.yml`), each recomputing its own prerequisite.

  `GH_TOKEN` is set per step.

## 3. rx `release.yml`

rx has no build step: its `files` are tracked source. So its upload needs no artifact at all.

- **Refactor:**
  - Move `isVersion` and `compareVersions` into a dependency-free `scripts/version.mjs`, imported by `github-release.mjs`, `bump.mjs`, `ci-release.mjs` and `lib-release.mjs`.
  - Split `check()` (`github-release.mjs:184`).
    - The state checks move to a dependency-free `scripts/release-state.mjs`:
      - a plain release version;
      - no `gitHead` in `package.json`;
      - `HEAD` contains `origin/main`;
      - the local and remote tags absent or at `HEAD`;
      - on `main`;
      - a clean tree;
      - `HEAD` unmoved.
    - `github-release.mjs --check` keeps its full local contract: it calls `release-state.mjs` and adds `changelogProblems`, which needs the Markdown parser.
    - In CI, the privileged jobs run only `release-state.mjs`. The `check` job runs both.
  - `github-release.mjs` imports its Markdown parser lazily, inside the parser call chain, with each call awaited. `finish` writes the notes with `plainNotes`, a line-based reading of the section that needs no parser, so it loads nothing from `node_modules`. `changelogProblems`, which `--check` runs before every upload, refuses a section where that reading differs from the parser's. An earlier version passed the notes from `check` as an artifact and validated them in `finish`. Codex showed the validator could accept a different span, so the artifact was removed instead of patched.
- **job `check`** (`contents: read`):
  - checkout with no credentials, on local `main`;
  - setup-node, the pinned npm, and `npm ci`;
  - the plan, as output `phase`;
  - `prepare`: bump, then `npm run check`;
  - `publish`: `npm run check`, then `github-release.mjs --check`;
  - `finish` (a recovery run): `github-release.mjs --check-notes <version> <npm's gitHead>`. npm's commit can predate the agreement rule, so its section is checked here, where the parser is installed.
- **job `commit`** (`needs: check`; `if: needs.check.outputs.phase == 'prepare'`; `contents: write`, `actions: write`):
  - a fresh checkout with no credentials;
  - setup-node with caching off;
  - the plan again (rule 3);
  - `bump.mjs`, `ci-commit.mjs`, then `gh workflow run release.yml`.
- **job `upload`** (`needs: check`; `if: needs.check.outputs.phase == 'publish'`; `contents: read`, `id-token: write`):
  - a fresh checkout with no credentials, on local `main`;
  - setup-node with caching off, and the pinned npm with `--ignore-scripts`;
  - the plan again, which must say exactly `publish`;
  - `release-state.mjs`, at upload time;
  - rule 4's `npm publish --ignore-scripts`, with `--loglevel verbose`. `--ignore-scripts` skips `prepublishOnly`, whose checks the two steps above already ran here, and `postpublish`, which the `finish` job replaces.
- **job `finish`** (`needs: [check, upload]`; `contents: write`). It runs when the run wasn't canceled, `check` succeeded, and either `upload` succeeded or `upload` was skipped because the plan said `finish`:

  ```yaml
  if: ${{ !cancelled() && needs.check.result == 'success' && (needs.upload.result == 'success' || (needs.upload.result == 'skipped' && needs.check.outputs.phase == 'finish')) }} # us-english-ok
  ```

  Steps:
  - a fresh checkout with no credentials;
  - setup-node with caching off, and no `npm ci`;
  - the plan again. Two transitions from `check`'s output are allowed:
    - `publish → finish`, after `upload` succeeded. npm's recorded `gitHead` must equal this run's `GITHUB_SHA`, the commit `upload` packed. If the fresh plan still says `publish`, npm hasn't listed the version yet, so the job polls `npm view` for up to 10 minutes before failing.
    - `finish → finish`, a recovery run. The planner's existing rule applies (`ci-release.mjs:43`): npm's recorded commit must be an ancestor of `HEAD`. The tag, notes and conflicting-tag checks all use that recorded commit, not `HEAD`;
  - `node scripts/github-release.mjs <version> --ci`. It writes the notes itself, from the CHANGELOG at npm's recorded commit.

## Recovery

| Failure point | Recovery |
|---|---|
| Build, check or artifact upload | Run again; nothing was changed yet. |
| The commit API call fails | Run again; the plan still says `prepare`. |
| The commit succeeds and the dispatch fails | Run again; the plan finds the release commit. |
| A library's tag, release or dispatch fails | Run again; each ensure step checks its own prerequisite. |
| The npm upload fails or its result is unknown | Run again. The upload job checks the exact version on npm first and treats an unknown `npm view` result as a failure, never as "absent". |
| The upload succeeds and `finish` fails | Run again, even after `main` moved on; the plan says `finish` and uses npm's recorded commit. |
| An artifact expired, or a partial rerun lacks it | Start a fresh run, which rebuilds it. |

## Tests and proof

- Unit-test the `version.mjs` move.
- Run `release-state.mjs` and `finish` with `node_modules` hidden.
- `dist-archive.mjs` tests, each written red first, using hand-built archives with:
  - a bad checksum;
  - a non-empty `linkname`;
  - a symlink, a directory and a pax header;
  - a base-256 size;
  - `..`, a leading `/` and a backslash;
  - a duplicate path;
  - trailing non-zero bytes;
  - a pre-existing symlink at the destination.

  Plus a round trip of a real library's `dist/` that matches byte for byte.
- Parse every workflow as YAML.
- A policy test over the parsed YAML, run in `npm test`. Every job with write or `id-token` permission:
  - runs no `npm ci`, no `npm test` and no `npm run`;
  - gives `--ignore-scripts` to every npm `publish` and `install`;
  - has `cache` off on setup-node;
  - has no `${{ }}` inside any `run:`.
- The real proof is rx's next release, followed by one library release.
