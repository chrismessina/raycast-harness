// `rx contributions --published d [--root d] [--json]` (docs/commands.md §4.6). Run during a
// `pull-contributions` merge, from the extension root or a monorepo checkout (T1, T2).
//
// For each conflicted path under the extension subtree, the decision uses two blobs, the
// incoming side (MERGE_HEAD) and the published copy, plus whether that published blob is in HEAD's
// history at the path. Incoming == published and in our history → OURS-SAFE (ours went through it,
// so taking ours discards nothing the contributor wrote). Incoming == published but not in our
// history → PUBLISHED-UNSEEN (a later release, a contributor's change, or a raycastbot rewrite not
// yet adopted; rx cannot tell which, so it FAILs for a hand comparison; Rex #35606).
// Incoming != published → REAL-CONTRIBUTION, whatever ours holds. CHANGELOG containment (every incoming heading already in ours, bodies equal) decides only
// CHANGELOG.md. Path sets are compared in both directions and a missing object is an ERROR, never
// silence.
//
// `contribution-result` checks what git merged without a conflict, one path at a time. A path whose
// incoming side is the published copy and whose result matches neither ours nor incoming is a
// COMPOSITE (google-search #35068: package.json auto-merged into a file neither side held). The
// test is per path: it does not trace renames, and a path whose incoming side carries a
// contributor's change is listed for a hand read, not proven clean. `--commit <merge>` runs it on a merge already committed: a
// pull-contributions merge with no conflict commits at once and leaves no MERGE_HEAD.

import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseChangelog, sameEntry, stampProblem } from "../changelog/parse.mjs";
import { readPackageJson } from "../root.mjs";
import { RxError } from "../errors.mjs";
import { run as exec } from "../exec.mjs";
import { git, topLevel } from "../git.mjs";
import { sideType } from "../post-merge/github.mjs";
import { gitFileMode, sameSide, sideText } from "../post-merge/sides.mjs";
import { withPublishedCopy } from "../published-copy.mjs";
import { blobId, skipSegment } from "../upstream.mjs";

/** @type {import("../cli.mjs").CommandSpec} */
export const spec = {
  name: "contributions",
  summary: "during or after a pull-contributions merge: is each conflicted file a real contribution, or the published copy coming back, and did git merge published content into ours on its own?",
  root: "required",
  flags: {
    "--root": { type: "string", value: "<dir>", help: "extension root (inside a standalone or monorepo checkout)" },
    "--published": { type: "string", value: "<dir>", required: true, help: "the published copy of the extension (rx stale's publishedDir)" },
    "--commit": { type: "string", value: "<rev>", help: "check a merge already committed (parent 1 = ours, parent 2 = incoming) instead of the merge in progress" },
  },
  network: "none",
  state: "none",
  checks: {
    contributions: { description: "ERROR: no merge in progress (and no --commit), --commit not a two-parent merge, --published missing or empty, or a missing object (never silence)", levels: ["ERROR"] },
    contribution: "one per conflicted path: OURS-SAFE (incoming == published, and published is in this branch's history at that path; PASS), PUBLISHED-UNSEEN (incoming == published, not in this branch's history: a later release, a contributor's change or an unadopted raycastbot rewrite; FAIL) or REAL-CONTRIBUTION (FAIL); N/A when nothing is conflicted, or with --commit",
    "contribution-result": { description: "FAIL (COMPOSITE) when a path's result (the index, or --commit's tree) matches neither ours nor incoming, incoming is the published copy, and the path is not CHANGELOG.md (a per-path test: renames are not traced); FAIL when a merged path has unstaged changes; PASS otherwise, every result that differs from ours in details", levels: ["PASS", "FAIL"] },
    "contribution-branch": { description: "WARN when a leftover ext/<name> branch (or MERGE_HEAD) adds only raycastbot's CHANGELOG date stamp (proven by content); PASS otherwise, each rejected candidate's reason in details", levels: ["PASS", "WARN"] },
  },
  data: {
    extension: "string — the extension subtree relative to the repository top level ('' when standalone)",
    mode: "'merge' (MERGE_HEAD in progress) | 'commit' (--commit)",
    ours: "string — the ours commit (HEAD, or --commit's parent 1)",
    incoming: "string — the incoming commit (MERGE_HEAD, or --commit's parent 2)",
    conflicted: "[{ path, outcome, ours, incoming, published }] — blob ids (null when a side lacks the path); empty with --commit",
    result: "[{ path, outcome, ours, incoming, published, result }] — every merged path whose result differs from ours; outcome COMPOSITE | TOOK-PUBLISHED | CHANGELOG-DELEGATED | CONTRIBUTION-MERGED (equality labels: they say which sides the result equals, not how it got there); sides are { type, mode, blob } or null",
    incomingTree: "{ onlyIncoming: string[], onlyPublished: string[], differing: string[] } — the incoming side's extension subtree (MERGE_HEAD, or --commit's parent 2) versus --published, both directions",
    leftoverBranch: "{ name, commit } | null",
  },
};

