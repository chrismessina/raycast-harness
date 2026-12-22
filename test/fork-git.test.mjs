import { test } from "node:test";
import assert from "node:assert/strict";
import { forkGitVerdict } from "../src/fork-git.mjs";

// `gates-fork-git` (2026-12-08 git storm): ray's Store submission runs the git on PATH in its
// managed fork, and git before 2.55 drops the maintenance lock when a run detaches, so runs pile
// up. Either git 2.55+ or automatic maintenance off in that fork defuses it.

const FORK = "/home/u/.config/raycast/public-extensions-fork";

test("forkGitVerdict: git 2.55 or later passes, Apple's suffix included", () => {
  for (const v of ["git version 2.55.0", "git version 2.56.1", "git version 3.0.0 (Apple Git-200)"]) assert.equal(forkGitVerdict({ versionText: v, fork: { path: FORK, exists: false } }).verdict, "PASS", v);
});

test("forkGitVerdict: older git passes only when the fork has maintenance and gc off", () => {
  const old = "git version 2.54.0 (Apple Git-157)";
  assert.equal(forkGitVerdict({ versionText: old, fork: { path: FORK, exists: true, maintenanceAuto: false, gcAuto: 0 } }).verdict, "PASS");
  const half = forkGitVerdict({ versionText: old, fork: { path: FORK, exists: true, maintenanceAuto: false, gcAuto: null } });
  assert.equal(half.verdict, "FAIL");
  assert.deepEqual(half.details.map((d) => d.text), [`git -C ${FORK} config maintenance.auto false`, `git -C ${FORK} config gc.auto 0`, "or put git 2.55 or later first on PATH (brew install git)"]);
  // The commands are pasted into a shell, so a path with a space is one word.
  const spaced = forkGitVerdict({ versionText: "git version 2.54.0", fork: { path: "/Users/a b/fork", exists: true, maintenanceAuto: null, gcAuto: null } });
  assert.deepEqual(spaced.details.slice(0, 2).map((d) => d.text), ["git -C '/Users/a b/fork' config maintenance.auto false", "git -C '/Users/a b/fork' config gc.auto 0"]);
  const none = forkGitVerdict({ versionText: old, fork: { path: FORK, exists: false } });
  assert.equal(none.verdict, "FAIL");
  assert.match(none.message, /^git 2\.54\.0 on PATH predates 2\.55/);
  assert.deepEqual(none.details.map((d) => d.text), ["put git 2.55 or later first on PATH (brew install git): ray creates its fork on the first submission, with automatic maintenance on"]);
});

test("forkGitVerdict: an unreadable version FAILs", () => {
  assert.equal(forkGitVerdict({ versionText: "", fork: { path: FORK, exists: false } }).verdict, "FAIL");
});
