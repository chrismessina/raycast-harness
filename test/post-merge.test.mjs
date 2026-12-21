import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:net";
import { PNG } from "pngjs";
import { rx, withTempDir } from "./helpers.mjs";
import { commit, fakeUpstream, g, initRepo, write } from "./upstream-fixtures.mjs";
import { setTransport } from "../src/pr/transport.mjs";
import { _setUpstreamForTests, blobId } from "../src/upstream.mjs";
import { PNG_SIGNATURE, buildChunk, insertChunk, readChunks } from "../src/png.mjs";
import { ensureSigningKey, signingKeyPaths } from "../src/signing-key.mjs";
import { writePublication } from "../src/publication.mjs";
import { _setInstallStopForTests } from "../src/post-merge/install.mjs";
import { readRecord, recordPath, writeRecord } from "../src/post-merge/record.mjs";
import { _setBeforeSignForTests } from "../src/post-merge/commit.mjs";
import { gitAt, resolveDestination, shownUrl, unambiguousUrl } from "../src/post-merge/push.mjs";

// `rx post-merge` (docs/commands.md § rx post-merge), the validate phase and --dry-run. Every run
// uses a fake GitHub transport that throws on any request it does not expect, a fake
// raycast/extensions (a local bare repo fetched over file://) and temp XDG_CACHE_HOME and
// XDG_CONFIG_HOME. Nothing reaches github.com.

const NAME = "alpha";
const N = 4242;
const MERGE = "c0ffee".padEnd(40, "0");
const BASE = "d3".repeat(20);
const USER = "a1".repeat(20);
const BOT = "b2".repeat(20);
const USER2 = "f5".repeat(20);
const STEPS = ["post-merge-pr", "post-merge-rewrites", "post-merge-adopt", "post-merge-signing", "post-merge-commit", "post-merge-push", "post-merge-record", "post-merge-tag"];

/** An 8-bit RGBA PNG. @param {[number, number, number, number]} [pixel] */
function png(pixel = [200, 100, 50, 255]) {
  const p = new PNG({ width: 4, height: 3 });
  for (let i = 0; i < 12; i++) p.data.set(pixel, i * 4);
  return PNG.sync.write(p, { colorType: 6, bitDepth: 8 });
}
const ICCP = buildChunk("iCCP", Buffer.concat([Buffer.from("test\0\0", "latin1"), Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01])]));
const PRE_PNG = png();
// raycastbot's recompression: the same pixels, different metadata.
const POST_PNG = insertChunk(PRE_PNG, ICCP);
const PRE_CL = "# Alpha Changelog\n\n## [Initial Version] - {PR_MERGE_DATE}\n\n- First release\n";
const POST_CL = PRE_CL.replace("{PR_MERGE_DATE}", "2026-11-21");
const NEW_ENTRY = "## [Fix] - {PR_MERGE_DATE}\n\n- Fixed a thing\n\n";
const PRE = {
  "package.json": JSON.stringify({ name: NAME, title: "Alpha", commands: [{ name: "index", title: "Index", mode: "view" }] }, null, 2) + "\n",
  "CHANGELOG.md": PRE_CL,
  "metadata/x-1.png": PRE_PNG,
  "src/index.tsx": "export default function Command() {\n  return null;\n}\n",
};

/** @param {string} sha @param {string | null} login @param {string} parent */
const commitRow = (sha, login, parent) => ({ sha, author: login ? { login } : null, commit: { author: { name: login ?? "someone" } }, parents: [{ sha: parent }] });

/** Tree rows for a file map, directories included. @param {Record<string, string | Buffer>} files */
function treeRows(files) {
  /** @type {any[]} */
  const rows = [];
  const dirs = new Set();
  for (const [path, content] of Object.entries(files)) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
    rows.push({ path, mode: "100644", type: "blob", sha: blobId(Buffer.from(content)) });
  }
  for (const d of dirs) rows.push({ path: d, mode: "040000", type: "tree", sha: "e6".repeat(20) });
  return rows.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** @param {Record<string, string | Buffer | null>} files */
const present = (files) => /** @type {Record<string, string | Buffer>} */ (Object.fromEntries(Object.entries(files).filter(([, v]) => v !== null)));

/**
 * @typedef {{
 *   mono?: boolean, remote?: boolean, key?: "missing" | "registered" | "unregistered",
 *   post?: Record<string, string | Buffer | null>, upstream?: Record<string, string | Buffer | null>,
 *   bot?: Array<{ filename?: string, path?: string, status: string }>, rowSha?: Record<string, string>,
 *   commits?: any[], pull?: Record<string, unknown>, tree?: (which: "pre" | "post", body: any) => void,
 * }} FixtureOptions
 */

/**
 * The three parts: a committed local extension repo (the PR's state before raycastbot), a fake
 * upstream whose extensions/alpha holds the post state, and a fake transport.
 * @param {string} dir @param {FixtureOptions} o
 */
