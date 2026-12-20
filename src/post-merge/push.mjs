// `rx post-merge` step 6 (docs/commands.md § rx post-merge, `post-merge-push`): which commit is the
// cleanup commit, the checks before the push (the branch's upstream, its single push URL, the
// remote tip, which must be the cleanup commit's parent so the push carries exactly one commit),
// and the push itself: a lease-guarded fast-forward to that one URL, with no tags and no
// remote-tracking update.

import { RxError } from "../errors.mjs";
import { git } from "../git.mjs";
import { sameSide, treeSide, typeOfMode } from "./sides.mjs";

/** @typedef {import("./decide.mjs").PathPlan} PathPlan */
/** @typedef {import("./github.mjs").Side} Side */

/**
 * @typedef {{ verdict: "PASS" | "WARN" | "N/A", message: string, details: import("../verdict.mjs").Detail[],
 *   target: { remote: string, url: string, mergeRef: string, tip: string } | null }} PushPlan
 *   `target` is set only when the push may go ahead (PASS).
 */

/** The cleanup commit's subject. @param {number} n */
export const cleanupSubject = (n) => `Adopt raycastbot's merge-time rewrites of #${n}`;

/**
 * On a run that made no commit: is HEAD the cleanup commit? Its subject, exactly one parent, and a
 * tree delta against that parent that is a non-empty subset of the adoption set, each parent entry
 * `pre` and each resulting entry `post`, with every adoption path HEAD leaves unchanged already
 * `post` in HEAD.
 * @param {{ top: string, n: number, rows: PathPlan[] }} o
 * @returns {Promise<{ status: "none" } | { status: "mismatch" } | { status: "ok", sha: string, parent: string }>}
 */
export async function qualifyHead({ top, n, rows }) {
  const sha = (await git(["rev-parse", "--verify", "HEAD^{commit}"], { cwd: top })).stdout.trim();
  const raw = (await git(["cat-file", "commit", sha], { cwd: top })).stdout;
  const split = raw.indexOf("\n\n");
  const headers = (split === -1 ? raw : raw.slice(0, split)).split("\n");
  const subject = split === -1 ? "" : raw.slice(split + 2).split("\n")[0];
  if (subject !== cleanupSubject(n)) return { status: "none" };
  const parents = headers.filter((h) => h.startsWith("parent ")).map((h) => h.slice("parent ".length));
  if (parents.length !== 1) return { status: "mismatch" };
  const parent = parents[0];

  const byPath = new Map(rows.map((r) => [r.repoPath, r]));
  const diff = await git(["diff-tree", "-r", "-z", "--no-renames", parent, sha], { cwd: top });
  const fields = diff.stdout.split("\0");
  /** @type {Set<string>} */
  const changed = new Set();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (!fields[i].startsWith(":")) break;
    const [oldMode, newMode, oldBlob, newBlob] = fields[i].slice(1).split(" ");
    const path = fields[i + 1];
    const row = byPath.get(path);
    /** @param {string} mode @param {string} blob @returns {Side | null} */
    const side = (mode, blob) => (/^0+$/.test(mode) ? null : { type: typeOfMode(mode), mode, blob });
    if (!row || !sameSide(side(oldMode, oldBlob), row.pre) || !sameSide(side(newMode, newBlob), row.post)) return { status: "mismatch" };
    changed.add(path);
  }
  if (changed.size === 0) return { status: "mismatch" };
  for (const r of rows) if (!changed.has(r.repoPath) && !sameSide(await treeSide(top, sha, r.repoPath), r.post)) return { status: "mismatch" };
  return { status: "ok", sha, parent };
}

/** One git config value, "" when unset. @param {string} top */
const configOf = (top) => async (/** @type {string} */ key) => (await git(["config", "--get", key], { cwd: top, allowFail: true })).stdout.trim();

/**
 * The local `main` or `master` (never `branch` itself) that tracks a remote branch: where a branch
 * with no upstream lands. Null when neither does.
 * @param {{ top: string, branch: string }} o
 * @returns {Promise<{ base: string, remote: string, mergeRef: string } | null>}
 */
