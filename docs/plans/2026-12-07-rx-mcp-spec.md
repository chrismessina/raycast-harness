# Draft: `rx mcp` (to move into `docs/commands.md` §2)

Status: spec, 2026-12-07, round 5. Codex design review: round 1 REDESIGN, round 2 PATCH, round 3 PATCH, round 4 PATCH (its four findings are fixed here). Round 3's findings 1–3 recurred in the same two mechanisms, the ownership ledger and the lock, so both were replaced with simpler designs (Decision 19, hard stop after round 3). The maps are at the end. Decision 15, the residual race, was ruled (B) by the owner on 2026-12-08: backups before every write. Implemented on branch `rx-mcp`. Supersedes `docs/plans/2026-12-06-rx-mcp-hygiene-handoff.md` wherever they differ.

**What it does.** Claude Code connects every MCP server it knows in every project. `rx mcp` keeps the user's own list of servers to switch off (never a list shipped with rx) and writes it as `deniedMcpServers` entries into each Raycast extension's own `.claude/settings.local.json`, leaving on any server named after the extension. `rx mcp allow` turns one server back on in one project.

**What it never does.** rx never writes `~/.claude.json`: Claude Code rewrites it constantly and no lock rx could share exists, so no write protocol can avoid erasing a concurrent save. rx reads it, read-only, for exactly two things: the keys of `projects` (which folders `apply-all` considers) and `projects[<key>].disabledMcpServers` (what `setup --from` imports). rx never touches `disabledMcpjsonServers` (it governs `.mcp.json` servers only), `enabledMcpServers`, `allowedMcpServers`, or any settings key other than `deniedMcpServers`. rx never runs `claude` (`claude mcp list` prints server command lines, which can carry API keys) and reads nothing under `~/.claude/`. `list` and every `--dry-run` create, change or delete nothing in the user's files, in rx's config directory or in any extension, not even for a moment. A real run that finds nothing to change writes no list and no project file; its only change there is creating and then deleting rx's own lock file, `mcp/.rx-lock` (The lock), which also changes `mcp/`'s modification time. Any run that reaches the ignore check (`mcp-gitignore`) may also create and remove scratch state under the operating system's temp directory: the shared helper `ignoredPredicate` asks git in a scratch repository there (`src/preflight/gitignore.mjs`).

**Why `deniedMcpServers` works.** Claude Code's docs (code.claude.com `managed-mcp.md`, `settings-reference.md`): `deniedMcpServers` is honored in every settings scope, project-local included; an entry is `{ "serverName": "<exact name>" }` (or `serverUrl` / `serverCommand`); denylists from all scopes merge; a denylist match cannot be overridden, and `/mcp` cannot re-enable the server. Live test, Claude Code 2.1.339, 2026-12-07: a fresh, untrusted folder whose `.claude/settings.local.json` was `{"deniedMcpServers":[{"serverName":"claude.ai Airtable"},{"serverName":"things"},{"serverName":"plugin:cloudflare:cloudflare"}]}` showed none of the three in `claude mcp list` (a claude.ai connector, a user stdio server, a plugin server); `claude mcp get "claude.ai Airtable"` answered `No MCP server named "claude.ai Airtable"`; servers not denied still connected.

---

### `rx mcp setup [--from <dir>] [--add <name>]... [--remove <name>]... [--dry-run] [--json]`  ·  `rx mcp list [--json]`  ·  `rx mcp apply [--root <dir>] [--dry-run] [--json]`  ·  `rx mcp apply-all [--dry-run] [--json]`  ·  `rx mcp allow <name> [--undo] [--root <dir>] [--dry-run] [--json]`

**Root** `apply`, `allow`: required (§1). `setup`, `list`, `apply-all`: none. §1 root resolution finds only a `package.json` with a `commands` array, so an extension with tools or an MCP server but no commands resolves only through `--root`; the `scaffold` skill always passes `--root`.

**Network** none. Child processes, through `execFile` with argument arrays: git for the ignore check (`mcp-gitignore`), as `rx preflight` already does; and one metadata probe per existing project file (below). §1 says `ls` is never run; this command is the one documented exception, and only with the exact arguments below.

**State** the list file and its lock (below); a backup of each project file before rx replaces it (Backups, below); writes the target extensions' `.claude/settings.local.json` (and creates `.claude/` when needed); reads `~/.claude.json` as stated above, and each candidate's `package.json`, `ai.yaml`, `ai.json` and `.gitignore` files.

`rx mcp` with no subcommand, or an unknown one, is the shared `ERROR args`. Argument and root errors the dispatcher reports before the command runs are the shared `ERROR args` / `ERROR root` alone (§1), with none of the checks below.

#### Names

A **server name** is the exact, case-sensitive string Claude Code shows for a server (`claude.ai Slack`, `plugin:cloudflare:cloudflare`, `MCP_DOCKER`). A valid name is a string of 1–256 UTF-16 code units, equal to its own trim, containing no C0 control (U+0000–U+001F), DEL (U+007F), C1 control (U+0080–U+009F), U+2028 or U+2029. Every name rx stores or writes passes this test: `--add`, `--remove` and `allow` values that fail it are `ERROR args`; imported names that fail it are `FAIL mcp-from`. rx does not check names against what Claude Code knows; a misspelled name denies nothing.

#### Text escaping

