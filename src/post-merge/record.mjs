// The cleanup record `rx post-merge` leaves for `rx status` (docs/commands.md § rx post-merge,
// `post-merge-record`): `post-merge/<N>.json` in the repo state, present only while the destination
// branch was last seen holding the settled content of every file raycastbot rewrote: its rewrite, or
// what a later release put over it.

import { readFileSync, rmSync } from "node:fs";
import { RxError } from "../errors.mjs";
import { git } from "../git.mjs";
import { ifPresent, repoStatePath, repoStatePathReadOnly, writeJsonAtomic } from "../state.mjs";
import { gitAt, shownUrl } from "./push.mjs";
import { treeSide } from "./sides.mjs";

/** @typedef {{ pr: number, mergeCommit: string, outcome: "complete", at: string }} CleanupRecord */

/** The records' directory under the repo state. */
export const RECORD_DIR = "post-merge";

/** Where PR `n`'s record is written. @param {string} root @param {number} n */
export const recordPath = (root, n) => repoStatePath(root, RECORD_DIR, `${n}.json`);

/** @param {string} root @param {CleanupRecord} rec @returns {Promise<string>} the file written */
export async function writeRecord(root, rec) {
  const file = await recordPath(root, rec.pr);
  writeJsonAtomic(file, rec);
  return file;
}

/** Remove PR `n`'s record; nothing to do when there is none, ERROR input when it cannot go. @param {string} root @param {number} n */
export async function removeRecord(root, n) {
  const file = await repoStatePathReadOnly(root, RECORD_DIR, `${n}.json`);
  try {
    ifPresent(() => rmSync(file));
  } catch (e) {
    throw new RxError(`cannot remove the cleanup record ${file}: ${/** @type {Error} */ (e).message}`, { id: "input" });
  }
}

/**
 * PR `n`'s record, creating nothing. Absent → null; unreadable, malformed or another PR's → ERROR input.
 * @param {string} root @param {number} n
 * @returns {Promise<CleanupRecord | null>}
 */
export async function readRecord(root, n) {
  const file = await repoStatePathReadOnly(root, RECORD_DIR, `${n}.json`);
  /** @type {any} */
  let rec;
  try {
    const text = ifPresent(() => readFileSync(file, "utf8"));
    if (text === null) return null;
    rec = JSON.parse(text);
  } catch (e) {
    throw new RxError(`cleanup record ${file} is unreadable: ${/** @type {Error} */ (e).message}`, { id: "input" });
  }
  if (rec?.pr !== n || rec.outcome !== "complete" || typeof rec.mergeCommit !== "string" || typeof rec.at !== "string") throw new RxError(`cleanup record ${file} is malformed; run rx post-merge ${n} again`, { id: "input" });
  return rec;
}

/**
 * Does the destination branch hold the settled content (`want`) of every rewritten file? Fetches that one
 * ref by URL: FETCH_HEAD and objects are written, no ref or tag moves.
 * @param {{ top: string, dest: { url: string, ref: string }, rows: import("./decide.mjs").PathPlan[] }} o
 * @returns {Promise<{ holds: true } | { holds: false, why: string }>}
 */
export async function destinationHolds({ top, dest, rows }) {
  const fetched = await gitAt(dest.url, ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "fetch", "--no-tags", "--no-recurse-submodules", "--refmap=", dest.url, dest.ref], { cwd: top });
  if (fetched.code !== 0) return { holds: false, why: `not complete: fetch failed: ${fetched.stderr.trim().split("\n")[0] || `exit ${fetched.code}`}` };
  const missing = await missingAt({ top, commit: "FETCH_HEAD", rows });
  return missing === null ? { holds: true } : { holds: false, why: `not complete: ${shownUrl(dest.url)} ${dest.ref} ${missing}` };
}

/**
 * The same question for a repository with no remote: its own HEAD is the only destination there is.
 * Null when there is a remote.
 * @param {{ top: string, rows: import("./decide.mjs").PathPlan[] }} o
 * @returns {Promise<{ holds: true } | { holds: false, why: string } | null>}
 */
export async function remotelessHolds({ top, rows }) {
  if ((await git(["remote"], { cwd: top })).stdout.trim()) return null;
  const missing = await missingAt({ top, commit: "HEAD", rows });
  return missing === null ? { holds: true } : { holds: false, why: `not complete: HEAD ${missing}` };
}

/** What `commit` gets wrong about the first rewritten file whose blob there is not the settled one; null when all are. @param {{ top: string, commit: string, rows: import("./decide.mjs").PathPlan[] }} o */
async function missingAt({ top, commit, rows }) {
  for (const r of rows) {
    const there = await treeSide(top, commit, r.repoPath);
    if (there?.blob === r.want?.blob) continue;
    if (!r.want) return `still holds ${r.repoPath}, which a later release removed`;
    return `does not hold the ${r.outcome === "SUPERSEDED" ? "published" : "merged"} ${r.repoPath}`;
  }
  return null;
}