async function build(dir, o) {
  process.env.XDG_CACHE_HOME = join(dir, "cache");
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  const post = present({ ...PRE, "CHANGELOG.md": POST_CL, "metadata/x-1.png": POST_PNG, ...(o.post ?? {}) });
  const up = await fakeUpstream(dir, { [NAME]: present({ ...post, ...(o.upstream ?? {}) }) });
  _setUpstreamForTests({ url: up.url, probe: async (n) => n === NAME });

  const top = await initRepo(join(dir, "local"));
  const prefix = o.mono ? `extensions/${NAME}` : "";
  /** @type {Record<string, string | Buffer>} */
  const files = o.mono ? { "README.md": "# a monorepo\n" } : {};
  for (const [p, c] of Object.entries(PRE)) files[prefix ? `${prefix}/${p}` : p] = c;
  await commit(top, files, "alpha as submitted");
  // rx's own git calls read this repo's config: a fixed identity (commit-tree, allowed signers) and
  // hooks from .git/hooks whatever a global core.hooksPath says.
  await g(top, ["config", "user.name", "Fixture Author"]);
  await g(top, ["config", "user.email", "fixture@example.com"]);
  await g(top, ["config", "core.hooksPath", join(top, ".git", "hooks")]);
  const bare = join(dir, "remote.git");
  if (o.remote !== false) {
    await g(dir, ["init", "-q", "--bare", bare]);
    await g(top, ["remote", "add", "origin", bare]);
    await g(top, ["push", "-q", "-u", "origin", "main"]);
  }

  let publicKey = null;
  if (o.key === "registered" || o.key === "unregistered") publicKey = (await ensureSigningKey()).publicKey;
  const keys = o.key === "registered" ? [{ id: 1, key: `${publicKey}` }] : [{ id: 1, key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherOtherOtherOtherOtherOtherOtherOther" }];

  const bot = o.bot ?? [{ path: "CHANGELOG.md", status: "modified" }, { path: "metadata/x-1.png", status: "modified" }];
  const preTree = { tree: treeRows(present(PRE)), truncated: false };
  const postTree = { tree: treeRows(post), truncated: false };
  o.tree?.("pre", preTree);
  o.tree?.("post", postTree);
  const R = "repos/raycast/extensions";
  /** @type {Record<string, unknown>} */
  const json = {
    [`${R}/pulls/${N}`]: { number: N, state: "closed", merged_at: "2026-11-21T18:04:00Z", merge_commit_sha: MERGE, head: { ref: `ext/${NAME}`, sha: BOT }, ...(o.pull ?? {}) },
    [`${R}/commits/${BOT}`]: {
      sha: BOT,
      files: bot.map((f) => ({ filename: f.filename ?? `extensions/${NAME}/${f.path}`, status: f.status, sha: o.rowSha?.[f.path ?? ""] ?? (f.path && post[f.path] !== undefined ? blobId(Buffer.from(post[f.path])) : "00".repeat(20)) })),
    },
    [`${R}/git/trees/${USER}:extensions/${NAME}?recursive=1`]: preTree,
    [`${R}/git/trees/${BOT}:extensions/${NAME}?recursive=1`]: postTree,
    user: { login: "chris" },
  };
  /** @type {Record<string, unknown[]>} */
  const pages = {
    [`${R}/pulls/${N}/commits?per_page=100`]: o.commits ?? [commitRow(USER, "chris", BASE), commitRow(BOT, "raycastbot", USER)],
    "users/chris/ssh_signing_keys?per_page=100": keys,
  };
  /** @type {string[]} */
  const calls = [];
  const unexpected = (/** @type {string} */ what) => async () => { throw new Error(`unexpected ${what}`); };
  const t = {
    /** @param {string} path */
    async getJson(path) {
      calls.push(path);
      if (path in json) return structuredClone(json[path]);
      throw new Error(`unexpected GET ${path}`);
    },
    /** @param {string} path */
    async getJsonPages(path) {
      calls.push(path);
      if (path in pages) return structuredClone(pages[path]);
      throw new Error(`unexpected paginated GET ${path}`);
    },
    getRaw: unexpected("RAW"),
    getConditional: unexpected("conditional GET"),
    graphql: unexpected("graphql"),
    patch: unexpected("PATCH"),
  };
  return { dir, top, prefix, root: prefix ? join(top, prefix) : top, post, up, bare, t, calls, publicKey };
}

/**
 * @template T
 * @param {FixtureOptions} o @param {(fx: Awaited<ReturnType<typeof build>>) => Promise<T>} fn
 */
async function withFixture(o, fn) {
  return withTempDir(async (dir) => {
    const saved = { cache: process.env.XDG_CACHE_HOME, config: process.env.XDG_CONFIG_HOME, agent: process.env.SSH_AUTH_SOCK };
    delete process.env.SSH_AUTH_SOCK;
    /** @type {any} */
    let prev = null;
    try {
      const fx = await build(dir, o);
      prev = setTransport(/** @type {any} */ (fx.t));
      return await fn(fx);
    } finally {
      if (prev) setTransport(prev);
      _setUpstreamForTests({ url: null, probe: null });
      _setInstallStopForTests(null);
      _setBeforeSignForTests(null);
      for (const [k, v] of /** @type {const} */ ([["XDG_CACHE_HOME", saved.cache], ["XDG_CONFIG_HOME", saved.config], ["SSH_AUTH_SOCK", saved.agent]])) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
}

/** @param {{ root: string }} fx @param {string[]} [argv] */
async function pm(fx, argv = [String(N), "--dry-run"]) {
  const r = await rx(["post-merge", ...argv, "--json"], { cwd: fx.root });
  assert.ok(r.json, `no JSON: ${r.stdout}${r.stderr}`);
  /** @type {Record<string, any>} */
  const by = Object.fromEntries(r.json.results.map((/** @type {any} */ x) => [x.id, x]));
  // Every run reports each of the seven step ids exactly once; the only other id is an ERROR before
  // step 1 (args, input or root).
  const ids = r.json.results.map((/** @type {any} */ x) => x.id);
  for (const id of STEPS) assert.equal(ids.filter((/** @type {string} */ i) => i === id).length, 1, `${id} reported once: ${r.stdout}`);
  for (const x of r.json.results.filter((/** @type {any} */ x) => !STEPS.includes(x.id))) {
    assert.equal(x.verdict, "ERROR", r.stdout);
    assert.ok(["args", "input", "root"].includes(x.id), r.stdout);
  }
  return { ...r, by, data: r.json.data };
}

/**
 * The ERROR a step reports when it throws: under its own id, the message led by the underlying id.
 * @param {any} r @param {string} step @param {string} cause
 */
function stepError(r, step, cause) {
  const err = r.by[step];
  assert.equal(err?.verdict, "ERROR", `${step}: ${JSON.stringify(err)}`);
  assert.ok(err.message.startsWith(`${cause}: `), err.message);
  return err;
}

/** @param {any} by @param {string[]} ids @param {string} why */
function assertNotReached(by, ids, why) {
  for (const id of ids) {
    assert.equal(by[id]?.verdict, "N/A", `${id}: ${JSON.stringify(by[id])}`);
    assert.equal(by[id].message, `not reached: ${why}`);
  }
}

/** @param {any} r @param {string} path */
const fileRow = (r, path) => r.data.files.find((/** @type {any} */ f) => f.path === path);

/** Everything a dry run must leave as it was. @param {string} top */
async function snapshot(top) {
  /** @type {Record<string, string>} */
  const files = {};
  const walk = (/** @type {string} */ rel) => {
    for (const e of readdirSync(join(top, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (p === ".git") continue;
      const st = lstatSync(join(top, p));
      if (st.isDirectory()) walk(p);
      else files[p] = `${st.mode.toString(8)} ${st.isSymbolicLink() ? readlinkSync(join(top, p)) : readFileSync(join(top, p)).toString("base64")}`;
    }
  };
  walk("");
  return {
    files,
    gitDir: readdirSync(join(top, ".git")).sort(),
    index: readFileSync(join(top, ".git", "index")).toString("base64"),
    refs: (await g(top, ["for-each-ref", "--format=%(refname) %(objectname)"])).stdout,
    head: `${(await g(top, ["symbolic-ref", "-q", "HEAD"], { allowFail: true })).stdout} ${(await g(top, ["rev-parse", "HEAD"])).stdout}`,
    objects: (await g(top, ["count-objects", "-v"])).stdout,
  };
}

// ---- --dry-run end to end ----------------------------------------------------------------------

test("dry run, standalone: ADOPT both files, the planned commit and push, and nothing in the checkout changes", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const before = await snapshot(fx.top);
    const r = await pm(fx);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.by["post-merge-pr"].verdict, "PASS");
    assert.equal(r.by["post-merge-pr"].message, `#${N} merged 2026-11-21T18:04:00Z as c0ffee0`);
    assert.equal(r.by["post-merge-rewrites"].message, "raycastbot's 1 commit(s) rewrote 2 file(s)");
    assert.deepEqual(r.by["post-merge-rewrites"].details.map((/** @type {any} */ d) => d.text), [
      `${blobId(Buffer.from(PRE_CL)).slice(0, 7)} → ${blobId(Buffer.from(POST_CL)).slice(0, 7)}`,
      `${blobId(PRE_PNG).slice(0, 7)} → ${blobId(POST_PNG).slice(0, 7)}`,
    ]);
    assert.equal(r.by["post-merge-adopt"].verdict, "PASS");
    assert.equal(r.by["post-merge-adopt"].message, "2 to adopt, 0 to stamp, 0 already adopted");
    assert.equal(fileRow(r, "metadata/x-1.png").outcome, "ADOPT");
    assert.equal(fileRow(r, "CHANGELOG.md").outcome, "ADOPT");
    assert.equal(r.by["post-merge-signing"].verdict, "PASS");
    assert.equal(r.by["post-merge-signing"].message, `signing with ${signingKeyPaths().publicKey} (registered on GitHub as chris's signing key)`);
    assert.equal(r.by["post-merge-commit"].verdict, "PASS");
    assert.equal(r.by["post-merge-commit"].message, "would commit on main: 2 file(s)");
    assert.deepEqual(r.by["post-merge-commit"].details.map((/** @type {any} */ d) => d.text), [
      `Adopt raycastbot's merge-time rewrites of #${N}`,
      "",
      "raycastbot rewrote these files on ext/alpha before the squash (c0ffee0):",
      "- CHANGELOG.md",
      "- metadata/x-1.png",
    ]);
    assert.equal(r.by["post-merge-push"].verdict, "PASS");
    assert.equal(r.by["post-merge-push"].message, `would push to ${fx.bare} refs/heads/main`);
    assert.equal(r.data.dryRun, true);
    assert.equal(r.data.commit, null);
    assert.equal(r.data.pushed, null);
    assert.equal(r.data.branch, "main");
    assert.equal(r.data.mergeCommit, MERGE);
    assert.deepEqual(r.data.rewrites, [{ sha: BOT, files: ["CHANGELOG.md", "metadata/x-1.png"] }]);
    assert.deepEqual(r.data.signingKey, { path: signingKeyPaths().privateKey, created: false, registered: true });
    assert.deepEqual(await snapshot(fx.top), before);
  });
});

test("dry run, monorepo: STAMP keeps an unstaged new entry, paths are repository-relative, and nothing changes", async () => {
  await withFixture({ mono: true, key: "registered" }, async (fx) => {
    write(fx.root, { "CHANGELOG.md": PRE_CL.replace("## [Initial", `${NEW_ENTRY}## [Initial`) });
    const before = await snapshot(fx.top);
    const r = await pm(fx);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(fileRow(r, "CHANGELOG.md").outcome, "STAMP");
    assert.equal(fileRow(r, "metadata/x-1.png").outcome, "ADOPT");
    assert.equal(r.by["post-merge-adopt"].message, "1 to adopt, 1 to stamp, 0 already adopted");
    assert.deepEqual(r.by["post-merge-commit"].details.slice(3).map((/** @type {any} */ d) => d.text), ["- extensions/alpha/CHANGELOG.md", "- extensions/alpha/metadata/x-1.png"]);
    assert.equal(r.by["post-merge-push"].message, `would push to ${fx.bare} refs/heads/main`);
    assert.deepEqual(await snapshot(fx.top), before);
  });
});

test("post-merge-push: no upstream branch is N/A; a branch ahead of its tip is WARN with each other commit", async () => {
  await withFixture({ remote: false }, async (fx) => {
    const r = await pm(fx);
    assert.equal(r.by["post-merge-push"].verdict, "N/A");
    assert.equal(r.by["post-merge-push"].message, "main has no upstream branch, and no other local main or master tracks a remote; push it yourself");
  });
  await withFixture({}, async (fx) => {
    await commit(fx.top, { "src/other.ts": "export {};\n" }, "unpushed work");
    const r = await pm(fx);
    assert.equal(r.by["post-merge-push"].verdict, "WARN");
    assert.equal(r.by["post-merge-push"].message, "main has 1 other unpushed commit(s); not pushed, so nothing else leaves without you");
    assert.match(r.by["post-merge-push"].details[0].text, /^[0-9a-f]{7} unpushed work$/);
  });
});

// ---- post-merge-pr -----------------------------------------------------------------------------

test("post-merge-pr: open → N/A, exit 0, every later check not reached", async () => {
  await withFixture({ pull: { state: "open", merged_at: null, merge_commit_sha: null } }, async (fx) => {
    const r = await pm(fx);
    assert.equal(r.code, 0);
    assert.equal(r.by["post-merge-pr"].verdict, "N/A");
    assert.equal(r.by["post-merge-pr"].message, `#${N} is open, not merged; nothing to clean up`);
    assertNotReached(r.by, STEPS.slice(1), "post-merge-pr found no merge");
    assert.equal(r.data.merged, false);
  });
});

test("post-merge-pr: closed without merging → N/A", async () => {
  await withFixture({ pull: { state: "closed", merged_at: null, merge_commit_sha: null } }, async (fx) => {
    const r = await pm(fx);
    assert.equal(r.code, 0);
    assert.equal(r.by["post-merge-pr"].message, `#${N} was closed without merging`);
    assertNotReached(r.by, STEPS.slice(1), "post-merge-pr found no merge");
  });
});

test("post-merge-pr: another extension's head ref → FAIL", async () => {
  await withFixture({ pull: { head: { ref: "ext/beta", sha: BOT } } }, async (fx) => {
    const r = await pm(fx);
    assert.equal(r.code, 1);
    assert.equal(r.by["post-merge-pr"].verdict, "FAIL");
    assert.equal(r.by["post-merge-pr"].message, `#${N} came from ext/beta, not ext/${NAME}: not a submission from this checkout (a contributor's PR reaches it through pull-contributions)`);
    assertNotReached(r.by, STEPS.slice(1), "post-merge-pr did not pass");
  });
});

test("the pull request number: none and no record → ERROR input; a raycast/extensions record supplies it; a bad positional → ERROR args", async () => {
  await withFixture({}, async (fx) => {
    let r = await pm(fx, ["--dry-run"]);
    assert.equal(r.code, 2);
    const err = r.json.results.find((/** @type {any} */ x) => x.verdict === "ERROR");
    assert.equal(err.id, "input");
    assert.equal(err.message, "no pull request given and no publication record for raycast/extensions; pass the number");
    assertNotReached(r.by, STEPS, "input did not pass");

    await writePublication(fx.root, { repo: "someone/extensions", pr: N, remoteSha: USER, at: "2026-11-20T10:00:00Z" });
    r = await pm(fx, ["--dry-run"]);
    assert.equal(r.json.results.find((/** @type {any} */ x) => x.verdict === "ERROR").id, "input");

    await writePublication(fx.root, { repo: "raycast/extensions", pr: N, remoteSha: USER, at: "2026-11-20T10:00:00Z" });
    r = await pm(fx, ["--dry-run"]);
    assert.equal(r.data.pr, N);
    assert.equal(r.by["post-merge-pr"].verdict, "PASS");
    assert.equal(r.by["post-merge-rewrites"].verdict, "PASS");

    for (const bad of ["abc", "0", "007"]) {
      r = await pm(fx, [bad, "--dry-run"]);
      assert.equal(r.code, 2);
      assert.equal(r.json.results[0].id, "args", bad);
      assertNotReached(r.by, STEPS, "args did not pass");
    }
    // "-3" is an unknown flag to the argument parser, which rejects it before the command runs:
    // the one ERROR args line is all there is.
    const flag = await rx(["post-merge", "-3", "--dry-run", "--json"], { cwd: fx.root });
    assert.equal(flag.code, 2);
    assert.deepEqual(flag.json.results.map((/** @type {any} */ x) => [x.verdict, x.id]), [["ERROR", "args"]]);
  });
});

// ---- post-merge-rewrites -----------------------------------------------------------------------

test("post-merge-rewrites: no raycastbot commits → PASS with an empty set, then nothing to adopt, after the cache refresh", async () => {
  await withFixture({ commits: [commitRow(USER, "chris", BASE)] }, async (fx) => {
    const r = await pm(fx);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.by["post-merge-rewrites"].verdict, "PASS");
    assert.equal(r.by["post-merge-rewrites"].message, `raycastbot rewrote nothing on #${N}`);
    assert.equal(r.by["post-merge-adopt"].verdict, "PASS");
    assert.equal(r.by["post-merge-adopt"].message, "nothing to adopt");
    assert.equal(r.by["post-merge-signing"].message, "nothing to commit");
    assert.equal(r.by["post-merge-commit"].message, "nothing to commit");
    assert.equal(r.by["post-merge-push"].message, "nothing committed");
    assert.deepEqual(r.data.files, []);
    assert.equal(existsSync(join(fx.dir, "cache", "raycast-harness", "upstream", "extensions", NAME)), true, "the published copy was refreshed");
  });
});

test("post-merge-adopt: with an empty set, a failed refresh of the published copy is ERROR post-merge-adopt", async () => {
  await withFixture({ commits: [commitRow(USER, "chris", BASE)] }, async (fx) => {
    _setUpstreamForTests({ url: `file://${join(fx.dir, "no-such-upstream.git")}` });
    const r = await pm(fx);
    assert.equal(r.code, 2, r.stdout);
    assert.equal(r.by["post-merge-rewrites"].verdict, "PASS");
    stepError(r, "post-merge-adopt", "github");
    assertNotReached(r.by, STEPS.slice(3), "post-merge-adopt did not pass");
  });
});

test("post-merge-rewrites: the record's remoteSha is not the commit before raycastbot's → FAIL", async () => {
  await withFixture({}, async (fx) => {
    await writePublication(fx.root, { repo: "raycast/extensions", pr: N, remoteSha: "e4".repeat(20), at: "2026-11-20T10:00:00Z" });
    const r = await pm(fx);
    assert.equal(r.code, 1);
    assert.equal(r.by["post-merge-rewrites"].verdict, "FAIL");
    assert.equal(r.by["post-merge-rewrites"].message, `#${N}'s last commit before raycastbot's is a1a1a1a, but rx recorded e4e4e4e: something else pushed to ext/alpha`);
    assertNotReached(r.by, STEPS.slice(2), "post-merge-rewrites did not pass");
  });
});

test("post-merge-rewrites: a raycastbot commit followed by someone else's → FAIL", async () => {
  await withFixture({ commits: [commitRow(USER, "chris", BASE), commitRow(BOT, "raycastbot", USER), commitRow(USER2, "chris", BOT)] }, async (fx) => {
    const r = await pm(fx);
    assert.equal(r.by["post-merge-rewrites"].verdict, "FAIL");
    assert.equal(r.by["post-merge-rewrites"].message, "raycastbot's b2b2b2b is followed by f5f5f5f from chris; adopt by hand");
  });
});

test("post-merge-rewrites: a file outside the extension, or a removed file → FAIL, one detail per row", async () => {
  await withFixture({ bot: [{ path: "CHANGELOG.md", status: "modified" }, { filename: "extensions/beta/CHANGELOG.md", status: "modified" }] }, async (fx) => {
    const r = await pm(fx);
    assert.equal(r.by["post-merge-rewrites"].verdict, "FAIL");
    assert.deepEqual(r.by["post-merge-rewrites"].details.map((/** @type {any} */ d) => d.text), ["modified: rx adopts only files raycastbot modified or added inside the extension"]);
  });
  await withFixture({ bot: [{ path: "CHANGELOG.md", status: "removed" }] }, async (fx) => {
    const r = await pm(fx);
    assert.equal(r.by["post-merge-rewrites"].verdict, "FAIL");
    assert.deepEqual(r.by["post-merge-rewrites"].details.map((/** @type {any} */ d) => d.text), ["removed: rx adopts only files raycastbot modified or added inside the extension"]);
  });
});

test("post-merge-rewrites: a truncated tree listing → ERROR github", async () => {
  await withFixture({ tree: (which, body) => { if (which === "post") body.truncated = true; } }, async (fx) => {
    const r = await pm(fx);
    assert.equal(r.code, 2);
    const err = stepError(r, "post-merge-rewrites", "github");
    assert.match(err.message, /truncated/);
    assertNotReached(r.by, STEPS.slice(2), "post-merge-rewrites did not pass");
  });
});

test("post-merge-rewrites: a post blob that differs from raycastbot's row sha → ERROR github", async () => {
  await withFixture({ rowSha: { "CHANGELOG.md": "9a".repeat(20) } }, async (fx) => {
    const r = await pm(fx);
    assert.equal(r.code, 2);
    const err = stepError(r, "post-merge-rewrites", "github");
    assert.match(err.message, /CHANGELOG\.md is [0-9a-f]{7} in the PR head's tree but 9a9a9a9/);
  });
});

// ---- post-merge-adopt --------------------------------------------------------------------------

/** @param {any} r @param {string} path @param {RegExp} reason */
function assertAdoptFail(r, path, reason) {
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.by["post-merge-adopt"].verdict, "FAIL");
  assert.equal(fileRow(r, path).outcome, "FAIL");
  assert.match(fileRow(r, path).reason, reason);
  assert.ok(r.by["post-merge-adopt"].details.some((/** @type {any} */ d) => d.file === path && d.text.startsWith("FAIL: ") && !d.text.startsWith(`FAIL: ${path} FAIL`)));
  assertNotReached(r.by, STEPS.slice(3), "post-merge-adopt did not pass");
}

test("post-merge-adopt: pub ≠ post → FAIL changed upstream after the merge", async () => {
  await withFixture({ upstream: { "CHANGELOG.md": `${POST_CL}\n- a later upstream edit\n` } }, async (fx) => {
    const r = await pm(fx);
    assertAdoptFail(r, "CHANGELOG.md", /^changed upstream after the merge$/);
    assert.deepEqual(r.by["post-merge-adopt"].details.filter((/** @type {any} */ d) => d.file === "CHANGELOG.md").map((/** @type {any} */ d) => d.text), ["FAIL: changed upstream after the merge", "run rx stale, then pull-contributions"]);
  });
});

// ---- SUPERSEDED: a later release changed a path after the merge, and HEAD holds what is published now

const LATER_CL = POST_CL.replace("## [Initial", "## [Later] - 2026-12-01\n\n- A later release\n\n## [Initial");
/** Land another release of alpha on the fake upstream. @param {any} fx @param {Record<string, string>} files */
async function releaseLater(fx, files) {
  await commit(fx.up.work, Object.fromEntries(Object.entries(files).map(([p, c]) => [`extensions/${NAME}/${p}`, c])), "a later release");
  await g(fx.up.work, ["push", "-q", fx.up.bare, "HEAD:main"]);
}

test("SUPERSEDED: HEAD holds the later release's file → PASS, nothing to commit; a git filter on the path does not matter", async () => {
  await withFixture({ upstream: { "CHANGELOG.md": LATER_CL } }, async (fx) => {
    await commit(fx.top, { "CHANGELOG.md": LATER_CL, "metadata/x-1.png": POST_PNG }, "sync with published");
    // A clean filter that changes the bytes: the conversion checks would refuse this path.
    await g(fx.top, ["config", "filter.upper.clean", "tr a-z A-Z"]);
    write(fx.top, { ".git/info/attributes": "CHANGELOG.md filter=upper\n" });
    const raw = (await g(fx.top, ["hash-object", "--no-filters", "CHANGELOG.md"])).stdout.trim();
    assert.notEqual((await g(fx.top, ["hash-object", "CHANGELOG.md"])).stdout.trim(), raw, "the filter changes the hash");
    const r = await pm(fx);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(fileRow(r, "CHANGELOG.md").outcome, "SUPERSEDED");
    assert.equal(fileRow(r, "metadata/x-1.png").outcome, "ALREADY");
    assert.equal(r.by["post-merge-adopt"].message, "0 to adopt, 0 to stamp, 1 already adopted, 1 superseded by a later release");
    assert.equal(r.by["post-merge-commit"].message, "nothing to commit");
  });
});

test("SUPERSEDED: a real run records complete, with a remote and without, and changes nothing else", async () => {
  for (const remote of [true, false]) {
    await withFixture({ key: "registered", remote, upstream: { "CHANGELOG.md": LATER_CL } }, async (fx) => {
      await commit(fx.top, { "CHANGELOG.md": LATER_CL, "metadata/x-1.png": POST_PNG }, "sync with published");
      if (remote) await g(fx.top, ["push", "-q", "origin", "main"]);
      const state = async () => { const { files, index, refs, head } = await snapshot(fx.top); return { files, index, refs, head, remote: remote ? await remoteMain(fx) : null }; };
      const before = await state();
      const r = await pm(fx, APPLY);
      assert.equal(r.by["post-merge-record"].verdict, "PASS", r.stdout);
      assert.equal(r.by["post-merge-record"].message, remote ? `complete: ${fx.bare} refs/heads/main holds every rewritten file, as published now` : "complete: no remote to push to, and main holds every rewritten file, as published now");
      assert.equal((await readRecord(fx.root, N))?.outcome, "complete");
      assert.deepEqual(await state(), before);
    });
  }
});

test("SUPERSEDED: the remote is behind HEAD → not complete, no record", async () => {
  await withFixture({ key: "registered", upstream: { "CHANGELOG.md": LATER_CL } }, async (fx) => {
    await commit(fx.top, { "CHANGELOG.md": POST_CL, "metadata/x-1.png": POST_PNG }, "adopted by hand");
    await g(fx.top, ["push", "-q", "origin", "main"]);
    await commit(fx.top, { "CHANGELOG.md": LATER_CL }, "sync with published, not pushed");
    const r = await pm(fx, APPLY);
    assertNoRecord(r, `not complete: ${fx.bare} refs/heads/main does not hold the published CHANGELOG.md`);
    assert.equal(await readRecord(fx.root, N), null);
  });
});

test("SUPERSEDED with ADOPT: a refused push is retried and recorded; after another release the retry refuses", async () => {
  for (const another of [false, true]) {
    await withFixture({ key: "registered", upstream: { "CHANGELOG.md": LATER_CL } }, async (fx) => {
      await commit(fx.top, { "CHANGELOG.md": LATER_CL }, "sync the changelog");
      await g(fx.top, ["push", "-q", "origin", "main"]);
      const hook = join(fx.top, ".git", "hooks", "pre-push");
      script(hook, "exit 1");
      const remote = await remoteMain(fx);
      const first = await pm(fx, APPLY);
      assert.equal(first.by["post-merge-push"]?.verdict, "ERROR", first.stdout);
      assert.equal(first.by["post-merge-commit"].verdict, "PASS");
      const sha = await rev(fx, "HEAD");
      rmSync(hook);
      if (another) await releaseLater(fx, { "CHANGELOG.md": `${LATER_CL}\n- and another\n` });
      const r = await pm(fx, APPLY);
      if (another) {
        assertAdoptFail(r, "CHANGELOG.md", /^changed upstream after the merge$/);
        assert.equal(await remoteMain(fx), remote);
        assert.equal(await readRecord(fx.root, N), null);
      } else {
        assert.equal(r.by["post-merge-push"].message, `pushed ${sha.slice(0, 7)} to ${fx.bare} refs/heads/main`);
        assert.equal(r.by["post-merge-record"].verdict, "PASS", r.stdout);
      }
    });
  }
});

test("SUPERSEDED: a later release removed the file, and so did HEAD; the destination must have removed it too", async () => {
  for (const mono of [false, true]) {
    await withFixture({ key: "registered", mono, upstream: { "metadata/x-1.png": null } }, async (fx) => {
      const at = (/** @type {string} */ p) => (mono ? `extensions/${NAME}/${p}` : p);
      await commit(fx.top, { [at("CHANGELOG.md")]: POST_CL, ...(mono ? { "metadata/x-1.png": PRE_PNG } : {}) }, "adopted by hand");
      await g(fx.top, ["push", "-q", "origin", "main"]);
      await g(fx.top, ["rm", "-q", at("metadata/x-1.png")]);
      await g(fx.top, ["commit", "-q", "-m", "drop the screenshot"]);
      const first = await pm(fx, APPLY);
      assert.equal(fileRow(first, "metadata/x-1.png").outcome, "SUPERSEDED", first.stdout);
      assertNoRecord(first, `not complete: ${fx.bare} refs/heads/main still holds ${at("metadata/x-1.png")}, which a later release removed`);
      await g(fx.top, ["push", "-q", "origin", "main"]);
      assert.equal((await pm(fx, APPLY)).by["post-merge-record"].verdict, "PASS");
    });
  }
});

test("not SUPERSEDED: HEAD at raycastbot's rewrite but behind the later release, a symlink on disk, or an unpublished extension → FAIL, no record", async () => {
  await withFixture({ key: "registered", upstream: { "CHANGELOG.md": LATER_CL } }, async (fx) => {
    await commit(fx.top, { "CHANGELOG.md": POST_CL, "metadata/x-1.png": POST_PNG }, "adopted by hand");
    assertAdoptFail(await pm(fx, APPLY), "CHANGELOG.md", /^changed upstream after the merge$/);
    await commit(fx.top, { "CHANGELOG.md": LATER_CL }, "sync with published");
    rmSync(join(fx.top, "CHANGELOG.md"));
    symlinkSync("elsewhere.md", join(fx.top, "CHANGELOG.md"));
    assertAdoptFail(await pm(fx, APPLY), "CHANGELOG.md", /is a symlink/);
    assert.equal(await readRecord(fx.root, N), null);
  });
  await withFixture({ key: "registered" }, async (fx) => {
    await g(fx.top, ["rm", "-q", "CHANGELOG.md", "metadata/x-1.png"]);
    await g(fx.top, ["commit", "-q", "-m", "drop both"]);
    _setUpstreamForTests({ url: fx.up.url, probe: async () => false });
    assertAdoptFail(await pm(fx, APPLY), "CHANGELOG.md", /^changed upstream after the merge$/);
    assert.equal(await readRecord(fx.root, N), null);
  });
});

test("post-merge-adopt: head = post → ALREADY, and nothing to commit", async () => {
  await withFixture({}, async (fx) => {
    await commit(fx.top, { "CHANGELOG.md": POST_CL, "metadata/x-1.png": POST_PNG }, "adopted by hand");
    const r = await pm(fx);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.by["post-merge-adopt"].message, "0 to adopt, 0 to stamp, 2 already adopted");
    assert.equal(fileRow(r, "CHANGELOG.md").outcome, "ALREADY");
    assert.equal(r.by["post-merge-signing"].message, "nothing to commit");
    assert.equal(r.by["post-merge-commit"].message, "nothing to commit");
  });
});

test("post-merge-adopt: ADOPT with index = pre and work = pre", async () => {
  await withFixture({}, async (fx) => {
    const r = await pm(fx);
    assert.equal(fileRow(r, "CHANGELOG.md").outcome, "ADOPT");
    assert.equal(fileRow(r, "CHANGELOG.md").work, blobId(Buffer.from(PRE_CL)));
  });
});

test("post-merge-adopt: ADOPT with index = pre and work = post", async () => {
  await withFixture({}, async (fx) => {
    write(fx.top, { "CHANGELOG.md": POST_CL });
    const r = await pm(fx);
    assert.equal(fileRow(r, "CHANGELOG.md").outcome, "ADOPT");
    assert.equal(fileRow(r, "CHANGELOG.md").work, blobId(Buffer.from(POST_CL)));
  });
});

test("post-merge-adopt: ADOPT with index = post and work = post", async () => {
  await withFixture({}, async (fx) => {
    write(fx.top, { "CHANGELOG.md": POST_CL });
    await g(fx.top, ["add", "CHANGELOG.md"]);
    const r = await pm(fx);
    assert.equal(fileRow(r, "CHANGELOG.md").outcome, "ADOPT");
    assert.equal(fileRow(r, "CHANGELOG.md").index, blobId(Buffer.from(POST_CL)));
  });
});

test("post-merge-adopt: index = post with work = pre (a deliberate unstaged revert) → FAIL", async () => {
  await withFixture({}, async (fx) => {
    write(fx.top, { "CHANGELOG.md": POST_CL });
    await g(fx.top, ["add", "CHANGELOG.md"]);
    write(fx.top, { "CHANGELOG.md": PRE_CL });
    assertAdoptFail(await pm(fx), "CHANGELOG.md", /^changed here since the merge: head 100644 [0-9a-f]{7}, index 100644 [0-9a-f]{7}, work 100644 [0-9a-f]{7}; adopt the published file by hand$/);
  });
});

test("post-merge-adopt: STAMP with an unstaged new top entry", async () => {
  await withFixture({}, async (fx) => {
    write(fx.top, { "CHANGELOG.md": PRE_CL.replace("## [Initial", `${NEW_ENTRY}## [Initial`) });
    const r = await pm(fx);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(fileRow(r, "CHANGELOG.md").outcome, "STAMP");
  });
});

test("post-merge-adopt: STAMP on a re-run (stamped once, unstamped absent, index = pre)", async () => {
  await withFixture({}, async (fx) => {
    write(fx.top, { "CHANGELOG.md": POST_CL.replace("## [Initial", `${NEW_ENTRY}## [Initial`) });
    const r = await pm(fx);
    assert.equal(fileRow(r, "CHANGELOG.md").outcome, "STAMP");
  });
});

test("post-merge-adopt: HEAD at a third blob → FAIL changed here since the merge", async () => {
  await withFixture({}, async (fx) => {
    await commit(fx.top, { "CHANGELOG.md": `${PRE_CL}- Another line\n` }, "a later local edit");
    assertAdoptFail(await pm(fx), "CHANGELOG.md", /^changed here since the merge: head 100644 [0-9a-f]{7}, index 100644 [0-9a-f]{7}, work 100644 [0-9a-f]{7}; adopt/);
  });
});

test("post-merge-adopt: an executable bit on the work file → FAIL (neither ADOPT nor STAMP overwrites it)", async () => {
  await withFixture({}, async (fx) => {
    chmodSync(join(fx.top, "CHANGELOG.md"), 0o755);
    assertAdoptFail(await pm(fx), "CHANGELOG.md", /work 100755 /);
  });
});

test("post-merge-adopt: the work mode follows git (owner execute bit only), so group/other execute bits stay 100644", async () => {
  await withFixture({}, async (fx) => {
    chmodSync(join(fx.top, "CHANGELOG.md"), 0o654);
    const r = await pm(fx);
    assert.equal(fileRow(r, "CHANGELOG.md").outcome, "ADOPT", r.stdout);
  });
});

test("post-merge-adopt: an unreadable work file is ERROR git, and every check id is still reported", async () => {
  await withFixture({}, async (fx) => {
    chmodSync(join(fx.top, "CHANGELOG.md"), 0o000);
    try {
      const r = await pm(fx);
      assert.equal(r.code, 2);
      const err = stepError(r, "post-merge-adopt", "git");
      assert.match(err.message, /CHANGELOG\.md/);
      assertNotReached(r.by, STEPS.slice(3), "post-merge-adopt did not pass");
    } finally {
      chmodSync(join(fx.top, "CHANGELOG.md"), 0o644);
    }
  });
});

test("post-merge-adopt: a symlink, or a symlinked parent directory → FAIL", async () => {
  await withFixture({}, async (fx) => {
    rmSync(join(fx.top, "metadata", "x-1.png"));
    symlinkSync("../CHANGELOG.md", join(fx.top, "metadata", "x-1.png"));
    assertAdoptFail(await pm(fx), "metadata/x-1.png", /^metadata\/x-1\.png is a symlink; rx adopts only regular files$/);
  });
  await withFixture({}, async (fx) => {
    renameSync(join(fx.top, "metadata"), join(fx.top, "real-metadata"));
    symlinkSync("real-metadata", join(fx.top, "metadata"));
    assertAdoptFail(await pm(fx), "metadata/x-1.png", /parent directory metadata is a symlink/);
  });
});

test("post-merge-adopt: a git filter on the path → FAIL", async () => {
  await withFixture({}, async (fx) => {
    write(fx.top, { ".gitattributes": "CHANGELOG.md filter=upper\n" });
    await g(fx.top, ["config", "filter.upper.clean", "tr a-z A-Z"]);
    assertAdoptFail(await pm(fx), "CHANGELOG.md", /^CHANGELOG\.md has a git filter or line-ending conversion \(gitattributes or core\.autocrlf\); adopt it by hand$/);
  });
});

test("post-merge-adopt: raycastbot changed a PNG's pixels → FAIL", async () => {
  const changed = png([10, 20, 30, 255]);
  await withFixture({ post: { "metadata/x-1.png": changed } }, async (fx) => {
    assertAdoptFail(await pm(fx), "metadata/x-1.png", /^raycastbot changed the pixels of metadata\/x-1\.png$/);
  });
});

test("post-merge-adopt: a PNG raycastbot added (pre absent) is ADOPT when it decodes", async () => {
  await withFixture({ post: { "metadata/x-2.png": POST_PNG }, bot: [{ path: "CHANGELOG.md", status: "modified" }, { path: "metadata/x-2.png", status: "added" }] }, async (fx) => {
    const r = await pm(fx);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(fileRow(r, "metadata/x-2.png").outcome, "ADOPT");
    assert.equal(fileRow(r, "metadata/x-2.png").pre, null);
    assert.match(r.by["post-merge-rewrites"].details.find((/** @type {any} */ d) => d.file === "metadata/x-2.png").text, /^new → [0-9a-f]{7}$/);
  });
});

test("post-merge-adopt: a PNG raycastbot added that does not decode → FAIL", async () => {
  // Well-formed chunks (readPngInfo accepts it) around an IDAT that does not inflate: only the
  // decode can catch it.
  const ihdr = readChunks(POST_PNG)[0].data;
  const broken = Buffer.concat([PNG_SIGNATURE, buildChunk("IHDR", ihdr), buildChunk("IDAT", Buffer.from("not deflate data")), buildChunk("IEND", Buffer.alloc(0))]);
  await withFixture({ post: { "metadata/x-2.png": broken }, bot: [{ path: "CHANGELOG.md", status: "modified" }, { path: "metadata/x-2.png", status: "added" }] }, async (fx) => {
    const r = await pm(fx);
    assertAdoptFail(r, "metadata/x-2.png", /^metadata\/x-2\.png: /);
    assert.equal(fileRow(r, "metadata/x-2.png").pre, null);
  });
});

test("post-merge-adopt: a merge in progress → FAIL", async () => {
  await withFixture({}, async (fx) => {
    writeFileSync(join(fx.top, ".git", "MERGE_HEAD"), `${(await g(fx.top, ["rev-parse", "HEAD"])).stdout}\n`);
    const r = await pm(fx);
    assert.equal(r.by["post-merge-adopt"].verdict, "FAIL");
    assert.equal(r.by["post-merge-adopt"].message, "a merge is in progress; finish it first");
    assertNotReached(r.by, STEPS.slice(3), "post-merge-adopt did not pass");
  });
});

test("post-merge-adopt: a detached HEAD → FAIL", async () => {
  await withFixture({}, async (fx) => {
    await g(fx.top, ["checkout", "-q", "--detach"]);
    const r = await pm(fx);
    assert.equal(r.by["post-merge-adopt"].verdict, "FAIL");
    assert.equal(r.by["post-merge-adopt"].message, "HEAD is detached; check out the branch to clean up");
  });
});

// ---- post-merge-signing ------------------------------------------------------------------------

test("post-merge-signing: --dry-run with no key → WARN would create, and no file is created", async () => {
  await withFixture({}, async (fx) => {
    const r = await pm(fx);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.by["post-merge-signing"].verdict, "WARN");
    assert.equal(r.by["post-merge-signing"].message, `would create the rx signing key at ${signingKeyPaths().privateKey}`);
    assert.equal(r.by["post-merge-commit"].verdict, "PASS");
    assert.deepEqual(r.data.signingKey, { path: signingKeyPaths().privateKey, created: false, registered: null });
    assert.equal(existsSync(join(fx.dir, "config")), false);
    assert.ok(!fx.calls.includes("user"), "no registration lookup for a key that does not exist");
  });
});