Every name and path interpolated into a text-format message or detail is escaped onto one line: `\` → `\\`, LF → `\n`, CR → `\r`, TAB → `\t`, and every other C0, DEL, C1, U+2028 and U+2029 character → `\u{XXXX}` (uppercase hex). A result's message and details are the same in every format (§1: a message is one line), so they carry the escaped text in JSON too, and so does every filesystem or child-process error message rx quotes in them; `data` carries the raw strings. Markdown output applies §1's Markdown escaping to the already escaped text.

#### Project paths

A project's **canonical path** is `fs.realpathSync.native(p)` when `p` exists, else `path.resolve(p)`. Every project path is canonicalized before anything else uses it: the extension test, exception lookups, planning and writing. `apply-all` canonicalizes every `projects` key, then deduplicates: keys that share a canonical path are one project, and each extra key counts once under `skipped.alias`. Original keys appear only in that diagnostic count.

#### The list file

Path: `$XDG_CONFIG_HOME/raycast-harness/mcp/list.json`, default `~/.config/raycast-harness/mcp/list.json`.

```json
{
  "version": 1,
  "servers": ["MCP_DOCKER", "claude.ai Slack"],
  "exceptions": { "/abs/raycast-craft": ["claude.ai Granola"] },
  "updatedAt": "2026-12-07T18:00:00.000Z"
}
```

- `servers`: the user's list.
- `exceptions[P]`: names `allow` turned back on in project P; `apply` skips them there.

Valid when: exactly these four keys; `version` is `1`; `servers` is an array of valid names with no duplicates, sorted by UTF-16 code unit; `exceptions` is an object whose keys are absolute paths (`path.isAbsolute`) and whose values are non-empty, duplicate-free, sorted arrays of valid names; `updatedAt` is a string equal to `new Date(updatedAt).toISOString()`. Anything else is malformed. Every writer validates the whole new document with the same validator before writing it.

**Reading keys.** A reader canonicalizes every key of `exceptions` (Project paths). Keys that share a canonical path merge (union, sorted). A key whose folder no longer exists keeps its `path.resolve` form and matches nothing. Every write stores keys in canonical form, so the aliases an older file holds are merged the first time rx writes it.

**Filesystem policy, reported under `mcp-config`** (all checks with `lstat`, never following a symlink):
- `$XDG_CONFIG_HOME/raycast-harness/`: when present, must be a directory (a symlink is `ERROR`); its mode is not checked here (the attestation-key rules own it). When absent, only a write creates it, with mode 0700.
- `mcp/`: when present, must be a directory owned by the current uid with no group or other bit, else `ERROR mcp-config` naming it and the fix (`chmod 700 <dir>`; a symlink or a wrong owner: move it aside). When absent, only a write creates it, with mode 0700.
- `list.json`: when present, must be a regular file, owned by the current uid, link count 1, no group or other bit, else `ERROR mcp-config` naming it and the fix (`chmod 600 <file>`; otherwise move it aside).
- An absent `mcp/` or `list.json` means "no list stored". Reading creates nothing.
- **Write:** a temp file `mcp/list.json.<pid>-<8 random hex>.tmp`, opened `wx` with mode 0600; `fchmod` 0600; write every byte (a write that makes no progress is a failure); `fsync`; then, only when `list.json` is still what this run read (the same bytes, `dev`, `ino`, `size`, `mtimeMs` and `ctimeMs`; or, when no list existed, still absent), rename over `list.json`; `fsync` of `mcp/`. A list someone edited or created while rx worked is never overwritten: the detail is `<list> changed while rx was working; rx did not overwrite it, so that edit stands` (or `<list> appeared while rx was working; rx did not overwrite it`). **Publication state:** `rename-failed` (any failure before or at the rename, including a filesystem-policy failure found at publication time and an intervening edit; the temp is deleted and `list.json` is unchanged; it is reported under `mcp-save` or `mcp-exception`, never as a second `mcp-config`), `renamed-unsynced` (the rename succeeded, so the new list is visible, but the `mcp/` sync failed, so durability is not confirmed), or `ok`. `mcp-save` and `mcp-exception` report it: `ok` is the PASS; `renamed-unsynced` is `ERROR` with the detail `<list>: saved; directory sync failed, durability not confirmed`; `rename-failed` is `ERROR` with `<list>: not changed: <error>`.
- A malformed or rejected list is never overwritten or repaired: every subcommand reports `ERROR mcp-config` and writes nothing. `rx guard` protects `$XDG_CONFIG_HOME/raycast-harness/` from agent writes (`src/audit/protected-paths.mjs`), so the user fixes or removes it by hand.

**The lock.** A fail-closed lock file: no waiting, no stale detection, no eviction.
- **Who takes it:** `setup`, `apply`, `apply-all` and `allow` (`--undo` included), each without `--dry-run`, when a list is stored. `setup` takes it even when it is creating the first list. `allow` without `--undo` also takes it with no list stored whenever it will write the project file, so every backup and prune happens under the lock; as soon as its plan needs a write, it takes the lock and starts over under it: the list, inspection, the gate and the plan are read again, and it reports and commits from that second pass. It never commits without the lock.
- **Held for:** the whole run, from the first read of `list.json` through every project write and the last list publication.
- **Acquire:** create `mcp/.rx-lock` with `open(path, "wx", 0o600)` (`O_CREAT | O_EXCL`), then write `{ "token": "<32 random hex>", "pid": number, "startedAt": "<ISO>" }`. The pid and time are for a human reading the file; rx never acts on them.
- **Already exists:** `ERROR mcp-config <lock> exists: another rx mcp may be running; if none is, delete <lock>`. Nothing else runs. rx never reads the file to decide this, so an empty, truncated or malformed lock file (for example, one left by a crash between the create and the write) gets the same ERROR and the same manual-delete instruction. `rx guard` protects this directory from agent writes, so the user deletes the file.
- **Release:** in `finally`, and only by the run that created it: rx reads the file, and unlinks it only when its `token` equals this run's token. Otherwise it leaves the file alone.
- **Runs without the lock:**
  - `list` and every `--dry-run` take no lock and create, change or delete nothing in the user's files, rx's config directory or any extension; only the ignore check's scratch state under the OS temp directory comes and goes (What it never does).
  - `apply` and `apply-all` with no list stored stop at `mcp-config` N/A, so they take no lock and change nothing either.
  - `allow` with no list stored takes no lock when it writes nothing: nothing to remove, a refused or ungated project, or `--undo`. When it will write the project file, it takes the lock (Who takes it), backs the file up under it, and creates `mcp/` and `mcp/backups/` when needed; it still writes no list and records no exception.
- **Fresh read:** every list merge starts from `list.json` read under the lock.

#### The extension test

A folder `P` (canonical) is a **Raycast extension** when all of these hold. The source is Raycast's manifest docs (developers.raycast.com/information/manifest): `name`, `title` and `icon` are required top-level properties. `commands`, `tools` and an MCP configuration are each optional entry points; an MCP configuration may live in `package.json` `ai.mcp` or as `mcp` in `ai.yaml` at the extension root, and alone makes a working extension.
1. `P/package.json` is a regular file (a symlink to one is followed) whose content parses as a JSON object;
2. `dependencies` or `devDependencies` is a plain object that has `@raycast/api` as an own key;
3. `name`, `title` and `icon` are each a non-empty string;
4. at least one entry point, tried in this order, stopping at the first that holds:
   a. `commands` is an array with at least one element;
   b. `tools` is an array with at least one element;
   c. `ai` is a plain object whose `mcp` is a plain object;
   d. `P/ai.yaml` has a top-level `mcp` key, detected by a line that matches `/^(mcp|"mcp"|'mcp')[ \t]*:/`. rx ships no YAML parser (its `dependencies` hold none), and this line test is exact for a block-mapping root: a top-level key starts at column 0, and no block scalar or nested value can. **Narrowed contract:** a root written in flow style (`{mcp: …}`) or a key written across lines is not detected, and such an extension must have another entry point to be treated;
   e. `P/ai.json` parses as a JSON object whose `mcp` is a plain object. Raycast's manifest page documents `ai.yaml`; `ai.json` is included because extensions on this machine use it for the same configuration.

   `ai.yaml` and `ai.json` are read only when a–c fail. A read error other than `ENOENT` on either, or an `ai.json` that does not parse as an object, gives the outcome `unreadable-ai-config`.

Entries of `commands` and `tools` are not inspected (rx uses no command or tool name; Raycast's own build validates them).

Outcome for each folder:
- `extension`;
- `missing-dir`;
- `no-package-json`;
- `unreadable-package-json`: a read error other than `ENOENT`, or content that does not parse as an object;
- `unreadable-ai-config`;
- `not-extension`, with the first failing rule as its reason: `no @raycast/api dependency`, `no manifest name, title or icon`, or `no commands, tools or MCP configuration`.

Verified read-only on this machine, 2026-12-07, against the 157 keys of `projects` in `~/.claude.json`:

| Outcome | Folders |
|---|---|
| `extension` | 49 |
| `not-extension` | 27 |
| `no-package-json` | 54 |
| `missing-dir` | 27 |
| `unreadable-package-json` | 0 |

- **The 49** are 42 `…/chrismessina/raycast-*` folders plus `brew`, `capture-raycast-metadata`, `context7`, `gh-pr-tracker`, `producthunt`, `sf-symbols-search` and `stripe`.
- **Entry points:** all 49 have commands (21 also have tools, 6 also `ai`); none is tools-only or MCP-only.
- **AI config files:** 14 `ai.yaml` / `ai.json` files exist in these folders, and none has a top-level `mcp`.
- **Rejected on purpose:** `raycast-harness` fails rule 2. The libraries `raycast-downloader`, `raycast-faker` and `raycast-logger` pass rule 2 and fail rule 3 (no `title`, no `icon`).
- **Aliases:** canonicalization was not run against these keys; the alias count is for the implementation's test to establish.

#### The keep-on rule

> **Superseded after 0.7.0:** the slug is now the `package.json` `name` only; the folder slug kept Claude Docs on for `raycast-docs`. The current rule is in docs/commands.md § The keep-on rule.

An extension's **slugs** are its `package.json` `name` and the basename of canonical `P` with one leading `raycast-` removed. Each is normalized: lowercased, every character outside `a-z0-9` removed; a normalized slug shorter than 3 characters is dropped. A server's **match key** is its name with one leading `claude.ai ` removed, normalized the same way. A server **belongs to** the extension when its match key contains any slug. A server that belongs to the extension is never added.

On this machine (checked by hand against the 43 server names that appear in its `~/.claude.json`):

| Extension | Kept on |
|---|---|
| `context7` | claude.ai Context7, context7 |
| `producthunt` | claude.ai Product Hunt, producthunt |
| `raycast-cosign` | cosign |
| `raycast-craft` | claude.ai Craft, claude.ai Reverse Claude Daily Notes in Craft |
| `raycast-docs` | claude.ai Claude Docs (only through the folder slug: `name` is `raydocs`) |
| `raycast-fathom` | claude.ai Fathom, fathom |
| `raycast-happenstance` | claude.ai Happenstance |
| `raycast-mercury` | claude.ai Mercury |

#### The project file and the merge

Target: `P/.claude/settings.local.json`. On this machine all 49 extensions already have one:
- 48 are mode 0644 and 1 is 0600;
- 42 carry the `com.apple.provenance` extended attribute;
- none has an ACL, none is tracked by git, and none has `deniedMcpServers`;
- their other keys include `disabledMcpjsonServers`, `enabledMcpjsonServers`, `enabledPlugins`, `permissions`, `outputStyle` and `skillOverrides`.

Claude Code itself writes this file (for example, when the user answers "always allow").

An entry **denies name N** when it is a plain object whose `serverName` is the string N, whatever other keys it has. An entry is **exact for N** when it is a plain object whose only key is `serverName` and whose value is N, which is the shape rx writes.

**Apply.** `additions` = the list's `servers`, minus names an existing entry already denies, minus names that belong to the extension, minus `exceptions[P]`, in the list's order. The new `deniedMcpServers` is the existing array, unchanged, followed by one `{ "serverName": N }` per addition; an absent key is created at the end of the object. Every other key, and every existing entry (any shape, duplicates included), keeps its value and position. `apply` never removes an entry.

**Keep-on report.** Independent of additions: every project whose file was read reports each server that belongs to the extension and that an existing entry already denies (`mcp-keep-on`). rx leaves such an entry in place.

**Allow.** The user running `allow <name>` wants `<name>` usable in that project, so `allow` removes every entry in P's `deniedMcpServers` that is exact for `<name>`, whoever wrote it. rx keeps no record of which entries it wrote.
- **Other denying entries are left alone.** An entry that denies `<name>` but is not exact for it (it has extra keys) is left untouched, as is any `serverUrl` or `serverCommand` entry. rx cannot tell whether a URL or command entry matches `<name>`, so it does not judge it.
- **The warning:** a non-exact entry that denies `<name>` gives `WARN` naming the file and the manual edit. The output also always adds the detail `entries matching by serverUrl or serverCommand are not checked; if <name> stays off, look for them in <file>`.
- **The exception:** after the project file, the same run adds `<name>` to `exceptions[P]` (when a list is stored), so later `apply` and `apply-all` runs skip it. With no list stored, `allow` still removes the exact entries and records nothing (Decision 14).

`--undo` removes `<name>` from `exceptions[P]` (and drops the key when its array empties). It never reads or writes a project file; the next `apply` denies the server again.

Removing a name from `servers` (`setup --remove`) changes no project file: denies already written stay until `allow` removes them.

#### Write order

**`apply` and `apply-all`** write no list. They read `exceptions` under the lock and write project files only.

**`allow`**, under the lock (when a list is stored):
1. **Write the project file** (the removals).
2. **Publish the list** with the exception added.

Step 2 runs when the project's outcome is `written`, `written-unsynced`, `changed-after` or `verify-error`, or when nothing was removed. In each of those cases the removal, if any, already reached the file. Step 2 does not run after `write-refused` or `write-error`: the deny is still in place, so recording the exception would claim a server is on when it is not.

How step 2 can end:
- **`rename-failed`:** `ERROR mcp-exception` with the message `removed the deny from <file> but could not record the exception; the next rx mcp apply denies <name> again; run rx mcp allow <name> --root <P> again`. The rerun finds nothing to remove and records the exception. A crash between the two steps leaves the same state, and the same rerun repairs it.
- **`renamed-unsynced`:** `ERROR mcp-exception` with the message `exception <name> for <P> saved in <list>; directory sync failed, durability not confirmed`. The exception is visible, and the next `apply` honors it.

**`setup`** publishes the list only.

#### Writing a project file

Inspection never mutates. Per project, independently; a refusal in one project never stops another.

**Inspect** (`mcp-files`; read-only):
1. **Folder.** Check `P/.claude` with `lstat`:
   - absent: modeled as new (both the folder and the file);
   - a directory owned by the current uid: used;
   - anything else (a symlink, a file, another owner): refused, `cannot write <P>/.claude: <reason>`.
2. **File.** Check `P/.claude/settings.local.json` with `lstat`:
   - absent: treated as `{}`, a new file;
   - otherwise it must be a regular file (not a symlink), owned by the current uid, with link count 1, else refused.

   Record the snapshot `S0`: bytes, `dev`, `ino`, `size`, `mtimeMs`, `ctimeMs`, `mode` (type and permission bits), `nlink`, `uid`, `gid`. The `ctimeMs` field catches any later `chmod`, `chown`, ACL or xattr change.
3. **Metadata probe** (existing file only). rx refuses metadata it cannot carry across a rename:
   - **Path guard:** a file path containing a line feed is refused (`rx cannot probe a path containing a line break`), so output lines split cleanly.
   - **Special mode bits:** setuid, setgid and sticky are refused, not preserved: the grammars below accept only `-`, `r`, `w` and `x` in the nine permission positions. A refused file gets `<file> has a setuid, setgid or sticky bit that rx's rename would drop; clear it (chmod u-s,g-s,-t <file>) or edit the file by hand`.
   - **darwin:** `execFile("/bin/ls", ["-ldneO@", "--", file], { env: { LC_ALL: "C" } })`, an argument array with no shell. `-O` prints the file flags; `-n` prints the owner and group as numbers, so no account name can shift the fields. rx splits stdout on `\n` and drops the one empty string after the final newline, then applies this grammar:
     - **Line 1, mode field:** the first whitespace-separated token. It must match `/^-[-rwx]{9}[@+]?$/`, a regular file without special bits. A trailing `+` means an ACL: refused. Apple's `ls` prints `@` instead of `+` when the file has both, so the ACL rows below are checked as well.
     - **Line 1, numeric fields:** the second, third and fourth tokens (link count, uid, gid) must each be a decimal number, else `rx cannot parse ls output for <file>`. The uid must be the current uid and the gid the file's `lstat` gid, else refused: `ls reports <file> as owned by <uid>:<gid>, not <uid>:<gid>; run the command again`.
     - **Line 1, flags field:** the fifth whitespace-separated token (after mode, link count, uid and gid). It must be exactly `-`, meaning no flags. Any other value is refused: `<file> has file flags <flags> that rx's rename would drop; clear them (chflags 0 <file>) or edit the file by hand`. rx never parses the rest of the line, so it never reconstructs the path.
     - **Every later line must match `/^\tcom\.apple\.provenance\t *[0-9]+ ?$/`.** Any other line is refused:
       - one matching `/^ [0-9]+: /` is an ACL row: `<file> has an ACL that rx's rename would drop; remove it (chmod -N <file>) or edit the file by hand`;
       - one starting with `\t` is another extended attribute: `<file> has extended attribute <name> that rx's rename would drop; remove it (xattr -d <name> <file>) or edit the file by hand`;
       - anything else: `rx cannot parse ls output for <file>`.
     - **`com.apple.provenance` is accepted and not carried over:** it is macOS's own provenance tag, not access policy.
     - Observed on Darwin 27.2.0, 2026-12-07 (the only version checked; the parser fixtures below pin this grammar):
       - with `-ldeO@`, a real settings file printed `-rw-r--r--@ 1 messina  admin  - 111 Aug 27 11:46 <path>`, then `\tcom.apple.provenance\t 11 `;
       - a scratch file with the `uchg` flag printed `-rw-r--r--@ 1 messina  wheel  uchg 2 …`;
       - with `-lde@` (no `-O`), a scratch file with an ACL and an extra attribute printed the provenance row, then `\tcom.example.x\t1 `, then ` 0: group:everyone deny delete`, with the mode field `-rw-r--r--@`, not `+`.
   - **linux:** `execFile("ls", ["-ld", "--", file], { env: { LC_ALL: "C" } })`. stdout must be exactly one line, whose first whitespace-separated token matches `/^-[-rwx]{9}[.+]?$/`. A trailing `+` means an ACL: refused. **Documented limit:** on Linux, extended attributes and file attributes (`chattr` flags) are not checked, and the rename drops them; Node has no API for either, and `lsattr` is not always installed.
   - **any other platform:** refused, `rx cannot check this file's ACLs on <platform>`.
   - **Probe failure:** a probe that cannot run, exits non-zero, or prints output outside the grammar is refused.
