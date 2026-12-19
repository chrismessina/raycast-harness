// The guard's command reader: an exact-shape allowlist, not a shell parser.
//
// A Bash command is one of five things to `rx guard`:
//
//   ready     its text mentions marking a PR ready for review (`pr ready`, also with flags between
//             the two words such as `pr --repo o/r ready` or `pr -R o/r ready`, `draft=false`,
//             `ready_for_review=`, `markPullRequestReadyForReview`), anywhere, in any quoting:
//             always blocked; marking ready is Chris's click.
//   state     its text (same normalization, then `/./` and repeated `/` collapsed until stable)
//             mentions `.git/rx` (not followed by another name character, so `.git/rx-old` is not
//             a mention) or `raycast-harness/attest.key`; or (classifyCommand, async) one of its
//             words that contains `/` or starts with `.` or `~` resolves, against the payload cwd
//             (`~` = home), to a protected path by the same checkProtectedPath the Write rule uses
//             (src/audit/protected-paths.mjs: a repository's rx state, a worktree's or separate
//             git dir's rx state, the whole $XDG_CONFIG_HOME/raycast-harness/ directory). Words are
//             split the way bash splits them (shellWords: quotes, `$'…'` and backslash escapes
//             keep a space inside its word; unquoted whitespace and `; & | < > ( )` separate),
//             then unquoted (case kept), and the part after a word's first `=` (`--out=<path>`) is
//             checked too.
//             Always blocked; rx state, the key and the generations are written only by rx, and
//             read with `rx audit show`. rx's own calls (`rx gates --preset …`, `audit record
//             --entries <file outside the root>`, `git rev-parse --git-path rx`) name none of
//             them, so they pass.
//   publish   the WHOLE command is one of the canonical publish shapes:
//                 npm run publish
//                 ray publish
//             optionally preceded by exactly one `cd <literal dir> &&` (the dir absolute, explicitly
//             relative `./…`/`../…`, or `~`/`~/…`; never a bare name, which CDPATH could redirect,
//             and never `~user`) and followed by plain output redirections (`> file`, `>> file`,
//             `2> file`, `2>&1`, `&> file`) whose targets are literal words. Nothing else: no other commands in the line, no options, no quotes
//             around the words, no `npx`, no wrappers, no variables, no newline. The publish is
//             then checked against the extension that resolves from the `cd` directory (resolved
//             against the hook payload's cwd) or from the cwd itself.
//   unknown   it mentions the word `publish` as a word of its own, in any quoting, escaping or brace
//             expansion and inside any nested shell or substitution (spellsWord,
//             src/audit/shell-words.mjs), but it is not one of those
//             shapes: blocked with the instruction to write the publish as a plain command. This
//             is deliberately broad: `npm run "publish"`, `FOO=1 npm run publish`,
//             `npx ray publish`, `npm run publish; npm test`, `git commit -m "ray publish"` and
//             `echo publish` all block. The cost is one retry with a reworded or split command;
//             the gain is that there is no shell grammar to argue with. Words that merely contain
//             `publish` (`--published`, `publishRange`, `publication`, `publishing`,
//             `publish-docs`) and path segments (`dist/commands/publish/index.js`) are not
//             mentions, so the plugin's own `rx preflight --published` and
//             `rx publication record` calls, and probes of the CLI's publish bundle, pass.
//   other     anything else: allowed without reading any state. This includes the one other
//             command whose own subcommand is `publish`, GitHub's `gh pr-artifact publish <PR URL>`
//             over literal arguments (ARTIFACT_SHAPE), which posts to a PR's Artifacts tab.
//
// Out of the threat model, and documented as such in docs/commands.md §4.9: a command that builds
// the word `publish` or `ready` at run time (`"$(printf pub)lish"`, `$X`, `eval` over a file). The
// guard is a seatbelt for an agent following the ship skill, which spells the publish exactly as
// this allowlist admits and never writes under .git/rx/ (plugins/raycast-extensions/skills/ship/
// SKILL.md states both); it is not a sandbox. The receipt and audit it checks carry an attestation
// keyed outside the repository (src/attest.mjs) and a binding to their checkout and gates attempt
// (src/binding.mjs), and the `state` rule above blocks the plain Bash routes to them, but a command
// that builds the path at run time is out of the threat model for the same reason as the words
// above (the provenance limitation, also in §4.9).

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { checkProtectedPath, pathMemo } from "./protected-paths.mjs";
import { decodeAnsiC, shellWords, spellsWord } from "./shell-words.mjs";