/** @type {import("../cli.mjs").CommandModule["run"]} */
export async function run({ results, root, args }) {
  const dir = /** @type {string} */ (root);
  const publishedDir = resolve(String(args.flags["--published"]));
  if (!nonEmptyDir(publishedDir)) throw new RxError(`--published ${publishedDir} is missing or empty; run rx stale first`, { id: "contributions" });
  // The published copy normally lives in the shared upstream cache; the published-copy service
  // holds its lock for the whole comparison so a concurrent fetch cannot swap the tree under this
  // read. A directory outside the cache is neither locked nor refreshed.
  const commitRev = typeof args.flags["--commit"] === "string" ? args.flags["--commit"] : null;
  return withPublishedCopy({ directory: publishedDir }, (copy) => decide(dir, /** @type {string} */ (copy.directory), commitRev, results));
}

/**
 * @param {string} dir @param {string} publishedDir @param {string | null} commitRev
 * @param {import("../verdict.mjs").Results} results
 * @returns {Promise<import("../cli.mjs").CommandOutput>}
 */
async function decide(dir, publishedDir, commitRev, results) {
  const top = realpathSync(await topLevel(dir));
  const prefix = relative(top, realpathSync(dir)).split("\\").join("/");
  const refs = await mergeSides(dir, commitRev);
  const name = readName(dir);

  // Conflicted paths under the extension subtree, relative to the extension root (none with
  // --commit: a commit does not record which paths conflicted).
  const unmerged = refs.mode === "merge" ? await git(["ls-files", "-u", "-z", "--", "."], { cwd: dir }) : { stdout: "" };
  /** @type {Map<string, Record<number, string>>} path → stage → blob */
  const stages = new Map();
  for (const rec of unmerged.stdout.split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    const [, blob, stage] = rec.slice(0, tab).split(" ");
    const path = rec.slice(tab + 1);
    const s = stages.get(path) ?? {};
    s[Number(stage)] = blob;
    stages.set(path, s);
  }
  // `ls-files -u .` from a subdirectory prints paths relative to it.
  const conflicted = [...stages.keys()].sort();

  // Whole-tree comparison of MERGE_HEAD's extension subtree with the published copy, both directions.
  const incomingTree = await treeDiff(dir, prefix, publishedDir, refs.incoming);

  /** @type {Array<{ path: string, outcome: string, ours: string | null, incoming: string | null, published: string | null }>} */
  const rows = [];
  if (refs.mode === "commit") {
    results.na("contribution", `conflicts are not recorded in a commit; contribution-result checks every path of ${refs.commit?.slice(0, 12)}`);
  } else if (!conflicted.length) {
    const same = !incomingTree.onlyIncoming.length && !incomingTree.onlyPublished.length && !incomingTree.differing.length;
    results.na("contribution", `no conflicted paths under ${prefix || "the extension root"}${same ? "; MERGE_HEAD's extension tree equals the published copy" : `; MERGE_HEAD's extension tree differs from published (${incomingTree.differing.length} differing, ${incomingTree.onlyIncoming.length} only incoming, ${incomingTree.onlyPublished.length} only published)`}`);
  }
  for (const path of conflicted) {
    const s = /** @type {Record<number, string>} */ (stages.get(path));
    const ours = s[2] ?? null;
    const incoming = s[3] ?? null;
    if (!incoming) throw new RxError(`${path}: no incoming (MERGE_HEAD) object; a delete/modify conflict needs a hand decision`, { id: "contributions" });
    const pubFile = join(publishedDir, path);
    const published = existsSync(pubFile) && statSync(pubFile).isFile() ? await publishedBlob(dir, path, pubFile, incoming) : null;
    let outcome;
    let text;
    if (published && incoming === published && (await inOurHistory(dir, path, published))) {
      outcome = "OURS-SAFE";
      text = `OURS-SAFE incoming ${incoming} == published ${published}`;
    } else if (published && incoming === published && !(path === "CHANGELOG.md" && ours && (await changelogContained(dir, incoming, ours)))) {
      outcome = "PUBLISHED-UNSEEN";
      text = `PUBLISHED-UNSEEN incoming ${incoming} == published ${published}, which is not in this branch's history at ${path}`;
    } else if (path === "CHANGELOG.md" && ours && (await changelogContained(dir, incoming, ours))) {
      outcome = "OURS-SAFE";
      text = `OURS-SAFE incoming ${incoming} is contained in ours ${ours} (every incoming CHANGELOG entry is already here, byte for byte)`;
    } else {
      outcome = "REAL-CONTRIBUTION";
      text = published ? `REAL-CONTRIBUTION incoming ${incoming} != published ${published}` : `REAL-CONTRIBUTION incoming ${incoming}; published copy lacks ${path}`;
    }
    rows.push({ path, outcome, ours, incoming, published });
    const message =
      outcome === "OURS-SAFE" ? "taking ours discards nothing the contributor wrote"
      : outcome === "PUBLISHED-UNSEEN" ? "the published copy is not in this branch's history: a later release, a contributor's change, or a raycastbot rewrite (a recompressed PNG) rx post-merge has not adopted; compare both before choosing a side"
      : "a real contribution: reconcile this file by hand, never --ours";
    results.add(outcome === "OURS-SAFE" ? "PASS" : "FAIL", "contribution", message, [{ file: path, text }]);
  }

  const result = await checkResult(dir, publishedDir, refs, new Set(conflicted), results);

  const { stamp, rejected } = await leftoverBranch(dir, name, prefix, refs);
  if (stamp) results.warn("contribution-branch", `${stamp.name} adds only raycastbot's CHANGELOG date stamp (${stamp.commit.slice(0, 12)}): a merged PR's leftover, not new work`);
  else results.pass("contribution-branch", `no leftover ext/${name} branch carrying only a bot date stamp`, rejected.map((text) => ({ text })));

  return { data: { extension: prefix, mode: refs.mode, ours: refs.ours, incoming: refs.incoming, conflicted: rows, result, incomingTree, leftoverBranch: stamp } };
}

/** @typedef {{ mode: "merge" | "commit", commit: string | null, ours: string, incoming: string }} MergeSides */

/**
 * The two sides of the merge: HEAD and MERGE_HEAD while it is in progress, or `--commit`'s two
 * parents once it is committed. Anything else is ERROR contributions.
 * @param {string} dir @param {string | null} commitRev
 * @returns {Promise<MergeSides>}
 */
async function mergeSides(dir, commitRev) {
  if (commitRev !== null) {
    const c = await git(["rev-parse", "-q", "--verify", `${commitRev}^{commit}`], { cwd: dir, allowFail: true });
    if (c.code !== 0) throw new RxError(`--commit ${commitRev} is not a commit`, { id: "contributions" });
    const commit = c.stdout.trim();
    const pl = await git(["rev-list", "--parents", "-n", "1", commit], { cwd: dir, allowFail: true });
    if (pl.code !== 0) throw new RxError(`--commit ${commitRev}: cannot read its parents: ${pl.stderr.trim().split("\n")[0] ?? ""}`, { id: "contributions" });
    const parents = pl.stdout.trim().split(" ").slice(1);
    if (parents.length !== 2) throw new RxError(`--commit ${commitRev} (${commit.slice(0, 12)}) is not a two-parent merge (${parents.length} parent${parents.length === 1 ? "" : "s"})`, { id: "contributions" });
    return { mode: "commit", commit, ours: parents[0], incoming: parents[1] };
  }
  const mh = await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: dir, allowFail: true });
  if (mh.code !== 0) throw new RxError("no merge in progress (no MERGE_HEAD); run pull-contributions first, or pass --commit <merge> to check a merge it already committed", { id: "contributions" });
  const ours = (await git(["rev-parse", "--verify", "HEAD^{commit}"], { cwd: dir })).stdout.trim();
  return { mode: "merge", commit: null, ours, incoming: mh.stdout.trim() };
}