4. **Validate.** The bytes must parse as a plain object, and `deniedMcpServers`, when present, must be an array. The bytes must be valid UTF-8 (a strict decode; else refused: `<file> is not valid UTF-8; rx cannot rewrite it`). Round-trip gate: the UTF-8 bytes of `JSON.stringify(parsed, null, 2)`, plus `"\n"` exactly when the bytes end in one, must equal the file's bytes (all 49 files on this machine pass; each ends in `"\n"`). Otherwise refused: `rx cannot rewrite <file> without reformatting it`. A new file is written as `JSON.stringify(doc, null, 2) + "\n"`.

**Gate and plan** (read-only): `mcp-gitignore` (Shipping), then the merge. Under `--dry-run`, every project stops here.

**Commit** (only when the project passed the gate, has a real change, and the run is not a dry run):

5. **Folder.** When step 1 modeled `.claude` as new: `mkdir` `P/.claude` (not recursive: `P` exists), record its `dev` and `ino` from an `lstat` right after, and `chmod` 0755 through a descriptor opened without following a symlink. `EEXIST` means something appeared since inspection: refused, `<P>/.claude appeared while rx was working; run the command again`. For an existing folder, step 1 recorded its `dev` and `ino`. **Folder identity:** immediately before the temp file is created, and again immediately before the rename, rx runs `lstat` on `P/.claude` again: it must be a directory, not a symlink, owned by the current uid, with the recorded `dev` and `ino`. Otherwise refused: `<P>/.claude was replaced while rx was working; nothing written there; run the command again`.
6. **Temp.** Open `P/.claude/settings.local.json.rx-<pid>-<8 random hex>.tmp` with `wx`, then:
   - `fstat` it and confirm its `dev` is the folder's recorded `dev`, else refused as a replaced folder;
   - `fchmod` to `S0.mode & 0o777` (a new file: 0644);
   - when its `gid` differs from `S0.gid`, `fchown(-1, S0.gid)` (a new file keeps the folder's group);
   - `fstat` it, and confirm the permission bits, uid (current) and gid are as intended, else refused;
   - write every byte (a write that makes no progress is an error); `fsync`.
7. **Compare.** `lstat` and read the target again. For an existing file it must still be a regular file with `nlink === 1`, and its bytes, `dev`, `ino`, `size`, `mtimeMs`, `ctimeMs`, `mode`, `uid` and `gid` must equal `S0`. A new file must still be absent. Otherwise rx deletes the temp, and the project is refused: `<file> changed while rx was working; nothing written there; run the command again`.
8. **Rename** the temp over the target, after the folder identity check. A failure deletes the temp: `write-error`, target untouched.
9. **Sync** `P/.claude` (`fsync`). A failure is `written-unsynced`: the new content is in place, but its durability is not confirmed.
10. **Verify.** Read the target again:
    - equal to what rx wrote: verified;
    - different: `changed-after`;
    - unreadable: `verify-error`.

**Aborted before publication.** If commit throws anything other than the per-project conditions in steps 5–10 (an internal error), rx stops committing:
- the project in progress gets `write-error`, with its temp file deleted;
- every planned project not yet reached gets `aborted`, its file untouched, and `mcp-write` reports `ERROR` with the detail `<P>: not written; the run stopped after an error in <P'>`;
- the lock is still released in `finally`.

**Residual race (Decision 15: option B, the owner, 2026-12-08: accepted as documented, with a backup before every write; see Backups below).** No lock is shared with Claude Code, and rx cannot detect every concurrent change.
- **A save before the rename is lost.** If a Claude Code session saves this file after step 7's compare and before step 8's rename, the rename replaces that save. Step 10 cannot see the loss, because it reads back rx's own bytes and reports verified.
- **The loss can be any key.** What is lost is whatever that save changed: permission rules, hooks, enabled plugins, MCP choices, or any other project-local setting. It is not limited to rx's keys.
- **The window has no bound.** A scheduler pause or a slow filesystem can stretch the time between compare and rename.
- **The folder can still be swapped within a single system call.** Node has no `openat`, so rx cannot bind its operations to the folder it validated. It re-checks the folder's identity right before creating the temp file and right before the rename (commit step 5), which leaves only the gap between each check and the system call after it. A process that replaces `P/.claude` with a symlink inside that gap can still redirect the temp file or the rename. Like the save race above, this is accepted and documented (Decision 15).
- **A temp file can be stranded in a folder that was moved away.** If `P/.claude` is moved away after rx created its temp file, the rename is refused, and rx can delete the temp file only through the original path (Node has no `unlinkat`). It deletes it only when both hold: the folder is still the one rx validated (dev, ino, owner, not a symlink), and the path is a regular file with the temp file's own dev and ino (rx keeps the temp file's descriptor open until cleanup is done, so the inode cannot be reused). Otherwise rx leaves the entry untouched and names it: the refusal detail ends `rx's temp file <name> remains inside the .claude directory that was moved away (dev <dev>, ino <ino>); delete it by hand` when the folder was moved, or `rx's temp file <name> could not be removed safely; it was replaced or moved; delete it by hand if it is rx's` when the folder stayed, and `data` carries `leftoverTemp: { name, dev, ino }` (`null` otherwise) on the project row (`apply`, `apply-all`) or the run (`allow`).
- **The backups directory can still be swapped within a single system call.** The same lack of `openat` applies to the backup chain (Backups). rx re-checks the chain right before each operation, which leaves only the gap between each check and the system call after it. A process that replaces `mcp/backups/` or `<id>/` with a symlink inside that gap can redirect that one backup write or retention unlink. Accepted and documented (Decision 15).
- **A later save can undo rx.** A session that read the file before the rename and saves after it can replace rx's version, dropping its entries and anything else that changed. Step 10 catches this only if the save lands before step 10 reads.

