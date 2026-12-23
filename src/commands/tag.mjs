// `rx tag move <commit> --from <commit|absent> --baseline <sha> [--root d]` (docs/commands.md):
// point the local tag ray compares before a submission (`publishTag`, src/publish-tag.mjs) at a
// commit that matches the published copy, so ray's contributions check stops reporting Store
// releases this repo already holds. `rx stale`'s `stale-publish-tag` FAIL prints the exact command.
//
// Every operand is a pin: --from is the tag's current commit (or `absent`), --baseline the
// raycast/extensions commit stale compared with. Under the published-copy lock this re-checks, in
// order: not a raycast/extensions checkout; the tag is still at --from; the target is an ancestor
// of HEAD and a descendant of --from; the cache still holds --baseline; the target matches that
// copy (src/tag-match.mjs, T1). Then it writes a new annotated tag object and swaps the ref only if
// it still holds the old value. Any refusal is FAIL and leaves the tag as it was. No network.

import { realpathSync } from "node:fs";
import { git, topLevel } from "../git.mjs";
import { publishTag } from "../publish-tag.mjs";
import { PublishedCopyChanged, withPublishedCopy } from "../published-copy.mjs";
import { entries, isAncestor, mismatch, readTag, storeView, writeTag } from "../tag-match.mjs";
import { localRepo } from "../post-merge/sides.mjs";
import { monorepoOf } from "./guard.mjs";
import { readName } from "./stale.mjs";

const STATE = "moves refs/tags/__raycast_latest_publish_ext/<name>__ in the extension's repository; reads cache/upstream/";
const ID = "tag-move";

/** @type {import("../cli.mjs").CommandSpec} */
export const spec = {
  name: "tag",
  summary: "manage the local tag ray compares before a submission",
  root: "required",
  network: "none",
  state: STATE,
  subcommands: {
    move: {
      name: "move",
      summary: "move the publish tag to a commit that matches the published copy, pinned to the tag's current commit and stale's baseline",
      root: "required",
      network: "none",
      state: STATE,
      positionals: [{ name: "commit", required: true, help: "the commit to move the tag to: the candidate `rx stale` names" }],
      flags: {
        "--root": { type: "string", value: "<dir>", help: "extension root" },
        "--from": { type: "string", value: "<commit|absent>", help: "the tag's current commit, or `absent` when there is no tag; the move is refused if the tag is anywhere else" },
        "--baseline": { type: "string", value: "<sha>", help: "the raycast/extensions commit `rx stale` compared with; the move is refused if the cache no longer holds it" },
      },
      checks: { [ID]: { description: "the tag was moved (PASS), or the move was refused and the tag left as it was (FAIL)", levels: ["PASS", "FAIL"] } },
      data: { tag: "the tag's name", from: "the commit it named before (null when absent)", to: "the commit it names now" },
      examples: ["rx tag move 0123456789abcdef0123456789abcdef01234567 --from fedcba9876543210fedcba9876543210fedcba98 --baseline 1111111111111111111111111111111111111111"],
    },
  },
};

/** @param {string} top @param {string} rev */
async function commitOf(top, rev) {
  const r = await git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { cwd: top, allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

/** @type {import("../cli.mjs").CommandModule["run"]} */
export async function run({ args, results, root }) {
  const dir = /** @type {string} */ (root);
  const refuse = (/** @type {string} */ why) => {
    results.fail(ID, `${why}; not moved`);
    return { data: {} };
  };
  const from = args.flags["--from"];
  const baseline = args.flags["--baseline"];
  if (typeof from !== "string" || !from) return refuse("--from is required: the tag's current commit, or `absent`");
  if (typeof baseline !== "string" || !/^[0-9a-f]{40}$/.test(baseline)) return refuse("--baseline must be the 40-hex raycast/extensions commit `rx stale` printed");
  if (monorepoOf(realpathSync(dir))) return refuse("this is a raycast/extensions checkout, where ray never compares a tag and rx does not move one");

  const name = readName(dir);
  const { top, prefix } = await localRepo(dir);
  const tag = publishTag(name);
  const target = await commitOf(top, String(args.positionals.commit));
  if (!target) return refuse(`${String(args.positionals.commit)} is not a commit`);
  const t7 = target.slice(0, 7);

  const t = await readTag(top, tag);
  if (t.state === "notCommit") return refuse(`${tag} does not name a commit`);
  const current = t.state === "ok" ? t.commit : null;
  const wanted = from === "absent" ? null : await commitOf(top, from);
  if (from !== "absent" && !wanted) return refuse(`--from ${from} is not a commit`);
  if (current !== wanted) return refuse(`the publish tag is at ${current ? current.slice(0, 7) : "nothing (absent)"}, not ${wanted ? wanted.slice(0, 7) : "absent"}`);

  if ((await isAncestor(top, target, "HEAD")) !== true) return refuse(`${t7} is not an ancestor of HEAD`);
  if (current && (await isAncestor(top, current, target)) !== true) return refuse(`the publish tag (${current.slice(0, 7)}) is not an ancestor of ${t7}`);

  try {
    return await withPublishedCopy({ name, expectedBaseline: baseline }, async (copy) => {
      if (!copy.published || !copy.directory) return refuse(`extensions/${name} is not published`);
      const store = await storeView(await topLevel(copy.directory), name);
      const problem = mismatch(store, await entries(top, target, prefix));
      if (problem) return refuse(`${t7} does not match the published copy: ${problem}`);
      // Waiting for the lock can take minutes; HEAD may have moved meanwhile (a branch switch in
      // another terminal), and the CAS below protects the tag, not HEAD.
      if ((await isAncestor(top, target, "HEAD")) !== true) return refuse(`${t7} is no longer an ancestor of HEAD`);
      const w = await writeTag({
        top,
        tag,
        target,
        oldRaw: t.state === "ok" ? t.raw : null,
        message: `rx tag move: moved from ${current ?? "no tag"}; the commit holds every file the Store publishes`,
        reflog: "rx tag move",
      });
      if (!w.ok) return refuse(w.raced ? "the publish tag moved while rx ran" : `could not write the tag: ${w.why}`);
      /** @type {{ text: string }[]} */
      const details = [];
      const gitDir = await git(["rev-parse", "--absolute-git-dir"], { cwd: top, allowFail: true });
      const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: top, allowFail: true });
      if (gitDir.stdout.trim() !== common.stdout.trim()) details.push({ text: "tags are shared by every worktree of this repository: a receipt in another worktree of this extension is stale too" });
      results.pass(ID, `${current ? `moved the publish tag from ${current.slice(0, 7)} to ${t7}` : `set the publish tag to ${t7}`}; run rx gates again, since the receipt names the old tag`, details);
      return { data: { tag, from: current, to: target } };
    });
  } catch (e) {
    if (e instanceof PublishedCopyChanged) return refuse(`the cache no longer holds baseline ${baseline.slice(0, 12)}: run rx stale again and use the command it prints`);
    throw e;
  }
}
