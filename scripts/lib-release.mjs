#!/usr/bin/env node
// Release steps for Chris's npm libraries (raycast-logger, raycast-kit, raycast-downloader,
// raycast-faker), run by the reusable workflow .github/workflows/npm-library-release.yml inside
// the library's own checkout (the current directory). rx itself releases with release.yml.
//
//   node lib-release.mjs plan <version>           prints phase=prepare|continue for $GITHUB_OUTPUT
//   node lib-release.mjs bump <version>           package.json, package-lock.json, the CHANGELOG heading
//   node lib-release.mjs notes <version> [file]   the version's CHANGELOG section, for the GitHub release
//
// Two CHANGELOG styles are supported, one per file:
//   keep-a-changelog  `## [Unreleased]` becomes `## [x.y.z] - YYYY-MM-DD` (raycast-logger)
//   plain             `## Unreleased` becomes `## x.y.z`
// A CHANGELOG with no Unreleased heading is refused: the release has nothing written about it.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const isVersion = (/** @type {unknown} */ v) => typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v);
/** @param {string} a @param {string} b */
export function compareVersions(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

const KEEP = /^## \[Unreleased\][ \t]*$/m;
const PLAIN = /^## Unreleased[ \t]*$/m;

/** Whether the CHANGELOG has a pending section, in either style. @param {string} changelog */
export function hasUnreleased(changelog) {
  return KEEP.test(changelog) || PLAIN.test(changelog);
}

/**
 * The bumped package.json, package-lock.json and CHANGELOG.md. Pure.
 * @param {{ pkg: string, lock: string, changelog: string }} files @param {string} version @param {string} date YYYY-MM-DD
 */
export function bump({ pkg, lock, changelog }, version, date) {
  if (!isVersion(version)) throw new Error(`not a release version: ${JSON.stringify(version)} (want x.y.z)`);
  const p = JSON.parse(pkg);
  if (!isVersion(p.version)) throw new Error(`package.json has no release version (${JSON.stringify(p.version)})`);
  if (compareVersions(version, p.version) <= 0) throw new Error(`${version} is not above the current ${p.version}`);
  const old = p.version;

  const pkgOut = pkg.split(`"version": "${old}"`);
  if (pkgOut.length !== 2) throw new Error(`package.json: expected exactly one "version": "${old}"`);
  const l = JSON.parse(lock);
  if (l.version !== old || l.packages?.[""]?.version !== old) throw new Error(`package-lock.json's root version is not ${old}; run npm install first`);
  l.version = version;
  l.packages[""].version = version;

  const keep = (changelog.match(new RegExp(KEEP.source, "gm")) ?? []).length;
  const plain = (changelog.match(new RegExp(PLAIN.source, "gm")) ?? []).length;
  if (keep + plain !== 1) throw new Error(`CHANGELOG.md: expected exactly one Unreleased heading, found ${keep + plain}`);
  const changelogOut = keep ? changelog.replace(KEEP, `## [${version}] - ${date}`) : changelog.replace(PLAIN, `## ${version}`);
  if (!notes(changelogOut, version).trim()) throw new Error(`CHANGELOG.md: the Unreleased section is empty; write what ${version} changes`);

  return { pkg: pkgOut.join(`"version": "${version}"`), lock: JSON.stringify(l, null, 2) + "\n", changelog: changelogOut };
}

/**
 * The body of `version`'s CHANGELOG section (either style), trimmed: the release notes.
 * @param {string} changelog @param {string} version
 */
export function notes(changelog, version) {
  const lines = changelog.split("\n");
  const v = version.replaceAll(".", "\\.");
  const head = new RegExp(`^## (\\[${v}\\]( - \\d{4}-\\d{2}-\\d{2})?|${v})[ \\t]*$`);
  const at = lines.findIndex((l) => head.test(l));
  if (at === -1) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => /^## /.test(l));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
}

/**
 * The phase for `version`.
 *   prepare   package.json is older and there is an Unreleased section: bump, test, commit, then
 *             the same steps as continue
 *   continue  the release commit exists: make whichever of the tag, the GitHub release and the
 *             npm upload is still missing. Each is checked on its own, so a re-run after any
 *             failure finishes the rest and never repeats what is done.
 * The commit to tag is the existing tag's, or, when there is no tag yet, HEAD, but only when HEAD
 * is verifiably the release commit (`headIsReleaseCommit`: subject `Release <version>`, touching
 * only package.json, package-lock.json and CHANGELOG.md). Anything else stops for a person.
 * @param {{ version: string, headVersion: string, unreleased: boolean, tagExists: boolean, onNpm: boolean, headIsReleaseCommit: boolean }} s
 * @returns {"prepare" | "continue"}
 */
export function plan({ version, headVersion, unreleased, tagExists, onNpm, headIsReleaseCommit }) {
  if (!isVersion(version)) throw new Error(`not a release version: ${JSON.stringify(version)}`);
  if (tagExists) return "continue";
  if (headVersion === version) {
    if (headIsReleaseCommit) return "continue";
    throw new Error(`package.json says ${version}, there is no tag v${version}, and HEAD is not the release commit; tag the release commit by hand`);
  }
  if (onNpm) throw new Error(`npm lists ${version} but there is no tag v${version}, and HEAD is not that version; tag its commit by hand`);
  if (compareVersions(version, headVersion) > 0) {
    if (!unreleased) throw new Error(`CHANGELOG.md has no Unreleased section to release as ${version}`);
    return "prepare";
  }
  throw new Error(`${version} is below package.json's ${headVersion}`);
}

/** The files a release commit may touch. */
export const RELEASE_FILES = Object.freeze(["CHANGELOG.md", "package-lock.json", "package.json"]);

/**
 * Is a commit the release commit for `version`: its subject, and a change set within RELEASE_FILES?
 * @param {{ subject: string, changed: string[] }} c @param {string} version
 */
export function isReleaseCommit({ subject, changed }, version) {
  return subject === `Release ${version}` && changed.length > 0 && changed.every((p) => RELEASE_FILES.includes(p));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  /** @param {string} cmd @param {string[]} args */
  const sh = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    const [cmd, version = ""] = process.argv.slice(2);
    const pkgText = readFileSync("package.json", "utf8");
    const pkg = JSON.parse(pkgText);
    if (cmd === "plan") {
      let onNpm = false;
      try {
        onNpm = sh("npm", ["view", `${pkg.name}@${version}`, "version"]) === version;
      } catch (e) {
        if (!/\bE404\b/.test(String(/** @type {any} */ (e)?.stderr ?? ""))) throw e;
      }
      const tagExists = sh("git", ["ls-remote", "--tags", "origin", `refs/tags/v${version}`]) !== "";
      const subject = sh("git", ["log", "-1", "--format=%s", "HEAD"]);
      const changed = sh("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).split("\n").filter(Boolean);
      const headIsReleaseCommit = isReleaseCommit({ subject, changed }, version);
      const phase = plan({ version, headVersion: pkg.version, unreleased: hasUnreleased(readFileSync("CHANGELOG.md", "utf8")), tagExists, onNpm, headIsReleaseCommit });
      console.error(`lib-release: ${phase} ${pkg.name}@${version}`);
      console.log(`phase=${phase}`);
      // The workflow may fall back to HEAD as the release commit only when there is no tag (then
      // the plan verified HEAD); with a tag, a failed lookup of it must stop the run.
      console.log(`tag=${tagExists ? "yes" : "no"}`);
    } else if (cmd === "bump") {
      const out = bump({ pkg: pkgText, lock: readFileSync("package-lock.json", "utf8"), changelog: readFileSync("CHANGELOG.md", "utf8") }, version, new Date().toISOString().slice(0, 10));
      writeFileSync("package.json", out.pkg);
      writeFileSync("package-lock.json", out.lock);
      writeFileSync("CHANGELOG.md", out.changelog);
      console.error(`lib-release: bumped ${pkg.name} ${pkg.version} → ${version}`);
    } else if (cmd === "notes") {
      // `notes <version> <file>`: the workflow passes the release commit's CHANGELOG, so a run on a
      // later main still writes that version's own section.
      process.stdout.write(notes(readFileSync(process.argv[4] ?? "CHANGELOG.md", "utf8"), version) + "\n");
    } else throw new Error("usage: node lib-release.mjs plan|bump|notes <version>");
  } catch (e) {
    console.error(`lib-release: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
