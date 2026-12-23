// `stale-publish-tag`, the last result `rx stale` adds (docs/commands.md §4.2): will ray's
// contributions check stop the next submission because the local publish tag lags behind the
// Store? When the fork has no ext/<name> branch, ray compares the Store with the tag's commit, or
// with the root commit when there is no tag (src/tag-match.mjs). A tag left on an older submission
// while later Store releases were adopted by hand makes ray report "some contributions are
// available" for files this repo already holds.
//
// Verdicts: PASS when that commit matches the Store. When it does not: N/A when ray's own clone
// holds a pull tag that still matches the Store (ray skips its check, src/ray-clone.mjs). Else the
// oldest later commit that matches, among the oldest CANDIDATE_LIMIT, is the candidate: FAIL
// naming it, the commits a move takes out of the range ray and rx scan read, and the `rx tag move`
// command pinned to the old tag and this baseline. No candidate is WARN (pull-contributions, or
// "the search stopped" when it was cut off). An ext/<name> branch ray keeps on its fork makes it
// N/A (ray checks that branch instead); a fork lookup that fails turns the FAIL into a WARN.
// Never moves anything: the move is `rx tag move`, run by a person who has read the range.
// Read inside stale's published-copy lock, so the Store view and the baseline agree.

import { realpathSync } from "node:fs";
import { git, topLevel } from "./git.mjs";
import { publishTag } from "./publish-tag.mjs";
import { CANDIDATE_LIMIT, commitsBetween, entries, findCandidate, mismatch, readTag, rootCommit, storeView } from "./tag-match.mjs";
import { pullTagMatches } from "./ray-clone.mjs";
import { forkHasBranch, rayClonePath } from "./upstream.mjs";
import { localRepo } from "./post-merge/sides.mjs";
import { monorepoOf } from "./commands/guard.mjs";

const ID = "stale-publish-tag";

/**
 * @typedef {{ name: string, at: string | null, matches: boolean, candidate: string | null, forkBranch: boolean | null }} TagData
 */

/**
 * @param {{ dir: string, name: string, copy: import("./published-copy.mjs").PublishedCopy, results: import("./verdict.mjs").Results }} o
 * @returns {Promise<TagData | null>}
 */
export async function checkPublishTag({ dir, name, copy, results }) {
  const inRepo = (await git(["rev-parse", "--is-inside-work-tree"], { cwd: dir, allowFail: true })).stdout.trim() === "true";
  if (!inRepo) {
    results.na(ID, "not a git repository, so there is no publish tag to compare");
    return null;
  }
  if (monorepoOf(realpathSync(dir))) {
    results.na(ID, "a raycast/extensions checkout: ray's submission never runs here, so its tag is not read");
    return null;
  }
  const { top, prefix } = await localRepo(dir);
  const tag = publishTag(name);
  const t = await readTag(top, tag);
  if (t.state === "notCommit") {
    results.warn(ID, `${tag} does not name a commit, so ray cannot check it out`);
    return { name: tag, at: null, matches: false, candidate: null, forkBranch: null };
  }
  const compared = t.state === "ok" ? t.commit : await rootCommit(top);
  if (!compared) {
    results.warn(ID, "no publish tag, and HEAD has no single root commit for ray to compare instead");
    return { name: tag, at: null, matches: false, candidate: null, forkBranch: null };
  }
  const c7 = compared.slice(0, 7);
  const at = t.state === "ok" ? t.commit : null;
  const cacheRoot = await topLevel(/** @type {string} */ (copy.directory));
  const store = await storeView(cacheRoot, name);
  const problem = mismatch(store, await entries(top, compared, prefix));
  if (problem === null) {
    results.pass(ID, at ? `the publish tag (${c7}) matches the published copy` : `no publish tag; the root commit (${c7}) matches the published copy`);
    return { name: tag, at, matches: true, candidate: null, forkBranch: null };
  }

  const storeTree = (await git(["rev-parse", `HEAD:extensions/${name}`], { cwd: cacheRoot, allowFail: true })).stdout.trim();
  if (storeTree && (await pullTagMatches({ clone: rayClonePath(), name, storeTree }))) {
    results.na(ID, `ray's clone holds __raycast_latest_pull_ext/${name}__, which still matches the published copy, so ray skips its contributions check`);
    return { name: tag, at, matches: false, candidate: null, forkBranch: null };
  }

  const { candidate, truncated } = await findCandidate({ top, prefix, store, from: compared });
  /** @type {boolean | null} */
  let forkBranch = null;
  let forkError = null;
  try {
    forkBranch = await forkHasBranch(name);
  } catch (e) {
    forkError = /** @type {Error} */ (e).message;
  }
  const data = { name: tag, at, matches: false, candidate, forkBranch };
  if (forkBranch) {
    results.na(ID, `ext/${name} is on your fork, so ray checks that branch for edits instead of comparing the tag`);
    return data;
  }

  const lead = at ? `the publish tag (${c7}) does not match the published copy (${problem})` : `no publish tag, so ray compares the root commit (${c7}), which does not match the published copy (${problem})`;
  const none = truncated ? `none of the oldest ${CANDIDATE_LIMIT} commits after it does (the search stopped there)` : "no commit between it and HEAD does";
  const message = `${lead}; ${candidate ? `${candidate.slice(0, 7)} does` : none}`;
  const run = candidate ? `rx tag move ${candidate} --from ${at ?? "absent"} --baseline ${copy.baseline}` : null;
  /** @type {{ text: string }[]} */
  const details = [];
  if (run && candidate) {
    details.push({ text: forkError ? `if it is not: ${run}` : `run: ${run}` });
    details.push({ text: "a move takes these commits out of the range ray and rx scan read for the next submission; read them first:" });
    // Without a tag, ray and rx scan read all history, so the root goes too: list from nothing.
    for (const line of await commitsBetween(top, at, candidate)) details.push({ text: `  ${line}` });
  } else if (truncated) {
    details.push({ text: `the search reads the oldest ${CANDIDATE_LIMIT} commits after the compared one; a matching commit may lie beyond them: find it by hand, then run rx tag move with it` });
  } else {
    details.push({ text: "ray will stop with \"some contributions are available\": commit, then run `npx @raycast/api@latest pull-contributions` and follow ship's contributions-merge reference" });
  }
  if (forkError) results.warn(ID, `could not tell whether ext/${name} is on your fork: ${forkError}; if it is not, ${message}`, details);
  else if (candidate) results.fail(ID, message, details);
  else results.warn(ID, message, details);
  return data;
}
