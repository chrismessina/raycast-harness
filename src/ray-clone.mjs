// What ray's own fork clone says about the next submission. `ray publish` keeps one clone of the
// user's raycast/extensions fork at `~/.config/raycast/public-extensions-fork` (@raycast/api 2.16.2
// `publish-to-public-repo.js`: `Zo`, `Yo`), with `origin` set to the fork GitHub returned when ray
// asked to fork raycast/extensions (an existing fork comes back whatever its name). Two of its
// decisions skip the comparison of the Store with the local publish tag:
//   - the clone holds `__raycast_latest_pull_ext/<name>__` and `git diff HEAD..<that tag> --
//     <extension path>` is empty, HEAD being upstream main (`Gf`, `Zr`, `aa`);
//   - the fork has an `ext/<name>` branch (`git ls-remote --heads origin`), unless its head commit
//     is in a merged PR, which ray deletes first while preparing the clone (`sl`, `na`).
// The origin URL carries ray's GitHub token (`https://oauth2:<token>@github.com/...`): only the
// owner and name are ever read from it, and nothing here prints the URL.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { RxError } from "./errors.mjs";
import { git } from "./git.mjs";

/** Where ray keeps its fork clone. */
export const DEFAULT_RAY_CLONE = join(homedir(), ".config", "raycast", "public-extensions-fork");

/**
 * The fork ray's clone pushes to, from its origin URL, or null when there is no clone or no
 * GitHub origin. @param {string} clone
 * @returns {Promise<{ owner: string, name: string } | null>}
 */
export async function cloneFork(clone) {
  if (!existsSync(join(clone, ".git"))) return null;
  const r = await git(["remote", "get-url", "origin"], { cwd: clone, allowFail: true });
  const m = r.code === 0 ? r.stdout.trim().match(/github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/) : null;
  return m ? { owner: m[1], name: m[2] } : null;
}

/**
 * Does ray's clone hold a pull tag for `name` whose extension tree equals the Store's? true, false,
 * or false when there is no clone or no such tag (ray compares the local tag then).
 * @param {{ clone: string, name: string, storeTree: string }} o storeTree: the tree id of
 *   extensions/<name> at the Store commit rx compared with
 */
export async function pullTagMatches({ clone, name, storeTree }) {
  if (!existsSync(join(clone, ".git"))) return false;
  const r = await git(["rev-parse", "--verify", "--quiet", `refs/tags/__raycast_latest_pull_ext/${name}__^{commit}:extensions/${name}`], { cwd: clone, allowFail: true });
  return r.code === 0 && r.stdout.trim() === storeTree;
}

/**
 * Will ray find an `ext/<name>` branch on the fork it uses, one it does not delete as merged? The
 * fork is the one ray's clone points at, which ray re-points at its signed-in account's fork on
 * every run; a clone left from an earlier ray login can name the wrong fork (a known limit). With
 * no clone the fork is unknown, since rx cannot read ray's token. Throws
 * RxError `github` when the fork cannot be established or GitHub fails (the caller reports that as
 * uncertain, never as "no branch").
 * @param {string} name
 * @param {{ api: (path: string) => Promise<any>, clone: string }} o api: `ghApi`, or a test double
 */
export async function forkBranchState(name, { api, clone }) {
  const notFound = (/** @type {unknown} */ e) => /** @type {any} */ (e)?.status === 404;
  // ray signs in with its own GitHub token, which rx never reads, so `gh`'s account is no proof of
  // ray's fork. Without ray's clone the fork is unknown: uncertain, never "no branch".
  const fork = await cloneFork(clone);
  if (!fork) throw new RxError(`ray has no fork clone at ${clone}, so rx cannot tell which fork ray will use`, { id: "github" });
  let head;
  try {
    head = (await api(`repos/${fork.owner}/${fork.name}/branches/${encodeURIComponent(`ext/${name}`)}`))?.commit?.sha;
  } catch (e) {
    if (notFound(e)) return false;
    throw e;
  }
  if (typeof head !== "string" || !head) throw new RxError(`ext/${name} on ${fork.owner}/${fork.name} has no head commit`, { id: "github" });
  const q = encodeURIComponent(`type:pr repo:raycast/extensions ${head} is:merged`);
  const merged = await api(`search/issues?q=${q}&per_page=1`);
  return !(typeof merged?.total_count === "number" && merged.total_count > 0);
}
