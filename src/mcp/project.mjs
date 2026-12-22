// One extension's `.claude/settings.local.json` for `rx mcp` (docs/commands.md § rx mcp, "The
// project file and the merge", "Writing a project file", "Shipping"). Inspection never mutates;
// the plan is pure; the commit (steps 5–10) is the one place a project file is written.

import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { ignoredPredicate } from "../preflight/gitignore.mjs";
import { isObject, shellWord } from "../util.mjs";
import { McpConfigError, syncDir } from "./list.mjs";
import { BackupError, writeBackup } from "./backup.mjs";
import { belongsTo } from "./extension.mjs";
import { esc } from "./names.mjs";
import { probeMetadata } from "./probe.mjs";
import { writeAll } from "./write.mjs";

export const SETTINGS_REL = ".claude/settings.local.json";

/**
 * @typedef {{ dev: number, ino: number, size: number, mtimeMs: number, ctimeMs: number, mode: number, nlink: number, uid: number, gid: number }} Snapshot
 * @typedef {{
 *   path: string, dir: string, file: string,
 *   refused: string | null,
 *   newDir: boolean, newFile: boolean | null, dirId: { dev: number, ino: number } | null,
 *   s0: Snapshot | null, bytes: Buffer | null,
 *   doc: Record<string, unknown> | null, endsNl: boolean,
 * }} Inspection
 *   `path` is the canonical project folder. `refused` is the inspection's refusal, or null.
 *   `newFile` is null when inspection refused the project before the file's existence was known.
 *   `dirId` is the existing `.claude` directory's identity (null when it is new or refused): the
 *   commit re-checks it before creating the temp file and before the rename.
 * @typedef {"write-refused" | "write-error" | "written-unsynced" | "written"} WriteOutcome
 * @typedef {"verified" | "changed-after" | "verify-error"} VerifyOutcome
 * @typedef {{ name: string, dev: number, ino: number }} LeftoverTemp
 *   rx's temp file left inside a `.claude` directory that was moved away while rx worked: its
 *   basename, and the moved directory's dev and ino.
 * @typedef {{ write: WriteOutcome, detail: string, verify: VerifyOutcome | null, verifyDetail: string | null, leftoverTemp?: LeftoverTemp | null, backup?: string | null, pruneWarning?: string | null, leftoverBackup?: string | null }} CommitResult
 *   `verify` is null when nothing reached the file (write-refused, write-error). `leftoverTemp` is
 *   set when cleanup could not reach the temp file. `backup` is the backup of the original file
 *   (null for a new file, or when the backup failed and nothing was written); `pruneWarning` is a
 *   retention failure, which never blocks.
 */

const uid = () => (typeof process.getuid === "function" ? process.getuid() : -1);

/** @param {import("node:fs").Stats} st @returns {Snapshot} */
const snapshot = (st) => ({ dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, mode: st.mode, nlink: st.nlink, uid: st.uid, gid: st.gid });

/** Why an lstat result is not a file rx may replace, or null. @param {import("node:fs").Stats} st */
function fileShapeProblem(st) {
  if (st.isSymbolicLink()) return "it is a symlink";
  if (!st.isFile()) return "it is not a regular file";
  if (st.uid !== uid()) return `it is owned by uid ${st.uid}, not by you`;
  if (st.nlink !== 1) return `it has ${st.nlink} hard links`;
  return null;
}

/** Read a file's bytes without following a final symlink, with the fstat it was read under. @param {string} file */
function readNoFollow(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    return { st, bytes: readFileSync(fd) };
  } finally {
    closeSync(fd);
  }
}

/**
 * Inspect steps 1–4, read-only.
 * @param {string} path canonical project folder
 * @param {{ platform?: NodeJS.Platform }} [o]
 * @returns {Promise<Inspection>}
 */
export async function inspectProject(path, o = {}) {
  const ins = await inspect(path, o);
  hooks.afterInspect?.(ins);
  return ins;
}

