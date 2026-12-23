import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { rx, withTempDir } from "./helpers.mjs";
import { _setUpstreamForTests } from "../src/upstream.mjs";
import { findCandidate, storeView } from "../src/tag-match.mjs";
import { forkBranchState } from "../src/ray-clone.mjs";
import { commit, extensionFiles, fakeUpstream, g, initRepo } from "./upstream-fixtures.mjs";

// `stale-publish-tag` (rx stale) and `rx tag move`: ray's contributions check copies the Store over
// the local publish tag's commit when the fork has no ext/<name> branch, and stops on any change.
// Against a fake raycast/extensions over file://, with the publication and fork lookups replaced.

const NAME = "beta";
const TAG = `__raycast_latest_publish_ext/${NAME}__`;
const savedCache = process.env.XDG_CACHE_HOME;
after(() => {
  _setUpstreamForTests({ url: null, probe: null, fork: null, rayClone: null });
  if (savedCache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = savedCache;
});

const V1 = extensionFiles(NAME, { "src/a.ts": "export const a = 1;\n" });
const V2 = extensionFiles(NAME, { "src/a.ts": "export const a = 2;\n" });

/**
 * A local repo whose history is: c1 = V1 (the last submission), c2 = V2 (the Store's newer release,
 * adopted by hand), c3 = a local change on top. The Store holds `store`.
 * `rayClone`: none (default, a path that does not exist), "match" (ray's clone holds a pull tag on
 * the Store's own commit) or "stale" (a pull tag on a commit whose extension differs).
 * @param {string} dir @param {{ store?: Record<string, string>, tag?: "c1" | "c2" | null, forkBranch?: boolean | Error, rayClone?: "match" | "stale" }} [o]
 */
async function fixture(dir, { store = V2, tag = "c1", forkBranch = false, rayClone } = {}) {
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  const up = await fakeUpstream(dir, { [NAME]: store });
  const clone = join(dir, "ray-clone");
  if (rayClone) {
    await g(dir, ["clone", "-q", up.bare, clone]);
    if (rayClone === "stale") await commit(clone, { [`extensions/${NAME}/src/a.ts`]: "export const a = 0;\n" }, "an older pull");
    await g(clone, ["tag", `__raycast_latest_pull_ext/${NAME}__`]);
  }
  /** @type {string[]} */
  const forkCalls = [];
  _setUpstreamForTests({
    url: up.url,
    rayClone: clone,
    probe: async () => true,
    fork: async (n) => {
      forkCalls.push(n);
      if (forkBranch instanceof Error) throw forkBranch;
      return forkBranch;
    },
  });
  const local = await initRepo(join(dir, NAME));
  const c1 = await commit(local, V1, "v1 as submitted");
  const c2 = await commit(local, V2, "Adopt the published v2");
  const c3 = await commit(local, { "src/b.ts": "export const b = 1;\n" }, "local work");
  if (tag) await g(local, ["tag", "-a", TAG, "-m", "Used by the Ray CLI", tag === "c1" ? c1 : c2]);
  return { local, c1, c2, c3, baseline: up.sha, forkCalls };
}

/** @param {any} r */
const tagResult = (r) => r.json.results.find((/** @type {any} */ x) => x.id === "stale-publish-tag");
/** @param {string} cwd @param {string} ref */
const rev = async (cwd, ref) => (await g(cwd, ["rev-parse", ref])).stdout.trim();

test("stale-publish-tag: a tag behind the commit that matches the Store is FAIL, naming that commit and the move command", async () => {
  await withTempDir(async (dir) => {
    const fx = await fixture(dir);
    const r = await rx(["stale", "--json"], { cwd: fx.local });
    const t = tagResult(r);
    assert.equal(t.verdict, "FAIL", r.stdout);
    assert.match(t.message, new RegExp(`publish tag \\(${fx.c1.slice(0, 7)}\\) does not match the published copy .*src/a\\.ts differs.*${fx.c2.slice(0, 7)} does`));
    assert.ok(t.details.some((/** @type {any} */ d) => d.text === `run: rx tag move ${fx.c2} --from ${fx.c1} --baseline ${fx.baseline}`), JSON.stringify(t.details));
    assert.ok(t.details.some((/** @type {any} */ d) => d.text.includes(`${fx.c2.slice(0, 7)} Adopt the published v2`)), "lists the commits that leave the scan range");
    assert.deepEqual(r.json.data.tag, { name: TAG, at: fx.c1, matches: false, candidate: fx.c2, forkBranch: false });
    assert.equal(r.code, 1);
    assert.deepEqual(fx.forkCalls, [NAME]);
  });
});

test("stale-publish-tag: a tag that matches the Store is PASS, with no fork lookup", async () => {
  await withTempDir(async (dir) => {
    const fx = await fixture(dir, { tag: "c2" });
    const r = await rx(["stale", "--json"], { cwd: fx.local });
    const t = tagResult(r);
    assert.equal(t.verdict, "PASS", r.stdout);
    assert.equal(t.message, `the publish tag (${fx.c2.slice(0, 7)}) matches the published copy`);
    assert.deepEqual(fx.forkCalls, []);
  });
});

test("stale-publish-tag: an ext/<name> branch on the fork is N/A (ray compares that branch, not the tag)", async () => {
  await withTempDir(async (dir) => {
    const fx = await fixture(dir, { forkBranch: true });
    const r = await rx(["stale", "--json"], { cwd: fx.local });
    const t = tagResult(r);
    assert.equal(t.verdict, "N/A", r.stdout);
    assert.match(t.message, /ext\/beta is on your fork/);
  });
});

test("stale-publish-tag: a fork lookup that fails is WARN, never a pass", async () => {
  await withTempDir(async (dir) => {
    const fx = await fixture(dir, { forkBranch: new Error("HTTP 502") });
    const r = await rx(["stale", "--json"], { cwd: fx.local });
    const t = tagResult(r);
    assert.equal(t.verdict, "WARN", r.stdout);
    assert.match(t.message, /could not tell whether ext\/beta is on your fork: HTTP 502/);
    assert.ok(t.details.some((/** @type {any} */ d) => d.text.startsWith(`if it is not: rx tag move ${fx.c2}`)));
  });
});

test("stale-publish-tag: no commit matching the Store is WARN pointing at pull-contributions", async () => {
  await withTempDir(async (dir) => {
    const fx = await fixture(dir, { store: extensionFiles(NAME, { "src/a.ts": "export const a = 3;\n" }) });
    const r = await rx(["stale", "--json"], { cwd: fx.local });
    const t = tagResult(r);
    assert.equal(t.verdict, "WARN", r.stdout);
    assert.match(t.message, /no commit between it and HEAD does/);
    assert.ok(t.details.some((/** @type {any} */ d) => /pull-contributions/.test(d.text)));
    assert.equal(r.json.data.tag.candidate, null);
  });
});

test("stale-publish-tag: no tag compares the root commit, as ray does; a later match is FAIL with --from absent", async () => {
  await withTempDir(async (dir) => {
    const fx = await fixture(dir, { tag: null });
    const r = await rx(["stale", "--json"], { cwd: fx.local });
    const t = tagResult(r);
    assert.equal(t.verdict, "FAIL", r.stdout);
    assert.match(t.message, /no publish tag, so ray compares the root commit .*; .* does/);
    assert.ok(t.details.some((/** @type {any} */ d) => d.text === `run: rx tag move ${fx.c2} --from absent --baseline ${fx.baseline}`));
    // Without a tag ray and rx scan read all history, so a move takes the root commit out too.
    const listed = t.details.filter((/** @type {any} */ d) => d.text.startsWith("  ")).map((/** @type {any} */ d) => d.text.trim());
    assert.deepEqual(listed, [`${fx.c2.slice(0, 7)} Adopt the published v2`, `${fx.c1.slice(0, 7)} v1 as submitted`]);
  });
});

test("stale-publish-tag: ray's own pull tag still matching the Store is N/A (ray skips its check), with no fork lookup", async () => {
  await withTempDir(async (dir) => {
    const fx = await fixture(dir, { rayClone: "match" });
    const r = await rx(["stale", "--json"], { cwd: fx.local });
    const t = tagResult(r);
    assert.equal(t.verdict, "N/A", r.stdout);
    assert.match(t.message, /ray's clone holds __raycast_latest_pull_ext\/beta__, which still matches the published copy/);
    assert.deepEqual(fx.forkCalls, []);
  });
});

test("stale-publish-tag: a pull tag that no longer matches the Store changes nothing: still FAIL", async () => {
  await withTempDir(async (dir) => {
    const fx = await fixture(dir, { rayClone: "stale" });
    const r = await rx(["stale", "--json"], { cwd: fx.local });
    assert.equal(tagResult(r).verdict, "FAIL", r.stdout);
  });
});

test("findCandidate reads the oldest commits after the tag first and says when it stopped early", async () => {
  await withTempDir(async (dir) => {
    const fx = await fixture(dir);
    const top = fx.local;
    const store = await storeView(join(dir, "upstream-work"), NAME);
    assert.deepEqual(await findCandidate({ top, prefix: "", store, from: fx.c1 }), { candidate: fx.c2, truncated: false });
    // c2 and c3 follow c1; a window of one reads c2 alone and finds it.
    assert.deepEqual(await findCandidate({ top, prefix: "", store, from: fx.c1, limit: 1 }), { candidate: fx.c2, truncated: true });
    // From c2 only c3 follows; it matches too, so the window holds it.
    const none = await storeView(join(dir, "upstream-work"), NAME);
    none.set("src/never.ts", { mode: "100644", type: "blob", blob: "0".repeat(40) });
    assert.deepEqual(await findCandidate({ top, prefix: "", store: none, from: fx.c1, limit: 1 }), { candidate: null, truncated: true });
    assert.deepEqual(await findCandidate({ top, prefix: "", store: none, from: fx.c1 }), { candidate: null, truncated: false });
  });
});

test("forkBranchState asks about the fork ray's clone points at, never prints its token, and treats a merged branch as gone", async () => {
  await withTempDir(async (dir) => {
    const clone = await initRepo(join(dir, "ray-clone"));
    await g(clone, ["remote", "add", "origin", "https://oauth2:SECRET-TOKEN@github.com/someone/raycast-extensions"]);
    /** @type {string[]} */
    const calls = [];
    /** @param {Record<string, any>} replies */
    const api = (replies) => async (/** @type {string} */ path) => {
      calls.push(path);
      const hit = Object.entries(replies).find(([k]) => path.split("?")[0] === k);
      if (!hit) throw Object.assign(new Error(`gh api ${path} failed (HTTP 404)`), { status: 404 });
      return hit[1];
    };
    assert.equal(await forkBranchState(NAME, { api: api({}), clone }), false);
    assert.deepEqual(calls, ["repos/someone/raycast-extensions/branches/ext%2Fbeta"]);

    calls.length = 0;
    const branch = { "repos/someone/raycast-extensions/branches/ext%2Fbeta": { commit: { sha: "a".repeat(40) } } };
    assert.equal(await forkBranchState(NAME, { api: api({ ...branch, "search/issues": { total_count: 0 } }), clone }), true);
    assert.match(calls[1], /^search\/issues\?q=.*aaaaaaaaaaaa.*is%3Amerged/);
    assert.equal(await forkBranchState(NAME, { api: api({ ...branch, "search/issues": { total_count: 1 } }), clone }), false);

    // No clone: gh's account is not ray's, so the fork is unknown: an error (WARN), never "no branch",
    // and GitHub is not asked.
    calls.length = 0;
    await assert.rejects(forkBranchState(NAME, { api: api({ user: { login: "me" } }), clone: join(dir, "absent") }), /ray has no fork clone at .*cannot tell which fork ray will use/);
    assert.deepEqual(calls, []);
  });
});

test("stale-publish-tag: no tag and a root commit that matches the Store is PASS", async () => {
  await withTempDir(async (dir) => {
    process.env.XDG_CACHE_HOME = join(dir, "cache");
    const up = await fakeUpstream(dir, { [NAME]: V1 });
    _setUpstreamForTests({ url: up.url, probe: async () => true, fork: async () => { throw new Error("not called"); } });
    const local = await initRepo(join(dir, NAME));
    await commit(local, V1, "same as published");
    const r = await rx(["stale", "--json"], { cwd: local });
    assert.equal(tagResult(r).verdict, "PASS", r.stdout);
    assert.match(tagResult(r).message, /no publish tag; the root commit .* matches the published copy/);
  });
});

test("rx tag move: moves the tag to a commit that matches the Store, annotated, naming the old target", async () => {
  await withTempDir(async (dir) => {
    const fx = await fixture(dir);
    await rx(["stale", "--json"], { cwd: fx.local });
    const r = await rx(["tag", "move", fx.c2, "--from", fx.c1, "--baseline", fx.baseline, "--json"], { cwd: fx.local });
    assert.equal(r.code, 0, r.stdout);
    const res = r.json.results.find((/** @type {any} */ x) => x.id === "tag-move");
    assert.equal(res.verdict, "PASS");
    assert.equal(res.message, `moved the publish tag from ${fx.c1.slice(0, 7)} to ${fx.c2.slice(0, 7)}; run rx gates again, since the receipt names the old tag`);
    assert.equal(await rev(fx.local, `${TAG}^{commit}`), fx.c2);
    assert.equal((await g(fx.local, ["cat-file", "-t", TAG])).stdout.trim(), "tag");
    assert.match((await g(fx.local, ["cat-file", "-p", TAG])).stdout, new RegExp(`rx tag move: moved from ${fx.c1}; the commit holds every file the Store publishes`));
    const again = await rx(["stale", "--json"], { cwd: fx.local });
    assert.equal(tagResult(again).verdict, "PASS", again.stdout);
  });
});

test("rx tag move: seeds a missing tag with --from absent", async () => {
  await withTempDir(async (dir) => {
    const fx = await fixture(dir, { tag: null });
    await rx(["stale", "--json"], { cwd: fx.local });
    const r = await rx(["tag", "move", fx.c2, "--from", "absent", "--baseline", fx.baseline, "--json"], { cwd: fx.local });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(await rev(fx.local, `${TAG}^{commit}`), fx.c2);
  });
});

test("rx tag move: refuses, and leaves the tag, when --from is stale, the target does not match, it is not an ancestor of HEAD, or the baseline moved", async () => {
  await withTempDir(async (dir) => {
    const fx = await fixture(dir);
    await rx(["stale", "--json"], { cwd: fx.local });
    const side = (await g(fx.local, ["commit-tree", `${fx.c2}^{tree}`, "-m", "off to the side"])).stdout.trim();
    /** @type {[string[], RegExp][]} */
    const cases = [
      [[fx.c2, "--from", fx.c2, "--baseline", fx.baseline], /the publish tag is at .* not .*; not moved/],
      [[fx.c1, "--from", fx.c1, "--baseline", fx.baseline], /does not match the published copy: src\/a\.ts differs/],
      [[side, "--from", fx.c1, "--baseline", fx.baseline], /not an ancestor of HEAD/],
      [[fx.c2, "--from", fx.c1, "--baseline", "0".repeat(40)], /baseline/],
    ];
    for (const [argv, re] of cases) {
      const r = await rx(["tag", "move", ...argv, "--json"], { cwd: fx.local });
      assert.equal(r.code, 1, `${argv.join(" ")}\n${r.stdout}`);
      const msg = r.json.results.map((/** @type {any} */ x) => x.message).join("\n");
      assert.match(msg, re);
      assert.equal(await rev(fx.local, `${TAG}^{commit}`), fx.c1);
    }
  });
});

test("rx tag move: refuses in a raycast/extensions checkout", async () => {
  await withTempDir(async (dir) => {
    process.env.XDG_CACHE_HOME = join(dir, "cache");
    const up = await fakeUpstream(dir, { [NAME]: V1 });
    _setUpstreamForTests({ url: up.url, probe: async () => true, fork: async () => false });
    const mono = await initRepo(join(dir, "mono"));
    /** @type {Record<string, string>} */
    const files = {};
    for (const [p, c] of Object.entries(V1)) files[`extensions/${NAME}/${p}`] = c;
    const c1 = await commit(mono, files, "monorepo");
    const r = await rx(["tag", "move", c1, "--from", "absent", "--baseline", up.sha, "--json"], { cwd: join(mono, "extensions", NAME) });
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.json.results.map((/** @type {any} */ x) => x.message).join("\n"), /raycast\/extensions checkout/);
  });
});
