// The `rx mcp` list file and its lock (docs/commands.md § rx mcp, "The list file", "The lock").
//
//   $XDG_CONFIG_HOME/raycast-harness/mcp/list.json   { version: 1, servers, exceptions, updatedAt }
//   $XDG_CONFIG_HOME/raycast-harness/mcp/.rx-lock    { token, pid, startedAt }, created O_EXCL
//
// Every check is an lstat (a symlink is never followed). Reading creates nothing. A malformed or
// rejected list is never overwritten: the caller reports ERROR mcp-config and writes nothing.
// The lock is fail-closed: no waiting, no stale detection, no eviction; it is released only by the
// run whose token it holds.

import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { xdgBase } from "../state.mjs";
import { isObject, shellWord } from "../util.mjs";
import { canonical, esc, nameProblem, sortNames } from "./names.mjs";
import { writeAll } from "./write.mjs";

/** @typedef {{ config: string, dir: string, list: string, lock: string }} McpPaths */
/**
 * @typedef {{ bytes: Buffer, dev: number, ino: number, size: number, mtimeMs: number, ctimeMs: number }} ListOrigin
 *   The list file as this run first read it. Publication refuses to replace anything else.
 * @typedef {{ servers: string[], exceptions: Record<string, string[]>, origin?: ListOrigin | null }} McpList
 *   `exceptions` keys are canonical. `origin` is set by readList.
 */
/** @typedef {"ok" | "renamed-unsynced" | "rename-failed"} Publication */

/** An `ERROR mcp-config`: the list's filesystem policy, a malformed list, or the lock. */
export class McpConfigError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "McpConfigError";
  }
}

/** The list file's paths, from XDG_CONFIG_HOME at call time. @returns {McpPaths} */
export function mcpPaths() {
  const config = join(xdgBase("XDG_CONFIG_HOME", ".config"), "raycast-harness");
  const dir = join(config, "mcp");
  return { config, dir, list: join(dir, "list.json"), lock: join(dir, ".rx-lock") };
}

/** @param {string} p @returns {import("node:fs").Stats | null} */
function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT") return null;
    throw new McpConfigError(`${esc(p)} cannot be read: ${esc(/** @type {Error} */ (e).message)}`);
  }
}

const uid = () => (typeof process.getuid === "function" ? process.getuid() : -1);
const octal = (/** @type {number} */ m) => (m & 0o7777).toString(8).padStart(4, "0");

/** Why the private mcp/ directory is unacceptable, or null. @param {string} dir @param {import("node:fs").Stats} st */
function dirProblem(dir, st) {
  if (st.isSymbolicLink()) return `${esc(dir)} is a symlink; move it aside`;
  if (!st.isDirectory()) return `${esc(dir)} is not a directory; move it aside`;
  if (st.uid !== uid()) return `${esc(dir)} is owned by uid ${st.uid}, not by you; move it aside`;
  if (st.mode & 0o077) return `${esc(dir)} has mode ${octal(st.mode)}; it must have no group or other bit: chmod 700 ${shellWord(dir)}`;
  return null;
}

/** Why list.json is unacceptable, or null. @param {string} file @param {import("node:fs").Stats} st */
function fileProblem(file, st) {
  if (!st.isFile()) return `${esc(file)} is not a regular file; move it aside`;
  if (st.uid !== uid()) return `${esc(file)} is owned by uid ${st.uid}, not by you; move it aside`;
  if (st.nlink !== 1) return `${esc(file)} has ${st.nlink} hard links; move it aside`;
  if (st.mode & 0o077) return `${esc(file)} has mode ${octal(st.mode)}; it must have no group or other bit: chmod 600 ${shellWord(file)}`;
  return null;
}

/**
 * The filesystem policy, read-only. Throws McpConfigError naming the path and the fix.
 * @param {McpPaths} paths
 * @returns {{ listPresent: boolean }}
 */