/** @param {string} path @param {{ platform?: NodeJS.Platform }} o @returns {Promise<Inspection>} */
async function inspect(path, o) {
  const dir = join(path, ".claude");
  const file = join(dir, "settings.local.json");
  /** @type {Inspection} */
  const ins = { path, dir, file, refused: null, newDir: false, newFile: null, dirId: null, s0: null, bytes: null, doc: null, endsNl: true };
  /** @param {string} reason */
  const refuse = (reason) => ({ ...ins, refused: reason });

  // 1. Folder.
  /** @type {import("node:fs").Stats} */
  let d;
  try {
    d = lstatSync(dir);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT") return { ...ins, newDir: true, newFile: true, doc: {} };
    return refuse(`cannot write ${esc(dir)}: ${esc(/** @type {Error} */ (e).message)}`);
  }
  if (d.isSymbolicLink()) return refuse(`cannot write ${esc(dir)}: it is a symlink`);
  if (!d.isDirectory()) return refuse(`cannot write ${esc(dir)}: it is not a directory`);
  if (d.uid !== uid()) return refuse(`cannot write ${esc(dir)}: it is owned by uid ${d.uid}, not by you`);
  ins.dirId = { dev: d.dev, ino: d.ino };

  // 2. File.
  /** @type {import("node:fs").Stats} */
  let f;
  try {
    f = lstatSync(file);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT") return { ...ins, newFile: true, doc: {} };
    return refuse(`cannot write ${esc(file)}: ${esc(/** @type {Error} */ (e).message)}`);
  }
  ins.newFile = false;
  const shape = fileShapeProblem(f);
  if (shape) return refuse(`cannot write ${esc(file)}: ${shape}`);
  try {
    const r = readNoFollow(file);
    const again = fileShapeProblem(r.st);
    if (again || r.st.ino !== f.ino || r.st.dev !== f.dev) return refuse(`cannot write ${esc(file)}: ${again ?? "it changed while rx was reading it"}`);
    ins.s0 = snapshot(r.st);
    ins.bytes = r.bytes;
  } catch (e) {
    return refuse(`cannot read ${esc(file)}: ${esc(/** @type {Error} */ (e).message)}`);
  }

  // 3. Metadata probe.
  if (file.includes("\n")) return refuse("rx cannot probe a path containing a line break");
  if (ins.s0.mode & 0o7000)
    return refuse(`${esc(file)} has a setuid, setgid or sticky bit that rx's rename would drop; clear it (chmod u-s,g-s,-t ${shellWord(file)}) or edit the file by hand`);
  const probe = await probeMetadata(file, o.platform ?? process.platform, { uid: uid(), gid: ins.s0.gid });
  if (!probe.ok) return refuse(probe.reason);

  // 4. Validate, with the round-trip gate: strict UTF-8, then the rendered bytes must equal the
  // file's bytes (a lossy decode can never pass).
  /** @type {string} */
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(ins.bytes);
  } catch {
    return refuse(`${esc(file)} is not valid UTF-8; rx cannot rewrite it`);
  }
  /** @type {unknown} */
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return refuse(`${esc(file)} does not parse as JSON; rx cannot rewrite it`);
  }
  if (!isObject(doc)) return refuse(`${esc(file)} is not a JSON object; rx cannot rewrite it`);
  const obj = /** @type {Record<string, unknown>} */ (doc);
  if ("deniedMcpServers" in obj && !Array.isArray(obj.deniedMcpServers)) return refuse(`${esc(file)}: deniedMcpServers is not an array; rx cannot rewrite it`);
  const endsNl = text.endsWith("\n");
  if (!Buffer.from(JSON.stringify(obj, null, 2) + (endsNl ? "\n" : ""), "utf8").equals(ins.bytes)) return refuse(`rx cannot rewrite ${esc(file)} without reformatting it`);
  return { ...ins, doc: obj, endsNl };
}

/** Does `entry` deny name `n`? A plain object whose `serverName` is `n`, whatever else it holds. @param {unknown} entry @param {string} n */
export const denies = (entry, n) => isObject(entry) && /** @type {Record<string, unknown>} */ (entry).serverName === n;

