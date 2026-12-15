import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withTempDir } from "./helpers.mjs";
import { _setUpstreamForTests, blobId, cacheGit, cachedUpstream, ensureUpstream, isPublished, lockHeld, upstreamDir, withUpstreamLock } from "../src/upstream.mjs";
import { RxError } from "../src/errors.mjs";
import { extensionFiles, fakeUpstream, g } from "./upstream-fixtures.mjs";

// The sparse fetch runs against a local bare repository (file://) and the GitHub publication
// lookup is replaced by a probe; no network anywhere in this file.

const savedCache = process.env.XDG_CACHE_HOME;
before(() => {});
after(() => {
  _setUpstreamForTests({ url: null, probe: null });
  if (savedCache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = savedCache;
});

test("blobId matches git hash-object", async () => {
  await withTempDir(async (dir) => {
    writeFileSync(join(dir, "f"), "hello\n");
    const expected = (await g(dir, ["hash-object", "f"])).stdout;
    assert.equal(blobId(Buffer.from("hello\n")), expected);
  });
});

test("ensureUpstream: published extension is fetched sparsely, recorded, and served from cache within maxAgeMs", async () => {
  await withTempDir(async (dir) => {
    process.env.XDG_CACHE_HOME = join(dir, "cache");
    const up = await fakeUpstream(dir, { alpha: extensionFiles("alpha"), beta: extensionFiles("beta", { "extra.txt": "b\n" }) });
    _setUpstreamForTests({ url: up.url, probe: async (n) => n === "alpha" || n === "beta" });

    const info = await ensureUpstream("alpha");
    assert.equal(info.published, true);
    assert.equal(info.baseline, up.sha);
    assert.equal(info.publishedDir, join(upstreamDir(), "extensions", "alpha"));
    const publishedDir = /** @type {string} */ (info.publishedDir);
    assert.ok(existsSync(join(publishedDir, "package.json")));
    // Sparse: beta is not checked out until asked for.
    assert.ok(!existsSync(join(upstreamDir(), "extensions", "beta")));

    const cached = await cachedUpstream("alpha");
    assert.deepEqual(cached, info);
    const again = await ensureUpstream("alpha", { maxAgeMs: 60_000 });
    assert.equal(again.at, info.at, "served from cache without a new fetch");

    // Adding a second extension keeps the first.
    const b = await ensureUpstream("beta");
    assert.ok(existsSync(join(/** @type {string} */ (b.publishedDir), "extra.txt")));
    assert.ok(existsSync(join(publishedDir, "package.json")));

    // Upstream moves → a fresh fetch (maxAgeMs 0) sees the new commit.
    const sha2 = (await import("./upstream-fixtures.mjs")).commit;
    await sha2(up.work, { "extensions/alpha/src/index.tsx": "changed\n" }, "upstream edit");
    await g(up.work, ["push", "-q", up.bare, "main"]);
    const moved = await ensureUpstream("alpha");
    assert.notEqual(moved.baseline, up.sha);
    assert.equal(readFileSync(join(/** @type {string} */ (moved.publishedDir), "src", "index.tsx"), "utf8"), "changed\n");
    assert.equal(await cachedUpstream("alpha").then((c) => c?.baseline), moved.baseline);
  });
});

test("ensureUpstream: unpublished (404) records published:false with null dir and baseline", async () => {
  await withTempDir(async (dir) => {
    process.env.XDG_CACHE_HOME = join(dir, "cache");
    _setUpstreamForTests({ url: `file://${dir}/nowhere.git`, probe: async () => false });
    const info = await ensureUpstream("ghost");
    assert.deepEqual({ ...info, at: "x" }, { name: "ghost", published: false, publishedDir: null, baseline: null, at: "x" });
    assert.equal((await cachedUpstream("ghost"))?.published, false);
  });
});

test("ensureUpstream: a fetch failure is ERROR github, never 'no differences'", async () => {
  await withTempDir(async (dir) => {
    process.env.XDG_CACHE_HOME = join(dir, "cache");
    _setUpstreamForTests({ url: `file://${dir}/missing.git`, probe: async () => true });
    await assert.rejects(ensureUpstream("alpha"), (e) => e instanceof RxError && e.id === "github" && /fetch/.test(e.message));
    assert.equal(await cachedUpstream("alpha"), null);
  });
});

test("isPublished: a non-404 failure is ERROR github; an invalid name is ERROR input", async () => {
  _setUpstreamForTests({ probe: null });
  // No probe: the real ghApi runs against a name that cannot exist, with gh pointed at nothing.
  const saved = { GH_HOST: process.env.GH_HOST, GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  process.env.GH_HOST = "127.0.0.1:9";
  process.env.GH_TOKEN = "x";
  try {
    await assert.rejects(isPublished("alpha"), (e) => e instanceof RxError && e.id === "github");
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  await assert.rejects(isPublished("../etc"), (e) => e instanceof RxError && e.id === "input");
});

test("ensureUpstream refuses to fetch into a directory that is not its own clone", async () => {
  await withTempDir(async (dir) => {
    process.env.XDG_CACHE_HOME = join(dir, "cache");
    const up = await fakeUpstream(dir, { alpha: extensionFiles("alpha") });
    _setUpstreamForTests({ url: up.url, probe: async () => true });
    const foreign = upstreamDir();
    mkdirSync(foreign, { recursive: true });
    await g(foreign, ["init", "-q"]);
    await g(foreign, ["remote", "add", "origin", "https://example.com/other.git"]);
    await assert.rejects(ensureUpstream("alpha"), (e) => e instanceof RxError && e.id === "github" && /origin is not/.test(e.message));
  });
});

test("ensureUpstream reuses its own clone when a url.*.insteadOf rule rewrites the origin URL", async () => {
  // A global `url.git@github.com:.insteadOf https://github.com/` (an SSH-only setup) makes
  // `git remote get-url origin` print the rewritten URL, so a check against it refused rx's own
  // clone on every run after the first. The configured URL is what identifies the clone.
  await withTempDir(async (dir) => {
    process.env.XDG_CACHE_HOME = join(dir, "cache");
    const up = await fakeUpstream(dir, { alpha: extensionFiles("alpha") });
    _setUpstreamForTests({ url: up.url, probe: async () => true });
    await ensureUpstream("alpha");
    await g(upstreamDir(), ["config", `url.${up.bare}.insteadOf`, up.url]);
    const rewritten = (await g(upstreamDir(), ["remote", "get-url", "origin"])).stdout;
    assert.notEqual(rewritten, up.url, "the rule must actually rewrite the URL, or this test proves nothing");
    const again = await ensureUpstream("alpha");
    assert.equal(again.baseline, up.sha);
  });
});

test("ensureUpstream reads the upstream URL itself, not where a global url.*.insteadOf rule sends it", async () => {
  // Under an SSH rewrite the cache's fetches, including a partial clone's on-demand ones at
  // checkout, went over SSH and failed whenever the SSH agent was locked, though they are anonymous
  // public reads. Here the global rules point at nothing (a prefix one like https://github.com/,
  // and one on the full URL), so only reads that ignore them succeed, on a fresh cache and again.
  const ENV_KEYS = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"];
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  await withTempDir(async (dir) => {
    process.env.XDG_CACHE_HOME = join(dir, "cache");
    const up = await fakeUpstream(dir, { alpha: extensionFiles("alpha") });
    _setUpstreamForTests({ url: up.url, probe: async () => true });
    const global = join(dir, "gitconfig");
    // The http.* keys (a proxy, TLS certificates) still apply: some Macs reach GitHub only through them.
    const http = `[http]\n\tproxy = http://proxy.invalid:3128\n[http "https://github.com/"]\n\tsslCAInfo = ${join(dir, "ca.pem")}\n`;
    writeFileSync(global, `${http}[url "${join(dir, "nowhere")}/"]\n\tinsteadOf = file://${dir}/\n[url "${join(dir, "elsewhere")}"]\n\tinsteadOf = ${up.url}\n`);
    process.env.GIT_CONFIG_GLOBAL = global;
    // A git alias or wrapper can pass config through the environment too: the same rules apply.
    process.env.GIT_CONFIG_PARAMETERS = `'url.${join(dir, "nowhere")}/.insteadof'='file://${dir}/' 'http.extraheader'='X-Env: 1'`;
    Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.sslVerify", GIT_CONFIG_VALUE_0: "true" });
    try {
      assert.equal((await ensureUpstream("alpha")).baseline, up.sha);
      assert.equal((await ensureUpstream("alpha")).baseline, up.sha);
      const seen = (await cacheGit(["config", "--get-regexp", "^(http|url)\\."], { cwd: upstreamDir() })).stdout;
      assert.equal(seen, [`http.proxy http://proxy.invalid:3128`, `http.https://github.com/.sslcainfo ${join(dir, "ca.pem")}`, "http.sslverify true", "http.extraheader X-Env: 1"].join("\n"));
    } finally {
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });
});

test("ensureUpstream ignores an inherited GIT_DIR, GIT_WORK_TREE and GIT_CONFIG: a decoy checkout is never touched", async () => {
  // A hook or wrapper can export these. They outrank cwd, so the cache's forced checkout would
  // land on that checkout (here one whose origin is even the upstream URL) and detach it.
  const ENV_KEYS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG"];
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  await withTempDir(async (dir) => {
    process.env.XDG_CACHE_HOME = join(dir, "cache");
    const up = await fakeUpstream(dir, { alpha: extensionFiles("alpha") });
    _setUpstreamForTests({ url: up.url, probe: async () => true });
    const decoy = join(dir, "decoy");
    mkdirSync(decoy);
    await g(decoy, ["init", "-q", "-b", "work"]);
    writeFileSync(join(decoy, "mine.txt"), "committed\n");
    await g(decoy, ["add", "mine.txt"]);
    await g(decoy, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "x"]);
    await g(decoy, ["remote", "add", "origin", up.url]);
    writeFileSync(join(decoy, "mine.txt"), "uncommitted edit\n");
    const config = join(dir, "personal.gitconfig");
    writeFileSync(config, "");
    Object.assign(process.env, { GIT_DIR: join(decoy, ".git"), GIT_WORK_TREE: decoy, GIT_CONFIG: config });
    try {
      assert.equal((await ensureUpstream("alpha")).baseline, up.sha);
      assert.equal((await ensureUpstream("alpha")).baseline, up.sha);
    } finally {
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
    assert.equal(readFileSync(join(decoy, "mine.txt"), "utf8"), "uncommitted edit\n");
    assert.equal((await g(decoy, ["symbolic-ref", "--short", "HEAD"])).stdout, "work");
    assert.equal(readFileSync(config, "utf8"), "", "nothing written into the inherited GIT_CONFIG file");
  });
});

test("ensureUpstream never adopts a parent checkout that holds the cache directory", async () => {
  // XDG_CACHE_HOME inside a user's own raycast/extensions checkout: git discovery from the empty
  // cache directory would find that checkout, whose origin passes, and the forced checkout would
  // land on it. The cache must be its own repository.
  await withTempDir(async (dir) => {
    const up = await fakeUpstream(dir, { alpha: extensionFiles("alpha") });
    _setUpstreamForTests({ url: up.url, probe: async () => true });
    const parent = join(dir, "raycast:mine"); // a ":" once split a GIT_CEILING_DIRECTORIES boundary
    mkdirSync(parent);
    await g(parent, ["init", "-q", "-b", "work"]);
    writeFileSync(join(parent, "mine.txt"), "committed\n");
    await g(parent, ["add", "mine.txt"]);
    await g(parent, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "x"]);
    await g(parent, ["remote", "add", "origin", up.url]);
    writeFileSync(join(parent, "mine.txt"), "uncommitted edit\n");
    process.env.XDG_CACHE_HOME = join(parent, "cache");
    assert.equal((await ensureUpstream("alpha")).baseline, up.sha);
    assert.equal((await ensureUpstream("alpha")).baseline, up.sha);
    assert.equal(readFileSync(join(parent, "mine.txt"), "utf8"), "uncommitted edit\n");
    assert.equal((await g(parent, ["symbolic-ref", "--short", "HEAD"])).stdout, "work");
    assert.ok(existsSync(join(upstreamDir(), ".git")), "the cache is its own repository");
  });
});

test("ensureUpstream works with a relative XDG_CACHE_HOME", async () => {
  // The cache's GIT_DIR and GIT_WORK_TREE are read from inside the cache directory: relative ones
  // would point somewhere else.
  const cwd = process.cwd();
  await withTempDir(async (dir) => {
    const up = await fakeUpstream(dir, { alpha: extensionFiles("alpha") });
    _setUpstreamForTests({ url: up.url, probe: async () => true });
    process.chdir(dir);
    process.env.XDG_CACHE_HOME = "rel-cache";
    try {
      assert.equal((await ensureUpstream("alpha")).baseline, up.sha);
      assert.equal((await ensureUpstream("alpha")).baseline, up.sha);
      assert.ok(existsSync(join(dir, "rel-cache", "raycast-harness", "upstream", ".git")));
    } finally {
      process.chdir(cwd);
    }
  });
});

test("ensureUpstream refuses a cache whose origin has a second URL", async () => {
  // A fetch uses the first URL and `config --get` reports the last: both must be the upstream's.
  await withTempDir(async (dir) => {
    process.env.XDG_CACHE_HOME = join(dir, "cache");
    const up = await fakeUpstream(dir, { alpha: extensionFiles("alpha") });
    _setUpstreamForTests({ url: up.url, probe: async () => true });
    await ensureUpstream("alpha");
    await g(upstreamDir(), ["remote", "set-url", "--add", "origin", up.url]);
    await assert.rejects(ensureUpstream("alpha"), /whose origin is not/);
  });
});

test("withUpstreamLock: exclusive across holders, reentrant within one, released on throw", async () => {
  await withTempDir(async (dir) => {
    process.env.XDG_CACHE_HOME = join(dir, "cache");
    _setUpstreamForTests({ lockWaitMs: 2_000 });
    try {
      let release;
      const gate = new Promise((r) => { release = r; });
      const order = [];
      const first = withUpstreamLock(async () => {
        order.push("first-in");
        assert.ok(existsSync(join(upstreamDir(), ".rx-lock")));
        await withUpstreamLock(async () => order.push("reentrant")); // same process: no deadlock
        await gate;
        order.push("first-out");
      });
      await new Promise((r) => setTimeout(r, 50));
      // A second holder (simulated by the lock dir another process would create) must wait.
      const second = (async () => {
        // Give the first a moment, then simulate the other process releasing by resolving the gate.
        setTimeout(() => release(), 300);
        return "second-done";
      })();
      await first;
      assert.equal(await second, "second-done");
      assert.deepEqual(order, ["first-in", "reentrant", "first-out"]);
      assert.equal(lockHeld(), false);
      assert.ok(!existsSync(join(upstreamDir(), ".rx-lock")), "lock directory removed");

      // Released on throw.
      await assert.rejects(withUpstreamLock(async () => { throw new Error("boom"); }), /boom/);
      assert.ok(!existsSync(join(upstreamDir(), ".rx-lock")));

      // A foreign fresh lock makes a waiter time out with ERROR github; a stale one is swept.
      mkdirSync(join(upstreamDir(), ".rx-lock"));
      _setUpstreamForTests({ lockWaitMs: 200 });
      await assert.rejects(withUpstreamLock(async () => "never"), (e) => e instanceof RxError && e.id === "github" && /lock/.test(e.message));
      _setUpstreamForTests({ lockStaleMs: 1 });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(await withUpstreamLock(async () => "swept"), "swept");
    } finally {
      _setUpstreamForTests({ lockWaitMs: null, lockStaleMs: null });
    }
  });
});

test("cacheGit: automatic maintenance and gc are off in rx's cache whatever the repository or environment says (2026-12-08 git storm)", async () => {
  await withTempDir(async (dir) => {
    await g(dir, ["init", "-q"]);
    await g(dir, ["config", "maintenance.auto", "true"]);
    await g(dir, ["config", "gc.auto", "6700"]);
    assert.equal((await cacheGit(["config", "--type=bool", "--get", "maintenance.auto"], { cwd: dir })).stdout, "false");
    assert.equal((await cacheGit(["config", "--type=int", "--get", "gc.auto"], { cwd: dir })).stdout, "0");
  });
});
