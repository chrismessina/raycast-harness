// The privileged release jobs run without `npm ci`, so what they run must load nothing from
// node_modules: scripts/release-state.mjs (the upload job), and scripts/github-release.mjs's
// `finish` given `--notes-file` (the finish job). Each runs here from a copy of scripts/ in a temp
// directory with no node_modules above it and NODE_PATH empty. The same copy's `--check`, and
// `finish` without a notes file, fail to find the Markdown parser: proof that it really is hidden.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS = join(fileURLToPath(import.meta.url), "..", "..", "scripts");
const PARSER_MISSING = /Cannot find package 'mdast-util-from-markdown'/;

/** A temp dir holding `repo/scripts`, a copy of scripts/, with no node_modules anywhere above. */
function hiddenCopy() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rx-hidden-")));
  for (let d = dir; d !== dirname(d); d = dirname(d)) assert.equal(existsSync(join(d, "node_modules")), false, `${d} has a node_modules`);
  const repo = join(dir, "repo");
  cpSync(SCRIPTS, join(repo, "scripts"), { recursive: true });
  return { dir, repo };
}

/** @param {string} dir @param {Record<string, string>} [extra] */
const env = (dir, extra = {}) => ({ PATH: process.env.PATH ?? "", HOME: dir, NODE_PATH: "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...extra });

test("release-state.mjs runs with node_modules hidden, and refuses a dirty tree or a tag on another commit; github-release --check in the same copy cannot find the parser", () => {
  const { dir, repo } = hiddenCopy();
  try {
    /** @param {string} cwd @param {string[]} args */
    const git = (cwd, args) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd, encoding: "utf8", env: env(dir) }).trim();
    git(dir, ["init", "-q", "--bare", "-b", "main", "origin.git"]);
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["commit", "-q", "--allow-empty", "-m", "root"]);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "@t/pkg", version: "1.2.3" }) + "\n");
    writeFileSync(join(repo, "CHANGELOG.md"), "# Changelog\n\n## 1.2.3\n\n### Fixed\n\n- A fix.\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "Release 1.2.3"]);
    git(repo, ["remote", "add", "origin", join(dir, "origin.git")]);
    git(repo, ["push", "-q", "origin", "main"]);

    const state = () => spawnSync(process.execPath, [join(repo, "scripts", "release-state.mjs")], { cwd: repo, encoding: "utf8", env: env(dir) });
    let r = state();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /release-state: v1\.2\.3 is ready to upload/);

    r = spawnSync(process.execPath, [join(repo, "scripts", "github-release.mjs"), "--check"], { cwd: repo, encoding: "utf8", env: env(dir) });
    assert.equal(r.status, 1);
    assert.match(r.stderr, PARSER_MISSING, "the copy really has no node_modules: the CHANGELOG check needs the parser");

    writeFileSync(join(repo, "stray.txt"), "x");
    r = state();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /uncommitted changes/);
    rmSync(join(repo, "stray.txt"));

    git(repo, ["tag", "v1.2.3", "HEAD~"]);
    r = state();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /tag v1\.2\.3 points at .*, not HEAD/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const COMMIT = "a1".repeat(20);
// npm, git and gh in one fake, answering exactly the calls `finish --ci` makes for a version npm
// lists whose tag and GitHub release are missing; anything else fails the run.
const FAKE = `#!/bin/sh
me="\${0##*/}"
echo "$me $*" >> "$LOG"
case "$me $*" in
  "npm view @t/pkg@9.9.9 version gitHead --json") echo '{"version":"9.9.9","gitHead":"${COMMIT}"}' ;;
  "npm view @t/pkg versions --json") echo '["9.9.9"]' ;;
  "git cat-file -e ${COMMIT}^{commit}"|"git fetch -q origin main"|"git merge-base --is-ancestor ${COMMIT} origin/main") ;;
  "git rev-parse -q --verify refs/tags/v9.9.9^{commit}") exit 1 ;;
  "git ls-remote origin "*) ;;
  "git show ${COMMIT}:CHANGELOG.md") printf '# Changelog\\n\\n## 9.9.9\\n\\n### Fixed\\n\\n- x\\n' ;;
  "gh api "*) ;;
  "gh release view v9.9.9 --json tagName") exit 1 ;;
  "gh release create "*) /bin/cat > "$NOTES_OUT" ;;
  "gh release view v9.9.9 --json url -q .url") echo https://example.invalid/release ;;
  *) echo "unexpected: $me $*" >&2; exit 99 ;;
esac
`;

test("finish with --notes-file runs with node_modules hidden and releases exactly the file's notes; without it the same copy cannot find the parser", () => {
  const { dir, repo } = hiddenCopy();
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "fake"), FAKE);
    chmodSync(join(bin, "fake"), 0o755);
    for (const t of ["npm", "git", "gh"]) symlinkSync(join(bin, "fake"), join(bin, t));
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "@t/pkg", version: "9.9.9" }) + "\n");
    const notes = join(dir, "notes.md");
    writeFileSync(notes, "### Fixed\n\n- From the check job.\n\nRun it: `npx @t/pkg@9.9.9 commands`\n");
    const log = join(dir, "calls.log");
    const out = join(dir, "released.md");
    /** @param {string[]} args */
    const run = (args) => spawnSync(process.execPath, [join(repo, "scripts", "github-release.mjs"), ...args], { cwd: repo, encoding: "utf8", env: { ...env(dir), PATH: bin, LOG: log, NOTES_OUT: out } });

    // --notes-file before the version: the path is never mistaken for it.
    let r = run(["--notes-file", notes, "9.9.9", "--ci"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(out, "utf8"), readFileSync(notes, "utf8"));
    const calls = readFileSync(log, "utf8");
    assert.doesNotMatch(calls, /^git show/m, "the CHANGELOG is never read when the notes are given");
    assert.match(calls, /^gh api repos\/\{owner\}\/\{repo\}\/git\/refs -f ref=refs\/tags\/v9\.9\.9 -f sha=a1a1/m);

    r = run(["9.9.9", "--ci"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, PARSER_MISSING);

    r = run(["9.9.9", "--ci", "--notes-file"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--notes-file needs a path/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