test("post-merge-signing: a key GitHub does not list → FAIL with the two gh commands and the allowed-signers line", async () => {
  await withFixture({ key: "unregistered" }, async (fx) => {
    await g(fx.top, ["config", "user.email", "me@example.com"]);
    const r = await pm(fx);
    assert.equal(r.code, 1);
    assert.equal(r.by["post-merge-signing"].verdict, "FAIL");
    assert.equal(r.by["post-merge-signing"].message, "the rx signing key is not registered on GitHub as a signing key; run these yourself in a terminal (an agent cannot: the first is interactive, and rx guard blocks commands that name the key's path)");
    assert.deepEqual(r.by["post-merge-signing"].details.map((/** @type {any} */ d) => d.text), [
      "gh auth refresh -h github.com -s admin:ssh_signing_key",
      `gh ssh-key add ${signingKeyPaths().publicKey} --type signing --title "rx post-merge signing"`,
      `optional, so git log --show-signature verifies it locally: add "me@example.com ${fx.publicKey}" to the file gpg.ssh.allowedSignersFile names`,
    ]);
    assertNotReached(r.by, STEPS.slice(4), "post-merge-signing did not pass");
  });
});

test("signing-key: one of the two key files missing → ERROR signing-key", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    rmSync(signingKeyPaths().publicKey);
    const r = await pm(fx);
    assert.equal(r.code, 2);
    const err = stepError(r, "post-merge-signing", "signing-key");
    assert.match(err.message, /fix or remove it by hand/);
    assertNotReached(r.by, STEPS.slice(4), "post-merge-signing did not pass");
  });
});

