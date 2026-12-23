# raycast-harness (`rx`)

Tested, explicit-verdict checks for building and shipping [Raycast](https://www.raycast.com) extensions.

New to rx? Read the [user guide](docs/guide.md) for what it is, how to run it and the common recipes.

Most of the procedure around a Store submission is deterministic: is the published copy older than mine, does every README image resolve, does the CHANGELOG carry exactly one `{PR_MERGE_DATE}`, is this screenshot pixel-identical to the published one, did a contributor actually change code or only the CHANGELOG, may I reply to this review finding yet. Agents and people used to re-type those procedures as shell, and most defects came from the re-typing: a `grep -P` erroring into a false pass, a shell not word-splitting a variable, `ls` hiding a dotfile. `rx` moves each procedure into a Node command with one verdict per check.

## Install and run

```sh
brew install chrismessina/tap/rx                    # installs `rx`
rx commands
```

Or run it through npm without installing:

```sh
npx @chrismessina/raycast-harness commands          # list commands
npx @chrismessina/raycast-harness preflight         # from an extension root
npx @chrismessina/raycast-harness doctor
```

Requires macOS and Node 22.12 or newer (Homebrew installs its own). The package declares `"os": ["darwin"]`, because rx reads Raycast.app and its `Info.plist` with `plutil`, which only macOS has. The executable is available as both `rx` and `raycast-harness`.

## Verdict protocol

Every command prints one line per check and exits by the worst verdict:

```
PASS   schema            package.json $schema is the Raycast extension schema
FAIL   readme-links      1 relative link does not resolve
       README.md:12  media/missing.png
N/A    changelog-updated no published copy given; pass --published <dir> (rx stale prints it)
```

| Verdict | Means | Exit |
|---|---|---|
| `PASS` | the check ran and found nothing wrong | 0 |
| `WARN` | report, does not block | 0 |
| `N/A` | nothing to inspect, and the message says why | 0 |
| `FAIL` | the check ran and found a problem | 1 |
| `ERROR` | the check could not run (bad argument, unreadable input, missing tool, network); outranks FAIL | 2 |

Silence is never a pass. Unknown arguments are an `ERROR`. `--json` (an alias of `--format json`) prints one envelope `{ command, version, fingerprint, data, results, exit }`, and `--format md` prints the same verdicts as a Markdown report; every format exits with the same code. The full contract for every command, including its root rule, network boundary and state location, is in [`docs/commands.md`](docs/commands.md).

## Commands

| Command | Does |
|---|---|
| `rx preflight` | Store-readiness checks on package.json, CHANGELOG, README, screenshots, dependencies, shipped files |
| `rx stale` | compares the local tree with the published copy in `raycast/extensions` and classifies every path |
| `rx png` | pixel and color-metadata comparison of screenshots and icons with the published copies (read-only) |
| `rx scan` | finds forbidden example values in files, file names, commit messages and PR text |
| `rx changelog` | placeholder, history and bullet checks; rebuilds the CHANGELOG during a merge |
| `rx contributions` | during or after a pull-contributions merge: which conflicted files carry a real contribution, and which files git merged into neither side |
| `rx api-floor` | `@raycast/api` floor and currency, policy from the preset |
| `rx api-diff` | what changed between two published `@raycast/api` versions: files, `types/index.d.ts` diff, CLI commands and flags |
| `rx gates` | runs the gates in order and writes a fingerprinted receipt |
| `rx guard` | the publish hook: allows `ray publish` only on a fresh receipt and a complete audit |
| `rx audit` | records the judgment evidence the receipt cannot hold |
| `rx pr` | verifies a Store PR's author, branch, base and files; edits its body without clobbering hand edits |
| `rx holdout` | moves untracked local-only files out of the payload and verifies their return |
| `rx post-merge` | after a Store merge: adopts what raycastbot rewrote on the PR branch, commits only those files signed with rx's own key, and pushes that one commit |
| `rx tag` | `move`: moves the tag ray compares before a submission to the commit `rx stale` names, so already-adopted Store releases stop reading as new contributions |
| `rx status` | every open item across your extensions: its goal, where it stands and who has the next step (`--setup --add <dir>` names the folders to scan) |
| `rx mcp` | keeps your own list of MCP servers to switch off and writes it as `deniedMcpServers` into each extension's `.claude/settings.local.json`, keeping on any server named after the extension |
| `rx publication` | `record`: writes the plain record of which PR and remote head a publish produced, for `rx greptile can-reply --claims-fix` |
| `rx greptile` | fetches review rounds, waits for the next one, authorizes a reply, and keeps Greptile's review rules current (`outdated`, `update`) |
| `rx shortcuts` | `runtime`: the installed app's `Keyboard.Shortcut.Common` table into the cache; `check`: panels and toast actions against it |
| `rx lint` | rx's ESLint rules over the source: toast length, accessories beside an open detail pane, dropdown memory, empty views, Copy Error pairing |
| `rx preset` | validates a preset and regenerates the rule matrix it describes |
| `rx judge` | `ask`: an advisory answer to one named judgment call, or the structured question in agent mode; `eval`: per-fixture output and accuracy (never blocks) |
| `rx doctor` | Node, `ray`, `gh` auth, git signing, Raycast app version |
| `rx commands` | every command's contract as JSON |

**Judge providers.** `rx judge` uses Jev (TypeSafe's decision model, implemented against its public API reference at `https://docs.typesafe.ai/api`, fetched 2026-11-04) when `TYPESAFE_API_KEY` is set. Otherwise it uses Claude Haiku (`claude-haiku-5-5`) when `ANTHROPIC_API_KEY` is set, and otherwise agent mode, which prints the question, its answers and the inputs for the agent to decide. `--provider` overrides the order. Jev's probabilities are what its API returns; Haiku's are what the model writes into a forced tool call. Neither is calibrated, and `rx judge` never presents them as such. A provider answer counts only at a top probability of 0.7 or more, and a provider error falls back to agent mode. No `judge` result is part of the gates, the audit or the publish guard.

The ESLint rules ship with the package and are importable at `@chrismessina/raycast-harness/eslint-plugin` (flat config; `recommended` included). `rx lint` runs them over an extension that has not added the plugin to its own config.

## Core versus preset

Core encodes only objective, ecosystem-wide facts: Raycast's Store requirements, its Greptile review rules (a versioned snapshot in `src/rules/greptile/`), and what `ray publish` copies. Everything specific to one developer, such as house style, dependency floors or which files they choose to ship, lives in a **preset**: a JSON file validated against `schema/preset.schema.json` and passed with `--preset <file>`. Without a preset, preset-class checks report `N/A (no preset)`; they never silently pass. `docs/check-classes.md` records which class each check belongs to.

## Development

```sh
npm ci
npm run check        # tsc --checkJs, eslint, node --test
node scripts/install-hooks.mjs   # commit-msg hook: refuses Claude Code session URLs
```

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the rules every change follows (contract before code, witnessed red, fixtures, no shelling out to `ls`/`grep`/`find`/`sed`).

## License

Apache License 2.0; see [`LICENSE`](LICENSE). Third-party material and relicensed code are listed in [`NOTICE`](NOTICE).