/** Is `entry` exact for `n`: `{ "serverName": n }` and nothing else? @param {unknown} entry @param {string} n */
export const exactFor = (entry, n) => denies(entry, n) && Object.keys(/** @type {object} */ (entry)).length === 1;

/** The bytes rx writes for `doc`. @param {Record<string, unknown>} doc @param {Inspection} ins */
const render = (doc, ins) => JSON.stringify(doc, null, 2) + (ins.newFile || ins.endsNl ? "\n" : "");

/** @param {Inspection} ins @returns {unknown[]} */
const deniedOf = (ins) => (Array.isArray(ins.doc?.deniedMcpServers) ? /** @type {unknown[]} */ (ins.doc?.deniedMcpServers) : []);

/**
 * The apply merge for one inspected project (pure).
 * @param {Inspection} ins a project that passed inspection
 * @param {{ servers: string[], exceptions: string[], slugs: string[] }} o
 * @returns {{ added: string[], keptOn: { name: string, slug: string }[], excepted: string[], text: string | null }}
 *   `text` is the new file content, or null when nothing is added.
 */
export function planApply(ins, { servers, exceptions, slugs }) {
  const existing = deniedOf(ins);
  /** @type {string[]} */
  const added = [];
  /** @type {{ name: string, slug: string }[]} */
  const keptOn = [];
  /** @type {string[]} */
  const excepted = [];
  for (const n of servers) {
    if (existing.some((e) => denies(e, n))) continue;
    const slug = belongsTo(n, slugs);
    if (slug) keptOn.push({ name: n, slug });
    else if (exceptions.includes(n)) excepted.push(n);
    else added.push(n);
  }
  if (!added.length) return { added, keptOn, excepted, text: null };
  const doc = /** @type {Record<string, unknown>} */ (ins.doc);
  // Spreading keeps every key in place; an existing deniedMcpServers keeps its position, a new one goes last.
  const next = { ...doc, deniedMcpServers: [...existing, ...added.map((n) => ({ serverName: n }))] };
  return { added, keptOn, excepted, text: render(next, ins) };
}

/**
 * Servers named after the extension that an existing entry already denies (the keep-on report).
 * @param {Inspection} ins @param {string[]} slugs
 * @returns {{ name: string, slug: string }[]}
 */
export function alreadyDeniedOwn(ins, slugs) {
  /** @type {Map<string, string>} */
  const found = new Map();
  for (const e of deniedOf(ins)) {
    if (!isObject(e)) continue;
    const n = /** @type {Record<string, unknown>} */ (e).serverName;
    if (typeof n !== "string" || found.has(n)) continue;
    const slug = belongsTo(n, slugs);
    if (slug) found.set(n, slug);
  }
  return [...found].map(([name, slug]) => ({ name, slug }));
}

/**
 * The allow removal for one inspected project (pure): every entry exact for `name` goes; every
 * other entry, a non-exact one that denies `name` included, stays.
 * @param {Inspection} ins @param {string} name
 * @returns {{ removed: number[], nonExact: number[], text: string | null }} indices into the existing array
 */
export function planAllow(ins, name) {
  const existing = deniedOf(ins);
  const removed = existing.flatMap((e, i) => (exactFor(e, name) ? [i] : []));
  const nonExact = existing.flatMap((e, i) => (denies(e, name) && !exactFor(e, name) ? [i] : []));
  if (!removed.length) return { removed, nonExact, text: null };
  const doc = /** @type {Record<string, unknown>} */ (ins.doc);
  const next = { ...doc, deniedMcpServers: existing.filter((_, i) => !removed.includes(i)) };
  return { removed, nonExact, text: render(next, ins) };
}

/**
 * The Shipping gate: do the extension's own shipped .gitignore files exclude
 * .claude/settings.local.json? `ignoredPredicate` decides, as for `keep-gitignored`.
 * @param {string} path canonical project folder
 * @returns {Promise<{ status: "ignored" | "not-ignored" | "error", reason: string | null }>}
 */