/** @typedef {import("../post-merge/github.mjs").Side} Side */

/** A path as a shell word for a command to copy: bare when safe, else single-quoted. @param {string} p */
const shellPath = (p) => (/^[\w./@+-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);

/**
 * `contribution-result`: every path under the extension (minus ray's skip list and the paths
 * still conflicted) whose merged result differs from ours, classified by its incoming side
 * against the published copy. Sides are compared as `{ type, mode, blob }`. In merge mode the
 * result is the stage-0 index, and unstaged changes to merged paths FAIL, so the check never
 * reads a tree other than the one about to be committed.
 * @param {string} dir @param {string} publishedDir @param {MergeSides} refs @param {Set<string>} conflicted
 * @param {import("../verdict.mjs").Results} results
 */
async function checkResult(dir, publishedDir, refs, conflicted, results) {
  const ours = await listTree(dir, refs.ours);
  const incoming = await listTree(dir, refs.incoming);
  const merged = refs.mode === "commit" ? await listTree(dir, /** @type {string} */ (refs.commit)) : await listIndex(dir);
  if (refs.mode === "merge") {
    const d = await git(["diff", "--relative", "--name-only", "-z", "--", "."], { cwd: dir });
    const unstaged = d.stdout.split("\0").filter((p) => p && !conflicted.has(p) && !p.split("/").some(skipSegment)).sort();
    if (unstaged.length) results.fail("contribution-result", `${unstaged.length} merged path${unstaged.length === 1 ? " has" : "s have"} unstaged changes: this check reads the index, so stage or discard them and run it again`, unstaged.map((file) => ({ file, text: "unstaged change" })));
  }
  const ours12 = refs.ours.slice(0, 12);
  /** @type {Array<{ path: string, outcome: string, ours: Side | null, incoming: Side | null, published: Side | null, result: Side | null }>} */
  const rows = [];
  /** @type {import("../verdict.mjs").Detail[]} */
  const composite = [];
  /** @type {import("../verdict.mjs").Detail[]} */
  const other = [];
  const paths = [...new Set([...ours.keys(), ...incoming.keys(), ...merged.keys()])].filter((p) => !conflicted.has(p)).sort();
  for (const path of paths) {
    const o = ours.get(path) ?? null;
    const i = incoming.get(path) ?? null;
    const res = merged.get(path) ?? null;
    if (sameSide(res, o)) continue;
    const published = await publishedSide(dir, publishedDir, path, i);
    let outcome;
    let text;
    if (!sameSide(i, published)) {
      outcome = "CONTRIBUTION-MERGED";
      text = `CONTRIBUTION-MERGED result ${sideText(res)}; incoming ${sideText(i)} != published ${sideText(published)}: incoming is not the published copy, so this is a contributor's change: read it by hand`;
    } else if (sameSide(res, i)) {
      outcome = "TOOK-PUBLISHED";
      text = `TOOK-PUBLISHED result == incoming == published ${sideText(res)}, over ours ${sideText(o)}`;
    } else if (path === "CHANGELOG.md") {
      outcome = "CHANGELOG-DELEGATED";
      text = `CHANGELOG-DELEGATED result ${sideText(res)} matches neither ours ${sideText(o)} nor incoming ${sideText(i)}; CHANGELOG.md is judged by rx changelog --published (changelog-history), not here`;
    } else {
      outcome = "COMPOSITE";
      // Restoring ours where ours has no such path is removing it; a checkout of it would fail. The
      // removal takes it off disk too: the submission copies every file in the extension, tracked or
      // not, and -f because the merged result is staged. -f would also discard unstaged edits, so the
      // command first refuses while the file has any (Codex W2).
      const restore = o ? `git checkout ${ours12} -- ${shellPath(path)}` : `git diff --quiet -- ${shellPath(path)} && git rm -f -- ${shellPath(path)}; ours has no such path, and this deletes the file`;
      text = `COMPOSITE result ${sideText(res)} matches neither ours ${sideText(o)} nor incoming ${sideText(i)}, and incoming is the published copy: review the delta against ours, and restore ours (${restore}) only once ours is shown to supersede it`;
    }
    rows.push({ path, outcome, ours: o, incoming: i, published, result: res });
    (outcome === "COMPOSITE" ? composite : other).push({ file: path, text });
  }
  const counts = `${other.length} other merged path${other.length === 1 ? "" : "s"} differ${other.length === 1 ? "s" : ""} from ours`;
  if (!composite.length) results.pass("contribution-result", `no merged path whose incoming side is the published copy matches neither side; ${counts}`, other);
  else {
    if (other.length) results.pass("contribution-result", counts, other);
    results.fail("contribution-result", `${composite.length} path${composite.length === 1 ? "" : "s"} whose incoming side is the published copy match${composite.length === 1 ? "es" : ""} neither ours nor incoming: review each, and make deliberate edits in a commit after the merge, not inside it`, composite);
  }
  return rows;
}

/**
 * `git ls-tree -r <ref> .` from the extension root: extension-relative path → side, minus ray's
 * skip list.
 * @param {string} cwd @param {string} ref
 * @returns {Promise<Map<string, Side>>}
 */
async function listTree(cwd, ref) {
  const r = await git(["ls-tree", "-r", "-z", ref, "--", "."], { cwd, allowFail: true });
  if (r.code !== 0) throw new RxError(`git ls-tree ${ref.slice(0, 12)} failed: ${r.stderr.trim().split("\n")[0] ?? ""}`, { id: "contributions" });
  /** @type {Map<string, Side>} */
  const out = new Map();
  for (const rec of r.stdout.split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    const [mode, objType, blob] = rec.slice(0, tab).split(" ");
    const path = rec.slice(tab + 1);
    if (path.split("/").some(skipSegment)) continue;
    out.set(path, { type: sideType(objType, mode), mode, blob });
  }
  return out;
}

/**
 * The stage-0 index entries under the extension root (unmerged stages are left out).
 * @param {string} cwd
 * @returns {Promise<Map<string, Side>>}
 */
async function listIndex(cwd) {
  const r = await git(["ls-files", "-s", "-z", "--", "."], { cwd });
  /** @type {Map<string, Side>} */
  const out = new Map();
  for (const rec of r.stdout.split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    const [mode, blob, stage] = rec.slice(0, tab).split(" ");
    const path = rec.slice(tab + 1);
    if (stage !== "0" || path.split("/").some(skipSegment)) continue;
    out.set(path, { type: sideType(mode === "160000" ? "commit" : "blob", mode), mode, blob });
  }
  return out;
}

/**
 * The published copy of `path` as a side: a regular file hashed as if committed at `path`, a
 * symlink by its target, or null when absent or a directory.
 * @param {string} dir extension root @param {string} publishedDir @param {string} path
 * @param {Side | null} incoming the incoming side, for publishedBlob's raw-bytes match
 * @returns {Promise<Side | null>}
 */
async function publishedSide(dir, publishedDir, path, incoming) {
  const full = join(publishedDir, path);
  /** @type {import("node:fs").Stats} */
  let st;
  try {
    st = lstatSync(full);
  } catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new RxError(`reading the published ${path}: ${/** @type {Error} */ (e).message}`, { id: "contributions" });
  }
  if (st.isSymbolicLink()) return { type: "symlink", mode: "120000", blob: blobId(Buffer.from(readlinkSync(full))) };
  if (st.isFile()) return { type: "file", mode: gitFileMode(st.mode), blob: await publishedBlob(dir, path, full, incoming?.blob ?? null) };
  // A directory is no leaf, as in `ls-tree -r` and the index: absent, so it compares equal to an
  // incoming side that has a directory at this path.
  if (st.isDirectory()) return null;
  return { type: "other", mode: "", blob: "" };
}