// ---- without --dry-run: Sign, Install, push -----------------------------------------------------

const APPLY = [String(N)];
const STAMPED_DISK = PRE_CL.replace("## [Initial", `${NEW_ENTRY}## [Initial`).replace("[Initial Version] - {PR_MERGE_DATE}", "[Initial Version] - 2026-11-21");

/** @param {{ top: string }} fx @param {string} rev */
const rev = async (fx, rev) => (await g(fx.top, ["rev-parse", rev])).stdout;
/** @param {{ bare: string }} fx */
const remoteMain = async (fx) => (await g(fx.bare, ["rev-parse", "refs/heads/main"])).stdout;
/** The parts of a snapshot that must stay byte-identical when objects may be added. @param {string} top */
async function checkout(top) {
  const { objects: _objects, ...rest } = await snapshot(top);
  return rest;
}
/** What a finished install leaves: HEAD's tree, the index entries, the adopted files' bytes. @param {{ top: string }} fx */
async function endState(fx) {
  return {
    tree: await rev(fx, "HEAD^{tree}"),
    index: (await g(fx.top, ["ls-files", "-s"])).stdout,
    disk: ["CHANGELOG.md", "metadata/x-1.png"].map((p) => readFileSync(join(fx.top, p)).toString("base64")),
  };
}
/** @param {string} path @param {string} body */
function script(path, body) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