async function landingBase({ top, branch }) {
  const config = configOf(top);
  for (const base of ["main", "master"]) {
    if (base === branch) continue;
    const remote = await config(`branch.${base}.remote`);
    const mergeRef = await config(`branch.${base}.merge`);
    if (remote && remote !== "." && mergeRef.startsWith("refs/heads/")) return { base, remote, mergeRef };
  }
  return null;
}

/**
 * Where this branch's cleanup belongs: its upstream, else the landing base's. One push URL and one
 * fully qualified ref, or the problem that keeps rx from naming one. `landing` says where the
 * printed commands would land the branch; it never authorizes a push. Read only, no network.
 * @param {{ top: string, branch: string }} o
 * @returns {Promise<{ source: "upstream" | "landing", remote: string, url: string, ref: string, base: string | null } | { source: "upstream" | "landing", problem: string }>}
 */
export async function resolveDestination({ top, branch }) {
  const config = configOf(top);
  const upstream = { base: /** @type {string | null} */ (null), remote: await config(`branch.${branch}.remote`), mergeRef: await config(`branch.${branch}.merge`) };
  const source = upstream.remote && upstream.mergeRef && upstream.remote !== "." ? "upstream" : "landing";
  const at = source === "upstream" ? upstream : await landingBase({ top, branch });
  if (!at) return { source, problem: `${branch} has no upstream branch, and no other local main or master tracks a remote` };

  const urls = await git(["remote", "get-url", "--push", "--all", at.remote], { cwd: top, allowFail: true });
  const list = urls.code === 0 ? urls.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
  if (list.length !== 1) return { source, problem: `${at.remote} pushes to ${list.length} URLs` };
  const url = list[0];

  // `git push <url>` applies url.<base>.pushInsteadOf to the URL again, so it could reach a
  // repository other than the one ls-remote reads. The landing commands push by remote name, which
  // rewrites once, so there a second insteadOf would send the check elsewhere too. Any such rule is
  // a problem.
  const rule = source === "landing" ? "(push)?insteadof" : "pushinsteadof";
  const rules = await git(["config", "-z", "--get-regexp", `^url\\..*\\.${rule}$`], { cwd: top, allowFail: true });
  if (rules.code !== 0 && rules.code !== 1) throw new RxError(`git config --get-regexp url.*.${rule} failed: ${rules.stderr.trim() || `exit ${rules.code}`}`, { id: "git" });
  const entries = rules.code === 0 ? rules.stdout.split("\0").filter((e) => e.includes("\n")).map((e) => ({ key: e.slice(0, e.indexOf("\n")), prefix: e.slice(e.indexOf("\n") + 1) })) : [];
  const hit = entries.find(({ prefix }) => prefix !== "" && url.startsWith(prefix));
  if (hit) return { source, problem: `${hit.key.endsWith(".pushinsteadof") ? "a pushInsteadOf" : "an insteadOf"} rule rewrites ${shownUrl(url)}` };
  // `ls-remote <x>` and `push <x>` read a bare word as a remote name, and then reach that remote's
  // fetch URL and push URLs respectively. Only a URL git cannot read as a remote name goes on.
  if (!unambiguousUrl(url)) return { source, problem: `${shownUrl(url)} could name a remote` };
  return { source, remote: at.remote, url, ref: at.mergeRef, base: at.base };
}

/**
 * Push checks 1–3 (read only).
 * @param {{ top: string, branch: string, parent: string, cleanup: string | null, cleanupLine: string }} o
 *   `parent` is the cleanup commit's parent; `cleanup` is the cleanup commit, null while it is only
 *   planned (--dry-run); `cleanupLine` is its `planned <subject>` detail then
 * @returns {Promise<PushPlan>}
 */