export function checkPolicy(paths) {
  const c = lstatOrNull(paths.config);
  if (c === null) return { listPresent: false };
  if (c.isSymbolicLink()) throw new McpConfigError(`${esc(paths.config)} is a symlink; move it aside`);
  if (!c.isDirectory()) throw new McpConfigError(`${esc(paths.config)} is not a directory; move it aside`);
  const d = lstatOrNull(paths.dir);
  if (d === null) return { listPresent: false };
  const dp = dirProblem(paths.dir, d);
  if (dp) throw new McpConfigError(dp);
  const f = lstatOrNull(paths.list);
  if (f === null) return { listPresent: false };
  const fp = fileProblem(paths.list, f);
  if (fp) throw new McpConfigError(fp);
  return { listPresent: true };
}

/**
 * Why `doc` is not a valid list document, or null.
 * @param {unknown} doc
 * @returns {string | null}
 */
export function listProblem(doc) {
  if (!isObject(doc)) return "not a JSON object";
  const o = /** @type {Record<string, unknown>} */ (doc);
  const keys = Object.keys(o).sort();
  if (keys.join(",") !== "exceptions,servers,updatedAt,version") return `its keys must be exactly version, servers, exceptions and updatedAt (found ${keys.join(", ") || "none"})`;
  if (o.version !== 1) return "version is not 1";
  const names = (/** @type {unknown} */ v, /** @type {string} */ where, /** @type {boolean} */ nonEmpty) => {
    if (!Array.isArray(v)) return `${where} is not an array`;
    if (nonEmpty && v.length === 0) return `${where} is empty`;
    for (let i = 0; i < v.length; i++) {
      const p = nameProblem(v[i]);
      if (p) return `${where}[${i}] is not a valid server name: ${p}`;
    }
    if (new Set(v).size !== v.length) return `${where} has duplicates`;
    if (sortNames(v).some((n, i) => n !== v[i])) return `${where} is not sorted`;
    return null;
  };
  const s = names(o.servers, "servers", false);
  if (s) return s;
  if (!isObject(o.exceptions)) return "exceptions is not an object";
  for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (o.exceptions))) {
    if (!isAbsolute(k)) return `exceptions key ${JSON.stringify(k)} is not an absolute path`;
    const p = names(v, `exceptions[${JSON.stringify(k)}]`, true);
    if (p) return p;
  }
  if (typeof o.updatedAt !== "string") return "updatedAt is not a string";
  let iso = "";
  try {
    iso = new Date(o.updatedAt).toISOString();
  } catch {
    // an invalid date
  }
  if (iso !== o.updatedAt) return "updatedAt is not an ISO-8601 time as toISOString() writes it";
  return null;
}

/**
 * Canonicalize the keys of `exceptions`; keys that share a canonical path merge (union, sorted).
 * @param {Record<string, string[]>} exceptions
 * @returns {Record<string, string[]>}
 */
export function canonicalExceptions(exceptions) {
  /** @type {Map<string, Set<string>>} */
  const merged = new Map();
  for (const [k, v] of Object.entries(exceptions)) {
    const c = canonical(k);
    const set = merged.get(c) ?? new Set();
    for (const n of v) set.add(n);
    merged.set(c, set);
  }
  return Object.fromEntries([...merged].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, s]) => [k, sortNames([...s])]));
}

/**
 * Read the list. Null when none is stored. Throws McpConfigError for the filesystem policy or a
 * malformed document. Creates nothing.
 * @param {McpPaths} paths
 * @returns {McpList | null}
 */