export async function gitignoreGate(path) {
  try {
    const ignored = await ignoredPredicate(path, [SETTINGS_REL]);
    return ignored(SETTINGS_REL, false) ? { status: "ignored", reason: null } : { status: "not-ignored", reason: null };
  } catch (e) {
    return { status: "error", reason: /** @type {Error} */ (e).message };
  }
}

/** Test seams. @type {{ afterInspect: ((ins: Inspection) => void) | null, beforeBackup: ((ins: Inspection) => void) | null, beforeCommit: ((ins: Inspection) => void) | null, beforeCompare: ((ins: Inspection) => void) | null, syncDir: ((ins: Inspection) => void) | null }} */
const hooks = { afterInspect: null, beforeBackup: null, beforeCommit: null, beforeCompare: null, syncDir: null };

/** @param {Partial<typeof hooks> | null} h */
export function _setProjectHooksForTests(h) {
  hooks.afterInspect = h?.afterInspect ?? null;
  hooks.beforeBackup = h?.beforeBackup ?? null;
  hooks.beforeCommit = h?.beforeCommit ?? null;
  hooks.beforeCompare = h?.beforeCompare ?? null;
  hooks.syncDir = h?.syncDir ?? null;
}

/**
 * Is `dir` still the `.claude` directory rx validated: not a symlink, a directory owned by the
 * user, with the same dev and ino? Node has no openat, so rx re-checks the path right before each
 * operation that goes through it.
 * @param {string} dir @param {{ dev: number, ino: number }} id
 */
function sameDir(dir, id) {
  try {
    const st = lstatSync(dir);
    return !st.isSymbolicLink() && st.isDirectory() && st.uid === uid() && st.dev === id.dev && st.ino === id.ino;
  } catch {
    return false;
  }
}

/**
 * Is the target still what inspection saw (commit step 7)? An existing file: still a regular
 * file with one link, with S0's bytes, dev, ino, size, times, mode, uid and gid. A new file:
 * still absent.
 * @param {Inspection} ins
 */
function unchangedSinceInspection(ins) {
  /** @type {import("node:fs").Stats} */
  let st;
  try {
    st = lstatSync(ins.file);
  } catch (e) {
    return ins.newFile === true && /** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT";
  }
  if (ins.newFile || !ins.s0 || !ins.bytes) return false;
  if (!st.isFile() || st.nlink !== 1) return false;
  /** @type {(keyof Snapshot)[]} */
  const fields = ["dev", "ino", "size", "mtimeMs", "ctimeMs", "mode", "uid", "gid"];
  if (fields.some((k) => /** @type {Snapshot} */ (ins.s0)[k] !== snapshot(st)[k])) return false;
  try {
    const r = readNoFollow(ins.file);
    return fields.every((k) => /** @type {Snapshot} */ (ins.s0)[k] === snapshot(r.st)[k]) && r.bytes.equals(ins.bytes);
  } catch {
    return false;
  }
}

/**
 * Write one project file: commit steps 5–10. Every write rx makes to a project file goes through
 * here. Per-project conditions come back as a result; anything else (an internal error) throws,
 * after the temp file is deleted, and the caller stops committing (Aborted before publication).
 * @param {Inspection} ins a project that passed inspection and the gate
 * @param {string} text the new content
 * @param {{ paths: import("./list.mjs").McpPaths }} o where backups live (under the list's mcp/)
 * @returns {CommitResult}
 */
export function writeProjectFile(ins, text, o) {
  // ── Decision 15 (B), owner, 2026-12-08 (docs/commands.md § rx mcp, "Residual race",
  // "Backups"): the race is accepted as documented, and before the first mutation rx backs up the
  // exact bytes it inspected. The pre-rename compare (step 7) guarantees the file rx replaces still
  // holds those bytes. Any backup failure refuses the project: nothing is written to it. A new file
  // has nothing to back up. ──
  /** @type {string | null} */
  let backup = null;
  /** @type {string | null} */
  let pruneWarning = null;
  if (!ins.newFile && ins.bytes) {
    try {
      hooks.beforeBackup?.(ins);
      const made = writeBackup(o.paths, ins.path, ins.bytes);
      backup = made.file;
      pruneWarning = made.pruneWarning;
    } catch (e) {
      const why = e instanceof McpConfigError ? e.message : esc(/** @type {Error} */ (e).message);
      const leftoverBackup = e instanceof BackupError ? e.leftover : null;
      return { write: "write-refused", detail: `could not back up ${esc(ins.file)}; rx wrote nothing to it: ${why}`, verify: null, verifyDetail: null, backup: null, pruneWarning: null, leftoverBackup };
    }
  }
  /** @type {CommitResult} */
  let r;
  try {
    r = commitWithCleanup(ins, text);
  } catch (e) {
    // An internal error: the caller stops committing, and still learns which backup was made.
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { backup });
  }
  const detail = r.write === "written" ? `${r.detail} (backup: ${backup === null ? "none, new file" : esc(backup)})` : r.detail;
  return { ...r, detail, backup, pruneWarning };
}