export async function planPush({ top, branch, parent, cleanup, cleanupLine }) {
  const dest = await resolveDestination({ top, branch });
  if (dest.source === "landing") return { ...(await landingHint({ top, branch, tip: cleanup ?? parent, planned: cleanup === null, cleanupLine })), target: null };
  if ("problem" in dest) return { verdict: "WARN", message: `${dest.problem}; not pushed`, details: [], target: null };
  const { remote, url, ref: mergeRef } = dest;

  const ls = await gitAt(url, ["ls-remote", url, mergeRef], { cwd: top });
  if (ls.code !== 0) throw new RxError(`git ls-remote ${shownUrl(url)} ${mergeRef} failed: ${ls.stderr.trim() || `exit ${ls.code}`}`, { id: "git" });
  const tip = ls.stdout.split("\n").map((l) => l.split("\t")).find((f) => f[1] === mergeRef)?.[0] ?? null;
  if (!tip) return { verdict: "WARN", message: `${remote} has no ${mergeRef}; not pushed`, details: [], target: null };

  if (tip === cleanup) return { verdict: "PASS", message: `already pushed: ${shownUrl(url)} ${mergeRef} is ${tip.slice(0, 7)}`, details: [], target: null };
  if (tip !== parent) {
    const ancestor = await git(["merge-base", "--is-ancestor", tip, parent], { cwd: top, allowFail: true });
    if (ancestor.code !== 0) return { verdict: "WARN", message: `${remote} ${mergeRef} has moved past this branch; not pushed`, details: [], target: null };
    const log = await git(["-c", "log.showSignature=false", "log", "--no-decorate", "--format=%H%x09%s", `${tip}..${parent}`], { cwd: top });
    const commits = log.stdout.split("\n").filter(Boolean).map((l) => {
      const [sha, ...subject] = l.split("\t");
      return { text: `${sha.slice(0, 7)} ${subject.join("\t")}` };
    });
    return { verdict: "WARN", message: `${branch} has ${commits.length} other unpushed commit(s); not pushed, so nothing else leaves without you`, details: commits, target: null };
  }
  return { verdict: "PASS", message: `would push to ${shownUrl(url)} ${mergeRef}`, details: [], target: { remote, url, mergeRef, tip } };
}

/**
 * A branch with no upstream, typically a local feature branch the release was published from: rx
 * pushes nothing (only the cleanup commit ever leaves on its own), but when a local `main` or
 * `master` tracks a remote branch and has nothing the branch lacks (it is an ancestor of the branch's
 * tip: the cleanup commit, or HEAD while that commit is only planned), the N/A names
 * the two commands that land the branch there: the push first, which the remote refuses unless it
 * fast-forwards, then the local branch's fast-forward, without switching branches. Refs are fully
 * qualified, so a branch starting with "+" cannot read as a forced refspec. Details list the commits
 * ahead of the LOCAL base; rx does not read the remote here, so the push sends only those the
 * remote lacks. While the cleanup commit is only planned (--dry-run), no command is printed.
 * @param {{ top: string, branch: string, tip: string, planned: boolean, cleanupLine: string }} o
 * @returns {Promise<Omit<PushPlan, "target">>}
 */
