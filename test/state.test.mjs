// Repo state outside a git repository (docs/commands.md §1): every command that keeps state under
// `git rev-parse --git-path rx` names the fix instead of surfacing git's raw stderr.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { repoStatePath, repoStatePathReadOnly } from "../src/state.mjs";
import { withTempDir } from "./helpers.mjs";

test("repo state outside a git repository is ERROR git that names git init, for writers and readers", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, "it's");
    mkdirSync(root);
    for (const f of [repoStatePath, repoStatePathReadOnly]) {
      await assert.rejects(f(root, "stale", "baseline.json"), (/** @type {any} */ e) => {
        assert.equal(e.id, "git");
        assert.equal(e.message, `${root} is not in a git repository, where rx keeps this extension's state; run: git -C '${dir}/it'\\''s' init`);
        return true;
      });
    }
    assert.equal(existsSync(join(root, ".git")), false);
  });
});

test("repo state inside a git repository resolves under .git/rx", async () => {
  await withTempDir(async (dir) => {
    execFileSync("git", ["init", "-q", dir]);
    assert.equal(await repoStatePath(dir, "stale", "baseline.json"), join(realpathSync(dir), ".git", "rx", "stale", "baseline.json"));
  });
});

test("other git failures keep git's own error: a GIT_DIR git cannot open, a missing root", async () => {
  await withTempDir(async (dir) => {
    execFileSync("git", ["init", "-q", dir]);
    // Dubious ownership needs another owner to reproduce; a GIT_DIR git cannot open stands in for
    // it: a failure inside a repository, not the discovery failure rx translates.
    const prev = process.env.GIT_DIR;
    process.env.GIT_DIR = join(dir, "missing.git");
    try {
      await assert.rejects(repoStatePath(dir, "x"), (/** @type {any} */ e) => {
        assert.equal(e.id, "git");
        assert.doesNotMatch(e.message, /where rx keeps/);
        return true;
      });
    } finally {
      if (prev === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prev;
    }
    await assert.rejects(repoStatePath(join(dir, "absent"), "x"), (/** @type {any} */ e) => {
      assert.equal(e.id, "git");
      assert.doesNotMatch(e.message, /where rx keeps/);
      return true;
    });
  });
});