/** A literal word: no quotes, no `$`, no backtick, no tilde, no glob character, no whitespace, no `=`. */
const WORD = String.raw`[A-Za-z0-9_./+:,@-]+`;
/**
 * A literal directory for the one `cd` the shapes admit. It must say where it points without the
 * shell's help: absolute (`/…`), explicitly relative (`./…`, `../…`, `.`, `..`), or under the home
 * directory (`~`, `~/…`). A bare name (`cd src`) is refused because CDPATH could send it elsewhere;
 * `~user` is refused because only the shell knows that user's home; a word starting with `-` is
 * refused (`cd -` is the previous directory, `-P`/`-L` are options). A quoted form is accepted for
 * the absolute and explicitly relative forms only, with nothing the shell would expand inside (no
 * `" ' backtick $ \ newline`); a quoted `"~"` stays literal in bash, so it is refused.
 */
const DIR_BARE = String.raw`(?:/(?:${WORD})?|\.\.?(?:/(?:${WORD})?)?|~(?:/(?:${WORD})?)?)`;
/** What a quoted directory may hold: one character the shell would not expand. */
const Q = String.raw`[^"'\x60$\\\n]`;
const DIR_QUOTED_BODY = String.raw`(?:/${Q}*|\.\.?(?:/${Q}*)?)`;
const DIR = String.raw`(?:${DIR_BARE}|"${DIR_QUOTED_BODY}"|'${DIR_QUOTED_BODY}')`;
/** One output redirection with a literal target (a tilde target is refused: `~user` again). */
const REDIR = String.raw`(?:[ \t]*(?:[12]?>>?|&>)[ \t]*(?:${WORD}|&[12]))`;
const SHAPE = new RegExp(String.raw`^[ \t]*(?:cd[ \t]+(${DIR})[ \t]*&&[ \t]*)?(npm[ \t]+run[ \t]+publish|ray[ \t]+publish)${REDIR}*[ \t]*$`);
/**
 * GitHub's PR artifacts (`gh pr-artifact publish <PR URL> …`, the github/gh-pr-artifact extension)
 * post a report to a pull request's Artifacts tab and never touch the Store, so this whole-command
 * shape is not a publish. Its arguments are literal words the shell neither expands nor runs: bare
 * words of URL and path characters (letters, digits and `_ . / + : , @ % - =`; no `~`, which
 * expands), optionally followed by single-quoted text and more such characters. Every word starts
 * with one of those characters other than `=`, never with a quote: these filename expansions (`~`,
 * zsh's `=cmd`) occur only at the start of a word, and empty quotes in front (`''=printf`) do not stop zsh, so a plain
 * first character removes the whole class (Codex r12, r13). A quoted value is attached to its flag
 * (`--name='UI walkthrough'`). Words are separated by at least one blank, with line continuations allowed around it
 * as in GitHub's docs (a continuation alone joins two words rather than separating them). Then
 * plain output redirections. Anything else on the line keeps the command a mention.
 */
const ARTIFACT_ARG = String.raw`[A-Za-z0-9_./+:,@%-](?:[A-Za-z0-9_./+:,@=%-]|'[^'\n]*')*`;
const ARTIFACT_SEP = String.raw`(?:[ \t]|\\\n)*[ \t](?:[ \t]|\\\n)*`;
const ARTIFACT_SHAPE = new RegExp(String.raw`^[ \t]*(?:cd[ \t]+${DIR}[ \t]*&&[ \t]*)?gh[ \t]+pr-artifact[ \t]+publish(?:${ARTIFACT_SEP}${ARTIFACT_ARG})*${REDIR}*[ \t]*$`);

