import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { rx, withTempDir } from "./helpers.mjs";
import { commit, extensionFiles, g, initRepo, startMerge, write } from "./upstream-fixtures.mjs";

// `contribution-result`: a path whose incoming side is the published copy (published content
// coming back) and whose merge result matches neither ours nor incoming is a composite git made
// on its own. google-search #35068 (2026-12-13): package.json auto-merged with no conflict into a
// file that matched neither side and nothing flagged it. Checked during the merge (index) and,
// with --commit, on a merge pull-contributions already committed (a clean merge leaves no
// MERGE_HEAD).

const by = (/** @type {any} */ r) => Object.fromEntries(r.json.results.map((/** @type {any} */ x) => [x.id, x]));

const PKG_BASE = `{
  "name": "ext",
  "commands": [
    { "name": "index" },
    { "name": "aiSearch" }
  ],
  "keywords": ["one", "two"],
  "preferences": [
    { "name": "returnAction" },
    { "name": "browser" }
  ]
}
`;
// Ours drops the returnAction preference; incoming (== published) retitles aiSearch. The hunks do
// not touch, so git merges them cleanly into a file neither side holds.
const PKG_OURS = PKG_BASE.replace(`    { "name": "returnAction" },\n`, "");
const PKG_INCOMING = PKG_BASE.replace(`{ "name": "aiSearch" }`, `{ "name": "aiSearch", "title": "AI Search" }`);

/**
 * base → ours / theirs with the given per-side edits, merged (left in progress, or committed when
 * `commitMerge`). `published` defaults to base plus theirs' edits (incoming == published).
 * @param {string} dir
 * @param {{ base?: Record<string, string>, ours: Record<string, string | null>, theirs: Record<string, string | null>, published?: Record<string, string | null>, commitMerge?: boolean, prefix?: string }} t
 */
async function merge(dir, t) {
  const repo = await initRepo(join(dir, "repo"));
  const at = (/** @type {Record<string, any>} */ files) => (t.prefix ? Object.fromEntries(Object.entries(files).map(([p, c]) => [`${t.prefix}/${p}`, c])) : files);
  const base = extensionFiles("ext", { "package.json": PKG_BASE, ...(t.base ?? {}) });
  if (t.prefix) await commit(repo, { "README.md": "# monorepo\n" }, "root");
  await commit(repo, at(base), "base");
  await g(repo, ["branch", "theirs"]);
  await commit(repo, at(t.ours), "ours");
  await g(repo, ["checkout", "-q", "theirs"]);
  await commit(repo, at(t.theirs), "theirs");
  await g(repo, ["checkout", "-q", "main"]);
  const code = t.commitMerge
    ? (await g(repo, ["merge", "--no-edit", "theirs"], { allowFail: true })).code
    : await startMerge(repo, "theirs");
  assert.equal(code, 0, "the fixture must merge without a conflict");
  const published = join(dir, "published");
  write(published, { ...base, ...(t.published ?? t.theirs) });
  const ext = t.prefix ? join(repo, t.prefix) : repo;
  const ours = (await g(repo, ["rev-parse", t.commitMerge ? "HEAD^1" : "HEAD"])).stdout;
  return { repo, ext, published, ours };
}

test("contribution-result: a clean auto-merge matching neither side, incoming == published, is FAIL COMPOSITE (google-search #35068)", async () => {
  await withTempDir(async (dir) => {
    const { ext, published, ours } = await merge(dir, { ours: { "package.json": PKG_OURS }, theirs: { "package.json": PKG_INCOMING } });
    const r = await rx(["contributions", "--published", published, "--json"], { cwd: ext });
    assert.equal(r.code, 1, r.stdout);
    assert.equal(by(r).contribution.verdict, "N/A", "nothing conflicted");
    const cr = by(r)["contribution-result"];
    assert.equal(cr.verdict, "FAIL", JSON.stringify(cr));
    assert.equal(cr.details.length, 1);
    assert.equal(cr.details[0].file, "package.json");
    assert.match(cr.details[0].text, /^COMPOSITE /);
    assert.match(cr.details[0].text, new RegExp(`git checkout ${ours.slice(0, 12)} -- package\\.json`));
    const row = r.json.data.result.find((/** @type {any} */ x) => x.path === "package.json");
    assert.equal(row.outcome, "COMPOSITE");
    assert.equal(r.json.data.mode, "merge");
  });
});

