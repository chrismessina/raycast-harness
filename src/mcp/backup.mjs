// Decision 15 (B): before rx replaces a project's `.claude/settings.local.json`, it keeps a copy
// of the exact bytes it inspected (docs/commands.md § rx mcp, "Backups").
//
//   $XDG_CONFIG_HOME/raycast-harness/mcp/backups/<id>/project.txt          the canonical project path
//   $XDG_CONFIG_HOME/raycast-harness/mcp/backups/<id>/<yyyymmddThhmmssZ>-<pid>-<4 hex>.json
//
// `<id>` is the first 16 hex of SHA-256(canonical project path). Directories 0700, files 0600,
// under the list file's filesystem policy (lstat only, no symlink, owned by the user, no group or
// other bit). Restore is manual: copy a backup over the project file.

import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { ensureDirs } from "./list.mjs";
import { esc } from "./names.mjs";
import { writeAll } from "./write.mjs";

/** rx's backup file names; pruning touches nothing else. */
export const BACKUP_NAME = /^[0-9]{8}T[0-9]{6}Z-[0-9]+-[0-9a-f]{4}\.json$/;
/** Backups kept per project. */
export const KEEP = 10;

const uid = () => (typeof process.getuid === "function" ? process.getuid() : -1);

/** The backups directory for one canonical project path. @param {import("./list.mjs").McpPaths} paths @param {string} project */
export function backupDirFor(paths, project) {
  return join(paths.dir, "backups", createHash("sha256").update(project).digest("hex").slice(0, 16));
}

/**
 * A private directory: created 0700 when absent (exact, through an fd that does not follow a
 * symlink), else it must be a real directory owned by the user with no group or other bit.
 * @param {string} dir
 * @returns {boolean} whether rx created it now
 */
function privateDir(dir) {
  let created = false;
  try {
    mkdirSync(dir, { mode: 0o700 });
    created = true;
    const fd = openSync(dir, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
    try {
      fchmodSync(fd, 0o700);
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== "EEXIST") throw e;
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${esc(dir)} is not a directory`);
  if (st.uid !== uid()) throw new Error(`${esc(dir)} is owned by uid ${st.uid}, not by you`);
  if (st.mode & 0o077) throw new Error(`${esc(dir)} has mode ${(st.mode & 0o777).toString(8)}; it must have no group or other bit`);
  return created;
}

/** fsync a directory. @param {string} dir */
function syncDir(dir) {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Test seams. `afterChain` runs once the backups directory is validated; `beforeSync` right before a
 * backup file's fsync; `afterCreate` once a backup file is written, before its read-back;
 * `beforePrune` at the start of retention.
 * @type {{ afterChain: (() => void) | null, beforeSync: ((file: string) => void) | null, afterCreate: ((file: string) => void) | null, beforePrune: (() => void) | null }}
 */
const hooks = { afterChain: null, beforeSync: null, afterCreate: null, beforePrune: null };

/** @param {Partial<typeof hooks> | null} h */
export function _setBackupHooksForTests(h) {
  hooks.afterChain = h?.afterChain ?? null;
  hooks.beforeSync = h?.beforeSync ?? null;
  hooks.afterCreate = h?.afterCreate ?? null;
  hooks.beforePrune = h?.beforePrune ?? null;
}

/** An error that may carry the path of a backup file rx could not remove safely. */
export class BackupError extends Error {
  /** @param {string} message @param {string | null} leftover @param {unknown} [cause] */
  constructor(message, leftover, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "BackupError";
    /** The path rx left in place, or null. */
    this.leftover = leftover;
  }
}

/**
 * Delete `file` only when that is safe, the same rule as the project temp file's cleanup
 * (src/mcp/project.mjs cleanupTemp): the directory chain still validates, and the path is a regular
 * file with the dev and ino rx created. The caller holds that file's descriptor open, so its inode
 * cannot be reused. Returns whether it deleted the file.
 * @param {string} file @param {{ dev: number, ino: number }} id @param {() => void} check
 */
function removeIfOurs(file, id, check) {
  try {
    check();
    const st = lstatSync(file);
    if (!st.isFile() || st.dev !== id.dev || st.ino !== id.ino) return false;
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Create `file` (wx+, 0600) with `bytes`: write every byte, fsync, then verify through the same
 * descriptor (mode 0600, exact size and bytes, read from offset 0) and that the path still names
 * that file (a regular file with the same dev and ino). The descriptor stays open through the
 * verification and any cleanup. On any failure the file is removed only by removeIfOurs; otherwise
 * it is left and the thrown BackupError names it.
 * @param {string} file @param {Buffer} bytes @param {() => void} check the directory chain check
 * @param {boolean} [isBackup] whether the backup test seams fire
 */
function createVerified(file, bytes, check, isBackup = false) {
  check();
  const fd = openSync(file, "wx+", 0o600);
  try {
    const made = fstatSync(fd);
    const id = { dev: made.dev, ino: made.ino };
    try {
      fchmodSync(fd, 0o600);
      writeAll(fd, bytes);
      if (isBackup) hooks.beforeSync?.(file);
      fsyncSync(fd);
      if (isBackup) hooks.afterCreate?.(file);
      const st = fstatSync(fd);
      const back = Buffer.alloc(bytes.length);
      let off = 0;
      while (off < back.length) {
        const n = readSync(fd, back, off, back.length - off, off);
        if (n <= 0) break;
        off += n;
      }
      if ((st.mode & 0o777) !== 0o600 || st.size !== bytes.length || off !== bytes.length || !back.equals(bytes)) throw new Error(`${esc(file)} does not hold the inspected bytes with mode 0600`);
      check();
      const now = lstatSync(file);
      if (!now.isFile() || now.dev !== id.dev || now.ino !== id.ino) throw new Error(`${esc(file)} was replaced while rx was working`);
    } catch (e) {
      const removed = removeIfOurs(file, id, check);
      const msg = /** @type {Error} */ (e).message;
      throw new BackupError(removed ? msg : `${msg}; rx left ${esc(file)} in place: it could not be removed safely; delete it by hand if it is rx's`, removed ? null : file, e);
    }
  } finally {
    closeSync(fd);
  }
}