test("apply: the commit is rx-signed and verifies despite a broken gpg.ssh.program and another user.signingkey; the push sends no tag and moves no tracking ref", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    script(join(fx.dir, "broken-signer"), "exit 1");
    await g(fx.top, ["config", "gpg.ssh.program", join(fx.dir, "broken-signer")]);
    await g(fx.top, ["config", "user.signingkey", join(fx.dir, "not-a-key")]);
    await g(fx.top, ["config", "gpg.format", "openpgp"]);
    await g(fx.top, ["tag", "-a", "v1", "-m", "a local tag"]);
    await g(fx.top, ["config", "push.followTags", "true"]);
    const oldHead = await rev(fx, "HEAD");
    const tracking = await rev(fx, "refs/remotes/origin/main");

    const r = await pm(fx, APPLY);
    assert.equal(r.code, 0, r.stdout);
    const sha = await rev(fx, "HEAD");
    assert.equal(r.data.commit, sha);
    assert.equal(r.by["post-merge-commit"].message, `committed ${sha.slice(0, 7)} on main: 2 file(s)`);
    assert.deepEqual(r.by["post-merge-commit"].details.map((/** @type {any} */ d) => [d.file, d.text]), [["CHANGELOG.md", "ADOPT"], ["metadata/x-1.png", "ADOPT"]]);
    assert.equal(r.by["post-merge-push"].message, `pushed ${sha.slice(0, 7)} to ${fx.bare} refs/heads/main`);
    assert.deepEqual(r.data.pushed, { remote: "origin", branch: "refs/heads/main" });
    assert.equal(await rev(fx, "HEAD^"), oldHead);
    assert.equal((await g(fx.top, ["log", "-1", "--format=%s"])).stdout, `Adopt raycastbot's merge-time rewrites of #${N}`);
    assert.equal((await g(fx.top, ["cat-file", "blob", "HEAD:CHANGELOG.md"])).stdout, POST_CL.replace(/\n$/, ""));
    assert.equal(blobId(readFileSync(join(fx.top, "metadata", "x-1.png"))), blobId(POST_PNG));

    const allowed = join(fx.dir, "allowed_signers");
    writeFileSync(allowed, `fixture@example.com ${fx.publicKey}\n`);
    const verify = await g(fx.top, ["-c", `gpg.ssh.allowedSignersFile=${allowed}`, "-c", "gpg.ssh.program=ssh-keygen", "verify-commit", sha], { allowFail: true });
    assert.equal(verify.code, 0, verify.stderr);

    assert.equal(await remoteMain(fx), sha);
    assert.equal((await g(fx.bare, ["tag", "-l"])).stdout, "", "no tag was sent");
    // rx moves no remote-tracking ref itself. Some git versions (Homebrew's on GitHub's runners, not
    // Apple's 2.54) update it to the pushed commit when the push URL is the remote's own URL; that
    // records where the remote now is. Anything else would be wrong.
    const after = await rev(fx, "refs/remotes/origin/main");
    assert.ok(after === tracking || after === sha, `the tracking ref is unchanged or at the pushed commit, not ${after}`);
  });
});

test("apply: a signing failure is ERROR git and leaves the working tree, the index and every ref byte-identical", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const before = await checkout(fx.top);
    _setBeforeSignForTests(() => writeFileSync(signingKeyPaths().privateKey, "not a key\n"));
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 2);
    const err = stepError(r, "post-merge-commit", "git");
    assert.match(err.message, /commit-tree/);
    assertNotReached(r.by, ["post-merge-push"], "post-merge-commit did not pass");
    assert.deepEqual(await checkout(fx.top), before);
  });
});

test("apply: a dirty tree is preserved: staged, unstaged and untracked work stay exactly so", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    write(fx.top, { "src/staged.ts": "export const staged = 1;\n" });
    await g(fx.top, ["add", "src/staged.ts"]);
    write(fx.top, { "src/index.tsx": "// an unstaged edit\n", "notes.txt": "untracked\n" });
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 0, r.stdout);
    assert.equal((await g(fx.top, ["diff", "--cached", "--name-only"])).stdout, "src/staged.ts");
    assert.equal((await g(fx.top, ["diff", "--name-only"])).stdout, "src/index.tsx");
    assert.equal((await g(fx.top, ["ls-files", "--others", "--exclude-standard"])).stdout, "notes.txt");
    assert.equal((await g(fx.top, ["ls-tree", "--name-only", "HEAD", "src/"])).stdout, "src/index.tsx");
    assert.equal(readFileSync(join(fx.top, "src", "index.tsx"), "utf8"), "// an unstaged edit\n");
    // Exact bytes, not just paths: the staged blob, the staged file on disk, the untracked file.
    assert.equal((await g(fx.top, ["cat-file", "blob", ":src/staged.ts"])).stdout, "export const staged = 1;");
    assert.equal((await g(fx.top, ["rev-parse", ":src/staged.ts"])).stdout, blobId(Buffer.from("export const staged = 1;\n")));
    assert.equal(readFileSync(join(fx.top, "src", "staged.ts"), "utf8"), "export const staged = 1;\n");
    assert.equal(readFileSync(join(fx.top, "notes.txt"), "utf8"), "untracked\n");
    assert.equal((await g(fx.top, ["rev-parse", ":src/index.tsx"])).stdout, blobId(Buffer.from(PRE["src/index.tsx"])), "the unstaged edit stays out of the index");
  });
});

test("apply: STAMP commits post exactly, stages post, and keeps the new entry unstaged on disk with the heading stamped", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    write(fx.top, { "CHANGELOG.md": PRE_CL.replace("## [Initial", `${NEW_ENTRY}## [Initial`) });
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(fileRow(r, "CHANGELOG.md").outcome, "STAMP");
    assert.equal((await g(fx.top, ["rev-parse", "HEAD:CHANGELOG.md"])).stdout, blobId(Buffer.from(POST_CL)));
    assert.equal((await g(fx.top, ["rev-parse", ":CHANGELOG.md"])).stdout, blobId(Buffer.from(POST_CL)));
    assert.equal(readFileSync(join(fx.top, "CHANGELOG.md"), "utf8"), STAMPED_DISK);
    assert.equal((await g(fx.top, ["diff", "--name-only"])).stdout, "CHANGELOG.md");
  });
});

test("apply: a run stopped at install step 3, 4, 5 or 6 converges on re-run to the uninterrupted end state", async () => {
  const stamp = (/** @type {any} */ fx) => write(fx.top, { "CHANGELOG.md": PRE_CL.replace("## [Initial", `${NEW_ENTRY}## [Initial`) });
  const expected = await withFixture({ key: "registered" }, async (fx) => {
    stamp(fx);
    assert.equal((await pm(fx, APPLY)).code, 0);
    return endState(fx);
  });
  for (const step of /** @type {const} */ ([3, 4, 5, 6])) {
    await withFixture({ key: "registered" }, async (fx) => {
      stamp(fx);
      _setInstallStopForTests(step);
      const first = await rx(["post-merge", ...APPLY, "--json"], { cwd: fx.root });
      assert.equal(first.code, 2, `step ${step}: ${first.stdout}`);
      _setInstallStopForTests(null);
      const lock = join(fx.top, ".git", "index.lock");
      // A killed run leaves git's lock behind until step 5 renames it; the user removes it.
      assert.equal(existsSync(lock), step !== 6, `step ${step}: index.lock`);
      rmSync(lock, { force: true });
      const again = await pm(fx, APPLY);
      assert.equal(again.code, 0, `step ${step}: ${again.stdout}`);
      assert.deepEqual(await endState(fx), expected, `step ${step}`);
    });
  }
});

test("apply: a failure rx catches during install removes its lock and is ERROR git; the index is unchanged", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const index = readFileSync(join(fx.top, ".git", "index"));
    _setInstallStopForTests(4, () => { throw new Error("disk full (test)"); });
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 2);
    assert.match(stepError(r, "post-merge-commit", "git").message, /^git: install failed before writing any file: disk full/);
    assert.equal(existsSync(join(fx.top, ".git", "index.lock")), false);
    assert.ok(readFileSync(join(fx.top, ".git", "index")).equals(index));
    assert.equal(readdirSync(join(fx.top, ".git")).filter((n) => n.startsWith("rx-post-merge-")).length, 0);
  });
});

test("apply: an existing index.lock → FAIL, nothing written, and the lock is left alone", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const lock = join(realpathSync(fx.top), ".git", "index.lock");
    writeFileSync(lock, "held by someone else\n");
    const before = await checkout(fx.top);
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 1);
    assert.equal(r.by["post-merge-commit"].verdict, "FAIL");
    assert.equal(r.by["post-merge-commit"].message, `another git process holds the index lock (${lock}); run again when it finishes`);
    assertNotReached(r.by, ["post-merge-push"], "post-merge-commit did not pass");
    assert.equal(readFileSync(lock, "utf8"), "held by someone else\n");
    assert.deepEqual(await checkout(fx.top), before);
  });
});

test("apply: a change between validation and install → FAIL, nothing written", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const head = await rev(fx, "HEAD");
    const index = readFileSync(join(fx.top, ".git", "index"));
    _setInstallStopForTests("before-1", () => write(fx.top, { "CHANGELOG.md": `${PRE_CL}- an edit while rx ran\n` }));
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 1);
    assert.equal(r.by["post-merge-commit"].message, "CHANGELOG.md changed while rx ran; nothing was written");
    assert.equal(await rev(fx, "HEAD"), head);
    assert.ok(readFileSync(join(fx.top, ".git", "index")).equals(index));
    assert.equal(readFileSync(join(fx.top, "metadata", "x-1.png")).equals(PRE_PNG), true);
    assert.equal(existsSync(join(fx.top, ".git", "index.lock")), false);
  });
});

test("apply: update-ref refuses when the branch moved → FAIL", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    _setInstallStopForTests(6, async () => {
      const moved = (await g(fx.top, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "moved meanwhile"])).stdout;
      await g(fx.top, ["update-ref", "refs/heads/main", moved]);
    });
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 1);
    assert.equal(r.by["post-merge-commit"].message, "main moved while rx ran");
    assert.equal((await g(fx.top, ["log", "-1", "--format=%s"])).stdout, "moved meanwhile");
  });
});

test("apply: update-ref failing on a held ref lock, with the ref unmoved, is ERROR git, not the moved FAIL", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const head = await rev(fx, "HEAD");
    const refLock = join(fx.top, ".git", "refs", "heads", "main.lock");
    _setInstallStopForTests(6, () => writeFileSync(refLock, ""));
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 2, r.stdout);
    const err = stepError(r, "post-merge-commit", "git");
    assert.match(JSON.stringify(err), /update-ref refs\/heads\/main failed: .*main\.lock/);
    assert.ok(!r.json.results.some((/** @type {any} */ x) => x.message === "main moved while rx ran"));
    assert.equal(await rev(fx, "HEAD"), head);
    rmSync(refLock);
  });
});

test("apply: a failure after the first file is written names it, removes the lock, keeps the index; a re-run converges", async () => {
  const expected = await withFixture({ key: "registered" }, async (fx) => {
    assert.equal((await pm(fx, APPLY)).code, 0);
    return endState(fx);
  });
  await withFixture({ key: "registered" }, async (fx) => {
    const index = readFileSync(join(fx.top, ".git", "index"));
    _setInstallStopForTests(4, (path) => { if (path === "metadata/x-1.png") throw new Error("disk full (test)"); });
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 2);
    const err = stepError(r, "post-merge-commit", "git");
    assert.match(err.message, /^git: install failed after writing CHANGELOG\.md \(.*\): disk full \(test\)$/);
    assert.equal(existsSync(join(fx.top, ".git", "index.lock")), false);
    assert.ok(readFileSync(join(fx.top, ".git", "index")).equals(index));
    assert.equal(readFileSync(join(fx.top, "CHANGELOG.md"), "utf8"), POST_CL);

    _setInstallStopForTests(null);
    const again = await pm(fx, APPLY);
    assert.equal(again.code, 0, again.stdout);
    assert.deepEqual(await endState(fx), expected);
  });
});