/**
 * Commit steps 5–10 with the temp file's cleanup.
 * @param {Inspection} ins @param {string} text
 * @returns {CommitResult}
 */
function commitWithCleanup(ins, text) {
  hooks.beforeCommit?.(ins);
  /** @type {TempState} */
  const state = { tmp: null, fd: null, tmpDev: null, tmpIno: null, dirId: ins.dirId, renamed: false };
  /** @type {CommitResult} */
  let result;
  try {
    try {
      result = commitSteps(ins, text, state);
    } catch (e) {
      const left = cleanupTemp(ins, state);
      if (left) throw new Error(`${/** @type {Error} */ (e).message}; ${leftoverNote(left)}`, { cause: e });
      throw e;
    }
    const left = cleanupTemp(ins, state);
    return left ? { ...result, detail: `${result.detail}; ${leftoverNote(left)}`, leftoverTemp: { name: left.name, dev: left.dev, ino: left.ino } } : result;
  } finally {
    // The temp file's descriptor stays open until cleanup is done, so its inode cannot be reused
    // by another file that cleanup might then mistake for it.
    if (state.fd !== null) closeSync(state.fd);
  }
}

/**
 * @typedef {{ tmp: string | null, fd: number | null, tmpDev: number | null, tmpIno: number | null, dirId: { dev: number, ino: number } | null, renamed: boolean }} TempState
 *   `fd` is the temp file's descriptor, held open until cleanup finishes.
 */

/** @param {LeftoverTemp & { moved: boolean }} left */
const leftoverNote = (left) =>
  left.moved
    ? `rx's temp file ${left.name} remains inside the .claude directory that was moved away (dev ${left.dev}, ino ${left.ino}); delete it by hand`
    : `rx's temp file ${left.name} could not be removed safely; it was replaced or moved; delete it by hand if it is rx's`;

/**
 * Delete the temp file when it was created and not renamed. Node has no unlinkat, so this goes
 * through the original path, and only when both hold: the folder is still the one rx validated
 * (dev, ino, owner, not a symlink), and the path is a regular file with the temp file's own dev and
 * ino (its descriptor is still open, so the inode cannot have been reused). Otherwise rx leaves the
 * entry untouched and returns the leftover so the caller can name it: `moved` says whether the
 * folder itself was moved away.
 * @param {Inspection} ins @param {TempState} state
 * @returns {(LeftoverTemp & { moved: boolean }) | null}
 */
function cleanupTemp(ins, state) {
  if (!state.tmp || state.renamed) return null;
  const dirId = /** @type {{ dev: number, ino: number }} */ (state.dirId);
  const dirOk = sameDir(ins.dir, dirId);
  /** @type {import("node:fs").Stats | null} */
  let st = null;
  try {
    st = lstatSync(state.tmp);
  } catch {
    // not at the original path
  }
  if (dirOk && st !== null && st.isFile() && st.dev === state.tmpDev && st.ino === state.tmpIno) {
    try {
      unlinkSync(state.tmp);
      return null;
    } catch {
      // fall through: report it
    }
  }
  return { name: basename(state.tmp), dev: dirId.dev, ino: dirId.ino, moved: !dirOk };
}