/** fsync a directory after checking the chain. @param {string} dir @param {() => void} check */
function syncChecked(dir, check) {
  check();
  syncDir(dir);
}

/** `yyyymmddThhmmssZ` in UTC. @param {Date} d */
const stamp = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");

/** @param {string} dir */
const idOf = (dir) => {
  const st = lstatSync(dir);
  return { dev: st.dev, ino: st.ino };
};

/**
 * Back up `bytes` (the project file as rx inspected it) for `project`, then apply retention. Throws
 * on any backup failure; the caller then writes nothing to the project. Every directory in the chain
 * (mcp/, backups/, <id>/) is validated once and its dev and ino recorded; the whole chain is checked
 * again with lstat immediately before each later path operation (mkdir, project.txt, the backup
 * file, each retention unlink), and a mismatch refuses. Node has no openat, so a swap between a check
 * and the system call after it remains possible (docs/commands.md § rx mcp, "Residual race").
 * @param {import("./list.mjs").McpPaths} paths the list file's paths (backups live under its mcp/ directory)
 * @param {string} project canonical project path
 * @param {Buffer} bytes
 * @returns {{ file: string, pruneWarning: string | null }} the backup file's path, and a retention warning
 */
export function writeBackup(paths, project, bytes) {
  ensureDirs(paths); // the config directory and mcp/, under the list file's policy
  /** @type {[string, { dev: number, ino: number }][]} */
  const chain = [[paths.dir, idOf(paths.dir)]];
  const check = () => {
    for (const [d, id] of chain) {
      /** @type {import("node:fs").Stats | null} */
      let st = null;
      try {
        st = lstatSync(d);
      } catch {
        // gone
      }
      if (!st || st.isSymbolicLink() || !st.isDirectory() || st.uid !== uid() || st.dev !== id.dev || st.ino !== id.ino) throw new Error(`${esc(d)} was replaced while rx was working`);
    }
  };
  const root = join(paths.dir, "backups");
  check();
  const rootMade = privateDir(root);
  chain.push([root, idOf(root)]);
  hooks.afterChain?.();
  const dir = backupDirFor(paths, project);
  check();
  const dirMade = privateDir(dir);
  chain.push([dir, idOf(dir)]);
  const marker = join(dir, "project.txt");
  check();
  /** @type {import("node:fs").Stats | null} */
  let m = null;
  try {
    m = lstatSync(marker);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== "ENOENT") throw e;
  }
  if (m === null) createVerified(marker, Buffer.from(`${project}\n`, "utf8"), check);
  else {
    if (!m.isFile() || m.uid !== uid() || m.nlink !== 1) throw new Error(`${esc(marker)} is not a regular file of yours with one link`);
    const fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW);
    let text;
    try {
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
    if (text !== `${project}\n`) throw new Error(`${esc(marker)} names another project`);
  }
  const file = join(dir, `${stamp(new Date())}-${process.pid}-${randomBytes(2).toString("hex")}.json`);
  createVerified(file, bytes, check, true);
  syncChecked(dir, check);
  if (dirMade) syncChecked(root, check);
  if (rootMade) syncChecked(paths.dir, check);
  return { file, pruneWarning: pruneBackups(dir, basename(file), check) };
}

/**
 * Keep the newest KEEP backups in `dir`, always counting `current` (the backup this run just made)
 * among them, whatever the clock said when the others were made. Only regular files whose names
 * match BACKUP_NAME count and are deleted; nothing else in the directory is touched and no symlink
 * is followed. Newest is the latest timestamp in the name, then the latest mtime, then the name.
 * `check` runs immediately before each unlink (writeBackup's chain check).
 * @param {string} dir
 * @param {string | null} [current] the basename never deleted
 * @param {() => void} [check]
 * @returns {string | null} a warning, or null
 */
export function pruneBackups(dir, current = null, check = () => {}) {
  try {
    hooks.beforePrune?.();
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return `${esc(dir)}: not pruned: not a directory`;
    const others = readdirSync(dir)
      .filter((n) => BACKUP_NAME.test(n) && n !== current)
      .flatMap((n) => {
        const s = lstatSync(join(dir, n));
        return s.isFile() && !s.isSymbolicLink() ? [{ n, t: n.slice(0, 16), m: s.mtimeMs, id: { dev: s.dev, ino: s.ino } }] : [];
      })
      .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : a.m - b.m || (a.n < b.n ? -1 : a.n > b.n ? 1 : 0)));
    const keepOthers = current === null ? KEEP : KEEP - 1;
    for (const f of others.slice(0, Math.max(0, others.length - keepOthers))) {
      check();
      const now = lstatSync(join(dir, f.n));
      if (!now.isFile() || now.dev !== f.id.dev || now.ino !== f.id.ino) throw new Error(`${esc(join(dir, f.n))} changed while rx was pruning; left in place`);
      unlinkSync(join(dir, f.n));
    }
    return null;
  } catch (e) {
    return `${esc(dir)}: could not prune old backups: ${esc(/** @type {Error} */ (e).message)}`;
  }
}
