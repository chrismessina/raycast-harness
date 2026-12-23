// The publish tag against the Store: shared by `rx stale` (`stale-publish-tag`), `rx tag move` and
// `rx post-merge` step 8. When the fork has no ext/<name> branch, ray's contributions check checks
// out the local publish tag (`publishTag`, src/publish-tag.mjs), or the root commit when there is
// none, copies the Store's extensions/<name>/ over it (skipping PUBLISH_SKIPS names, never
// deleting) and stops on any change `git add .` stages (@raycast/api 2.16.2
// `publish-to-public-repo.js`). A commit "matches" when that copy changes nothing in its tree (T1).
// The match is of committed bytes, paths and executable bits only: git's add-time conversions
// (filters, ident, line endings) are not consulted, so ray can still stop in a repo that has them.
// A match allows extra local files, so it never proves a commit holds nothing unpublished.

import { git } from "./git.mjs";
import { PUBLISH_SKIP } from "./upstream.mjs";

/** @typedef {{ mode: string, type: string, blob: string }} Entry */

const FILE_MODES = new Set(["100644", "100755"]);

/** How many commits after the tag (or in all history, without one) the candidate search reads. */
export const CANDIDATE_LIMIT = 500;

/**
 * `git ls-tree -r` of `ref` under `dir` in `cwd`, keyed by the path relative to `dir`.
 * @param {string} cwd @param {string} ref @param {string} dir "" for the whole tree
 * @returns {Promise<Map<string, Entry>>}
 */
export async function entries(cwd, ref, dir) {
  const r = await git(["--literal-pathspecs", "ls-tree", "-r", "-z", ref, "--", dir ? `${dir}/` : "."], { cwd });
  /** @type {Map<string, Entry>} */
  const out = new Map();
  for (const rec of r.stdout.split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, blob] = rec.slice(0, tab).split(" ");
    const path = rec.slice(tab + 1);
    out.set(dir ? path.slice(dir.length + 1) : path, { mode, type, blob });
  }
  return out;
}

/**
 * What ray copies from the Store: every entry under extensions/<name>/ at the cache's HEAD, minus
 * any path with a PUBLISH_SKIPS segment. Read while the published-copy lock is held.
 * @param {string} cacheRoot @param {string} name
 */
export async function storeView(cacheRoot, name) {
  const all = await entries(cacheRoot, "HEAD", `extensions/${name}`);
  for (const path of [...all.keys()]) if (path.split("/").some((s) => PUBLISH_SKIP.has(s))) all.delete(path);
  return all;
}

/**
 * Why `view` would not survive ray's copy of `store` unchanged, or null when it would.
 * @param {Map<string, Entry>} store @param {Map<string, Entry>} view
 */
export function mismatch(store, view) {
  for (const [path, s] of store) {
    if (s.type !== "blob" || !FILE_MODES.has(s.mode)) return `${path} is not a regular file on the Store`;
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      // ls-tree -r lists no directories, so any entry at an ancestor path is a file or a symlink.
      if (view.has(dir)) return `${path}: ${dir} is not a directory`;
    }
    const v = view.get(path);
    if (!v) return `${path} is missing`;
    if (v.type !== "blob" || !FILE_MODES.has(v.mode)) return `${path} is not a regular file`;
    if (v.blob !== s.blob) return `${path} differs`;
    if (v.mode !== s.mode) return `${path} has a different executable bit`;
  }
  return null;
}

/**
 * The publish tag as ray reads it: `raw` is what the ref holds (a tag object or a commit), `commit`
 * what it peels to. `absent` when there is no such ref; `notCommit` when it peels to nothing.
 * @param {string} top @param {string} tag
 * @returns {Promise<{ state: "absent" } | { state: "notCommit", raw: string } | { state: "ok", raw: string, commit: string }>}
 */
export async function readTag(top, tag) {
  const ref = `refs/tags/${tag}`;
  const raw = await git(["rev-parse", "--verify", "--quiet", ref], { cwd: top, allowFail: true });
  if (raw.code !== 0) return { state: "absent" };
  const peeled = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: top, allowFail: true });
  if (peeled.code !== 0) return { state: "notCommit", raw: raw.stdout.trim() };
  return { state: "ok", raw: raw.stdout.trim(), commit: peeled.stdout.trim() };
}

