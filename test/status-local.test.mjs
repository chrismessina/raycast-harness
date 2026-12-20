import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, lutimesSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeExtension, withTempDir } from "./helpers.mjs";
import { commit, g, initRepo, write } from "./upstream-fixtures.mjs";
import { checkoutRecaps } from "../src/status/recap.mjs";
import { folderNames } from "../src/status/view.mjs";
import { discover, isWorking } from "../src/status/local.mjs";
import { recordPath, writeRecord } from "../src/post-merge/record.mjs";
import { writePublication } from "../src/publication.mjs";

// Local facts for `rx status` (docs/commands.md § rx status, "Checkouts").

/** A committed extension repository at dir/folder. @param {string} dir @param {string} folder @param {Record<string, unknown>} [pkg] */
async function repo(dir, folder, pkg = {}) {
  const root = fakeExtension(dir, folder, pkg);
  await initRepo(root);
  await commit(root, { "CHANGELOG.md": "# Changelog\n\n## [First] - 2026-01-01\n\n- x\n" }, "first");
  return root;
}
/** Every file under `dir`, bytes included. @param {string} dir @returns {Record<string, string>} */
function bytes(dir) {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name)).toString("base64")]).sort());
}
/** @param {(dir: string, parent: string) => Promise<void>} fn */
const inParent = (fn) => withTempDir(async (tmp) => {
  const dir = realpathSync(tmp);
  const parent = join(dir, "parent");
  mkdirSync(parent);
  await fn(dir, parent);
});

test("discover: one level deep, slug from package.json, symlink duplicate collapsed", async () => {
  await inParent(async (dir, parent) => {
    const a = await repo(parent, "raycast-alpha", { name: "alpha", description: "Does alpha" });
    await repo(join(parent, "nested"), "deep", { name: "deep" });
    symlinkSync(a, join(parent, "zz-link"));
    write(parent, { "plain/package.json": JSON.stringify({ name: "a-library" }), ".backup/package.json": JSON.stringify({ name: "alpha", commands: [] }), "loose.txt": "x" });
    const r = await discover({ parents: [parent], cwd: dir });
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.checkouts.map((c) => [c.slug, c.path, c.description, c.dirty, c.ahead]), [["alpha", a, "Does alpha", false, false]]);
    assert.equal(isWorking(r.checkouts[0]), false);
  });
});

test("discover: the cwd's extension is included once, configured or not", async () => {
  await inParent(async (dir, parent) => {
    const a = await repo(parent, "alpha");
    mkdirSync(join(a, "src"));
    for (const parents of [[], [parent]]) assert.deepEqual((await discover({ parents, cwd: join(a, "src") })).checkouts.map((c) => c.path), [a]);
  });
});

test("discover: what cannot be read is an error naming its path, and the rest is still read", async () => {
  await inParent(async (dir, parent) => {
    await repo(parent, "alpha");
    write(parent, { "broken/package.json": "{", "nameless/package.json": '{"commands":[]}' });
    const gone = join(dir, "gone");
    const r = await discover({ parents: [gone, parent], cwd: dir });
    assert.equal(r.errors.length, 3, r.errors.join("\n"));
    for (const p of [gone, join(parent, "broken", "package.json"), join(parent, "nameless", "package.json")]) assert.ok(r.errors.some((e) => e.includes(p)), p);
    assert.deepEqual(r.checkouts.map((c) => c.slug), ["alpha"]);
  });
});

test("discover: a monorepo extension's dirty, ahead and activity are scoped to its directory", async () => {
  await inParent(async (dir) => {
    const top = await initRepo(join(dir, "mono"));
    const parent = join(top, "extensions");
    fakeExtension(parent, "alpha");
    fakeExtension(parent, "beta");
    await commit(top, {}, "both");
    await g(dir, ["init", "-q", "--bare", "remote.git"]);
    await g(top, ["remote", "add", "origin", join(dir, "remote.git")]);
    await g(top, ["push", "-q", "-u", "origin", "main"]);
    await commit(top, { "extensions/beta/new.ts": "x" }, "beta only");
    write(top, { "extensions/beta/dirty.ts": "x" });
    const facts = async () => Object.fromEntries((await discover({ parents: [parent], cwd: dir })).checkouts.map((c) => [c.slug, [c.dirty, c.ahead]]));
    assert.deepEqual(await facts(), { alpha: [false, false], beta: [true, true] });
  });
});