export function readList(paths) {
  if (!checkPolicy(paths).listPresent) return null;
  /** @type {number} */
  let fd;
  try {
    fd = openSync(paths.list, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT") return null;
    throw new McpConfigError(`${esc(paths.list)} cannot be read: ${esc(/** @type {Error} */ (e).message)}`);
  }
  /** @type {ListOrigin} */
  let origin;
  try {
    const st = fstatSync(fd);
    const fp = fileProblem(paths.list, st);
    if (fp) throw new McpConfigError(fp);
    origin = { bytes: readFileSync(fd), dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
  } finally {
    closeSync(fd);
  }
  const text = origin.bytes.toString("utf8");
  /** @type {unknown} */
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new McpConfigError(`${esc(paths.list)} is malformed: ${esc(/** @type {Error} */ (e).message)}; rx never repairs it: fix or remove it by hand`);
  }
  const problem = listProblem(doc);
  if (problem) throw new McpConfigError(`${esc(paths.list)} is malformed: ${problem}; rx never repairs it: fix or remove it by hand`);
  const d = /** @type {{ servers: string[], exceptions: Record<string, string[]> }} */ (doc);
  return { servers: d.servers, exceptions: canonicalExceptions(d.exceptions), origin };
}

/** Create the config directory and mcp/ when absent (mode 0700), then re-check the policy. @param {McpPaths} paths */
export function ensureDirs(paths) {
  /** @param {string} dir */
  const make = (dir) => {
    try {
      mkdirSync(dir, { mode: 0o700 });
      chmodExact(dir); // exact 0700 whatever the umask
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== "EEXIST") throw new McpConfigError(`could not create ${esc(dir)}: ${esc(/** @type {Error} */ (e).message)}`);
    }
  };
  if (lstatOrNull(paths.config) === null) {
    try {
      mkdirSync(dirname(paths.config), { recursive: true });
    } catch (e) {
      throw new McpConfigError(`could not create ${esc(dirname(paths.config))}: ${esc(/** @type {Error} */ (e).message)}`);
    }
    make(paths.config);
  }
  checkPolicy(paths);
  if (lstatOrNull(paths.dir) === null) make(paths.dir);
  checkPolicy(paths);
}

/** chmod 0700 through an fd opened without following a symlink. @param {string} dir */
function chmodExact(dir) {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

/** Test seams for the publication states. @type {{ beforePublish: (() => void) | null, beforeRename: (() => void) | null, syncDir: (() => void) | null }} */
const hooks = { beforePublish: null, beforeRename: null, syncDir: null };

/** @param {Partial<typeof hooks> | null} h */
export function _setListHooksForTests(h) {
  hooks.beforePublish = h?.beforePublish ?? null;
  hooks.beforeRename = h?.beforeRename ?? null;
  hooks.syncDir = h?.syncDir ?? null;
}

/**
 * Why list.json is no longer what this run read, or null. An initially absent list must still be
 * absent; a present one must keep its bytes, dev, ino, size and times.
 * @param {McpPaths} paths @param {ListOrigin | null} origin
 * @returns {string | null}
 */
function listMoved(paths, origin) {
  /** @type {import("node:fs").Stats | null} */
  let st = null;
  try {
    st = lstatSync(paths.list);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== "ENOENT") return `${esc(paths.list)} cannot be read: ${esc(/** @type {Error} */ (e).message)}`;
  }
  if (origin === null) return st === null ? null : `${esc(paths.list)} appeared while rx was working; rx did not overwrite it`;
  const changed = `${esc(paths.list)} changed while rx was working; rx did not overwrite it, so that edit stands`;
  if (st === null || !st.isFile()) return changed;
  try {
    const fd = openSync(paths.list, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const f = fstatSync(fd);
      for (const k of /** @type {const} */ (["dev", "ino", "size", "mtimeMs", "ctimeMs"])) if (f[k] !== origin[k] || st[k] !== origin[k]) return changed;
      if (!readFileSync(fd).equals(origin.bytes)) return changed;
    } finally {
      closeSync(fd);
    }
  } catch {
    return changed;
  }
  return null;
}

