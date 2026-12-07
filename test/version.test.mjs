// scripts/version.mjs: the one copy of isVersion and compareVersions the release scripts share.
// It imports nothing, so the privileged release jobs can load it without node_modules.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions, isVersion } from "../scripts/version.mjs";
import * as bump from "../scripts/bump.mjs";
import * as ciRelease from "../scripts/ci-release.mjs";
import * as githubRelease from "../scripts/github-release.mjs";
import * as libRelease from "../scripts/lib-release.mjs";

const SCRIPTS = join(fileURLToPath(import.meta.url), "..", "..", "scripts");

test("isVersion: a string x.y.z only; a non-string is not a version", () => {
  assert.ok(isVersion("0.2.0") && isVersion("10.0.12"));
  for (const bad of [undefined, null, 1, ["1.2.3"], "1.2.3-rc.1", "v1.2.3", "1.2", " 1.2.3"]) assert.equal(isVersion(bad), false, String(bad));
});

test("compareVersions: numeric order, 0 for equal", () => {
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
  assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
  assert.ok(compareVersions("1.0.0", "1.0.1") < 0);
});

test("version.mjs imports nothing, and the four release scripts take both helpers from it, defining no copy of their own", () => {
  assert.doesNotMatch(readFileSync(join(SCRIPTS, "version.mjs"), "utf8"), /^\s*import\b|\bimport\(/m);
  for (const f of ["github-release.mjs", "bump.mjs", "ci-release.mjs", "lib-release.mjs"]) {
    const src = readFileSync(join(SCRIPTS, f), "utf8");
    assert.match(src, /^import \{ compareVersions, isVersion \} from "\.\/version\.mjs";$/m, f);
    assert.doesNotMatch(src, /(const|function) (isVersion|compareVersions)\b/, f);
  }
  for (const m of [bump, ciRelease, githubRelease, libRelease]) assert.equal("isVersion" in m || "compareVersions" in m, false, "no script re-exports a second copy");
});
