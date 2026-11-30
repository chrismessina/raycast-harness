// scripts/lib-release.mjs: the release steps for Chris's npm libraries, in both CHANGELOG styles
// they use (raycast-logger is keep-a-changelog; kit, downloader and faker are plain).

import { test } from "node:test";
import assert from "node:assert/strict";
import { bump, hasUnreleased, isReleaseCommit, notes, plan } from "../scripts/lib-release.mjs";

const pkg = (v = "1.5.0") => `{\n  "name": "@chrismessina/raycast-logger",\n  "version": "${v}",\n  "type": "module"\n}\n`;
const lock = (v = "1.5.0") => JSON.stringify({ name: "@chrismessina/raycast-logger", version: v, lockfileVersion: 3, requires: true, packages: { "": { name: "@chrismessina/raycast-logger", version: v } } }, null, 2) + "\n";
const KEEP = "# Changelog\n\nThe format is based on Keep a Changelog.\n\n## [Unreleased]\n\n### Fixed\n\n- A fix.\n\n## [1.5.0] - 2026-09-06\n\n### Added\n\n- Old.\n";
const PLAIN = "# Changelog\n\n## Unreleased\n\n- A fix.\n\n## 1.5.0\n\n- Old.\n";

test("bump: keep-a-changelog gets `## [x.y.z] - date`, plain gets `## x.y.z`; package.json and both lockfile versions move; nothing else changes", () => {
  const k = bump({ pkg: pkg(), lock: lock(), changelog: KEEP }, "1.5.1", "2026-11-29");
  assert.equal(k.changelog, KEEP.replace("## [Unreleased]", "## [1.5.1] - 2026-11-29"));
  assert.equal(k.pkg, pkg("1.5.1"));
  assert.equal(k.lock, lock("1.5.1"));
  const p = bump({ pkg: pkg(), lock: lock(), changelog: PLAIN }, "1.6.0", "2026-11-29");
  assert.equal(p.changelog, PLAIN.replace("## Unreleased", "## 1.6.0"));
});

test("bump: refuses a stale lockfile, no or two Unreleased headings, an empty section, a version not above the current", () => {
  assert.throws(() => bump({ pkg: pkg(), lock: lock("1.4.0"), changelog: KEEP }, "1.5.1", "2026-11-29"), /root version is not 1\.5\.0/);
  assert.throws(() => bump({ pkg: pkg(), lock: lock(), changelog: "# Changelog\n\n## 1.5.0\n\n- Old.\n" }, "1.5.1", "2026-11-29"), /found 0/);
  assert.throws(() => bump({ pkg: pkg(), lock: lock(), changelog: KEEP + "\n## Unreleased\n\n- y\n" }, "1.5.1", "2026-11-29"), /found 2/);
  assert.throws(() => bump({ pkg: pkg(), lock: lock(), changelog: "# Changelog\n\n## [Unreleased]\n\n## [1.5.0] - 2026-09-06\n\n- Old.\n" }, "1.5.1", "2026-11-29"), /section is empty/);
  assert.throws(() => bump({ pkg: pkg(), lock: lock(), changelog: KEEP }, "1.5.0", "2026-11-29"), /not above the current/);
  assert.throws(() => bump({ pkg: pkg(), lock: lock(), changelog: KEEP }, "v1.5.1", "2026-11-29"), /not a release version/);
});

test("notes: the version's section in either style, up to the next `## ` heading", () => {
  assert.equal(notes(KEEP, "1.5.0"), "### Added\n\n- Old.");
  assert.equal(notes(PLAIN, "1.5.0"), "- Old.");
  assert.throws(() => notes(PLAIN, "9.9.9"), /no section for 9\.9\.9/);
  assert.equal(hasUnreleased(KEEP), true);
  assert.equal(hasUnreleased(PLAIN), true);
  assert.equal(hasUnreleased("## 1.0.0\n"), false);
});

test("plan: prepare a new version; continue whenever the release commit exists, so a re-run makes whatever is missing", () => {
  const s = { version: "1.5.1", headVersion: "1.5.0", unreleased: true, tagExists: false, onNpm: false, headIsReleaseCommit: false };
  assert.equal(plan(s), "prepare");
  // the commit landed but the tag did not: HEAD is the verified release commit
  assert.equal(plan({ ...s, headVersion: "1.5.1", unreleased: false, headIsReleaseCommit: true }), "continue");
  // the tag exists: continue whatever HEAD is, even once npm lists it (the release may be missing)
  assert.equal(plan({ ...s, headVersion: "1.5.1", unreleased: false, tagExists: true }), "continue");
  assert.equal(plan({ ...s, headVersion: "1.6.0", tagExists: true, onNpm: true }), "continue");
});

test("plan: stops on a version bump that is not a verified release commit, npm without a tag, nothing pending, a lower or malformed version", () => {
  const s = { version: "1.5.1", headVersion: "1.5.0", unreleased: true, tagExists: false, onNpm: false, headIsReleaseCommit: false };
  assert.throws(() => plan({ ...s, headVersion: "1.5.1" }), /HEAD is not the release commit/);
  assert.throws(() => plan({ ...s, onNpm: true }), /npm lists 1\.5\.1 but there is no tag/);
  assert.throws(() => plan({ ...s, unreleased: false }), /no Unreleased section/);
  assert.throws(() => plan({ ...s, version: "1.4.0" }), /below/);
  assert.throws(() => plan({ ...s, version: "v1.5.1" }), /not a release version/);
});

test("isReleaseCommit: the exact subject, and only package.json, the lockfile and the CHANGELOG changed", () => {
  assert.equal(isReleaseCommit({ subject: "Release 1.5.1", changed: ["CHANGELOG.md", "package-lock.json", "package.json"] }, "1.5.1"), true);
  assert.equal(isReleaseCommit({ subject: "Release 1.5.1", changed: ["package.json", "src/index.ts"] }, "1.5.1"), false, "a source change is not a release commit");
  assert.equal(isReleaseCommit({ subject: "Release 1.5.0", changed: ["package.json"] }, "1.5.1"), false);
  assert.equal(isReleaseCommit({ subject: "Release 1.5.1", changed: [] }, "1.5.1"), false);
});