test("apply: signing does not ask an SSH agent: a socket that never answers does not stall the commit", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const socketPath = join(fx.dir, "agent.sock");
    /** @type {Set<import("node:net").Socket>} */
    const held = new Set();
    const server = createServer((s) => held.add(s)); // accepts, never answers
    await new Promise((ok) => server.listen(socketPath, () => ok(undefined)));
    process.env.SSH_AUTH_SOCK = socketPath;
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    try {
      const bound = new Promise((_, no) => { timer = setTimeout(() => no(new Error("the signed commit did not finish within 20 s")), 20_000); });
      const r = /** @type {any} */ (await Promise.race([pm(fx, APPLY), bound]));
      assert.equal(r.code, 0, r.stdout);
      assert.equal(r.by["post-merge-commit"].verdict, "PASS");
    } finally {
      clearTimeout(timer);
      delete process.env.SSH_AUTH_SOCK;
      for (const s of held) s.destroy();
      await new Promise((ok) => server.close(() => ok(undefined)));
    }
  });
});

test("apply, push: other unpushed commits, a remote that moved, two push URLs → WARN; no upstream → N/A; nothing is pushed", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    await commit(fx.top, { "src/other.ts": "export {};\n" }, "unpushed work");
    const remote = await remoteMain(fx);
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.by["post-merge-push"].verdict, "WARN");
    assert.equal(r.by["post-merge-push"].message, "main has 1 other unpushed commit(s); not pushed, so nothing else leaves without you");
    assert.equal(await remoteMain(fx), remote);
    assert.equal(r.data.pushed, null);
  });
  await withFixture({ key: "registered" }, async (fx) => {
    const other = join(fx.dir, "other");
    await g(fx.dir, ["clone", "-q", fx.bare, other]);
    const moved = await commit(other, { "elsewhere.txt": "x\n" }, "pushed from elsewhere");
    await g(other, ["push", "-q", "origin", "main"]);
    const r = await pm(fx, APPLY);
    assert.equal(r.by["post-merge-push"].verdict, "WARN");
    assert.equal(r.by["post-merge-push"].message, "origin refs/heads/main has moved past this branch; not pushed");
    assert.equal(await remoteMain(fx), moved);
  });
  await withFixture({ key: "registered" }, async (fx) => {
    await g(fx.top, ["remote", "set-url", "--add", "--push", "origin", fx.bare]);
    await g(fx.top, ["remote", "set-url", "--add", "--push", "origin", join(fx.dir, "elsewhere.git")]);
    const remote = await remoteMain(fx);
    const r = await pm(fx, APPLY);
    assert.equal(r.by["post-merge-push"].verdict, "WARN");
    assert.equal(r.by["post-merge-push"].message, "origin pushes to 2 URLs; not pushed");
    assert.equal(await remoteMain(fx), remote);
  });
  await withFixture({ key: "registered", remote: false }, async (fx) => {
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.by["post-merge-commit"].verdict, "PASS");
    assert.equal(r.by["post-merge-push"].verdict, "N/A");
    assert.equal(r.by["post-merge-push"].message, "main has no upstream branch, and no other local main or master tracks a remote; push it yourself");
  });
});

test("post-merge-push: a local feature branch with no upstream names the two commands that land it on the mirror's main, and they do", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    await g(fx.top, ["switch", "-q", "-c", "feature/x"]);
    await commit(fx.top, { "src/release.ts": "export {};\n" }, "release work");
    const remote = await remoteMain(fx);
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.by["post-merge-commit"].verdict, "PASS");
    const push = r.by["post-merge-push"];
    assert.equal(push.verdict, "N/A");
    const cmd = "git push origin refs/heads/feature/x:refs/heads/main && git fetch . refs/heads/feature/x:refs/heads/main";
    assert.equal(push.message, `feature/x has no upstream branch; not pushed. To land it on origin's main (2 commit(s) ahead of local main; the push sends only those origin lacks): ${cmd}`);
    assert.deepEqual(push.details.map((/** @type {any} */ d) => d.text.slice(8)), ["Adopt raycastbot's merge-time rewrites of #" + N, "release work"]);
    assert.equal(await remoteMain(fx), remote, "rx itself pushes nothing");

    await g(fx.top, ["push", "-q", "origin", "refs/heads/feature/x:refs/heads/main"]);
    await g(fx.top, ["fetch", "-q", ".", "refs/heads/feature/x:refs/heads/main"]);
    const head = await rev(fx, "HEAD");
    assert.equal(await remoteMain(fx), head);
    assert.equal(await rev(fx, "main"), head);

    // Run again once landed: local main now holds the whole branch, so nothing is ahead of it.
    const again = await pm(fx, APPLY);
    assert.equal(again.by["post-merge-push"].verdict, "N/A");
    assert.equal(again.by["post-merge-push"].message, `feature/x has no upstream branch; not pushed. To land it on origin's main (0 commit(s) ahead of local main; the push sends only those origin lacks): ${cmd}`);
    assert.deepEqual(again.by["post-merge-push"].details, []);
  });
  await withFixture({ key: "registered" }, async (fx) => {
    await g(fx.top, ["switch", "-q", "-c", "feature/x"]);
    const tree = await rev(fx, "main^{tree}");
    const moved = (await g(fx.top, ["commit-tree", tree, "-p", "main", "-m", "main moved"])).stdout;
    await g(fx.top, ["update-ref", "refs/heads/main", moved]);
    const r = await pm(fx, APPLY);
    assert.equal(r.by["post-merge-push"].verdict, "N/A");
    assert.equal(r.by["post-merge-push"].message, "feature/x has no upstream branch, and main has commits it lacks; push it yourself");
  });
  // A leading "+" in a refspec means force; a branch may legally start with one.
  await withFixture({ key: "registered" }, async (fx) => {
    await g(fx.top, ["switch", "-q", "-c", "+release"]);
    const r = await pm(fx, APPLY);
    assert.match(r.by["post-merge-push"].message, / git push origin refs\/heads\/\+release:refs\/heads\/main && git fetch \. refs\/heads\/\+release:refs\/heads\/main$/);
  });
  // Under --dry-run the cleanup commit does not exist yet: no command to run now.
  await withFixture({ key: "registered" }, async (fx) => {
    await g(fx.top, ["switch", "-q", "-c", "feature/x"]);
    const r = await pm(fx);
    const push = r.by["post-merge-push"];
    assert.equal(push.verdict, "N/A");
    assert.equal(push.message, "feature/x has no upstream branch; would not push. Once rx post-merge without --dry-run has made the cleanup commit, it prints the commands that land the branch on origin's main (1 commit(s) ahead of local main, the cleanup commit included)");
    assert.equal(push.details[0].text, "planned Adopt raycastbot's merge-time rewrites of #" + N);
  });
});

/** Three bare clones of the fixture's remote, all at the cleanup parent. @param {{ dir: string, bare: string }} fx */
async function threeRemotes(fx) {
  /** @type {string[]} */
  const out = [];
  for (const n of ["a", "b", "c"]) {
    const p = join(fx.dir, `${n}.git`);
    await g(fx.dir, ["clone", "-q", "--bare", fx.bare, p]);
    out.push(p);
  }
  return out;
}

test("apply, push: a pushInsteadOf rule that rewrites the push URL → WARN, and no repository moves", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const [a, b, c] = await threeRemotes(fx);
    await g(fx.top, ["config", "remote.origin.pushurl", a]);
    await g(fx.top, ["config", `url.${b}.insteadOf`, a]);
    await g(fx.top, ["config", `url.${c}.pushInsteadOf`, b]);
    const before = await Promise.all([a, b, c, fx.bare].map((p) => g(p, ["rev-parse", "refs/heads/main"]).then((x) => x.stdout)));
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.by["post-merge-commit"].verdict, "PASS");
    assert.equal(r.by["post-merge-push"].verdict, "WARN");
    assert.equal(r.by["post-merge-push"].message, `a pushInsteadOf rule rewrites ${b}; not pushed`);
    const after = await Promise.all([a, b, c, fx.bare].map((p) => g(p, ["rev-parse", "refs/heads/main"]).then((x) => x.stdout)));
    assert.deepEqual(after, before);
  });
});

test("apply, push: a plain insteadOf alone still pushes, into the repository ls-remote read", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const [a, b] = await threeRemotes(fx);
    await g(fx.top, ["config", "remote.origin.pushurl", a]);
    await g(fx.top, ["config", `url.${b}.insteadOf`, a]);
    const aBefore = (await g(a, ["rev-parse", "refs/heads/main"])).stdout;
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 0, r.stdout);
    const sha = await rev(fx, "HEAD");
    assert.equal(r.by["post-merge-push"].message, `pushed ${sha.slice(0, 7)} to ${b} refs/heads/main`);
    assert.equal((await g(b, ["rev-parse", "refs/heads/main"])).stdout, sha);
    assert.equal((await g(a, ["rev-parse", "refs/heads/main"])).stdout, aBefore);
  });
});

test("apply, push: a push URL that could name a remote → WARN, and no ref moves anywhere", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const [x, y, z] = await threeRemotes(fx);
    await g(fx.top, ["config", "remote.origin.pushurl", "backup"]);
    await g(fx.top, ["remote", "add", "backup", x]);
    await g(fx.top, ["config", "--add", "remote.backup.pushurl", y]);
    await g(fx.top, ["config", "--add", "remote.backup.pushurl", z]);
    const repos = [fx.bare, x, y, z];
    const before = await Promise.all(repos.map((p) => g(p, ["rev-parse", "refs/heads/main"]).then((r) => r.stdout)));
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.by["post-merge-commit"].verdict, "PASS");
    assert.equal(r.by["post-merge-push"].verdict, "WARN");
    assert.equal(r.by["post-merge-push"].message, "backup could name a remote; not pushed");
    assert.deepEqual(await Promise.all(repos.map((p) => g(p, ["rev-parse", "refs/heads/main"]).then((r) => r.stdout))), before);
  });
});

test("apply, push: an absolute-path pushurl and a file:// pushurl still push", async () => {
  for (const form of /** @type {const} */ (["absolute", "file"])) {
    await withFixture({ key: "registered" }, async (fx) => {
      const [d] = await threeRemotes(fx);
      const url = form === "absolute" ? d : `file://${d}`;
      await g(fx.top, ["config", "remote.origin.pushurl", url]);
      const r = await pm(fx, APPLY);
      assert.equal(r.code, 0, r.stdout);
      const sha = await rev(fx, "HEAD");
      assert.equal(r.by["post-merge-push"].message, `pushed ${sha.slice(0, 7)} to ${url} refs/heads/main`, form);
      assert.equal((await g(d, ["rev-parse", "refs/heads/main"])).stdout, sha, form);
    });
  }
});

test("unambiguousUrl: scheme URLs, scp-style and absolute paths go on; anything a remote name could be does not", () => {
  for (const ok of ["https://github.com/o/r.git", "ssh://git@github.com/o/r.git", "file:///tmp/r.git", "git@github.com:o/r.git", "/tmp/r.git"]) assert.equal(unambiguousUrl(ok), true, ok);
  for (const no of ["backup", "origin", "../r.git", "r.git", "dir/r.git", "./r", "a/b@c:d"]) assert.equal(unambiguousUrl(no), false, no);
});