/**
 * Write the list: a temp file opened `wx` 0600, fchmod 0600, write every byte, fsync, then, only
 * when list.json is still what this run read (`origin`; null: still absent), rename over it, then
 * fsync of mcp/. The whole new document is validated first. Every failure, a filesystem-policy
 * failure found now included, is a publication state, never a throw; `error` is the escaped,
 * one-line detail for the caller's result.
 * @param {McpPaths} paths
 * @param {McpList} list `exceptions` keys canonical
 * @param {ListOrigin | null} origin
 * @returns {{ state: Publication, error: string | null }}
 */
export function publishList(paths, list, origin) {
  const exceptions = canonicalExceptions(list.exceptions);
  const doc = { version: 1, servers: sortNames([...new Set(list.servers)]), exceptions, updatedAt: new Date().toISOString() };
  const problem = listProblem(doc);
  if (problem) throw new Error(`internal: the list rx was about to write is invalid: ${problem}`);
  /** @param {unknown} e */
  const failed = (e) => ({ state: /** @type {Publication} */ ("rename-failed"), error: `${esc(paths.list)}: not changed: ${e instanceof McpConfigError ? e.message : esc(/** @type {Error} */ (e).message)}` });
  try {
    hooks.beforePublish?.();
    ensureDirs(paths);
  } catch (e) {
    return failed(e);
  }
  const tmp = join(paths.dir, `list.json.${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  let created = false;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    created = true;
    try {
      fchmodSync(fd, 0o600);
      writeAll(fd, JSON.stringify(doc, null, 2) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    hooks.beforeRename?.();
    const moved = listMoved(paths, origin);
    if (moved) {
      unlinkSync(tmp);
      return { state: "rename-failed", error: moved };
    }
    renameSync(tmp, paths.list);
  } catch (e) {
    if (created) {
      try {
        unlinkSync(tmp);
      } catch {
        // already gone
      }
    }
    return failed(e);
  }
  try {
    hooks.syncDir?.();
    syncDir(paths.dir);
  } catch (e) {
    return { state: "renamed-unsynced", error: `${esc(paths.list)}: saved; directory sync failed, durability not confirmed (${esc(/** @type {Error} */ (e).message)})` };
  }
  return { state: "ok", error: null };
}

/** fsync a directory. @param {string} dir */
export function syncDir(dir) {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Take the lock: create mcp/.rx-lock with O_CREAT | O_EXCL, then write the token. An existing
 * file, whatever its content, is ERROR mcp-config. Creates the config directory and mcp/ when
 * absent (setup creating the first list).
 * @param {McpPaths} paths
 * @returns {string} this run's token
 */
export function acquireLock(paths) {
  ensureDirs(paths);
  const token = randomBytes(16).toString("hex");
  /** @type {number} */
  let fd;
  try {
    fd = openSync(paths.lock, "wx", 0o600);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === "EEXIST")
      throw new McpConfigError(`${esc(paths.lock)} exists: another rx mcp may be running; if none is, delete ${esc(paths.lock)}`);
    throw new McpConfigError(`could not create ${esc(paths.lock)}: ${esc(/** @type {Error} */ (e).message)}`);
  }
  try {
    writeAll(fd, JSON.stringify({ token, pid: process.pid, startedAt: new Date().toISOString() }) + "\n");
  } catch (e) {
    throw new McpConfigError(`could not write ${esc(paths.lock)}: ${esc(/** @type {Error} */ (e).message)}; delete ${esc(paths.lock)}`);
  } finally {
    closeSync(fd);
  }
  return token;
}

/**
 * Release the lock: unlink it only when it holds this run's token. Anything else (a missing,
 * unreadable or foreign lock) is left alone. Never throws.
 * @param {McpPaths} paths
 * @param {string} token
 */
export function releaseLock(paths, token) {
  try {
    const fd = openSync(paths.lock, constants.O_RDONLY | constants.O_NOFOLLOW);
    let text;
    try {
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
    const doc = JSON.parse(text);
    if (isObject(doc) && doc.token === token) unlinkSync(paths.lock);
  } catch {
    // not ours, or gone: leave it
  }
}