// `ready_for_review` counts only when something is assigned to it (`-f ready_for_review=true`): the
// ship skill's attribution query READS timeline events of that name, and a read is not a mention.
// `pr` may be followed by flags before `ready`: gh's inherited `-R`/`--repo <v>` and `--repo=<v>`.
// Any flag word, with or without one value word after it, is skipped, so an unknown flag or a flag
// whose value might be the word `ready` reads as ready (fail closed). The first word after `pr` that
// is not a flag and not such a value must be `ready` itself, so `gh pr list --label ready` is not one.
const READY_MENTIONS = [/\bpr(?:[ \t]+-\S+(?:[ \t]+[^\s-]\S*)?)*[ \t]+ready(?![\w-])/,/\bdraft[ \t]*=[ \t]*false\b/, /ready_for_review[ \t]*=/, /markpullrequestreadyforreview/];
/**
 * `pull-contributions` as a whole word, read like `publish`: on the quote-stripped text, and any
 * mention that is not an exact shape below blocks. Recognizing runners instead kept missing
 * spellings (`npx</dev/null …`, `node …/bin/run.js …`; Codex, three rounds), so a search or an
 * echo that names it is reworded, as a quoted publish is. Words that only contain it pass.
 */
const CONTRIBUTIONS_MENTION = /(?<![\w-])pull-contributions(?![\w-])/;
/**
 * The exact shapes of a pull-contributions run the guard can place: optionally one
 * `cd <literal dir> &&` (the publish shape's directory forms), then `npx [-y|--yes]
 * @raycast/api[@<version>]`, `npm run` or `ray`, then `pull-contributions`, optionally
 * `--non-interactive`, then plain output redirections. Nothing else on the line.
 */
const CONTRIBUTIONS_SHAPE = new RegExp(String.raw`^[ \t]*(?:cd[ \t]+(${DIR})[ \t]*&&[ \t]*)?(?:npx(?:[ \t]+(?:-y|--yes))?[ \t]+@raycast/api(?:@[A-Za-z0-9._-]+)?|npm[ \t]+run|ray)[ \t]+pull-contributions(?:[ \t]+--non-interactive)?${REDIR}*[ \t]*$`);
const STATE_MENTIONS = [/\.git\/rx(?![a-z0-9_.-])/, /raycast-harness\/attest\.key/];

/**
 * The text a mention check reads: continuations joined, quotes and backslashes removed, lowercase.
 * `gh pr "re""ady"` and `gh pr re\ady` both read as `gh pr ready`.
 * @param {string} command
 */