/**
 * The commit ray compares when there is no publish tag: the root of HEAD, or null when HEAD has
 * several roots (ray takes the last `git rev-list --max-parents=0 HEAD` prints, an order rx does
 * not rely on).
 * @param {string} top
 */
export async function rootCommit(top) {
  const r = await git(["rev-list", "--max-parents=0", "HEAD"], { cwd: top, allowFail: true });
  const roots = r.code === 0 ? r.stdout.split("\n").filter(Boolean) : [];
  return roots.length === 1 ? roots[0] : null;
}

/** @param {string} top @param {string} a @param {string} b → true, false, or null when git cannot tell */
export async function isAncestor(top, a, b) {
  const r = await git(["merge-base", "--is-ancestor", a, b], { cwd: top, allowFail: true });
  return r.code === 0 ? true : r.code === 1 ? false : null;
}

/**
 * The oldest commit after `from` (a descendant of it, an ancestor of HEAD) whose tree matches the
 * Store. Oldest, so a move leaves the fewest commits out of the range ray and rx scan read. `from`
 * null searches all of HEAD's history. Reads the oldest `limit` such commits: `truncated` says the
 * search stopped there, so a null candidate is then "none among those", not "none at all".
 * (`--max-count` is applied before `--reverse`, so the window is cut here, after reversing.)
 * @param {{ top: string, prefix: string, store: Map<string, Entry>, from: string | null, limit?: number }} o
 * @returns {Promise<{ candidate: string | null, truncated: boolean }>}
 */
export async function findCandidate({ top, prefix, store, from, limit = CANDIDATE_LIMIT }) {
  const range = from ? ["--ancestry-path", `${from}..HEAD`] : ["HEAD"];
  const r = await git(["rev-list", "--reverse", ...range], { cwd: top, allowFail: true });
  if (r.code !== 0) return { candidate: null, truncated: false };
  const all = r.stdout.split("\n").filter(Boolean);
  for (const c of all.slice(0, limit)) if (mismatch(store, await entries(top, c, prefix)) === null) return { candidate: c, truncated: all.length > limit };
  return { candidate: null, truncated: all.length > limit };
}

/**
 * The commits in `from..to`, newest first, as `<sha7> <subject>` lines: what a move to `to` takes
 * out of the range ray and rx scan read. `from` null means every ancestor of `to`.
 * @param {string} top @param {string | null} from @param {string} to
 */
export async function commitsBetween(top, from, to) {
  const r = await git(["log", "--no-decorate", "--format=%h %s", from ? `${from}..${to}` : to], { cwd: top, allowFail: true });
  return r.code === 0 ? r.stdout.split("\n").filter(Boolean) : [];
}

/**
 * Point `tag` at `target` with a new annotated tag object, compare-and-swap on the ref's old value
 * (`oldRaw`, or the zero id when the tag must not exist yet). The caller has already checked the
 * target; this only writes.
 * @param {{ top: string, tag: string, target: string, oldRaw: string | null, message: string, reflog: string }} o
 * @returns {Promise<{ ok: true } | { ok: false, raced: boolean, why: string }>}
 */
export async function writeTag({ top, tag, target, oldRaw, message, reflog }) {
  const fail = (/** @type {{ stderr: string, code: number }} */ r) => ({
    ok: /** @type {const} */ (false),
    raced: /but expected|reference already exists/.test(r.stderr),
    why: r.stderr.trim().split("\n")[0] || `exit ${r.code}`,
  });
  const ident = await git(["var", "GIT_COMMITTER_IDENT"], { cwd: top, allowFail: true });
  if (ident.code !== 0) return fail(ident);
  const body = `object ${target}\ntype commit\ntag ${tag}\ntagger ${ident.stdout.trim()}\n\n${message}\n`;
  const made = await git(["mktag"], { cwd: top, input: body, allowFail: true });
  if (made.code !== 0) return fail(made);
  const old = oldRaw ?? "0".repeat(made.stdout.trim().length);
  const moved = await git(["update-ref", "-m", reflog, `refs/tags/${tag}`, made.stdout.trim(), old], { cwd: top, allowFail: true });
  if (moved.code !== 0) return fail(moved);
  return { ok: true };
}
