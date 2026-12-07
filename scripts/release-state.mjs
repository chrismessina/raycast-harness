#!/usr/bin/env node
// `node scripts/release-state.mjs`: is this checkout's HEAD a commit rx may upload? Node built-ins
// only, so the privileged upload job in .github/workflows/release.yml can run it without `npm ci`.
// `node scripts/github-release.mjs --check` (prepublishOnly, and the release workflow's check job)
// runs these same checks and adds the CHANGELOG's (changelogProblems), which needs the Markdown
// parser.
//
// Refuses unless package.json's version is a plain release version, package.json carries no
// gitHead of its own, HEAD contains origin/main, no local or remote v<version> tag points anywhere
// but HEAD, HEAD is on `main`, the tree is clean, and HEAD did not move while the checks ran. The
// slow fetch runs first and HEAD is re-read last, so what was validated is what npm packs.

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isVersion } from "./version.mjs";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..");

/**
 * Run every check against the repository at `root`. `during` runs after the tag checks and before
 * the final branch, tree and HEAD checks, so a check it adds is covered by the "HEAD unmoved" one.
 * @param {{ root?: string, during?: (s: { head: string, pkg: { version: string, name: string } }) => void | Promise<void> }} [o]
 * @returns {Promise<{ head: string, version: string, tag: string }>}
 */
export async function releaseState({ root = ROOT, during } = {}) {
  /** @param {string} cmd @param {string[]} args */
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  /** @param {string} cmd @param {string[]} args */
  const attempt = (cmd, args) => {
    try { return { ok: true, out: run(cmd, args) }; } catch { return { ok: false, out: "" }; }
  };

  run("git", ["fetch", "-q", "origin", "main"]);
  const head = run("git", ["rev-parse", "HEAD"]);
  const pkg = JSON.parse(run("git", ["show", `${head}:package.json`]));
  const tag = `v${pkg.version}`;
  if (!isVersion(pkg.version)) throw new Error(`version ${pkg.version} is not a plain release version (1.2.3); this script cannot finish a prerelease`);
  if (pkg.gitHead) throw new Error("package.json has a gitHead field; remove it, npm records the commit itself");
  if (!attempt("git", ["merge-base", "--is-ancestor", "origin/main", head]).ok) throw new Error("origin/main has commits this checkout lacks; pull before releasing");
  const lines = run("git", ["ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`]).split("\n").filter(Boolean).map((l) => l.split("\t"));
  const remote = (lines.find(([, ref]) => ref.endsWith("^{}")) ?? lines[0])?.[0] ?? null;
  if (remote && remote !== head) throw new Error(`origin's tag ${tag} points at ${remote.slice(0, 7)}, not HEAD`);
  const local = attempt("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}^{commit}`]);
  if (local.ok && local.out !== head) throw new Error(`tag ${tag} points at ${local.out.slice(0, 7)}, not HEAD`);
  if (during) await during({ head, pkg });
  // Last, so a commit made while the fetch ran is caught: npm packs the tree as it is now.
  if (run("git", ["branch", "--show-current"]) !== "main") throw new Error("HEAD is not on main");
  if (run("git", ["status", "--porcelain"])) throw new Error("the working tree has uncommitted changes; commit the release first");
  if (run("git", ["rev-parse", "HEAD"]) !== head) throw new Error("HEAD moved during the check; run it again");
  return { head, version: pkg.version, tag };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  releaseState().then(
    ({ tag }) => console.log(`release-state: ${tag} is ready to upload`),
    (e) => {
      console.error(`release-state: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    },
  );
}