test("apply, push retry: a refused push leaves the commit; a re-run pushes it; an amended cleanup commit is WARN and not pushed", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const hook = join(fx.top, ".git", "hooks", "pre-push");
    script(hook, "echo 'rejected by the test hook' >&2\nexit 1");
    const remote = await remoteMain(fx);
    const first = await pm(fx, APPLY);
    assert.equal(first.code, 2);
    const err = stepError(first, "post-merge-push", "git");
    assert.match(JSON.stringify(err), /rejected by the test hook/);
    const sha = await rev(fx, "HEAD");
    assert.equal(first.data.commit, sha);
    assert.equal(await remoteMain(fx), remote);

    rmSync(hook);
    const again = await pm(fx, APPLY);
    assert.equal(again.code, 0, again.stdout);
    assert.equal(again.by["post-merge-adopt"].message, "0 to adopt, 0 to stamp, 2 already adopted");
    assert.equal(again.by["post-merge-commit"].message, "nothing to commit");
    assert.equal(again.by["post-merge-push"].message, `pushed ${sha.slice(0, 7)} to ${fx.bare} refs/heads/main`);
    assert.equal(await remoteMain(fx), sha);
  });
  await withFixture({ key: "registered" }, async (fx) => {
    const hook = join(fx.top, ".git", "hooks", "pre-push");
    script(hook, "exit 1");
    const remote = await remoteMain(fx);
    assert.equal((await pm(fx, APPLY)).code, 2);
    rmSync(hook);
    write(fx.top, { "src/extra.ts": "export const extra = 1;\n" });
    await g(fx.top, ["add", "src/extra.ts"]);
    await g(fx.top, ["commit", "-q", "--amend", "--no-edit"]);
    const r = await pm(fx, APPLY);
    assert.equal(r.by["post-merge-push"].verdict, "WARN");
    assert.equal(r.by["post-merge-push"].message, "HEAD carries the cleanup subject but changes more than raycastbot's files; not pushed");
    assert.equal(await remoteMain(fx), remote);
  });
});

test("post-merge-push: a re-run after the push (remote tip = the cleanup commit) is PASS already pushed", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    assert.equal((await pm(fx, APPLY)).code, 0);
    const sha = await rev(fx, "HEAD");
    const again = await pm(fx, APPLY);
    assert.equal(again.by["post-merge-push"].verdict, "PASS", again.stdout);
    assert.equal(again.by["post-merge-push"].message, `already pushed: ${fx.bare} refs/heads/main is ${sha.slice(0, 7)}`);
    assert.equal(again.data.pushed, null);
    assert.equal(await remoteMain(fx), sha);
  });
});

test("resolveDestination: pushurl differs from url → the push URL", async () => {
  await withFixture({}, async (fx) => {
    const [a] = await threeRemotes(fx);
    await g(fx.top, ["config", "remote.origin.pushurl", a]);
    assert.deepEqual(await resolveDestination({ top: fx.top, branch: "main" }), { source: "upstream", remote: "origin", url: a, ref: "refs/heads/main", base: null });
  });
});

test("resolveDestination: two push URLs → problem", async () => {
  await withFixture({}, async (fx) => {
    const [a, b] = await threeRemotes(fx);
    for (const u of [a, b]) await g(fx.top, ["config", "--add", "remote.origin.pushurl", u]);
    assert.deepEqual(await resolveDestination({ top: fx.top, branch: "main" }), { source: "upstream", problem: "origin pushes to 2 URLs" });
  });
});

test("resolveDestination: no upstream, main tracks origin → landing, origin's URL and main's merge ref", async () => {
  await withFixture({}, async (fx) => {
    await g(fx.top, ["switch", "-q", "-c", "feature/x"]);
    assert.deepEqual(await resolveDestination({ top: fx.top, branch: "feature/x" }), { source: "landing", remote: "origin", url: fx.bare, ref: "refs/heads/main", base: "main" });
  });
  await withFixture({ remote: false }, async (fx) => {
    assert.deepEqual(await resolveDestination({ top: fx.top, branch: "main" }), { source: "landing", problem: "main has no upstream branch, and no other local main or master tracks a remote" });
  });
});

test("resolveDestination: no main, master tracks origin/trunk → landing, base master, ref refs/heads/trunk", async () => {
  await withFixture({}, async (fx) => {
    await g(fx.top, ["push", "-q", "origin", "main:refs/heads/trunk"]);
    await g(fx.top, ["branch", "-q", "-m", "main", "master"]);
    await g(fx.top, ["config", "branch.master.merge", "refs/heads/trunk"]);
    await g(fx.top, ["switch", "-q", "-c", "feature/x"]);
    assert.deepEqual(await resolveDestination({ top: fx.top, branch: "feature/x" }), { source: "landing", remote: "origin", url: fx.bare, ref: "refs/heads/trunk", base: "master" });
  });
});

test("resolveDestination: landing remote with two push URLs → problem; the landing hint's N/A message is unchanged", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const [a, b] = await threeRemotes(fx);
    for (const u of [a, b]) await g(fx.top, ["config", "--add", "remote.origin.pushurl", u]);
    await g(fx.top, ["switch", "-q", "-c", "feature/x"]);
    assert.deepEqual(await resolveDestination({ top: fx.top, branch: "feature/x" }), { source: "landing", problem: "origin pushes to 2 URLs" });
    const r = await pm(fx, APPLY);
    assert.equal(r.by["post-merge-push"].verdict, "N/A");
    assert.equal(r.by["post-merge-push"].message, "feature/x has no upstream branch; not pushed. To land it on origin's main (1 commit(s) ahead of local main; the push sends only those origin lacks): git push origin refs/heads/feature/x:refs/heads/main && git fetch . refs/heads/feature/x:refs/heads/main");
  });
});

test("resolveDestination: an insteadOf rule that rewrites the landing URL again → problem, since the printed push by remote name would not follow it", async () => {
  await withFixture({}, async (fx) => {
    const [a] = await threeRemotes(fx);
    await g(fx.top, ["config", `url.${a}.insteadOf`, fx.bare]);
    await g(fx.top, ["config", "remote.origin.url", "start:"]);
    await g(fx.top, ["config", `url.${fx.bare}.insteadOf`, "start:"]);
    await g(fx.top, ["switch", "-q", "-c", "feature/x"]);
    assert.deepEqual(await resolveDestination({ top: fx.top, branch: "feature/x" }), { source: "landing", problem: `an insteadOf rule rewrites ${fx.bare}` });
    const main = await resolveDestination({ top: fx.top, branch: "main" });
    assert.equal("url" in main && main.url, fx.bare, "an upstream push names the URL, so git rewrites it the same way for the push and the check");
  });
});

// ---- post-merge-record: the destination holds the merged content --------------------------------

const STALE_RECORD = { pr: N, mergeCommit: MERGE, outcome: /** @type {const} */ ("complete"), at: "2026-11-22T00:00:00.000Z" };
/** @param {any} r @param {string} why */
function assertNoRecord(r, why) {
  assert.equal(r.by["post-merge-record"].verdict, "N/A", r.stdout);
  assert.ok(r.by["post-merge-record"].message.startsWith(why), r.by["post-merge-record"].message);
  assert.equal(r.data.record, null);
}

test("post-merge-record: a real run that pushes writes complete", async () => {
  for (const mono of [false, true]) {
    await withFixture({ key: "registered", mono }, async (fx) => {
      const r = await pm(fx, APPLY);
      assert.equal(r.by["post-merge-record"].verdict, "PASS", r.stdout);
      assert.equal(r.by["post-merge-record"].message, `complete: ${fx.bare} refs/heads/main holds every rewritten file`);
      const rec = await readRecord(fx.root, N);
      assert.deepEqual(rec, { pr: N, mergeCommit: MERGE, outcome: "complete", at: r.data.record.at });
      assert.deepEqual(r.data.record, { outcome: "complete", at: rec.at });
    });
  }
});

test("post-merge-record: the old record is gone before the first network call; one that cannot be removed stops the run", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const file = await recordPath(fx.root, N);
    await writeRecord(fx.root, STALE_RECORD);
    /** @type {boolean[]} */
    const seen = [];
    setTransport(/** @type {any} */ (new Proxy(/** @type {any} */ (fx.t), { get: (t, k) => (typeof t[k] === "function" ? (/** @type {any[]} */ ...a) => { seen.push(existsSync(file)); return t[k](...a); } : t[k]) })));
    await pm(fx, APPLY);
    assert.equal(seen[0], false);

    await writeRecord(fx.root, STALE_RECORD);
    chmodSync(join(file, ".."), 0o500);
    seen.length = 0;
    const r = await pm(fx, APPLY);
    chmodSync(join(file, ".."), 0o700);
    assert.equal(r.code, 2, r.stdout);
    assert.match(r.by.input.message, /^cannot remove the cleanup record .*4242\.json: EACCES/);
    assert.equal(seen.length, 0);
  });
});

test("post-merge-record: a stop before the PR is read still removes the named PR's record", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const file = await recordPath(fx.root, N);
    await writeRecord(fx.root, STALE_RECORD);
    writeFileSync(join(file, "..", "..", "publication.json"), "{");
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 2, r.stdout);
    assert.equal(existsSync(file), false);
  });
});

test("post-merge-record: a dry run writes nothing and keeps the record it finds", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const r = await pm(fx);
    assertNoRecord(r, "dry run writes no record");
    assert.equal(existsSync(await recordPath(fx.root, N)), false);
    await writeRecord(fx.root, STALE_RECORD);
    await pm(fx);
    assert.deepEqual(await readRecord(fx.root, N), STALE_RECORD);
  });
});

test("post-merge-record: a stopped run removes a stale record", async () => {
  await withFixture({ key: "registered", upstream: { "CHANGELOG.md": "# changed upstream\n" } }, async (fx) => {
    await writeRecord(fx.root, STALE_RECORD);
    const r = await pm(fx, APPLY);
    assert.equal(r.by["post-merge-adopt"].verdict, "FAIL");
    assertNotReached(r.by, ["post-merge-record"], "post-merge-adopt did not pass");
    assert.equal(existsSync(await recordPath(fx.root, N)), false);
  });
});

test("post-merge-record: a refused push leaves no record; the retry after it lands writes complete", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    await writeRecord(fx.root, STALE_RECORD);
    const hook = join(fx.top, ".git", "hooks", "pre-push");
    script(hook, "exit 1");
    const first = await pm(fx, APPLY);
    assert.equal(first.by["post-merge-push"].verdict, "ERROR");
    assertNotReached(first.by, ["post-merge-record"], "post-merge-push did not pass");
    assert.equal(existsSync(await recordPath(fx.root, N)), false);
    rmSync(hook);
    assert.equal((await pm(fx, APPLY)).by["post-merge-record"].verdict, "PASS");
    assert.equal((await readRecord(fx.root, N))?.outcome, "complete");
  });
});

test("post-merge-record: no upstream, landing commands run by hand → the next run writes complete", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    await g(fx.top, ["switch", "-q", "-c", "feature/x"]);
    const first = await pm(fx, APPLY);
    assertNoRecord(first, `not complete: ${fx.bare} refs/heads/main does not hold the merged CHANGELOG.md`);
    await g(fx.top, ["push", "-q", "origin", "refs/heads/feature/x:refs/heads/main"]);
    await g(fx.top, ["fetch", "-q", ".", "refs/heads/feature/x:refs/heads/main"]);
    assert.equal((await pm(fx, APPLY)).by["post-merge-record"].verdict, "PASS");
  });
});

test("post-merge-record: a repository with no remote is its own destination; one whose remote nothing tracks is not", async () => {
  await withFixture({ key: "registered", remote: false }, async (fx) => {
    const r = await pm(fx, APPLY);
    assert.equal(r.by["post-merge-push"].verdict, "N/A");
    assert.equal(r.by["post-merge-record"].verdict, "PASS", r.stdout);
    assert.equal(r.by["post-merge-record"].message, "complete: no remote to push to, and main holds every rewritten file");
    assert.equal((await readRecord(fx.root, N))?.outcome, "complete");
    await g(fx.top, ["remote", "add", "origin", join(fx.dir, "elsewhere.git")]);
    assertNoRecord(await pm(fx, APPLY), "can't check the destination: main has no upstream branch");
  });
});

