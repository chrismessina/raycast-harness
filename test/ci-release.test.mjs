// scripts/ci-release.mjs `plan`: each release-workflow run does one phase, chosen from what main
// and npm hold, so a re-run resumes instead of bumping twice or uploading over a published version.

import { test } from "node:test";
import assert from "node:assert/strict";
import { plan, refProblem } from "../scripts/ci-release.mjs";

const HEAD = "a".repeat(40);
const base = { version: "1.3.0", headVersion: "1.2.0", hasUnreleased: true, head: HEAD, npmGitHead: null };

test("plan: an older package.json with a pending section prepares; the release commit publishes; npm listing it from HEAD only finishes", () => {
  assert.equal(plan(base), "prepare");
  assert.equal(plan({ ...base, headVersion: "1.3.0", hasUnreleased: false }), "publish", "the dispatched run at the release commit");
  assert.equal(plan({ ...base, headVersion: "1.3.0", hasUnreleased: false, npmGitHead: HEAD }), "finish", "uploaded; only the tag and release remain");
});

test("plan: stops on a version npm lists from another commit, nothing pending, a version below package.json, or a malformed version", () => {
  assert.throws(() => plan({ ...base, headVersion: "1.3.0", npmGitHead: "b".repeat(40) }), /already lists 1\.3\.0 from bbbbbbb, which is not in/);
  // main moved after the upload: npm's commit is an ancestor of HEAD, so finish still runs (on npm's commit).
  assert.equal(plan({ ...base, headVersion: "1.3.1", npmGitHead: "b".repeat(40), npmInHistory: true }), "finish");
  assert.throws(() => plan({ ...base, hasUnreleased: false }), /no ## Unreleased section/);
  assert.throws(() => plan({ ...base, version: "1.1.0" }), /below package\.json's 1\.2\.0/);
  assert.throws(() => plan({ ...base, version: "v1.3.0" }), /not a release version/);
});

test("refProblem: only a run dispatched on main, at origin/main's current tip, may release", () => {
  assert.equal(refProblem({ ref: "refs/heads/main", head: HEAD, originMain: HEAD }), null);
  assert.match(String(refProblem({ ref: "refs/heads/feature", head: HEAD, originMain: HEAD })), /runs only on main, and this run was dispatched on refs\/heads\/feature/);
  assert.match(String(refProblem({ ref: "refs/heads/main", head: HEAD, originMain: "b".repeat(40) })), /origin\/main is now bbbbbbb/);
  assert.match(String(refProblem({ ref: undefined, head: HEAD, originMain: HEAD })), /no ref/);
});

test("the plan CLI bounds its npm lookup: a stalled npm fails the plan instead of holding the release", async () => {
  const { mkdtempSync, writeFileSync, mkdirSync, copyFileSync, chmodSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync, execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ci-release-stall-")));
  const src = join(fileURLToPath(import.meta.url), "..", "..", "scripts");
  mkdirSync(join(dir, "scripts"));
  for (const f of ["ci-release.mjs", "version.mjs"]) copyFileSync(join(src, f), join(dir, "scripts", f));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "stall-test", version: "1.3.0" }));
  writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\n## 1.3.0\n\n- x\n");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: dir });
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // The second shim prints npm's not-found error first, then stalls: a timeout is still a failure,
  // never "not listed", whatever stderr already holds.
  for (const shim of ["#!/bin/sh\nsleep 20\nexit 1\n", "#!/bin/sh\necho 'npm error code E404' >&2\nsleep 20\nexit 1\n"]) {
    writeFileSync(join(bin, "npm"), shim);
    chmodSync(join(bin, "npm"), 0o755);
    const started = Date.now();
    const r = spawnSync(process.execPath, [join(dir, "scripts", "ci-release.mjs"), "plan", "1.3.0"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_ACTIONS: "", CI_RELEASE_TIMEOUT_MS: "500" },
    });
    const elapsed = Date.now() - started;
    assert.notEqual(r.status, 0, `a timed-out lookup is a failure, never 'not listed' (${JSON.stringify(shim)})`);
    assert.doesNotMatch(r.stdout, /phase=/);
    assert.ok(elapsed < 10_000, `the plan returned after ${elapsed} ms`);
  }
  // The control: a completed npm that exits 1 with E404 still means "not listed", so the plan at the
  // release commit is publish.
  writeFileSync(join(bin, "npm"), "#!/bin/sh\necho 'npm error code E404' >&2\nexit 1\n");
  const r = spawnSync(process.execPath, [join(dir, "scripts", "ci-release.mjs"), "plan", "1.3.0"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_ACTIONS: "", CI_RELEASE_TIMEOUT_MS: "500" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^phase=publish$/m);
});
