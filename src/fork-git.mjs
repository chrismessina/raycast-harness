// `gates-fork-git` (docs/commands.md, rx gates): is the git that ray's Store submission will run
// safe in ray's managed fork? ray runs plain `git` from PATH in ~/.config/raycast/public-extensions-fork,
// a shallow, partial clone it creates and maintains itself. git before 2.55 drops the maintenance
// lock when a run detaches, so runs set off by every fetch pile up (the 2026-12-08 git storm;
// fixed upstream in git commit 6e95b07e5f).
// Either git 2.55+ on PATH or automatic maintenance and gc off in that fork defuses it. rx gates
// runs in the shell the submission runs from, so PATH here is the PATH ray will see.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { git } from "./git.mjs";
import { shellWord } from "./util.mjs";

const FIXED = [2, 55];

/** ray's managed fork. @param {string} [home] */
export function forkPath(home = homedir()) {
  return join(home, ".config", "raycast", "public-extensions-fork");
}

/**
 * @typedef {{ path: string, exists: boolean, maintenanceAuto?: boolean | null, gcAuto?: number | null }} ForkState
 */

/**
 * @param {{ versionText: string, fork: ForkState }} o
 * @returns {{ verdict: "PASS" | "FAIL", message: string, details: { text: string }[] }}
 */
export function forkGitVerdict({ versionText, fork }) {
  const m = /^git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(versionText.trim());
  if (!m) return { verdict: "FAIL", message: `cannot read the version of the git on PATH (${JSON.stringify(versionText.trim().slice(0, 80))}); ray's submission runs it in its managed fork`, details: [] };
  const [major, minor] = [Number(m[1]), Number(m[2])];
  const version = m[0].slice("git version ".length);
  if (major > FIXED[0] || (major === FIXED[0] && minor >= FIXED[1])) return { verdict: "PASS", message: `git ${version} on PATH keeps the maintenance lock when a run detaches (fixed in 2.55)`, details: [] };
  const off = fork.exists && fork.maintenanceAuto === false && fork.gcAuto === 0;
  if (off) return { verdict: "PASS", message: `git ${version} on PATH predates 2.55, but ray's managed fork ${fork.path} has automatic maintenance and gc off`, details: [] };
  const message = `git ${version} on PATH predates 2.55, whose detached maintenance runs can pile up in ray's managed fork (the 2026-12-08 git storm)`;
  if (!fork.exists) return { verdict: "FAIL", message, details: [{ text: "put git 2.55 or later first on PATH (brew install git): ray creates its fork on the first submission, with automatic maintenance on" }] };
  return {
    verdict: "FAIL",
    message,
    details: [{ text: `git -C ${shellWord(fork.path)} config maintenance.auto false` }, { text: `git -C ${shellWord(fork.path)} config gc.auto 0` }, { text: "or put git 2.55 or later first on PATH (brew install git)" }],
  };
}

/**
 * Read the git on PATH and the fork's effective config (global config included, as ray's git sees it).
 * @param {{ home?: string }} [o]
 * @returns {Promise<{ versionText: string, fork: ForkState }>}
 */
export async function readForkGit({ home } = {}) {
  const path = forkPath(home);
  const v = await git(["--version"], { cwd: homedir(), allowFail: true });
  const versionText = v.code === 0 ? v.stdout : "";
  if (!existsSync(join(path, ".git"))) return { versionText, fork: { path, exists: false } };
  const get = async (/** @type {string} */ type, /** @type {string} */ key) => {
    const r = await git(["config", `--type=${type}`, "--get", key], { cwd: path, allowFail: true });
    return r.code === 0 ? r.stdout.trim() : null;
  };
  const maint = await get("bool", "maintenance.auto");
  const gc = await get("int", "gc.auto");
  return { versionText, fork: { path, exists: true, maintenanceAuto: maint === null ? null : maint === "true", gcAuto: gc === null ? null : Number(gc) } };
}