test("post-merge-record: monorepo compares extensions/alpha/CHANGELOG.md, not the root's", async () => {
  await withFixture({ key: "registered", mono: true }, async (fx) => {
    await commit(fx.top, { "CHANGELOG.md": POST_CL, "metadata/x-1.png": POST_PNG }, "root files with the merged bytes");
    await g(fx.top, ["push", "-q", "origin", "main"]);
    await commit(fx.top, { "other.txt": "x\n" }, "keeps the cleanup from being pushed");
    const r = await pm(fx, APPLY);
    assert.equal(r.by["post-merge-push"].verdict, "WARN");
    assertNoRecord(r, `not complete: ${fx.bare} refs/heads/main does not hold the merged extensions/alpha/CHANGELOG.md`);
  });
});

test("post-merge-record: no rewrites → complete without a fetch", async () => {
  await withFixture({ commits: [commitRow(USER, "chris", BASE)] }, async (fx) => {
    rmSync(fx.bare, { recursive: true });
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.by["post-merge-record"].message, "complete: raycastbot rewrote nothing");
    assert.equal((await readRecord(fx.root, N))?.outcome, "complete");
  });
});

test("post-merge-record: a fetch failure → N/A, no record", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    await g(fx.top, ["switch", "-q", "-c", "feature/x"]);
    rmSync(fx.bare, { recursive: true });
    await writeRecord(fx.root, STALE_RECORD);
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 0, r.stdout);
    assertNoRecord(r, "not complete: fetch failed: ");
    assert.equal(existsSync(await recordPath(fx.root, N)), false);
  });
});

test("post-merge-record: the fetch moves no tracking ref and creates no tag", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const other = join(fx.dir, "other");
    await g(fx.dir, ["clone", "-q", fx.bare, other]);
    const moved = await commit(other, { "elsewhere.txt": "x\n" }, "pushed from elsewhere");
    await g(other, ["tag", "v1"]);
    await g(other, ["push", "-q", "origin", "main", "v1"]);
    const refs = async () => (await g(fx.top, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes", "refs/tags"])).stdout;
    const before = await refs();
    assert.match(before, /refs\/remotes\/origin\/main/);
    const r = await pm(fx, APPLY);
    assertNoRecord(r, "not complete: ");
    assert.equal(await rev(fx, "FETCH_HEAD"), moved, "the destination was fetched");
    assert.equal(await refs(), before);
  });
});

test("post-merge-record: two push URLs → N/A can't check the destination", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const [a, b] = await threeRemotes(fx);
    for (const u of [a, b]) await g(fx.top, ["config", "--add", "remote.origin.pushurl", u]);
    assertNoRecord(await pm(fx, APPLY), "can't check the destination: origin pushes to 2 URLs");
  });
});

test("post-merge-record: a record write failure is ERROR under post-merge-record, after the push's own PASS", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const dir = join(await recordPath(fx.root, N), "..");
    mkdirSync(join(dir, ".."), { recursive: true });
    writeFileSync(dir, "a file where the directory belongs\n");
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 2);
    assert.equal(r.by["post-merge-push"].verdict, "PASS");
    stepError(r, "post-merge-record", "internal");
  });
});

test("readRecord: absent → null; malformed, or another PR's → ERROR input", async () => {
  await withFixture({}, async (fx) => {
    assert.equal(await readRecord(fx.root, N), null);
    const file = await writeRecord(fx.root, STALE_RECORD);
    for (const bad of ["{", "null", JSON.stringify({ ...STALE_RECORD, outcome: "partial" }), JSON.stringify({ ...STALE_RECORD, pr: 1 })]) {
      writeFileSync(file, bad);
      await assert.rejects(readRecord(fx.root, N), (/** @type {any} */ e) => e.id === "input" && e.message.includes(file));
    }
  });
});

test("gitAt: a git call that is killed or fails never shows the URL's credentials", async () => {
  await withTempDir(async (dir) => {
    const url = "https://me:ghp_secret@github.com/o/r.git";
    const stub = (/** @type {string} */ body) => writeFileSync(join(dir, "git"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const opts = { cwd: dir, env: { PATH: `${dir}:/usr/bin:/bin` } };
    stub("kill -9 $$");
    await assert.rejects(gitAt(url, ["ls-remote", url], opts), (/** @type {any} */ e) => e.message.includes("https://github.com/o/r.git") && !e.message.includes("ghp_secret"));
    stub('echo "fatal: unable to access $2" >&2; exit 128');
    assert.equal((await gitAt(url, ["ls-remote", url], opts)).stderr.trim(), "fatal: unable to access https://github.com/o/r.git");
  });
});

test("shownUrl: credentials in a push URL never reach a message", async () => {
  assert.equal(shownUrl("https://me:ghp_secret@github.com/o/r.git"), "https://github.com/o/r.git");
  assert.equal(shownUrl("https://ghp_secret@github.com/o/r.git"), "https://github.com/o/r.git");
  for (const same of ["https://github.com/o/r@v1.git", "git@github.com:o/r.git", "/tmp/a@b/r.git"]) assert.equal(shownUrl(same), same);
  await withFixture({ key: "registered" }, async (fx) => {
    // file:// ignores a host part only when it is localhost, so the push itself fails; what matters is what is printed.
    await g(fx.top, ["config", "remote.origin.pushurl", `file://me:ghp_secret@localhost${fx.bare}`]);
    const r = await pm(fx, APPLY);
    assert.equal(r.stdout.includes("ghp_secret"), false, r.stdout);
  });
});

// ---- post-merge-tag: the tag ray reads before a submission moves to the cleanup commit --------

const TAG = `__raycast_latest_publish_ext/${NAME}__`;
/** Tag HEAD the way ray does (annotated), or lightweight. @param {{ top: string }} fx @param {string} [at] */
async function tagAt(fx, at = "HEAD", annotated = true) {
  await g(fx.top, annotated ? ["tag", "-a", TAG, "-m", "Used by the Ray CLI", at] : ["tag", TAG, at]);
  return rev(fx, `${TAG}^{commit}`);
}
/** @param {any} r */
const tagStep = (r) => r.by["post-merge-tag"];

test("post-merge-tag: apply moves an annotated or lightweight tag to the cleanup commit, annotated, naming the old target", async () => {
  for (const annotated of [true, false]) {
    await withFixture({ key: "registered" }, async (fx) => {
      const old = await tagAt(fx, "HEAD", annotated);
      const r = await pm(fx, APPLY);
      assert.equal(r.code, 0, r.stdout);
      const head = await rev(fx, "HEAD");
      assert.equal(tagStep(r).verdict, "PASS", r.stdout);
      assert.equal(tagStep(r).message, `moved the publish tag from ${old.slice(0, 7)} to ${head.slice(0, 7)}; run rx gates again, since the receipt names the old tag`);
      assert.equal(await rev(fx, `${TAG}^{commit}`), head);
      assert.equal((await g(fx.top, ["cat-file", "-t", TAG])).stdout, "tag");
      assert.match((await g(fx.top, ["cat-file", "-p", TAG])).stdout, new RegExp(`rx post-merge #${N}: moved from ${old}; the commit holds every file the Store publishes$`));
      assert.deepEqual(r.data.tag, { name: TAG, from: old, to: head });
      assert.equal(r.by["post-merge-record"].verdict, "PASS");
    });
  }
});

test("post-merge-tag: a dry run would move it to the planned cleanup commit and writes nothing", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const old = await tagAt(fx);
    const before = await snapshot(fx.top);
    const r = await pm(fx);
    assert.equal(tagStep(r).verdict, "PASS", r.stdout);
    assert.equal(tagStep(r).message, `would move the publish tag from ${old.slice(0, 7)} to the planned cleanup commit`);
    assert.equal(r.data.tag, null);
    assert.deepEqual(await snapshot(fx.top), before);
  });
});

test("post-merge-tag: a cleanup that does not match the Store, or a symlink on a Store path → WARN, tag unchanged", async () => {
  /** @type {Array<[string, any, (fx: any) => Promise<void>, RegExp]>} */
  const cases = [
    ["Store-only file", { upstream: { "extra.md": "only upstream\n" } }, async () => {}, /extra\.md/],
    ["symlink", {}, async (fx) => {
      rmSync(join(fx.top, "src", "index.tsx"));
      symlinkSync("../README.md", join(fx.top, "src", "index.tsx"));
      await g(fx.top, ["add", "src/index.tsx"]);
      await g(fx.top, ["commit", "-q", "-m", "a link"]);
      await g(fx.top, ["push", "-q", "origin", "main"]);
    }, /src\/index\.tsx/],
  ];
  for (const [label, o, setup, why] of cases) {
    await withFixture({ key: "registered", ...o }, async (fx) => {
      await setup(fx);
      const old = await tagAt(fx);
      const r = await pm(fx, APPLY);
      assert.equal(tagStep(r).verdict, "WARN", `${label}: ${r.stdout}`);
      assert.match(tagStep(r).message, why, label);
      assert.match(tagStep(r).message, new RegExp(`the publish tag stays at ${old.slice(0, 7)}$`), label);
      assert.equal(await rev(fx, `${TAG}^{commit}`), old, label);
      assert.equal(r.code, 0, `${label}: ${r.stdout}`);
    });
  }
});

test("post-merge-tag: a tag that is not an ancestor → WARN; one that already matches, or none → N/A", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const side = (await g(fx.top, ["commit-tree", "-m", "unrelated", `${await rev(fx, "HEAD")}^{tree}`])).stdout;
    await tagAt(fx, side);
    const r = await pm(fx, APPLY);
    assert.equal(tagStep(r).verdict, "WARN", r.stdout);
    assert.equal(tagStep(r).message, `the publish tag (${side.slice(0, 7)}) is not an ancestor of ${(await rev(fx, "HEAD")).slice(0, 7)}; not moved`);
    assert.equal(await rev(fx, `${TAG}^{commit}`), side);
  });
  await withFixture({ key: "registered" }, async (fx) => {
    await commit(fx.top, { "CHANGELOG.md": POST_CL, "metadata/x-1.png": POST_PNG }, "adopted by hand");
    const at = await tagAt(fx);
    const r = await pm(fx, APPLY);
    assert.equal(tagStep(r).verdict, "N/A", r.stdout);
    assert.equal(tagStep(r).message, "the publish tag already matches the published copy");
    assert.equal(await rev(fx, `${TAG}^{commit}`), at);
  });
  await withFixture({ key: "registered" }, async (fx) => {
    const r = await pm(fx, APPLY);
    assert.equal(tagStep(r).verdict, "N/A", r.stdout);
    assert.equal(tagStep(r).message, "no publish tag");
  });
});

test("post-merge-tag: a locked tag ref → WARN, and the push, the record and the exit code are unaffected", async () => {
  await withFixture({ key: "registered" }, async (fx) => {
    const old = await tagAt(fx);
    const lock = join(fx.top, ".git", "refs", "tags", `${TAG}.lock`);
    mkdirSync(join(lock, ".."), { recursive: true });
    writeFileSync(lock, "");
    const r = await pm(fx, APPLY);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(tagStep(r).verdict, "WARN", r.stdout);
    assert.match(tagStep(r).message, /^could not move the publish tag: /);
    assert.equal(r.by["post-merge-push"].verdict, "PASS");
    assert.equal(r.by["post-merge-record"].verdict, "PASS");
    assert.equal(await rev(fx, `${TAG}^{commit}`), old);
  });
});

test("post-merge-tag: a Store path with a newline is still a WARN, and the run still exits 0", async () => {
  await withFixture({ key: "registered", upstream: { "a\nb.md": "only upstream\n" } }, async (fx) => {
    const old = await tagAt(fx);
    const r = await pm(fx, APPLY);
    assert.equal(tagStep(r).verdict, "WARN", r.stdout);
    assert.match(tagStep(r).message, /a b\.md is missing/);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(await rev(fx, `${TAG}^{commit}`), old);
  });
});

test("post-merge-tag: in a monorepo the match reads the extension's own directory, and the tag moves", async () => {
  await withFixture({ key: "registered", mono: true }, async (fx) => {
    await tagAt(fx);
    const r = await pm(fx, APPLY);
    assert.equal(tagStep(r).verdict, "PASS", r.stdout);
    assert.equal(await rev(fx, `${TAG}^{commit}`), await rev(fx, "HEAD"));
  });
});