async function landingHint({ top, branch, tip, planned, cleanupLine }) {
  const at = await landingBase({ top, branch });
  if (!at) return { verdict: "N/A", message: `${branch} has no upstream branch, and no other local main or master tracks a remote; push it yourself`, details: [] };
  const { base, remote, mergeRef } = at;
  const ff = await git(["merge-base", "--is-ancestor", `refs/heads/${base}`, tip], { cwd: top, allowFail: true });
  if (ff.code !== 0) return { verdict: "N/A", message: `${branch} has no upstream branch, and ${base} has commits it lacks; push it yourself`, details: [] };
  const log = await git(["-c", "log.showSignature=false", "log", "--no-decorate", "--format=%H%x09%s", `refs/heads/${base}..${tip}`], { cwd: top });
  const commits = log.stdout.split("\n").filter(Boolean).map((l) => {
    const [sha, ...subject] = l.split("\t");
    return { text: `${sha.slice(0, 7)} ${subject.join("\t")}` };
  });
  const details = planned ? [{ text: cleanupLine }, ...commits] : commits;
  const dest = mergeRef.slice("refs/heads/".length);
  const ahead = `${details.length} commit(s) ahead of local ${base}`;
  if (planned) return { verdict: "N/A", message: `${branch} has no upstream branch; would not push. Once rx post-merge without --dry-run has made the cleanup commit, it prints the commands that land the branch on ${remote}'s ${dest} (${ahead}, the cleanup commit included)`, details };
  const cmd = `git push ${shellWord(remote)} ${shellWord(`refs/heads/${branch}:${mergeRef}`)} && git fetch . ${shellWord(`refs/heads/${branch}:refs/heads/${base}`)}`;
  return { verdict: "N/A", message: `${branch} has no upstream branch; not pushed. To land it on ${remote}'s ${dest} (${ahead}; the push sends only those ${remote} lacks): ${cmd}`, details };
}

/** A URL as shown in a message: any `user:token@` is left out. @param {string} url */
export const shownUrl = (url) => url.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/]*@/, "$1");

/**
 * A git call that names `url`. Whatever it says, in stderr or in the error of a timeout or a kill
 * (which quotes the whole command), shows the URL as shownUrl does. A nonzero exit is returned.
 * @param {string} url @param {string[]} args @param {{ cwd: string, env?: NodeJS.ProcessEnv }} opts
 */
export async function gitAt(url, args, opts) {
  const shown = (/** @type {string} */ s) => s.replaceAll(url, shownUrl(url));
  try {
    const r = await git(args, { ...opts, allowFail: true });
    return { ...r, stderr: shown(r.stderr) };
  } catch (e) {
    if (e instanceof RxError) e.message = shown(e.message);
    throw e;
  }
}

/** Characters that would break a printed line. */
const UNPRINTABLE = /[\p{Cc}\u2028\u2029]/u;
/**
 * A word for a command to copy: bare when safe, else single-quoted; one that would break the line
 * is `$'…'` (zsh, bash) with those characters as octal bytes, so the command still names it exactly.
 * @param {string} w
 */
export function shellWord(w) {
  if (/^[\w./@+:-]+$/.test(w)) return w;
  if (!UNPRINTABLE.test(w)) return `'${w.replace(/'/g, `'\\''`)}'`;
  const octal = (/** @type {string} */ c) => [...Buffer.from(c)].map((b) => `\\${b.toString(8).padStart(3, "0")}`).join("");
  return `$'${[...w].map((c) => (UNPRINTABLE.test(c) ? octal(c) : /['\\]/.test(c) ? `\\${c}` : c)).join("")}'`;
}

/**
 * Can git not read `url` as a remote name? A `<scheme>://` URL, an scp-style `<user>@<host>:<path>`
 * with no `/` before the first `:`, or an absolute path. A remote name cannot contain `:` or start
 * with `/`.
 * @param {string} url
 */
export function unambiguousUrl(url) {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url) || /^[^/:@]+@[^/:]+:/.test(url) || url.startsWith("/");
}

/**
 * Push check 4: `git push --no-follow-tags --force-with-lease=<merge ref>:<tip> <url>
 * <commit>:<merge ref>`. Pushing to the URL sends no tags, runs no remote.<name>.push refspec and
 * moves no remote-tracking ref; the user's pre-push hook still runs. A refusal is ERROR git.
 * @param {{ top: string, url: string, mergeRef: string, tip: string, commit: string }} o
 */
export async function push({ top, url, mergeRef, tip, commit }) {
  const r = await gitAt(url, ["push", "--no-follow-tags", `--force-with-lease=${mergeRef}:${tip}`, url, `${commit}:${mergeRef}`], { cwd: top });
  if (r.code !== 0) throw new RxError(`git push to ${shownUrl(url)} ${mergeRef} failed: ${r.stderr.trim() || `exit ${r.code}`}`, { id: "git" });
}