export function normalize(command) {
  return decodeAnsiC(command).replace(/\\\r?\n/g, "").replace(/["'\\]/g, "").toLowerCase();
}

/** Does the command's text mention marking a PR ready, in any quoting? @param {string} command */
export function mentionsReady(command) {
  const text = normalize(command);
  return READY_MENTIONS.some((re) => re.test(text));
}

/**
 * Collapse `/./` and runs of `/` to one `/`, repeatedly, so `.git/./rx` and `.git//rx` read as
 * `.git/rx`.
 * @param {string} text
 */
function collapseSeparators(text) {
  let prev;
  do {
    prev = text;
    text = text.replace(/\/{2,}/g, "/").replace(/\/\.\//g, "/");
  } while (text !== prev);
  return text;
}

/** Does the command's text mention rx state (`.git/rx`) or the attestation key, in any quoting? @param {string} command */
export function mentionsState(command) {
  const text = collapseSeparators(normalize(command));
  return STATE_MENTIONS.some((re) => re.test(text));
}

/**
 * The words of a command that look like paths: split into complete shell words (shellWords; a
 * quoted or escaped space stays inside its word), separators collapsed; a word is kept when it
 * contains `/` or starts with `.` or `~`, and the part after its first `=` is considered on its
 * own too.
 * @param {string} command
 * @returns {string[]}
 */
export function pathWords(command) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const raw of shellWords(command)) {
    const w = collapseSeparators(raw);
    const eq = w.indexOf("=");
    for (const c of eq >= 0 ? [w, w.slice(eq + 1)] : [w]) if (c && (c.includes("/") || c.startsWith(".") || c.startsWith("~"))) out.add(c);
  }
  return [...out];
}

/**
 * Does any path-like word of the command resolve to a protected path? `~` and `~/…` are the home
 * directory; `~user` is skipped (only the shell knows that home); everything else resolves
 * against `cwd`. The words are checked concurrently (the memo shares each directory's pending
 * lookup); any lookup that rejects rejects the whole check, so it fails closed.
 * @param {string} command
 * @param {string} cwd
 * @param {import("./protected-paths.mjs").PathMemo} [memo] shared across the words of one decision
 */
export async function mentionsProtectedPath(command, cwd, memo = pathMemo()) {
  const paths = pathWords(command).flatMap((w) => (w === "~" ? [homedir()] : w.startsWith("~/") ? [join(homedir(), w.slice(2))] : w.startsWith("~") ? [] : [w]));
  const checks = await Promise.all(paths.map((p) => checkProtectedPath(p, cwd, memo)));
  return checks.some((c) => c.protected);
}

/**
 * Does the command mention `publish` as a word of its own, however a shell lets it be spelled
 * (spellsWord)? Narrowed on 2026-12-19 from `\bpublish\b` over the normalized text, which also
 * matched path segments and hyphenated names and made every probe of the CLI's
 * `dist/commands/publish/` bundle need a workaround.
 * @param {string} command
 */
export function mentionsPublish(command) {
  return spellsWord(command, "publish");
}

/**
 * Resolve the `cd` target of an allowed shape. Quotes are stripped; `~` and `~/…` are the home
 * directory; everything else resolves against `cwd`.
 * @param {string} dir
 * @param {string} cwd
 */
function resolveDir(dir, cwd) {
  const bare = /^["']/.test(dir) ? dir.slice(1, -1) : dir;
  if (bare === "~" || bare === "~/") return homedir();
  if (bare.startsWith("~/")) return resolve(homedir(), bare.slice(2));
  return resolve(cwd, bare);
}

/**
 * @typedef {{ kind: "ready" } | { kind: "state" } | { kind: "publish", dir: string, program: "npm" | "ray" } | { kind: "contributions", dir: string } | { kind: "unknown", reason: string } | { kind: "other" }} CommandReading
 */

/**
 * Read a Bash command for the guard.
 * @param {string} command the `tool_input.command` of the hook payload
 * @param {string} cwd the hook payload's cwd
 * @returns {CommandReading}
 */
export function readCommand(command, cwd) {
  if (mentionsReady(command)) return { kind: "ready" };
  if (mentionsState(command)) return { kind: "state" };
  if (!mentionsPublish(command)) {
    // pull-contributions: only where it runs matters (never inside a raycast/extensions checkout),
    // so only a shape whose directory the guard can read is placed; any other run blocks.
    if (!CONTRIBUTIONS_MENTION.test(normalize(command))) return { kind: "other" };
    const c = command.match(CONTRIBUTIONS_SHAPE);
    if (!c) {
      return { kind: "unknown", reason: "the guard reads a pull-contributions mention only as the whole command `npx @raycast/api@latest pull-contributions --non-interactive` (or `npm run` / `ray pull-contributions`), optionally after one `cd <absolute or ./ dir> &&` and before plain output redirections; write it that way (and keep the word pull-contributions out of other commands)" };
    }
    return { kind: "contributions", dir: c[1] ? resolveDir(c[1], cwd) : cwd };
  }
  if (ARTIFACT_SHAPE.test(command)) return { kind: "other" };
  const m = command.match(SHAPE);
  if (!m) {
    return {
      kind: "unknown",
      reason: "the guard allows a publish only as the whole command `npm run publish` or `ray publish`, optionally after `cd <dir> &&` and before plain output redirections; write it that way (and keep the word publish out of other commands)",
    };
  }
  return { kind: "publish", dir: m[1] ? resolveDir(m[1], cwd) : cwd, program: m[2].startsWith("npm") ? "npm" : "ray" };
}

/**
 * readCommand plus the path-aware state rule (mentionsProtectedPath), in the guard's order: ready,
 * then state (text or path), then publish / unknown / other.
 * @param {string} command
 * @param {string} cwd
 * @param {import("./protected-paths.mjs").PathMemo} [memo] the decision's lookups (pathMemo)
 * @returns {Promise<CommandReading>}
 */
export async function classifyCommand(command, cwd, memo = pathMemo()) {
  const read = readCommand(command, cwd);
  if (read.kind === "ready" || read.kind === "state") return read;
  if (await mentionsProtectedPath(command, cwd, memo)) return { kind: "state" };
  return read;
}
