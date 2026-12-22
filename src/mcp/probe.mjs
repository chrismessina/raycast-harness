// The metadata probe (docs/commands.md § rx mcp, "Writing a project file", inspect step 3): rx
// refuses a project file whose metadata its rename would drop. Node has no API for ACLs, extended
// attributes or file flags, so this runs `ls` with exact arguments, the one documented exception
// to §1's `ls` ban, and parses its output against a fixed grammar. Anything outside the grammar
// is refused, so the probe fails closed.

import { run } from "../exec.mjs";
import { shellWord } from "../util.mjs";
import { esc } from "./names.mjs";

/** @typedef {{ ok: true } | { ok: false, reason: string }} ProbeResult */

const DARWIN_MODE = /^-[-rwx]{9}[@+]?$/;
const LINUX_MODE = /^-[-rwx]{9}[.+]?$/;
/** A mode field whose only fault is a setuid, setgid or sticky letter. */
const SPECIAL = /^-[-rwxsStT]{9}[@.+]?$/;
const PROVENANCE = /^\tcom\.apple\.provenance\t *[0-9]+ ?$/;

/** @param {string} file */
const unparsable = (file) => ({ ok: /** @type {const} */ (false), reason: `rx cannot parse ls output for ${esc(file)}` });
/** @param {string} file */
const special = (file) => ({ ok: /** @type {const} */ (false), reason: `${esc(file)} has a setuid, setgid or sticky bit that rx's rename would drop; clear it (chmod u-s,g-s,-t ${shellWord(file)}) or edit the file by hand` });
/** @param {string} file */
const acl = (file) => ({ ok: /** @type {const} */ (false), reason: `${esc(file)} has an ACL that rx's rename would drop; remove it (chmod -N ${shellWord(file)}) or edit the file by hand` });

/** stdout split on LF, without the one empty string after the final newline. @param {string} out */
function lines(out) {
  const l = out.split("\n");
  if (l.length && l[l.length - 1] === "") l.pop();
  return l;
}

/**
 * The mode field's verdict, shared by both grammars.
 * @param {string | undefined} mode @param {RegExp} grammar @param {string} file
 * @returns {ProbeResult | null} null when the field is acceptable
 */
function modeField(mode, grammar, file) {
  if (mode === undefined || mode === "") return unparsable(file);
  if (!grammar.test(mode)) {
    if (!mode.startsWith("-")) return { ok: false, reason: `${esc(file)} is not a regular file` };
    if (SPECIAL.test(mode)) return special(file);
    return unparsable(file);
  }
  if (mode.endsWith("+")) return acl(file);
  return null;
}

/**
 * Parse `/bin/ls -ldneO@ -- <file>` output (darwin). `-n` prints the owner and group as numbers, so
 * no account name with a space can shift the fields: the link count, uid and gid must each be a
 * decimal number, and uid and gid must equal `expect` (the current uid and the file's lstat gid).
 * @param {string} out stdout
 * @param {string} file the path, for messages only (the line's path is never parsed)
 * @param {{ uid: number, gid: number }} expect
 * @returns {ProbeResult}
 */
export function parseDarwinLs(out, file, expect) {
  const ls = lines(out);
  if (ls.length === 0) return unparsable(file);
  const tokens = ls[0].split(/[ \t]+/);
  const m = modeField(tokens[0], DARWIN_MODE, file);
  if (m) return m;
  if (!tokens.slice(1, 4).every((t) => /^[0-9]+$/.test(t ?? ""))) return unparsable(file);
  if (Number(tokens[2]) !== expect.uid || Number(tokens[3]) !== expect.gid)
    return { ok: false, reason: `ls reports ${esc(file)} as owned by ${tokens[2]}:${tokens[3]}, not ${expect.uid}:${expect.gid}; run the command again` };
  const flags = tokens[4];
  if (flags === undefined) return unparsable(file);
  if (flags !== "-") return { ok: false, reason: `${esc(file)} has file flags ${esc(flags)} that rx's rename would drop; clear them (chflags 0 ${shellWord(file)}) or edit the file by hand` };
  for (const line of ls.slice(1)) {
    if (PROVENANCE.test(line)) continue;
    if (/^ [0-9]+: /.test(line)) return acl(file);
    if (line.startsWith("\t")) {
      const name = line.slice(1).split("\t")[0];
      return { ok: false, reason: `${esc(file)} has extended attribute ${esc(name)} that rx's rename would drop; remove it (xattr -d ${shellWord(name)} ${shellWord(file)}) or edit the file by hand` };
    }
    return unparsable(file);
  }
  return { ok: true };
}

/**
 * Parse `ls -ld -- <file>` output (linux): exactly one line. Extended attributes and chattr
 * flags are not checked there (the documented limit).
 * @param {string} out @param {string} file
 * @returns {ProbeResult}
 */
export function parseLinuxLs(out, file) {
  const ls = lines(out);
  if (ls.length !== 1) return unparsable(file);
  return modeField(ls[0].split(/[ \t]+/)[0], LINUX_MODE, file) ?? { ok: true };
}

/**
 * Probe one existing file. A path containing a line feed, a probe that cannot run or exits
 * non-zero, and output outside the grammar are refused.
 * @param {string} file
 * @param {NodeJS.Platform} platform
 * @param {{ uid: number, gid: number }} expect the current uid and the file's gid (darwin)
 * @returns {Promise<ProbeResult>}
 */
export async function probeMetadata(file, platform, expect) {
  if (file.includes("\n")) return { ok: false, reason: "rx cannot probe a path containing a line break" };
  /** @type {[string, string[], (out: string, file: string) => ProbeResult]} */
  let probe;
  if (platform === "darwin") probe = ["/bin/ls", ["-ldneO@", "--", file], (out, f) => parseDarwinLs(out, f, expect)];
  else if (platform === "linux") probe = ["ls", ["-ld", "--", file], parseLinuxLs];
  else return { ok: false, reason: `rx cannot check this file's ACLs on ${platform}` };
  try {
    const r = await run(probe[0], probe[1], { env: { LC_ALL: "C" }, timeoutMs: 30_000 });
    if (r.code !== 0) return { ok: false, reason: `rx cannot probe ${esc(file)}: ls exited ${r.code}` };
    return probe[2](r.stdout, file);
  } catch (e) {
    return { ok: false, reason: `rx cannot probe ${esc(file)}: ${esc(/** @type {Error} */ (e).message)}` };
  }
}