Exposure is lower than for `~/.claude.json`: only sessions running in that one project write this file, and only when a project-local setting changes. Lower frequency does not limit what can be lost.

Every successful write carries the fixed note: `restart or start Claude Code sessions in these projects after this; a session open now keeps its servers until it restarts`.

#### Backups (Decision 15, option B)

Before rx replaces an existing project file, it keeps a copy of the exact bytes it inspected. The one place this happens is the marked Decision 15 slot at the start of `writeProjectFile` (`src/mcp/project.mjs`), using `src/mcp/backup.mjs`.
- **Where:** `$XDG_CONFIG_HOME/raycast-harness/mcp/backups/<id>/`, where `<id>` is the first 16 hex characters of SHA-256 of the canonical project path. `project.txt` holds that path and a line feed. rx writes it once and checks it on every later backup; a `project.txt` that names another project refuses the backup. Each backup is `<yyyymmddThhmmssZ>-<pid>-<4 random hex>.json` (UTC), holding the original file's bytes exactly.
- **Policy:** the list file's policy. Every check is an `lstat`, and a symlink is never followed. Every directory is owned by the user with no group or other bit, and is created 0700 exactly. Every file is created `wx` and set to 0600. Every backup and every prune happens under the lock, including `allow` with no list stored (The lock). rx records the `dev` and `ino` of each directory in the chain (`mcp/`, `backups/`, `<id>/`) once it validates it. It checks the whole chain again with `lstat` immediately before each later operation that goes through a path: the `mkdir` of `<id>/`, reading or creating `project.txt`, creating the backup file, confirming after verification that the path still names that file, each directory `fsync`, and each cleanup or retention unlink. Each directory must be a directory, not a symlink, owned by the user, with its recorded `dev` and `ino`. A mismatch refuses the backup (`<dir> was replaced while rx was working`), so nothing is written to the project. Writing, `fsync` and verification go through the descriptor rx opened when it created the file, and that descriptor stays open until any cleanup ends. Verification reads the bytes back from offset 0 of that descriptor and checks mode 0600 and the size, then checks that the path is still a regular file with the same `dev` and `ino`. On any failure, rx deletes the file only when the chain validates and the path is a regular file with the `dev` and `ino` it created (the project temp file's cleanup rule). Otherwise it leaves the file in place: the refusal detail adds `rx left <path> in place: it could not be removed safely; delete it by hand if it is rx's`, and `data` carries `leftoverBackup` (the path, or `null`) on the project row or the `allow` run. Each retention unlink also requires the entry to keep the `dev` and `ino` it had when listed. Retention always keeps the backup this run just made, plus the 9 newest others, so a clock that went backwards cannot prune it.
- **When:** at commit, after the gate and the plan and before the first change to the project (before commit step 5). The backup is written completely, `fsync`ed, read back and compared, and its folder is `fsync`ed. Any failure is `write-refused`, `could not back up <file>; rx wrote nothing to it: <error>`, and nothing is written to that project. The backup holds the bytes rx inspected, and the pre-rename compare (commit step 7) refuses the write if the file changed before that compare. It cannot see a save that lands after the compare and before the rename (the residual race below). Such a save is overwritten, and it is not in the backup.
- **A new file:** rx is creating `settings.local.json`, so there is nothing to back up. The write detail says `(backup: none, new file)`, and `backup` is `null`.
- **Output:** each written file's `mcp-write` detail is `<file> (backup: <path>)`. `data.projects[].backup` (`apply`, `apply-all`) and `data.backup` (`allow`) hold the backup's path, or `null`. They hold it even when a later step refused or failed the write.
- **Retention:** after each successful backup, rx keeps the newest 10 backups in that project's folder. Only regular files whose names match `^[0-9]{8}T[0-9]{6}Z-[0-9]+-[0-9a-f]{4}\.json$` are counted or deleted. A symlink is never followed or counted, and nothing else in the folder is touched. "Newest" means the latest timestamp in the name, then the latest modification time, then the name. A pruning failure adds a `WARN` detail to `mcp-write` and never blocks.
- **Dry runs and `list`** never create a backup or the backups directory.
- **Restore is manual:** copy a backup over the file, `cp <backup> <P>/.claude/settings.local.json`, then restart Claude Code sessions in that project. There is no restore subcommand.