test("contribution-result --commit: the same merge, already committed by a clean git merge, is FAIL; without --commit there is nothing to check", async () => {
  await withTempDir(async (dir) => {
    const { ext, published, ours } = await merge(dir, { ours: { "package.json": PKG_OURS }, theirs: { "package.json": PKG_INCOMING }, commitMerge: true });
    let r = await rx(["contributions", "--published", published, "--json"], { cwd: ext });
    assert.equal(r.code, 2, "no MERGE_HEAD after a committed merge");
    assert.match(r.json.results[0].message, /no merge in progress.*--commit/);

    r = await rx(["contributions", "--published", published, "--commit", "HEAD", "--json"], { cwd: ext });
    assert.equal(r.code, 1, r.stdout);
    assert.equal(by(r).contribution.verdict, "N/A");
    assert.match(by(r).contribution.message, /conflicts are not recorded in a commit/);
    const cr = by(r)["contribution-result"];
    assert.equal(cr.verdict, "FAIL");
    assert.equal(cr.details[0].file, "package.json");
    // The remedy names parent 1, never HEAD (HEAD is the faulty merge).
    assert.match(cr.details[0].text, new RegExp(`git checkout ${ours.slice(0, 12)} -- package\\.json`));
    assert.equal(r.json.data.mode, "commit");
    assert.equal(r.json.data.ours, ours);
  });
});

test("contribution-result --commit from a monorepo checkout reports extension-relative paths", async () => {
  await withTempDir(async (dir) => {
    const { ext, published } = await merge(dir, { ours: { "package.json": PKG_OURS }, theirs: { "package.json": PKG_INCOMING }, commitMerge: true, prefix: "extensions/ext" });
    const r = await rx(["contributions", "--published", published, "--commit", "HEAD", "--json"], { cwd: ext });
    assert.equal(r.code, 1, r.stdout);
    assert.deepEqual(by(r)["contribution-result"].details.map((/** @type {any} */ d) => d.file), ["package.json"]);
    assert.equal(r.json.data.extension, "extensions/ext");
  });
});

test("contribution-result: taking the published copy of a file ours never changed is PASS, listed as TOOK-PUBLISHED", async () => {
  await withTempDir(async (dir) => {
    const { ext, published } = await merge(dir, { ours: { "src/b.ts": "ours\n" }, theirs: { "src/c.ts": "theirs\n" } });
    const r = await rx(["contributions", "--published", published, "--json"], { cwd: ext });
    assert.equal(r.code, 0, r.stdout);
    const cr = by(r)["contribution-result"];
    assert.equal(cr.verdict, "PASS");
    assert.deepEqual(cr.details.map((/** @type {any} */ d) => [d.file, d.text.split(" ")[0]]), [["src/c.ts", "TOOK-PUBLISHED"]]);
  });
});

test("contribution-result: a composite whose incoming side is not the published copy is a contributor's change, PASS with CONTRIBUTION-MERGED (judged by hand, not here)", async () => {
  await withTempDir(async (dir) => {
    const { ext, published } = await merge(dir, {
      ours: { "package.json": PKG_OURS },
      theirs: { "package.json": PKG_INCOMING },
      published: { "package.json": PKG_BASE },
    });
    const r = await rx(["contributions", "--published", published, "--json"], { cwd: ext });
    assert.equal(r.code, 0, r.stdout);
    const cr = by(r)["contribution-result"];
    assert.equal(cr.verdict, "PASS");
    assert.equal(cr.details[0].file, "package.json");
    assert.match(cr.details[0].text, /^CONTRIBUTION-MERGED /);
  });
});

test("contribution-result: a CHANGELOG.md composite is delegated to the changelog checks, never FAIL here", async () => {
  await withTempDir(async (dir) => {
    const log = "# C\n\n## [Fix] - 2026-02-01\n\n- Fixed\n\n## [Initial Version] - 2026-01-10\n\n- First release\n";
    const { ext, published } = await merge(dir, {
      base: { "CHANGELOG.md": log },
      ours: { "CHANGELOG.md": `# C\n\n## [New] - {PR_MERGE_DATE}\n\n- New\n\n${log.slice(5)}` },
      theirs: { "CHANGELOG.md": log.replace("- First release", "- First release (edited)") },
    });
    const r = await rx(["contributions", "--published", published, "--json"], { cwd: ext });
    assert.equal(r.code, 0, r.stdout);
    const cr = by(r)["contribution-result"];
    assert.equal(cr.verdict, "PASS");
    assert.equal(cr.details[0].file, "CHANGELOG.md");
    assert.match(cr.details[0].text, /^CHANGELOG-DELEGATED .*changelog-history/);
  });
});