test("discover: no upstream → not ahead; a {PR_MERGE_DATE} top entry is Working", async () => {
  await inParent(async (dir, parent) => {
    const a = await repo(parent, "alpha");
    await commit(a, { "CHANGELOG.md": "# Changelog\n\n## [Faster search] - {PR_MERGE_DATE}\n\n- x\n" }, "next");
    const [c] = (await discover({ parents: [parent], cwd: dir })).checkouts;
    assert.equal(c.ahead, false);
    assert.equal(c.dirty, false);
    assert.deepEqual(c.changelogTop, { title: "Faster search", date: "{PR_MERGE_DATE}", bullets: ["x"], body: "- x" });
    assert.equal(isWorking(c), true);
  });
});

test("discover: last activity is the newest of the last commit and the changed files, renames and odd names included", async () => {
  await inParent(async (dir, parent) => {
    const a = await repo(parent, "alpha");
    const committed = (await g(a, ["log", "-1", "--format=%ct"])).stdout;
    const at = async () => (await discover({ parents: [parent], cwd: dir })).checkouts[0].lastActivityAt;
    assert.equal(await at(), new Date(Number(committed) * 1000).toISOString());
    await g(a, ["mv", "CHANGELOG.md", "moved é.md"]);
    const later = new Date("2031-01-02T03:04:05.000Z");
    utimesSync(join(a, "moved é.md"), later, later);
    assert.equal(await at(), later.toISOString());
  });
});

test("discover: an edit inside an untracked folder is activity", async () => {
  await inParent(async (dir, parent) => {
    const a = await repo(parent, "alpha");
    write(a, { "draft/new.ts": "x" });
    const later = new Date("2031-01-02T03:04:05.000Z");
    utimesSync(join(a, "draft", "new.ts"), later, later);
    assert.equal((await discover({ parents: [parent], cwd: dir })).checkouts[0].lastActivityAt, later.toISOString());
  });
});

test("discover: a deletion, a rename and a changed symlink are activity at the time they happened", async () => {
  const old = new Date("2020-01-02T03:04:05.000Z");
  const later = new Date("2031-01-02T03:04:05.000Z");
  /** @type {Record<string, (a: string) => Promise<void> | void>} */
  const work = {
    deletion: (a) => { rmSync(join(a, "src"), { recursive: true }); utimesSync(a, later, later); },
    rename: async (a) => { await g(a, ["mv", "src/x.ts", "y.ts"]); utimesSync(join(a, "y.ts"), old, old); utimesSync(a, old, old); utimesSync(join(a, "src"), later, later); },
    symlink: (a) => { symlinkSync("nowhere", join(a, "link")); lutimesSync(join(a, "link"), later, later); },
  };
  for (const [what, change] of Object.entries(work)) {
    await inParent(async (dir, parent) => {
      const a = await repo(parent, "alpha");
      await commit(a, { "src/x.ts": "x" }, "second");
      await change(a);
      const r = await discover({ parents: [parent], cwd: dir });
      assert.deepEqual([r.errors, r.checkouts[0].lastActivityAt], [[], later.toISOString()], what);
    });
  }
});

test("discover: history git cannot read is an error with unread activity; a repository with no commits is neither", async () => {
  await inParent(async (dir, parent) => {
    const a = await repo(parent, "alpha");
    await g(a, ["config", "log.diffMerges", "bogus"]);
    await initRepo(fakeExtension(parent, "beta"));
    const r = await discover({ parents: [parent], cwd: dir });
    assert.equal(r.errors.length, 1, r.errors.join("\n"));
    assert.ok(r.errors[0].startsWith(`${a}: git log failed`), r.errors[0]);
    assert.deepEqual(r.checkouts.map((c) => c.activityUnread), [true, false]);
  });
});