/** @param {string} dir */
function readName(dir) {
  const pkg = readPackageJson(dir);
  if (typeof pkg?.name === "string" && pkg.name.trim()) return pkg.name;
  throw new RxError(`cannot read "name" from ${join(dir, "package.json")}`, { id: "input" });
}

/** @param {string} dir */
function nonEmptyDir(dir) {
  try {
    return statSync(dir).isDirectory() && readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/**
 * The blob id a file would have if committed at `path` in this repository (`git hash-object
 * --path` applies the repository's clean filters), so a published file compares with committed
 * blobs on equal terms.
 * @param {string} cwd @param {string} path @param {string} file
 */
async function hashAsPath(cwd, path, file) {
  return (await git(["hash-object", "--path", path, "--", file], { cwd })).stdout.trim();
}

/**
 * Whether `blob` is the content of `path` in some commit of HEAD's history: then ours already went
 * through the published version, so it supersedes it. `--full-history` keeps every parent of a
 * merge (default simplification follows only a TREESAME one) and `--diff-merges=separate` (never the
 * user's log.diffMerges setting) diffs each merge against each
 * parent, so a version that only a merge resolution created is found too (Codex R1-02). Otherwise the published copy is newer than
 * ours or someone else's (a later release, a contributor's PR).
 * @param {string} cwd extension root @param {string} path extension-relative @param {string} blob
 */
async function inOurHistory(cwd, path, blob) {
  const r = await git(["--literal-pathspecs", "log", "-1", "--full-history", "--diff-merges=separate", "--format=%H", `--find-object=${blob}`, "HEAD", "--", path], { cwd, allowFail: true });
  return r.code === 0 && r.stdout.trim() !== "";
}

/**
 * The published file's blob id, compared with `incoming`: when its raw bytes are exactly the
 * incoming blob (`hash-object --no-filters`) it IS that blob, whatever the repository's current
 * attributes would make of it; otherwise the blob it would have if committed at `path` today.
 * Without the raw match, an attribute added after the incoming commit (CRLF bytes, `text`
 * attribute) turns published content into an apparent contribution, and a COMPOSITE into a PASS.
 * @param {string} cwd @param {string} path @param {string} file @param {string | null} incoming
 */
async function publishedBlob(cwd, path, file, incoming) {
  if (incoming) {
    const raw = (await git(["hash-object", "--no-filters", "--", file], { cwd })).stdout.trim();
    if (raw === incoming) return raw;
  }
  return hashAsPath(cwd, path, file);
}

/**
 * The incoming side's copy of the extension versus the published directory, both directions.
 * @param {string} dir extension root
 * @param {string} prefix extension subtree relative to the repository top level
 * @param {string} publishedDir
 * @param {string} incomingRef the incoming commit (MERGE_HEAD, or --commit's parent 2)
 */
async function treeDiff(dir, prefix, publishedDir, incomingRef) {
  const r = await git(["ls-tree", "-r", "-z", incomingRef, "."], { cwd: dir, allowFail: true });
  if (r.code !== 0) throw new RxError(`the incoming side ${incomingRef.slice(0, 12)} has no ${prefix || "extension"} tree: ${r.stderr.trim().split("\n")[0] ?? ""}`, { id: "contributions" });
  /** @type {Map<string, string>} */
  const incoming = new Map();
  for (const rec of r.stdout.split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    const [, , blob] = rec.slice(0, tab).split(" ");
    const path = rec.slice(tab + 1);
    if (path.split("/").some(skipSegment)) continue;
    incoming.set(path, blob);
  }
  /** @type {Map<string, string>} */
  const published = new Map();
  const visit = async (/** @type {string} */ abs) => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (skipSegment(e.name)) continue;
      const full = join(abs, e.name);
      if (e.isDirectory()) await visit(full);
      else if (e.isFile()) {
        const rel = relative(publishedDir, full).split("\\").join("/");
        published.set(rel, await publishedBlob(dir, rel, full, incoming.get(rel) ?? null));
      }
    }
  };
  await visit(publishedDir);
  const onlyIncoming = [...incoming.keys()].filter((p) => !published.has(p)).sort();
  const onlyPublished = [...published.keys()].filter((p) => !incoming.has(p)).sort();
  const differing = [...incoming.keys()].filter((p) => published.has(p) && published.get(p) !== incoming.get(p)).sort();
  return { onlyIncoming, onlyPublished, differing };
}