#### Shipping

`ray publish` copies the extension root. Only `.gitignore` files the extension itself ships keep a file out of a Store PR (`src/preflight/gitignore.mjs`); global excludes and `.git/info/exclude` do not count.

The owner's standing rule: nothing that must not ship may live in an extension root unless that extension's own `.gitignore` lists it. Two existing checks catch `.claude/` on rx's ship path: `rx holdout out` (its default `localOnly` includes `.claude`, `src/commands/holdout.mjs:33`) and `rx preflight` `agent-scaffolding` (`src/rules/store.json`). Neither covers a plain `ray publish`, so they are not enough.

So every project file write (`apply`, `apply-all`, and `allow` without `--undo`) is gated on one question: do the extension's shipped `.gitignore` files exclude `.claude/settings.local.json`? `ignoredPredicate` decides, the same function `keep-gitignored` uses.
- **When they do not:** the project gets `FAIL mcp-gitignore` with the detail `add the line .claude/settings.local.json to <P>/.gitignore`. rx plans nothing for it, creates nothing in it and writes nothing to it, dry run or not. Other projects proceed.
- **rx never edits `.gitignore`.**

On this machine, 16 of the 49 extensions would FAIL. That is an estimate from `git check-ignore` with global excludes off, which still counts `.git/info/exclude`. Two of them, `raycast-craft` and `raycast-scrawl`, are ignored by no rule at all.

---

#### `rx mcp setup`

**Arguments.**
- At least one of `--from`, `--add`, `--remove` is required (`ERROR args` otherwise).
- `--from` is given at most once; `--add` and `--remove` are repeatable; a name given to both is `ERROR args`.

**`--from <dir>`.** rx reads `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` when that variable is set and not blank) and looks up `projects[path.resolve(dir)]`, then `projects[canonical(dir)]`. The folder need not be an extension.

**The new list.**
- `servers` = (stored `servers`, or `[]`) ∪ the entry's `disabledMcpServers` ∪ `--add`, minus `--remove`.
- `exceptions` is unchanged (or `{}`).

**`--dry-run`** writes nothing, creates nothing outside the OS temp directory and takes no lock.

| Order | Check | Verdicts | Blocks later checks when |
|---|---|---|---|
| 1 | `mcp-config` | `PASS no list yet; setup will create <list>` (dry run: `would create`); `PASS read <list>: N servers`; `ERROR` filesystem policy, malformed, or the lock file exists | ERROR |
| 2 | `claude-json` | `PASS read <path>`; `N/A no --from`; `ERROR <path> not found` / `does not parse as a JSON object` / `projects is not an object` | ERROR |
| 3 | `mcp-from` | `PASS N servers from projects["<key>"]`; `N/A no --from`; `FAIL no entry for <dir> in <path>`; `FAIL projects["<key>"].disabledMcpServers is absent or empty; turn servers off there with /mcp first, or use --add`; `FAIL projects["<key>"].disabledMcpServers is not an array`; `FAIL` with one detail per invalid element, `index <i>: <reason>` | FAIL |
| 4 | `mcp-save` | `PASS wrote <list>: N servers (+a, −r)`; `PASS dry run: would write <list>: N servers (+a, −r)`; `PASS unchanged: N servers in <list>` (no write). `WARN` instead of PASS, with the same message, when a `--remove` name is not in the list: one detail per such name, and the write still happens (or would). A `--remove` that took effect adds the detail `project files that already deny it keep it; use rx mcp allow <name> --root <dir> per project`. `ERROR` by the list's publication state (`rename-failed`, `renamed-unsynced`) | — |

A blocked check is `N/A not reached: <id> did not pass`.