test("discover: a deleted upstream is not ahead; one git cannot read is an error", { skip: process.getuid?.() === 0 }, async () => {
  await inParent(async (dir, parent) => {
    const a = await repo(parent, "alpha");
    await g(dir, ["init", "-q", "--bare", "remote.git"]);
    await g(a, ["remote", "add", "origin", join(dir, "remote.git")]);
    await g(a, ["push", "-q", "-u", "origin", "main"]);
    const read = async () => discover({ parents: [parent], cwd: dir });
    const refs = join(a, ".git", "refs", "remotes", "origin");
    chmodSync(refs, 0o000);
    const locked = await read();
    chmodSync(refs, 0o755);
    assert.deepEqual([locked.errors.length, locked.checkouts[0].activityUnread], [1, true]);
    await g(a, ["update-ref", "-d", "refs/remotes/origin/main"]);
    const gone = await read();
    assert.deepEqual([gone.errors, gone.checkouts[0].ahead, gone.checkouts[0].activityUnread], [[], false, false]);
  });
});

test("discover: a folder that cannot be entered is an error, not an absence", { skip: process.getuid?.() === 0 }, async () => {
  await inParent(async (dir, parent) => {
    const a = await repo(parent, "alpha");
    await repo(parent, "beta");
    await writeRecord(a, { pr: 7, mergeCommit: "b2".repeat(20), outcome: "complete", at: "2026-11-21T10:00:00Z" });
    for (const locked of [join(a, ".git", "rx"), a]) {
      chmodSync(locked, 0o000);
      try {
        const r = await discover({ parents: [parent], cwd: dir });
        assert.ok(r.errors.length > 0 && r.errors.every((e) => e.includes(a)), `${locked}: ${r.errors.join("\n")}`);
        assert.ok(r.checkouts.some((c) => c.slug === "beta"));
      } finally {
        chmodSync(locked, 0o755);
      }
    }
  });
});

test("discover: a cwd whose package.json cannot be read is an error, named once", async () => {
  await inParent(async (dir, parent) => {
    const a = await repo(parent, "alpha");
    mkdirSync(join(a, "src"));
    writeFileSync(join(a, "package.json"), "{");
    for (const parents of [[], [parent]]) {
      const r = await discover({ parents, cwd: join(a, "src") });
      assert.equal(r.errors.length, 1, r.errors.join("\n"));
      assert.ok(r.errors[0].includes(join(a, "package.json")), r.errors[0]);
    }
  });
});

test("discover: an extension outside git has no git facts and is not an error", async () => {
  await inParent(async (dir, parent) => {
    fakeExtension(parent, "sketch");
    const r = await discover({ parents: [parent], cwd: dir });
    assert.deepEqual(r.errors, []);
    const { slug, dirty, ahead, lastActivityAt, activityUnread, publicationPr } = r.checkouts[0];
    assert.deepEqual({ slug, dirty, ahead, lastActivityAt, activityUnread, publicationPr }, { slug: "sketch", dirty: false, ahead: false, lastActivityAt: null, activityUnread: true, publicationPr: null });
  });
});

test("discover: a repository git refuses to read is an error, never a quiet checkout", async () => {
  await inParent(async (dir, parent) => {
    const a = await repo(parent, "alpha");
    writeFileSync(join(a, ".git", "config"), "[broken");
    const r = await discover({ parents: [parent], cwd: dir });
    assert.equal(r.errors.length, 1, r.errors.join("\n"));
    assert.ok(r.errors[0].startsWith(`${a}: `), r.errors[0]);
    assert.equal(r.checkouts[0].activityUnread, true);
  });
});

test("discover: reads complete records and the publication PR; a broken one of either is an error and leaves the rest", async () => {
  await inParent(async (dir, parent) => {
    const a = await repo(parent, "alpha");
    await writePublication(a, { repo: "raycast/extensions", pr: 7, remoteSha: "a1".repeat(20), at: "2026-11-20T10:00:00Z" });
    await writeRecord(a, { pr: 7, mergeCommit: "b2".repeat(20), outcome: "complete", at: "2026-11-21T10:00:00Z" });
    writeFileSync(await recordPath(a, 8), "{");
    const one = async () => discover({ parents: [parent], cwd: dir });
    const r = await one();
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0], /post-merge\/8\.json is unreadable/);
    assert.equal(r.checkouts[0].publicationPr, 7);
    assert.deepEqual([...r.checkouts[0].records], [7]);
    writeFileSync(join(await recordPath(a, 7), "..", "..", "publication.json"), "{");
    const broken = await one();
    assert.equal(broken.errors.length, 2);
    assert.match(broken.errors[0], /publication\.json/);
    assert.equal(broken.checkouts.length, 1, "the checkout itself is still listed");
  });
});