test("contribution-result compares mode as well as content: ours' content with the published copy's new mode is COMPOSITE", async () => {
  await withTempDir(async (dir) => {
    const repo = await initRepo(join(dir, "repo"));
    const base = extensionFiles("ext", { "scripts/run.sh": "echo one\n\n\n\necho two\n" });
    await commit(repo, base, "base");
    await g(repo, ["branch", "theirs"]);
    await commit(repo, { "scripts/run.sh": "echo one (ours)\n\n\n\necho two\n" }, "ours");
    await g(repo, ["checkout", "-q", "theirs"]);
    chmodSync(join(repo, "scripts/run.sh"), 0o755);
    await commit(repo, {}, "theirs: executable");
    await g(repo, ["checkout", "-q", "main"]);
    assert.equal(await startMerge(repo, "theirs"), 0);
    const published = join(dir, "published");
    write(published, base);
    chmodSync(join(published, "scripts/run.sh"), 0o755);
    const r = await rx(["contributions", "--published", published, "--json"], { cwd: repo });
    assert.equal(r.code, 1, r.stdout);
    const cr = by(r)["contribution-result"];
    assert.equal(cr.details[0].file, "scripts/run.sh");
    assert.match(cr.details[0].text, /^COMPOSITE .*100755/);
  });
});

test("contribution-result reads the index: an unstaged change to a merged path is FAIL until it is staged, and then judged like any other result", async () => {
  await withTempDir(async (dir) => {
    const { ext, published } = await merge(dir, { ours: { "src/b.ts": "ours\n" }, theirs: { "src/c.ts": "theirs\n" } });
    write(ext, { "src/index.tsx": "edited after the merge\n" });
    const r = await rx(["contributions", "--published", published, "--json"], { cwd: ext });
    assert.equal(r.code, 1, r.stdout);
    const unstaged = r.json.results.find((/** @type {any} */ x) => x.id === "contribution-result" && x.verdict === "FAIL");
    assert.ok(unstaged, JSON.stringify(r.json.results));
    assert.match(unstaged.message, /unstaged/);
    assert.deepEqual(unstaged.details.map((/** @type {any} */ d) => d.file), ["src/index.tsx"]);

    await g(ext, ["add", "src/index.tsx"]);
    const after = await rx(["contributions", "--published", published, "--json"], { cwd: ext });
    assert.ok(!after.json.results.some((/** @type {any} */ x) => /unstaged/.test(x.message)), "staged: nothing unstaged left to fail");
    assert.equal(after.json.data.result.find((/** @type {any} */ x) => x.path === "src/index.tsx").outcome, "COMPOSITE", "a staged edit inside the merge is a result like any other");
  });
});

test("contribution-result labels by equality only: a conflict resolved to theirs and staged leaves ls-files -u and reads TOOK-PUBLISHED", async () => {
  await withTempDir(async (dir) => {
    const repo = await initRepo(join(dir, "repo"));
    const base = extensionFiles("ext", { "src/a.ts": "a\n" });
    await commit(repo, base, "base");
    await g(repo, ["branch", "theirs"]);
    await commit(repo, { "src/a.ts": "a (ours)\n" }, "ours");
    await g(repo, ["checkout", "-q", "theirs"]);
    await commit(repo, { "src/a.ts": "a (published)\n" }, "theirs");
    await g(repo, ["checkout", "-q", "main"]);
    assert.equal(await startMerge(repo, "theirs"), 1);
    await g(repo, ["checkout", "--theirs", "--", "src/a.ts"]);
    await g(repo, ["add", "src/a.ts"]);
    const published = join(dir, "published");
    write(published, { ...base, "src/a.ts": "a (published)\n" });
    const r = await rx(["contributions", "--published", published, "--json"], { cwd: repo });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(by(r).contribution.verdict, "N/A", "no longer conflicted once staged");
    const row = r.json.data.result.find((/** @type {any} */ x) => x.path === "src/a.ts");
    assert.equal(row.outcome, "TOOK-PUBLISHED");
  });
});

test("contributions --commit: a commit that is not a two-parent merge is ERROR contributions", async () => {
  await withTempDir(async (dir) => {
    const repo = await initRepo(join(dir, "repo"));
    await commit(repo, extensionFiles("ext"), "x");
    await commit(repo, { "src/b.ts": "b\n" }, "an ordinary one-parent commit");
    const published = join(dir, "published");
    write(published, extensionFiles("ext"));
    const r = await rx(["contributions", "--published", published, "--commit", "HEAD", "--json"], { cwd: repo });
    assert.equal(r.code, 2, r.stdout);
    assert.deepEqual(r.json.results.map((/** @type {any} */ x) => x.id), ["contributions"]);
    assert.match(r.json.results[0].message, /not a two-parent merge \(1 parent\)/);
  });
});