/**
 * Commit steps 5–10. Records the temp file and the folder identity in `state`, for cleanupTemp.
 * @param {Inspection} ins @param {string} text @param {TempState} state
 * @returns {CommitResult}
 */
function commitSteps(ins, text, state) {
  const { dir, file } = ins;
  /** @param {string} detail @returns {CommitResult} */
  const refused = (detail) => ({ write: "write-refused", detail, verify: null, verifyDetail: null });
  const replaced = () => refused(`${esc(dir)} was replaced while rx was working; nothing written there; run the command again`);
  {
    // 5. Folder. A new one's identity is taken right after mkdir; chmod goes through an fd opened
    // without following a symlink.
    if (ins.newDir) {
      try {
        mkdirSync(dir);
      } catch (e) {
        if (/** @type {NodeJS.ErrnoException} */ (e).code === "EEXIST") return refused(`${esc(dir)} appeared while rx was working; run the command again`);
        throw e;
      }
      const made = lstatSync(dir);
      if (made.isSymbolicLink() || !made.isDirectory()) return replaced();
      state.dirId = { dev: made.dev, ino: made.ino };
      const dfd = openSync(dir, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
      try {
        fchmodSync(dfd, 0o755);
      } finally {
        closeSync(dfd);
      }
    }
    const dirId = state.dirId;
    if (!dirId || !sameDir(dir, dirId)) return replaced();

    // 6. Temp.
    const mode = ins.newFile || !ins.s0 ? 0o644 : ins.s0.mode & 0o777;
    const gid = ins.newFile || !ins.s0 ? lstatSync(dir).gid : ins.s0.gid;
    const tmp = join(dir, `settings.local.json.rx-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
    const fd = openSync(tmp, "wx", mode);
    state.tmp = tmp;
    state.fd = fd;
    const created = fstatSync(fd);
    state.tmpDev = created.dev;
    state.tmpIno = created.ino;
    {
      if (created.dev !== dirId.dev) return replaced();
      fchmodSync(fd, mode);
      if (fstatSync(fd).gid !== gid) fchownSync(fd, -1, gid);
      const st = fstatSync(fd);
      if ((st.mode & 0o777) !== mode || st.uid !== uid() || st.gid !== gid)
        return refused(`${esc(file)}: rx could not give its temp file mode ${mode.toString(8)}, your uid and gid ${gid}; nothing written there`);
      writeAll(fd, text);
      fsyncSync(fd);
    }

    // 7. Compare.
    hooks.beforeCompare?.(ins);
    if (!unchangedSinceInspection(ins)) return refused(`${esc(file)} changed while rx was working; nothing written there; run the command again`);

    // 8. Rename, after one more check that the folder is still the one rx validated.
    if (!sameDir(dir, dirId)) return replaced();
    try {
      renameSync(tmp, file);
      state.renamed = true;
    } catch (e) {
      return { write: "write-error", detail: `${esc(file)}: not written: ${esc(/** @type {Error} */ (e).message)}`, verify: null, verifyDetail: null };
    }

    // 9. Sync.
    let synced = true;
    try {
      hooks.syncDir?.(ins);
      syncDir(dir);
    } catch {
      synced = false;
    }

    /** @type {CommitResult} */
    const out = synced
      ? { write: "written", detail: esc(file), verify: "verified", verifyDetail: null }
      : { write: "written-unsynced", detail: `${esc(file)}: written; directory sync failed, durability not confirmed`, verify: "verified", verifyDetail: null };

    // 10. Verify.
    try {
      if (!readFileSync(file).equals(Buffer.from(text, "utf8"))) return { ...out, verify: "changed-after", verifyDetail: `${esc(file)} changed after rx wrote it; run rx mcp apply-all --dry-run to see what stuck` };
    } catch (e) {
      return { ...out, verify: "verify-error", verifyDetail: `${esc(file)}: written, but could not be read back: ${esc(/** @type {Error} */ (e).message)}` };
    }
    return out;
  }
}