`data`: `{ "list": string, "dryRun": boolean, "before": string[] | null, "after": string[] | null, "added": string[], "removed": string[], "from": { "dir": string, "key": string, "count": number } | null, "publication": "ok" | "renamed-unsynced" | "rename-failed" | null }`.
- `before` is null when no list existed.
- `after` is null when step 4 was not reached or the publication state is `rename-failed`.
- `publication` is null when nothing was written (a dry run, unchanged, or not reached).
- `added` and `removed` are `[]` when step 4 was not reached.
- `from` is null without `--from`, or when `mcp-from` did not pass.

#### `rx mcp list`

Read-only: no lock, nothing created.

`mcp-config` gives one of:
- `PASS N servers in <list>`, with one detail per server, then one per exception (`exception <path>: <name>`);
- `N/A no list stored at <list>; run rx mcp setup --from <dir> or --add <name>`;
- `ERROR` for the filesystem policy or a malformed list.

`data`: `{ "list": string, "servers": string[] | null, "exceptions": object | null }`, null when there is no list or on `ERROR`. Keys are canonical, and merged as stated in "Reading keys".

#### `rx mcp apply` and `rx mcp apply-all`

`apply` targets the canonical resolved root and FAILs when it is not an extension. `apply-all` targets every canonical, deduplicated `projects` key in `~/.claude.json` that passes the extension test. Folders Claude Code has never opened are not found, which is why `scaffold` runs `apply` on new ones.

| Order | Check | Verdicts | Blocks later checks when |
|---|---|---|---|
| 1 | `mcp-config` | `PASS N servers in <list>`; `N/A no list stored at <list>; run rx mcp setup to use this`; `ERROR` filesystem policy, malformed, or the lock file exists | not PASS |
| 2 | `claude-json` (apply-all only; `apply` reports `N/A apply reads no ~/.claude.json`) | `PASS read <path>: N project entries`; `ERROR` as in setup | ERROR |
| 3 | `mcp-targets` | apply: `PASS <P> is a Raycast extension`; `FAIL <P> is not a Raycast extension: <outcome>: <reason>`. apply-all: `PASS N of M project entries are Raycast extensions`, with one detail per outcome count and one for `alias`; `WARN` with the same message plus one detail per `unreadable-package-json` or `unreadable-ai-config` folder (each skipped); `N/A no project entry in <path> is a Raycast extension` | FAIL or N/A |
| 4 | `mcp-files` | `PASS N project files inspected` (inspect steps 1–4); `FAIL` with one detail per refused project, each skipped while the others continue | no project passed |
| 5 | `mcp-keep-on` | `WARN N project(s) already deny a server named after the extension; rx leaves it`, detail `<P>: <name> (slug <slug>); rx mcp allow <name> --root <P> removes an exact entry; edit <file> by hand for any other`; `N/A no project denies its own service` | never |
| 6 | `mcp-gitignore` | `PASS N project(s) exclude .claude/settings.local.json in their own .gitignore`; `FAIL n of N project(s) do not; rx writes nothing to them`, with one detail per failing project, `<P>: add the line .claude/settings.local.json to <P>/.gitignore`; `ERROR` with one detail per project whose ignore rules could not be decided (git failed and the fallback matcher threw). Each failing or erroring project is skipped | no project passed |
| 7 | `mcp-plan` | `PASS [dry run: would add \| added] A entries across K projects`, with one detail per project that passed checks 4 and 6: `<P>: +n <names>`, `<P>: up to date`, or `<P>: new file, +n <names>`. A kept-on server appends `; kept on: <name> (slug <slug>)`; an exception appends `; exception: <name>`. `N/A every project is up to date` | N/A, and then later checks are `N/A nothing to change` |
| 8 | `mcp-write` | `PASS wrote K project files`, with one detail per file and the fixed restart note as the last detail; `N/A dry run`; `FAIL` with one detail per project refused at commit steps 5–7 (`write-refused`); `ERROR` with one detail per `write-error` (step 8), `written-unsynced` (step 9, detail `<file>: written; directory sync failed, durability not confirmed`) or `aborted` project | never |
| 9 | `mcp-verify` | `PASS every written file holds what rx wrote`; `WARN` with one detail per `changed-after` file (`run rx mcp apply-all --dry-run to see what stuck`); `ERROR` with one detail per `verify-error`; `N/A dry run`; `N/A nothing written` | — |

**Rules for the table.**
- **Every check id appears exactly once per run, in this order.**
- **Blocked checks:** a check after a blocking result is `N/A not reached: <id> did not pass`. After `mcp-config` N/A, every later check is `N/A not reached: no list stored`.
- **Per-project results only skip the projects they name:** a `mcp-targets` WARN, a `mcp-files` or `mcp-gitignore` FAIL or ERROR for some projects, `mcp-keep-on`, and a `mcp-write` FAIL or ERROR. None of them stops a write to another project.
- **The exit still reflects them:** one skipped or failed project makes the exit 1 (FAIL) or 2 (ERROR), even when every other project was written.
- **Mixed outcomes:** a result that covers several projects (`mcp-files`, `mcp-gitignore`, `mcp-write`, `mcp-verify`) takes the worst verdict present (`ERROR` > `FAIL` > `WARN` > `PASS`), and every project has its own detail.

**`data`** is one object:

```
{ "list": string, "claudeJson": string | null, "dryRun": boolean,
  "projects": [ { "path": string, "file": string, "slugs": string[],
                  "outcome": "refused" | "not-gitignored" | "gitignore-error" | "up-to-date" | "planned" | "aborted" | "write-refused" | "write-error" | "written-unsynced" | "written" | "changed-after" | "verify-error",
                  "reason": string | null, "newFile": boolean | null,
                  "added": string[], "keptOn": string[], "excepted": string[], "alreadyDeniedOwn": string[],
                  "gitignored": boolean | null, "leftoverTemp": { "name": string, "dev": number, "ino": number } | null, "backup": string | null, "leftoverBackup": string | null } ],
  "skipped": { "alias": number, "missing-dir": number, "no-package-json": number, "not-extension": number,
               "unreadable-package-json": string[], "unreadable-ai-config": string[] } | null }
```

- **Run-level fields:** `claudeJson` is null for `apply`. `skipped` is null for `apply`, and for `apply-all` when `mcp-targets` was not reached. `projects` is `[]` when `mcp-targets` did not pass.
- **`outcome` by stage:**
  - `planned`: a dry run with additions;
  - `aborted`: planned for a real run but never reached, because the run stopped (Aborted before publication);
  - `written`: committed and verified;
  - `written-unsynced`: committed with the directory sync failed (verify still runs);
  - `changed-after` and `verify-error`: the verify results.
- **`newFile`:** null when inspection refused the project before the file's existence was known.
- **`gitignored`:** null for `refused` and `gitignore-error`, false for `not-gitignored`.
- **Per-project arrays:** `added` is `[]` for `refused`, `not-gitignored`, `gitignore-error`, `up-to-date`, `aborted`, `write-refused` and `write-error`. `keptOn`, `excepted` and `alreadyDeniedOwn` are filled for every project whose file was read, and are `[]` for `refused`.

**Example: `rx mcp apply-all --dry-run`** on this machine today, with the 30-server hand-applied list stored and no exceptions. 33 projects pass `mcp-gitignore` (33 × 30 − 6 kept-on = 984); `brew`, `raycast-craft` and `raycast-happenstance` are among the 16 that fail. Exit 1:

```
PASS  mcp-config     30 servers in /Users/me/.config/raycast-harness/mcp/list.json
PASS  claude-json    read /Users/me/.claude.json: 157 project entries
PASS  mcp-targets    49 of 157 project entries are Raycast extensions
        54 no-package-json
        27 missing-dir
        27 not-extension
        0 alias
PASS  mcp-files      49 project files inspected
N/A   mcp-keep-on    no project denies its own service
FAIL  mcp-gitignore  16 of 49 projects do not exclude .claude/settings.local.json in their own .gitignore; rx writes nothing to them
        /Users/me/…/brew: add the line .claude/settings.local.json to /Users/me/…/brew/.gitignore
        …
PASS  mcp-plan       dry run: would add 984 entries across 33 projects
        /Users/me/…/context7: +29 MCP_DOCKER, …; kept on: claude.ai Context7 (slug context7)
        /Users/me/…/raycast-docs: +29 MCP_DOCKER, …; kept on: claude.ai Claude Docs (slug docs)
        …
N/A   mcp-write      dry run
N/A   mcp-verify     dry run
```

The `0 alias` line is illustrative; the real count was not measured.

#### `rx mcp allow <name>`

`<name>` must be a valid name (`ERROR args`). `P` is the canonical resolved root.

**Without `--undo`**, the checks in order:

| Order | Check | Verdicts | Blocks later checks when |
|---|---|---|---|
| 1 | `mcp-config` | `PASS N servers in <list>`; `N/A no list stored at <list>; allow still removes exact entries but records no exception` (does not block; the lock is taken only when the project file will be written); `ERROR` filesystem policy, malformed, or the lock file exists (with no list stored, only when the project file will be written) | ERROR |
| 2 | `mcp-targets` | as in `apply` | FAIL |
| 3 | `mcp-files` | as in `apply`, for one project. A missing file or folder passes: there is nothing to remove | FAIL |
| 4 | `mcp-gitignore` | as in `apply`, for one project | FAIL or ERROR |
| 5 | `mcp-allow` | One result. **WARN** when any entry denies `<name>` without being exact for it: `n other entr(y\|ies) still deny <name>; edit <file> by hand`, listing every detail (removals included). Otherwise **PASS** `[dry run: would remove \| removed] n entr(y\|ies) {"serverName": "<name>"}`. Otherwise **N/A** `no entry {"serverName": "<name>"} in <file>`. Every result also ends with the detail `entries matching by serverUrl or serverCommand are not checked; if <name> stays off, look for them in <file>` | never |
| 6 | `mcp-write` | as in `apply`, for the one file; `N/A nothing to change` when nothing is removed | `write-refused` (FAIL) or `write-error` (ERROR): later checks are `N/A not reached: mcp-write did not pass`. A `written-unsynced` ERROR does not block: the removal is visible, so `mcp-verify` and `mcp-exception` still run |
| 7 | `mcp-verify` | as in `apply`; `N/A nothing written` | never |
| 8 | `mcp-exception` | `PASS [would record \| recorded] exception <name> for <P>`; `PASS exception already recorded`; `N/A no list stored at <list>; no exception recorded, so a later rx mcp apply has no list to re-add it`; `ERROR` by the list's publication state, after the project write (message in "Write order") | — |

**With `--undo`:**
- **`mcp-config`:** `PASS`; `N/A no list stored at <list>; there is no exception to remove`, which blocks; or `ERROR`, which blocks.
- **`mcp-targets`, `mcp-files`, `mcp-gitignore`, `mcp-allow`, `mcp-write` and `mcp-verify`:** each is `N/A --undo touches no project file`, so undo depends on no project file and needs no extension.
- **`mcp-exception`:** `PASS [would remove | removed] exception <name> for <P>; the next rx mcp apply denies it again`, `N/A no exception <name> for <P>`, or `ERROR` by the list's publication state.

`data`: `{ "list": string, "dryRun": boolean, "undo": boolean, "path": string | null, "file": string | null, "removed": number, "nonExact": number, "exception": "recorded" | "already" | "removed" | "absent" | "no-list" | null, "publication": "ok" | "renamed-unsynced" | "rename-failed" | null, "leftoverTemp": { "name": string, "dev": number, "ino": number } | null, "backup": string | null, "leftoverBackup": string | null }`.
- `path` and `file` are null when `mcp-config` was `ERROR` or `mcp-targets` did not pass. Under `--undo`, `path` is set and `file` is null.
- `removed` and `nonExact` are `0` when `mcp-allow` was not reached.
- `exception` is null when `mcp-exception` was not reached or its publication was `rename-failed`. It is `no-list` when no list is stored.
- `publication` is null when no list write was attempted.

#### Exit codes

§1:
- **0:** every result is `PASS`, `WARN` or `N/A`. This includes no list stored, a dry run, nothing to change, keep-on and allow warnings, and a file changed after the write.
- **1:** any `FAIL`: `mcp-from`; `mcp-targets` for `apply` or `allow`; any project refused by `mcp-files`, `mcp-gitignore` or `mcp-write`, even when every other project was written.
- **2:** any `ERROR`: arguments, root, the list's filesystem policy or format, an existing lock file, an unreadable `~/.claude.json` when it is needed, ignore rules that could not be decided, `write-error`, `aborted`, `written-unsynced`, `verify-error`, and a list publication of `rename-failed` or `renamed-unsynced`.

#### Tests the implementation must include

These are parser fixtures for the metadata probe, each fed to the parser as a string; the darwin ones expect owner `501:20`. No `ls` runs in the test.

| Fixture | Expected |
|---|---|
| darwin: `-rw-r--r--@ 1 501  20  - 111 Aug 27 11:46 /p/a b/settings.local.json\n\tcom.apple.provenance\t 11 \n` | accept; the path contains a space |
| darwin: `-rw-r--r--  1 501  20  - 3 Dec  7 16:15 /p/settings.local.json\n` | accept |
| darwin: `-rwxr-xr-x  1 501  20  - 3 …\n` | accept (execute bits are ordinary permission bits and carried over) |
| darwin: `-rw-r--r--+ 1 501  20  - 3 …\n 0: group:everyone deny delete\n` | refuse (ACL) |
| darwin: `-rw-r--r--@ 1 501  20  - 3 …\n\tcom.apple.provenance\t11 \n 0: group:everyone deny delete\n` | refuse (ACL row behind `@`) |
| darwin: `-rw-r--r--@ 1 501  20  - 3 …\n\tcom.apple.provenance\t11 \n\tcom.example.x\t1 \n` | refuse (xattr `com.example.x`) |
| darwin: `-rw-r--r--@ 1 501  20  uchg 2 …\n\tcom.apple.provenance\t11 \n` | refuse (file flags `uchg`) |
| darwin: `-rw-r--r--  1 501  20  nodump 3 …\n` | refuse (file flags `nodump`) |
| darwin: `-rwSr--r--  1 501  20  - 3 …\n` | refuse (setuid) |
| darwin: `-rw-r-Sr--  1 501  20  - 3 …\n` | refuse (setgid) |
| darwin: `-rw-r--r-T  1 501  20  - 3 …\n` | refuse (sticky) |
| darwin: `-rw-r--r--  1 first last  20  - 3 …\n` (a non-numeric owner) | refuse (unparsable) |
| darwin: `-rw-r--r-- 1 501 team - nodump 3 Dec 7 16:15 /p/settings.local.json\n` (a group named `team -`, which `-n` rules out) | refuse (unparsable: the gid is not a number) |
| darwin: `-rw-r--r--  1 502  20  - 3 …\n` | refuse (owner `502:20`, not `501:20`) |
| darwin: `lrwxr-xr-x  1 501  20  - …\n` | refuse (not a regular file) |
| darwin: `-rw-r--r--  1 501  20  - …\nunexpected\n` | refuse (unparsable) |
| darwin: empty output | refuse (unparsable) |
| linux: `-rw-r--r--. 1 u g 3 Dec  7 16:15 /p/settings.local.json\n` | accept |
| linux: `-rw-r--r--+ 1 u g 3 …\n` | refuse (ACL) |
| linux: `-rwsr-xr-x. 1 u g 3 …\n` | refuse (setuid) |
| linux: two lines | refuse (unparsable) |
| any platform: a path containing `\n` | refuse before the probe runs |

