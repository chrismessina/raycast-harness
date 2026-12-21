// `rx post-merge` step 8, `post-merge-tag` (docs/commands.md § rx post-merge): move the tag ray
// reads before a submission (`publishTag`, src/publish-tag.mjs) to the cleanup commit, once that
// commit holds every file the Store has. ray's contributions check checks the tag out, copies the
// Store's extensions/<name>/ over it (skipping PUBLISH_SKIPS names, never deleting) and stops on
// any change `git add .` stages; raycastbot's merge-time rewrites are on the Store but not in the
// tag's tree until this moves it. The match is deliberately stricter than ray: ignore rules are not
// consulted (a Store file present with the same bytes stages nothing whatever they say), and
// symlinks and conversions refuse. Never FAILs or ERRORs: the step is bookkeeping after the record.

import { git } from "../git.mjs";
import { publishTag } from "../publish-tag.mjs";
import { PUBLISH_SKIP } from "../upstream.mjs";

/** @typedef {{ mode: string, type: string, blob: string }} Entry */
/** @typedef {{ verdict: "PASS" | "WARN" | "N/A", message: string, details?: { text: string }[], moved?: { name: string, from: string, to: string } }} TagResult */

const FILE_MODES = new Set(["100644", "100755"]);

/**
 * `git ls-tree -r` of `ref` under `dir` in `cwd`, keyed by the path relative to `dir`.
 * @param {string} cwd @param {string} ref @param {string} dir "" for the whole tree
 * @returns {Promise<Map<string, Entry>>}
 */
async function entries(cwd, ref, dir) {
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
function mismatch(store, view) {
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
 * A conversion `git add` would apply to any Store path in `source`'s attributes (plus the repo's
 * info/attributes and core.autocrlf), or null.
 * @param {string} top @param {string} source a tree-ish @param {string} prefix @param {string[]} paths extension-relative
 */
async function conversion(top, source, prefix, paths) {
  const crlf = (await git(["config", "--get", "core.autocrlf"], { cwd: top, allowFail: true })).stdout.trim().toLowerCase();
  if (crlf === "true" || crlf === "input") return `core.autocrlf is ${crlf}, a line-ending conversion`;
  if (!paths.length) return null;
  const repoPaths = paths.map((p) => (prefix ? `${prefix}/${p}` : p));
  const r = await git(["check-attr", "-z", "--stdin", `--source=${source}`, "filter", "working-tree-encoding", "eol"], { cwd: top, input: `${repoPaths.join("\0")}\0` });
  const f = r.stdout.split("\0");
  for (let i = 0; i + 2 < f.length; i += 3) {
    const [path, attr, value] = [f[i], f[i + 1], f[i + 2]];
    const rel = prefix ? path.slice(prefix.length + 1) : path;
    if ((attr === "filter" || attr === "working-tree-encoding") && value !== "unspecified" && value !== "unset") return `${rel} has a git filter or line-ending conversion`;
    if (attr === "eol" && value === "crlf") return `${rel} has a git filter or line-ending conversion`;
  }
  return null;
}

/**
 * Step 8. `target.sha` is the commit to move to (null under --dry-run with a planned cleanup
 * commit: the view is HEAD with the planned rows overlaid, and `target.base` is HEAD). `plain`
 * marks a target that is HEAD itself, with no cleanup commit.
 * @param {{ top: string, prefix: string, name: string, n: number, store: Map<string, Entry> | null, rows: import("./decide.mjs").PathPlan[],
 *   target: { sha: string | null, base: string, plain: boolean }, dryRun: boolean }} o
 * @returns {Promise<TagResult>}
 */
export async function moveTag({ top, prefix, name, n, store, rows, target, dryRun }) {
  if (!rows.length) return { verdict: "N/A", message: "raycastbot rewrote nothing" };
  if (!store) return { verdict: "N/A", message: `${name} is not published` };
  const tag = publishTag(name);
  const ref = `refs/tags/${tag}`;
  const raw = await git(["rev-parse", "--verify", "--quiet", ref], { cwd: top, allowFail: true });
  if (raw.code !== 0) return { verdict: "N/A", message: "no publish tag" };
  const peeled = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: top, allowFail: true });
  if (peeled.code !== 0) return { verdict: "WARN", message: "the publish tag does not name a commit; not moved" };
  const old = peeled.stdout.trim();
  const old7 = old.slice(0, 7);
  const paths = [...store.keys()];

  const at = async (/** @type {string} */ commit) => mismatch(store, await entries(top, commit, prefix)) ?? (await conversion(top, commit, prefix, paths));
  if ((await at(old)) === null) return { verdict: "N/A", message: "the publish tag already matches the published copy" };

  let problem;
  if (target.sha) problem = await at(target.sha);
  else {
    const view = await entries(top, "HEAD", prefix);
    for (const r of rows) if (r.outcome === "ADOPT" || r.outcome === "STAMP") view.set(r.path, { mode: r.post.mode, type: "blob", blob: r.post.blob });
    problem = mismatch(store, view) ?? (await conversion(top, "HEAD", prefix, paths));
  }
  const label = target.sha ? target.sha.slice(0, 7) : "the planned cleanup commit";
  if (problem) return { verdict: "WARN", message: `${label} does not match the published copy: ${problem}; the publish tag stays at ${old7}` };

  const anc = await git(["merge-base", "--is-ancestor", old, target.base], { cwd: top, allowFail: true });
  if (anc.code === 1) return { verdict: "WARN", message: `the publish tag (${old7}) is not an ancestor of ${label}; not moved` };
  if (anc.code !== 0) return { verdict: "WARN", message: `could not move the publish tag: ${anc.stderr.trim().split("\n")[0] || `merge-base exit ${anc.code}`}` };

  const details = target.plain && target.sha !== old ? [{ text: `the commits between ${old7} and HEAD leave the range ray and rx scan read for the next submission` }] : [];
  if (dryRun || !target.sha) return { verdict: "PASS", message: `would move the publish tag from ${old7} to ${label}`, details };

  const fail = (/** @type {{ stderr: string, code: number }} */ r) => {
    const first = r.stderr.trim().split("\n")[0] || `exit ${r.code}`;
    return /but expected/.test(r.stderr) ? { verdict: /** @type {const} */ ("WARN"), message: "the publish tag moved while rx ran; not moved" } : { verdict: /** @type {const} */ ("WARN"), message: `could not move the publish tag: ${first}` };
  };
  const ident = await git(["var", "GIT_COMMITTER_IDENT"], { cwd: top, allowFail: true });
  if (ident.code !== 0) return fail(ident);
  const body = `object ${target.sha}\ntype commit\ntag ${tag}\ntagger ${ident.stdout.trim()}\n\nrx post-merge #${n}: moved from ${old} after adopting raycastbot's merge-time rewrites\n`;
  const made = await git(["mktag"], { cwd: top, input: body, allowFail: true });
  if (made.code !== 0) return fail(made);
  const moved = await git(["update-ref", "-m", `rx post-merge #${n}`, ref, made.stdout.trim(), raw.stdout.trim()], { cwd: top, allowFail: true });
  if (moved.code !== 0) return fail(moved);
  return {
    verdict: "PASS",
    message: `moved the publish tag from ${old7} to ${target.sha.slice(0, 7)}; run rx gates again, since the receipt names the old tag`,
    details,
    moved: { name: tag, from: old, to: target.sha },
  };
}