test("contribution-result: a published file whose raw bytes are the incoming blob is that blob, even when attributes added later would normalize it", async () => {
  await withTempDir(async (dir) => {
    // A committed composite whose file holds CRLF; a repository-local attribute set afterwards
    // makes `hash-object --path` normalize the published bytes to LF. The verdict on the same
    // commit must not change: the published bytes are still exactly the incoming blob.
    const crlf = "one\r\n\n\n\ntwo\r\n";
    const { ext, published } = await merge(dir, {
      base: { "src/f.ts": crlf },
      ours: { "src/f.ts": crlf.replace("one", "one (ours)") },
      theirs: { "src/f.ts": crlf.replace("two", "two (published)") },
      commitMerge: true,
    });
    write(ext, { ".git/info/attributes": "src/f.ts text eol=lf\n" });
    const r = await rx(["contributions", "--published", published, "--commit", "HEAD", "--json"], { cwd: ext });
    assert.equal(r.code, 1, r.stdout);
    const row = r.json.data.result.find((/** @type {any} */ x) => x.path === "src/f.ts");
    assert.equal(row.outcome, "COMPOSITE", JSON.stringify(row));
    assert.ok(!r.json.data.incomingTree.differing.includes("src/f.ts"), "incomingTree uses the same raw-bytes match");
  });
});

test("contribution-result: a hand edit staged inside the merge is COMPOSITE; the same edit in a commit after the merge leaves --commit on the merge PASS", async () => {
  await withTempDir(async (dir) => {
    const { ext, published } = await merge(dir, { ours: { "src/b.ts": "ours\n" }, theirs: { "src/c.ts": "theirs\n" } });
    write(ext, { "src/index.tsx": "edited during the merge\n" });
    await g(ext, ["add", "src/index.tsx"]);
    const r = await rx(["contributions", "--published", published, "--json"], { cwd: ext });
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.json.data.result.find((/** @type {any} */ x) => x.path === "src/index.tsx").outcome, "COMPOSITE");

    await g(ext, ["reset", "-q", "--", "src/index.tsx"]);
    await g(ext, ["checkout", "--", "src/index.tsx"]);
    await g(ext, ["commit", "-q", "--no-edit"]);
    write(ext, { "src/index.tsx": "edited after the merge\n" });
    await g(ext, ["commit", "-q", "-am", "follow-up edit"]);
    const merged = await rx(["contributions", "--published", published, "--commit", "HEAD~1", "--json"], { cwd: ext });
    assert.equal(merged.code, 0, merged.stdout);
    assert.ok(!merged.json.data.result.some((/** @type {any} */ x) => x.path === "src/index.tsx"), JSON.stringify(merged.json.data.result));
  });
});

test("contribution-result: a published edit git carries through ours' rename is COMPOSITE at the destination", async () => {
  await withTempDir(async (dir) => {
    const body = "export const one = 1;\n" + "// filler line\n".repeat(20) + "export const two = 2;\n";
    const { ext, published } = await merge(dir, {
      base: { "src/a.ts": body },
      ours: { "src/a.ts": null, "src/b.ts": body.replace("one = 1", "one = 1; // ours") },
      theirs: { "src/a.ts": body.replace("two = 2", "two = 22") },
    });
    const r = await rx(["contributions", "--published", published, "--json"], { cwd: ext });
    const row = r.json.data.result.find((/** @type {any} */ x) => x.path === "src/b.ts");
    assert.ok(row, JSON.stringify(r.json.data.result));
    assert.equal(row.outcome, "COMPOSITE", JSON.stringify(row));
    assert.equal(r.code, 1, r.stdout);
  });
});

test("contribution-result: an edit staged during the merge to a file only ours has is COMPOSITE", async () => {
  await withTempDir(async (dir) => {
    const { ext, published } = await merge(dir, { ours: { "src/b.ts": "ours\n" }, theirs: { "src/c.ts": "theirs\n" } });
    write(ext, { "src/b.ts": "edited during the merge\n" });
    await g(ext, ["add", "src/b.ts"]);
    const r = await rx(["contributions", "--published", published, "--json"], { cwd: ext });
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.json.data.result.find((/** @type {any} */ x) => x.path === "src/b.ts").outcome, "COMPOSITE");
  });
});