#### Integration into `docs/commands.md`

- **§1 state table:** add a row for the list file, the lock file `mcp/.rx-lock` and their policy.
- **The payload-write exceptions sentence (line 86):** add that `rx mcp apply`, `apply-all` and `allow` (without `--dry-run` or `--undo`) create `<root>/.claude/` and write `<root>/.claude/settings.local.json`, and only in a root whose own `.gitignore` excludes that file.
- **§1 Network:** amend the "`ls` … never run" sentence for the metadata probe.

#### Not in scope

No list shipped with rx; no writes to `~/.claude.json` or any user-scope settings file; no `ENABLE_CLAUDEAI_MCP_SERVERS`; no `.gitignore` edits; no detection of running sessions; no name checking against Claude Code; no watcher. The `scaffold` skill change (`rx mcp apply --root <new root>`, and the `.gitignore` line in its template) lives in `chrismessina/raycast-extensions-skills` and is a separate task.

---

## Decisions

1. `apply-all` is its own subcommand. Chris.
2. Slugs are the `package.json` `name` and the folder basename minus `raycast-`. Coordinator.
3. Normalized matching, `claude.ai ` stripped, slugs under 3 characters ignored. Coordinator.
4. No list stored is `N/A`, exit 0. Coordinator.
5. `apply` works on a folder Claude Code has never opened. Chris. (Now automatic: the target is a project file.)
6. No session detection; a fixed restart note on every write. Coordinator.
7. *(Superseded on 2026-12-07: it chose the backup location for `~/.claude.json`, which rx no longer writes.)*
8. No name check against Claude Code. Coordinator.
9. **rx never writes `~/.claude.json`; it writes `deniedMcpServers` into each extension's `.claude/settings.local.json`.** Chris chose this (option A) on 2026-12-07, after Codex design review round 1 returned REDESIGN.

Decisions 10–14 and 16 were made by the coordinator under the owner's standing rules, 2026-12-07:

10. `mcp-gitignore` is a FAIL. rx writes nothing to a project whose own `.gitignore` does not exclude `.claude/settings.local.json`; other projects proceed, and the run exits 1.
11. Per-project exceptions live in the list file (`exceptions`), keyed by canonical project path.
12. ~~Project files are not backed up.~~ *Reversed by Decision 15 (B), the owner, 2026-12-08:* every project-file write is preceded by a backup ("Backups").
13. `setup --from` imports read-only from `~/.claude.json` `projects[<key>].disabledMcpServers`.
14. *(Revised after Codex round 3.)* `allow N` removes every entry exactly `{ "serverName": N }`, whoever wrote it. With no list stored, it still removes them and records no exception, and its output says so.
15. **The residual race on the project file** ("Writing a project file"). **Ruled (B) by the owner, 2026-12-08:** accept the race as documented, and back up each project file before rx writes it ("Backups"). This reverses Decision 12. The choices were:
    - (A) accept it as documented;
    - (B) accept it, and add a per-write backup of the project file (chosen);
    - (C) refuse to write while a Claude Code session runs (this reopens Decision 6, because it needs session detection).
16. *(Revised after Codex round 3.)* rx keeps no record of which entries it wrote. `allow N` removes every entry that is exact for N, the user's own identical entry included, because running `allow N` means "make N usable here". Any other entry that denies N is left alone with a WARN naming the file and the manual edit.
17. Agent: the ACL and xattr probe runs `ls` as a child process, the one exception to §1's `ls` ban, because Node has no API for either. On Linux it detects ACLs but not xattrs.
18. Agent: MCP-only detection in `ai.yaml` uses a column-0 line test instead of a YAML dependency, and the contract is narrowed explicitly. `ai.json` is included because it was observed in use.
19. Coordinator (two-way door), **hard stop after round 3**: round 3's findings 1–3 recurred in the same two mechanisms as round 2. So the ownership ledger is deleted (see 14 and 16), and the lock is now a plain `O_EXCL` file with no stale detection, released only by its creator's token. Neither mechanism gets more guards.

## Codex findings → where addressed

**Round 1.**

| Finding | Where |
|---|---|
| 1 | rx no longer writes `~/.claude.json` |
| 2 | "Writing a project file" |
| 3 | the "Blocks later checks when" columns |
| 4 | "The extension test" |
| 5 | "Names" and `mcp-from` |
| 6 | "The list file" |
| 7 | the per-subcommand tables and `data` |
| 8 | "Text escaping" |

**Round 2.**

| Finding | Where |
|---|---|
| 1 (provenance) | superseded in round 4: no ledger; "Allow" and Decisions 14, 16 and 19 |
| 2 (aliases) | "Project paths" and "Reading keys" |
| 3 (dry run and gate mutation) | Inspect, Gate and plan, Commit; the list-file read rules |
| 4 (race) | "Residual race", rewritten; Decision 15 pending |
| 5 (concurrent list writers) | "The lock", replaced in round 4; "Write order" |
| 6 (ACLs; recheck before rename) | inspect step 3; commit step 7 |
| 7 (`ai.yaml`) | extension test rule 4d–e |
| 8 (keep-on and undo dependencies) | `mcp-keep-on` moved before the plan; undo's own path |
| 9 (publication states and `data` defaults) | the `outcome` enum, `written-unsynced`, `mcp-allow` precedence, and "Integration into `docs/commands.md`" |

**Round 3** (hard stop; Decision 19).

| Finding | Where |
|---|---|
| 1 and 2 (the ledger) | the ledger is deleted; "Allow" |
| 3 (the lock) | "The lock", which is now an `O_EXCL` file released by its token |
| 4 (ACL rows behind `@`) | inspect step 3's grammar; "Tests the implementation must include" |
| 5 (aborted projects; list publication states) | "Aborted before publication"; the `aborted` outcome; the list file's publication states in `mcp-save` and `mcp-exception` |

**Round 4.**

| Finding | Where |
|---|---|
| 1 (special mode bits, file flags) | inspect step 3: special bits refused, `-ldeO@` with the flags field, the Linux limit stated; new fixtures |
| 2 (the read-only contract) | "What it never does"; "The lock" (runs without the lock; an empty or malformed lock file) |
| 3 (`renamed-unsynced` exception) | "Write order", step 2 outcomes |
| 4 (verify after `written-unsynced` in `allow`) | "Write order", when step 2 runs; the `allow` `mcp-write` row |

**Code review, round 1** (PATCH, 9 findings; fixed in the implementation and here).

| Finding | Where |
|---|---|
| 1 (`.claude` replaced by a symlink after inspection) | commit step 5 "Folder identity" and step 6's `fstat` `dev` check; the remaining sub-syscall window in "Residual race" |
| 2 (short writes) | the list "Write" and commit step 6: every byte written; no progress is an error |
| 3 (an intervening list edit) | the list "Write": the rename happens only when `list.json` is still what the run read |
| 4 (dry-run scratch state) | "What it never does" and "The lock": amended to allow the ignore check's scratch state under the OS temp directory |
| 5 (lossy UTF-8) | inspect step 4: a strict decode, then a byte comparison |
| 6 (late config failures) | the list "Write": a publication-time failure is `rename-failed` under the publication check |
| 7 (a group name that shifts the flags field) | inspect step 3: `-ldneO@` with numeric uid and gid; new fixtures |
| 8 (`allow` verify reason after a blocked write) | no contract change; the implementation now follows the `mcp-write` row |
| 9 (a vacuous exception test) | tests only |
