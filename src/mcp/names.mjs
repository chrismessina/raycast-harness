// Server names, one-line text escaping and canonical project paths for `rx mcp`
// (docs/commands.md § rx mcp, "Names", "Text escaping", "Project paths").

import { realpathSync } from "node:fs";
import { resolve } from "node:path";

/** C0, DEL, C1, U+2028 or U+2029: never allowed in a name, always escaped in text. @param {number} code a UTF-16 code unit */
const forbidden = (code) => code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;

/**
 * Why `v` is not a valid server name, or null when it is: a string of 1–256 UTF-16 code units,
 * equal to its own trim, with no C0, DEL, C1, U+2028 or U+2029.
 * @param {unknown} v
 * @returns {string | null}
 */
export function nameProblem(v) {
  if (typeof v !== "string") return "not a string";
  if (v.length === 0) return "empty";
  if (v.length > 256) return "longer than 256 UTF-16 code units";
  if (v !== v.trim()) return "has leading or trailing whitespace";
  if ([...v].some((c) => forbidden(c.charCodeAt(0)))) return "contains a control character, U+2028 or U+2029";
  return null;
}

/**
 * A name or path escaped onto one line for a text message or detail: `\` → `\\`, LF → `\n`,
 * CR → `\r`, TAB → `\t`, and every other C0, DEL, C1, U+2028 and U+2029 → `\u{XXXX}`.
 * @param {string} s
 */
export function esc(s) {
  let out = "";
  for (const c of String(s)) {
    const code = c.charCodeAt(0);
    if (c === "\\") out += "\\\\";
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else if (c === "\t") out += "\\t";
    else if (forbidden(code)) out += `\\u{${code.toString(16).toUpperCase().padStart(4, "0")}}`;
    else out += c;
  }
  return out;
}

/**
 * A project's canonical path: the real path when `p` exists, else `path.resolve(p)`.
 * @param {string} p
 */
export function canonical(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

/** Sort by UTF-16 code unit (the list file's order). @param {string[]} a */
export function sortNames(a) {
  return [...a].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
}

/** "1 entry" / "2 entries". @param {number} n @param {string} one @param {string} many */
export const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