test("contribution-result: a directory in the published copy is no leaf, as in ls-tree, so an edited file kept over incoming's directory is COMPOSITE", async () => {
  await withTempDir(async (dir) => {
    const repo = await initRepo(join(dir, "repo"));
    const base = extensionFiles("ext", { "src/x": "x\n" });
    await commit(repo, base, "base");
    await g(repo, ["branch", "theirs"]);
    await commit(repo, { "src/x": "x (ours)\n" }, "ours");
    await g(repo, ["checkout", "-q", "theirs"]);
    await g(repo, ["rm", "-q", "src/x"]);
    await commit(repo, { "src/x/a.ts": "a\n" }, "theirs: src/x becomes a directory");
    await g(repo, ["checkout", "-q", "main"]);
    assert.equal(await startMerge(repo, "theirs"), 1);
    await g(repo, ["rm", "-q", "-r", "--cached", "--ignore-unmatch", "src/x", "src/x/a.ts", "src/x~HEAD"]);
    rmSync(join(repo, "src/x"), { recursive: true, force: true });
    rmSync(join(repo, "src/x~HEAD"), { force: true });
    write(repo, { "src/x": "x (ours, edited in the merge)\n" });
    await g(repo, ["add", "src/x"]);
    const published = join(dir, "published");
    write(published, { ...base, "src/x": null, "src/x/a.ts": "a\n" });
    const r = await rx(["contributions", "--published", published, "--json"], { cwd: repo });
    assert.ok(r.json.data?.result, r.stdout);
    const row = r.json.data.result.find((/** @type {any} */ x) => x.path === "src/x");
    assert.equal(row?.outcome, "COMPOSITE", JSON.stringify(r.json.data.result));
    assert.equal(r.code, 1, r.stdout);
  });
});

test("contribution-result: a COMPOSITE at a path ours lacks names a removal from the index and the disk, and that removal clears it (Codex W1)", async () => {
  await withTempDir(async (dir) => {
    const { ext, published } = await merge(dir, { ours: { "src/b.ts": "ours\n" }, theirs: { "src/c.ts": "theirs\n" } });
    write(ext, { "src/c.ts": "theirs, edited during the merge\n" });
    await g(ext, ["add", "src/c.ts"]);
    const r = await rx(["contributions", "--published", published, "--json"], { cwd: ext });
    assert.equal(r.code, 1, r.stdout);
    const fail = r.json.results.find((/** @type {any} */ x) => x.id === "contribution-result" && x.verdict === "FAIL");
    const detail = fail.details.find((/** @type {any} */ d) => d.file === "src/c.ts");
    assert.match(detail.text, /git diff --quiet -- src\/c\.ts && git rm -f -- src\/c\.ts/);
    assert.doesNotMatch(detail.text, /git checkout/);

    // The printed command, run in a shell: it refuses while the file has unstaged edits (-f would
    // discard them; Codex W2), and otherwise deletes it from the index and the disk, which the
    // submission copies whole (Codex W1).
    const restore = /\((git diff .*?);/.exec(detail.text)?.[1] ?? "";
    write(ext, { "src/c.ts": "an unstaged fix\n" });
    assert.notEqual(spawnSync("sh", ["-c", restore], { cwd: ext }).status, 0);
    assert.equal(readFileSync(join(ext, "src/c.ts"), "utf8"), "an unstaged fix\n");
    await g(ext, ["add", "src/c.ts"]);
    assert.equal(spawnSync("sh", ["-c", restore], { cwd: ext }).status, 0);
    assert.equal(existsSync(join(ext, "src/c.ts")), false);
    const after = await rx(["contributions", "--published", published, "--json"], { cwd: ext });
    assert.equal(after.code, 0, after.stdout);
  });
});

test("contribution-result: the restore command quotes a path the shell would split or expand", async () => {
  await withTempDir(async (dir) => {
    const bad = "src/a $(touch pwned) b.ts";
    const { ext, published } = await merge(dir, { ours: { [bad]: "ours\n" }, theirs: { "src/c.ts": "theirs\n" } });
    write(ext, { [bad]: "edited during the merge\n" });
    await g(ext, ["add", "--", bad]);
    const r = await rx(["contributions", "--published", published, "--json"], { cwd: ext });
    assert.equal(r.code, 1, r.stdout);
    const fail = r.json.results.find((/** @type {any} */ x) => x.id === "contribution-result" && x.verdict === "FAIL");
    const detail = fail.details.find((/** @type {any} */ d) => d.file === bad);
    assert.ok(detail.text.includes(`-- '${bad}'`), detail.text);
  });
});