test("discover: leaves .git byte-identical", async () => {
  await inParent(async (dir, parent) => {
    const a = await repo(parent, "alpha");
    await writeRecord(a, { pr: 7, mergeCommit: "b2".repeat(20), outcome: "complete", at: "2026-11-21T10:00:00Z" });
    // Same bytes, new mtime: a plain `git status` would refresh the index here.
    const now = new Date();
    utimesSync(join(a, "CHANGELOG.md"), now, now);
    const before = bytes(join(a, ".git"));
    await discover({ parents: [parent], cwd: dir });
    assert.deepEqual(bytes(join(a, ".git")), before);
  });
});

test("discover: the branch, the last commit, how many files changed, the HANDOFF heading and the unreleased entry's bullets", async () => {
  await inParent(async (dir, parent) => {
    const a = await repo(parent, "raycast-alpha", { name: "alpha" });
    await g(a, ["checkout", "-q", "-b", "feature/subtitles"]);
    write(a, { "CHANGELOG.md": "# Changelog\n\n## [Subtitles] - {PR_MERGE_DATE}\n\n- Save subtitles\n- A sidebar\n", "HANDOFF.md": "\n# Handoff: subtitles\n\nmore\n", "b.ts": "x" });
    const [c] = (await discover({ parents: [parent], cwd: dir })).checkouts;
    assert.equal(c.branch, "feature/subtitles");
    assert.equal(c.lastCommit?.subject, "first");
    assert.match(String(c.lastCommit?.at), /^\d{4}-\d\d-\d\dT/);
    assert.equal(c.changed, 3);
    assert.equal(c.handoffLine, "Handoff: subtitles");
    assert.deepEqual(c.changelogTop?.bullets, ["Save subtitles", "A sidebar"]);
    await g(a, ["checkout", "-q", "--detach"]);
    assert.equal((await discover({ parents: [parent], cwd: dir })).checkouts[0].branch, null);
    rmSync(join(a, ".git"), { recursive: true });
    assert.equal((await discover({ parents: [parent], cwd: dir })).checkouts[0].changed, null, "not read is not none");
  });
});

test("discover: a CHANGELOG.md that cannot be read is an error and is marked, not taken for an empty one", async () => {
  await inParent(async (dir, parent) => {
    const a = await repo(parent, "alpha");
    rmSync(join(a, "CHANGELOG.md"));
    mkdirSync(join(a, "CHANGELOG.md"));
    const r = await discover({ parents: [parent], cwd: dir });
    assert.deepEqual([r.errors.length, r.checkouts[0].changelogUnread, r.checkouts[0].changelogTop], [1, true, null]);
  });
});

test("two checkouts' entries are the same only when all their text is, past the bullets' first lines", async () => {
  await inParent(async (dir, parent) => {
    const entry = (/** @type {string} */ more) => `# C\n\n## [Subtitles] - {PR_MERGE_DATE}\n\n- Save subtitles\n  ${more}\n`;
    for (const [name, more] of [["a", "Any language."], ["b", "Originals only."], ["c", "Any language."]]) writeFileSync(join(await repo(parent, name), "CHANGELOG.md"), entry(more));
    const { checkouts } = await discover({ parents: [parent], cwd: dir });
    const said = checkoutRecaps(checkouts, folderNames(checkouts.map((c) => c.path)), Date.now()).map((c) => [c.name, c.lines.find((l) => l.label === "Unreleased")?.text]);
    assert.deepEqual(said.sort(), [["a", "Subtitles: Save subtitles"], ["b", "Subtitles: Save subtitles"], ["c", "same as a"]]);
  });
});