/**
 * Is every entry of the incoming CHANGELOG already in ours, byte for byte, in the same order from
 * the first shared heading down? Stamped-versus-placeholder headings count as the same entry.
 * @param {string} cwd @param {string} incomingBlob @param {string} oursBlob
 */
async function changelogContained(cwd, incomingBlob, oursBlob) {
  const read = async (/** @type {string} */ blob) => {
    // Raw stdout: `git()` trims one trailing newline, which would turn a CRLF blob's last line into
    // a bare CR and break the byte-for-byte comparison.
    const r = await exec("git", ["cat-file", "blob", blob], { cwd, id: "git" });
    if (r.code !== 0) throw new RxError(`CHANGELOG.md blob ${blob} is missing from this repository`, { id: "contributions" });
    return parseChangelog(r.stdout);
  };
  const theirs = await read(incomingBlob);
  const ours = await read(oursBlob);
  if (!theirs.entries.length) return false;
  const start = ours.entries.findIndex((e) => sameEntry(e, theirs.entries[0]));
  if (start === -1) return false;
  const tail = ours.entries.slice(start);
  if (tail.length !== theirs.entries.length) return false;
  // Same entry identity as the boundary (a stamped heading and its placeholder form are one
  // entry); bodies byte for byte, line endings included.
  return tail.every((o, i) => sameEntry(o, theirs.entries[i]) && o.body === theirs.entries[i].body);
}

