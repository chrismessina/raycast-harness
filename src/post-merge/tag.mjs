// `rx post-merge` step 8, `post-merge-tag` (docs/commands.md § rx post-merge): move the tag ray
// reads before a submission (`publishTag`, src/publish-tag.mjs) to the cleanup commit, once that
// commit holds every file the Store has. ray's contributions check checks the tag out, copies the
// Store's extensions/<name>/ over it (skipping PUBLISH_SKIPS names, never deleting) and stops on
// any change `git add .` stages; raycastbot's merge-time rewrites are on the Store but not in the
// tag's tree until this moves it. The match is of committed bytes, paths and executable bits only: git's
// add-time conversions (filters, ident, line endings) are not consulted, so ray can still stop in a
// repo that has them. Never FAILs or ERRORs: the step is bookkeeping after the record.

import { git } from "../git.mjs";
import { publishTag } from "../publish-tag.mjs";
import { entries, mismatch, readTag, writeTag } from "../tag-match.mjs";

export { storeView } from "../tag-match.mjs";

/** @typedef {import("../tag-match.mjs").Entry} Entry */
/** @typedef {{ verdict: "PASS" | "WARN" | "N/A", message: string, details?: { text: string }[], moved?: { name: string, from: string, to: string } }} TagResult */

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
  const t = await readTag(top, tag);
  if (t.state === "absent") return { verdict: "N/A", message: "no publish tag" };
  if (t.state === "notCommit") return { verdict: "WARN", message: "the publish tag does not name a commit; not moved" };
  const old = t.commit;
  const old7 = old.slice(0, 7);

  const at = async (/** @type {string} */ commit) => mismatch(store, await entries(top, commit, prefix));
  if ((await at(old)) === null) return { verdict: "N/A", message: "the publish tag already matches the published copy" };

  let problem;
  if (target.sha) problem = await at(target.sha);
  else {
    const view = await entries(top, "HEAD", prefix);
    for (const r of rows) if (r.outcome === "ADOPT" || r.outcome === "STAMP") view.set(r.path, { mode: r.post.mode, type: "blob", blob: r.post.blob });
    problem = mismatch(store, view);
  }
  const label = target.sha ? target.sha.slice(0, 7) : "the planned cleanup commit";
  if (problem) return { verdict: "WARN", message: `${label} does not match the published copy: ${problem}; the publish tag stays at ${old7}` };

  const anc = await git(["merge-base", "--is-ancestor", old, target.base], { cwd: top, allowFail: true });
  if (anc.code === 1) return { verdict: "WARN", message: `the publish tag (${old7}) is not an ancestor of ${label}; not moved` };
  if (anc.code !== 0) return { verdict: "WARN", message: `could not move the publish tag: ${anc.stderr.trim().split("\n")[0] || `merge-base exit ${anc.code}`}` };

  const details = target.plain && target.sha !== old ? [{ text: `the commits between ${old7} and HEAD leave the range ray and rx scan read for the next submission` }] : [];
  if (dryRun || !target.sha) return { verdict: "PASS", message: `would move the publish tag from ${old7} to ${label}`, details };

  const w = await writeTag({ top, tag, target: target.sha, oldRaw: t.raw, message: `rx post-merge #${n}: moved from ${old}; the commit holds every file the Store publishes`, reflog: `rx post-merge #${n}` });
  if (!w.ok) return { verdict: "WARN", message: w.raced ? "the publish tag moved while rx ran; not moved" : `could not move the publish tag: ${w.why}` };
  return {
    verdict: "PASS",
    message: `moved the publish tag from ${old7} to ${target.sha.slice(0, 7)}; run rx gates again, since the receipt names the old tag`,
    details,
    moved: { name: tag, from: old, to: target.sha },
  };
}