/**
 * A leftover `ext/<name>` branch (local or remote-tracking), or the incoming side itself, whose
 * only commit beyond ours is raycastbot's merge-time "Update CHANGELOG.md" date stamp: one commit,
 * raycastbot as author or committer, that subject, a patch touching nothing but the extension's
 * CHANGELOG.md (`git diff-tree`), and that patch proven to be the stamp by content (`notAStamp`).
 * Anything else is real work; `rejected` says why each candidate was not a stamp.
 * @param {string} cwd extension root @param {string} name @param {string} prefix extension subtree relative to the top level
 * @param {MergeSides} sides
 * @returns {Promise<{ stamp: { name: string, commit: string } | null, rejected: string[] }>}
 */
async function leftoverBranch(cwd, name, prefix, sides) {
  const refs = await git(["for-each-ref", "--format=%(refname)", `refs/heads/ext/${name}`, `refs/remotes/*/ext/${name}`], { cwd, allowFail: true });
  const candidates = refs.code === 0 ? refs.stdout.split("\n").filter(Boolean) : [];
  candidates.push(sides.mode === "merge" ? "MERGE_HEAD" : sides.incoming);
  /** @type {string[]} */
  const rejected = [];
  const changelog = prefix ? `${prefix}/CHANGELOG.md` : "CHANGELOG.md";
  for (const ref of candidates) {
    const short = sides.mode === "commit" && ref === sides.incoming ? "parent 2" : ref.replace(/^refs\/(heads|remotes)\//, "");
    const list = await git(["rev-list", `${sides.ours}..${ref}`], { cwd, allowFail: true });
    if (list.code !== 0) continue;
    const commits = list.stdout.split("\n").filter(Boolean);
    if (commits.length !== 1) { if (commits.length) rejected.push(`${short}: ${commits.length} commits beyond HEAD`); continue; }
    const c = commits[0];
    const info = await git(["log", "-1", "--format=%an%n%cn%n%s", c], { cwd, allowFail: true });
    if (info.code !== 0) continue;
    const [author, committer, subject] = info.stdout.split("\n");
    if (!/raycastbot/i.test(`${author} ${committer}`) || !/update changelog\.md/i.test(subject ?? "")) { rejected.push(`${short}: ${c.slice(0, 12)} is not a raycastbot "Update CHANGELOG.md" commit`); continue; }
    const touched = await git(["diff-tree", "-r", "--no-commit-id", "--name-only", "--root", c], { cwd, allowFail: true });
    if (touched.code !== 0) continue;
    const files = touched.stdout.split("\n").filter(Boolean);
    if (files.length !== 1 || files[0] !== changelog) { rejected.push(`${short}: ${c.slice(0, 12)} touches ${files.join(", ") || "nothing"}, not only ${changelog}`); continue; }
    const why = await notAStamp(cwd, c, changelog);
    if (why) { rejected.push(`${short}: ${c.slice(0, 12)} ${why}`); continue; }
    return { stamp: { name: short, commit: c }, rejected };
  }
  return { stamp: null, rejected };
}

/**
 * Is the change `commit` makes to `path` exactly one `## ` heading whose `{PR_MERGE_DATE}` became a
 * `YYYY-MM-DD` date, every other byte identical to the parent? Null when it is, else the reason.
 * @param {string} cwd @param {string} commit @param {string} path repo-relative
 */
async function notAStamp(cwd, commit, path) {
  const blob = async (/** @type {string} */ rev) => {
    const r = await exec("git", ["show", `${rev}:${path}`], { cwd, id: "git" }); // raw: no trailing-newline trim
    return r.code === 0 ? r.stdout : null;
  };
  const before = await blob(`${commit}^`);
  const after = await blob(commit);
  if (before === null) return `adds ${path} (no parent copy)`;
  if (after === null) return `deletes ${path}`;
  return stampProblem(before, after, path).problem;
}
