// `rx mcp` (docs/commands.md § rx mcp). Every test runs against temp directories: the projects,
// XDG_CONFIG_HOME (the list file and its lock) and CLAUDE_CONFIG_DIR (a fake .claude.json). Nothing
// here reads or writes the real ~/.claude.json, ~/.config or any real extension, and nothing runs
// `claude`. The metadata probe's grammar is pinned by parser fixtures; a few real-file probes run
// `/bin/ls` on scratch files on macOS.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { rx, withTempDir } from "./helpers.mjs";
import { mcpPaths, _setListHooksForTests } from "../src/mcp/list.mjs";
import { _setProjectHooksForTests, inspectProject } from "../src/mcp/project.mjs";
import { parseDarwinLs, parseLinuxLs, probeMetadata } from "../src/mcp/probe.mjs";
import { _setWriteSyncForTests } from "../src/mcp/write.mjs";
import { _setBackupHooksForTests } from "../src/mcp/backup.mjs";
import { extensionTest, slugsFor, belongsTo } from "../src/mcp/extension.mjs";
import { esc, nameProblem } from "../src/mcp/names.mjs";

const SETTINGS = ".claude/settings.local.json";
const IGNORE = "node_modules\n.claude/settings.local.json\n";
const darwin = process.platform === "darwin";

/**
 * A temp world: XDG_CONFIG_HOME and CLAUDE_CONFIG_DIR inside it, restored after.
 * @template T
 * @param {(w: { dir: string, env: NodeJS.ProcessEnv, claudeJson: string }) => Promise<T>} fn
 */
async function world(fn) {
  return withTempDir(async (raw) => {
    const dir = realpathSync(raw);
    const saved = { xdg: process.env.XDG_CONFIG_HOME, ccd: process.env.CLAUDE_CONFIG_DIR };
    process.env.XDG_CONFIG_HOME = join(dir, "config");
    process.env.CLAUDE_CONFIG_DIR = join(dir, "cc");
    mkdirSync(join(dir, "cc"));
    try {
      return await fn({ dir, env: { ...process.env }, claudeJson: join(dir, "cc", ".claude.json") });
    } finally {
      _setListHooksForTests(null);
      _setProjectHooksForTests(null);
      _setWriteSyncForTests(null);
      _setBackupHooksForTests(null);
      for (const [k, v] of /** @type {const} */ ([["XDG_CONFIG_HOME", saved.xdg], ["CLAUDE_CONFIG_DIR", saved.ccd]])) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
}

/**
 * A Raycast extension at dir/name. Returns its canonical path.
 * @param {string} dir @param {string} name
 * @param {{ gitignore?: string | null, settings?: unknown, pkg?: Record<string, unknown> }} [o]
 */
function ext(dir, name, o = {}) {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name, title: name, icon: "icon.png", commands: [{ name: "index", title: "Index", mode: "view" }], dependencies: { "@raycast/api": "1.0.0" }, ...(o.pkg ?? {}) }, null, 2));
  const gi = o.gitignore === undefined ? IGNORE : o.gitignore;
  if (gi !== null) writeFileSync(join(root, ".gitignore"), gi);
  if (o.settings !== undefined) {
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, SETTINGS), typeof o.settings === "string" ? o.settings : JSON.stringify(o.settings, null, 2) + "\n");
  }
  return realpathSync(root);
}

/** Store a valid list, with the private modes the policy requires. @param {string[]} servers @param {Record<string, string[]>} [exceptions] */
function storeList(servers, exceptions = {}) {
  const p = mcpPaths();
  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  chmodSync(p.config, 0o700);
  chmodSync(p.dir, 0o700);
  const sorted = [...servers].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  writeFileSync(p.list, JSON.stringify({ version: 1, servers: sorted, exceptions, updatedAt: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600 });
  chmodSync(p.list, 0o600);
  return p;
}

/** @param {string} root */
const settingsOf = (root) => JSON.parse(readFileSync(join(root, SETTINGS), "utf8"));
/** @param {any} r @param {string} id */
const result = (r, id) => r.json.results.find((/** @type {any} */ x) => x.id === id);
/** @param {any} r */
const verdicts = (r) => Object.fromEntries(r.json.results.map((/** @type {any} */ x) => [x.id, x.verdict]));

/**
 * Every path under `dir` with its type, mode, mtime and content hash: a dry run must leave it equal.
 * @param {string} dir
 * @returns {Record<string, string>}
 */
function tree(dir) {
  /** @type {Record<string, string>} */
  const out = {};
  const walk = (/** @type {string} */ d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      const kind = st.isSymbolicLink() ? `link:${readlinkSync(p)}` : st.isDirectory() ? "dir" : `file:${createHash("sha256").update(readFileSync(p)).digest("hex")}`;
      out[p] = `${kind} ${st.mode.toString(8)} ${st.mtimeMs} ${st.ctimeMs}`;
      if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out;
}

/**
 * Remove every write bit under `dir` (itself included), so any attempt to create, change or
 * delete something there, even transiently, fails. Returns the function that restores the modes.
 * @param {string} dir
 */
function freeze(dir) {
  /** @type {[string, number][]} */
  const saved = [];
  const walk = (/** @type {string} */ p) => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return;
    saved.push([p, st.mode & 0o7777]);
    if (st.isDirectory()) for (const n of readdirSync(p)) walk(join(p, n));
  };
  walk(dir);
  for (const [p, m] of [...saved].reverse()) chmodSync(p, m & ~0o222);
  return () => {
    for (const [p, m] of saved) chmodSync(p, m);
  };
}

// ── The metadata probe: the mandatory parser fixtures ─────────────────────────────────────────

const F = "/p/settings.local.json";
/** What inspection passes the darwin parser: the current uid and the file's lstat gid. */
const EXPECT = { uid: 501, gid: 20 };
for (const [label, out, ok, why] of /** @type {[string, string, boolean, RegExp | null][]} */ ([
  ["accept; the path contains a space", "-rw-r--r--@ 1 501  20  - 111 Aug 27 11:46 /p/a b/settings.local.json\n\tcom.apple.provenance\t 11 \n", true, null],
  ["accept a plain file", "-rw-r--r--  1 501  20  - 3 Dec  7 16:15 /p/settings.local.json\n", true, null],
  ["accept execute bits", "-rwxr-xr-x  1 501  20  - 3 …\n", true, null],
  ["refuse an ACL (+)", "-rw-r--r--+ 1 501  20  - 3 …\n 0: group:everyone deny delete\n", false, /has an ACL/],
  ["refuse an ACL row behind @", "-rw-r--r--@ 1 501  20  - 3 …\n\tcom.apple.provenance\t11 \n 0: group:everyone deny delete\n", false, /has an ACL/],
  ["refuse an extra xattr", "-rw-r--r--@ 1 501  20  - 3 …\n\tcom.apple.provenance\t11 \n\tcom.example.x\t1 \n", false, /extended attribute com\.example\.x/],
  ["refuse file flags uchg", "-rw-r--r--@ 1 501  20  uchg 2 …\n\tcom.apple.provenance\t11 \n", false, /file flags uchg/],
  ["refuse file flags nodump", "-rw-r--r--  1 501  20  nodump 3 …\n", false, /file flags nodump/],
  ["refuse setuid", "-rwSr--r--  1 501  20  - 3 …\n", false, /setuid, setgid or sticky/],
  ["refuse setgid", "-rw-r-Sr--  1 501  20  - 3 …\n", false, /setuid, setgid or sticky/],
  ["refuse sticky", "-rw-r--r-T  1 501  20  - 3 …\n", false, /setuid, setgid or sticky/],
  ["refuse a non-numeric owner (an account name with a space)", "-rw-r--r--  1 first last  20  - 3 …\n", false, /cannot parse ls output/],
  ["refuse a group named `team -` that would shift the flags field", "-rw-r--r-- 1 501 team - nodump 3 Dec 7 16:15 /p/settings.local.json\n", false, /cannot parse ls output/],
  ["refuse a uid or gid other than expected", "-rw-r--r--  1 502  20  - 3 …\n", false, /owned by 502:20, not 501:20/],
  ["refuse a symlink", "lrwxr-xr-x  1 501  20  - …\n", false, /not a regular file/],
  ["refuse an unexpected line", "-rw-r--r--  1 501  20  - …\nunexpected\n", false, /cannot parse ls output/],
  ["refuse empty output", "", false, /cannot parse ls output/],
])) {
  test(`probe darwin: ${label}`, () => {
    const r = parseDarwinLs(out, F, EXPECT);
    assert.equal(r.ok, ok, JSON.stringify(r));
    if (why && !r.ok) assert.match(r.reason, why);
  });
}

for (const [label, out, ok, why] of /** @type {[string, string, boolean, RegExp | null][]} */ ([
  ["accept", "-rw-r--r--. 1 u g 3 Dec  7 16:15 /p/settings.local.json\n", true, null],
  ["refuse an ACL", "-rw-r--r--+ 1 u g 3 …\n", false, /has an ACL/],
  ["refuse setuid", "-rwsr-xr-x. 1 u g 3 …\n", false, /setuid, setgid or sticky/],
  ["refuse two lines", "-rw-r--r--. 1 u g 3 …\n-rw-r--r--. 1 u g 3 …\n", false, /cannot parse ls output/],
])) {
  test(`probe linux: ${label}`, () => {
    const r = parseLinuxLs(out, F);
    assert.equal(r.ok, ok, JSON.stringify(r));
    if (why && !r.ok) assert.match(r.reason, why);
  });
}

test("probe: a path containing a line feed is refused before the probe runs, on every platform", async () => {
  for (const platform of /** @type {NodeJS.Platform[]} */ (["darwin", "linux", "win32"])) {
    const r = await probeMetadata("/p/a\nb/settings.local.json", platform, EXPECT);
    assert.deepEqual(r, { ok: false, reason: "rx cannot probe a path containing a line break" });
  }
});

test("probe: any other platform is refused", async () => {
  assert.deepEqual(await probeMetadata("/p/x", "win32", EXPECT), { ok: false, reason: "rx cannot check this file's ACLs on win32" });
});

test("probe (real files, macOS): a plain file passes; an xattr, an ACL and a uchg flag are refused", { skip: !darwin }, async () => {
  await withTempDir(async (raw) => {
    const dir = realpathSync(raw);
    const f = (/** @type {string} */ n) => {
      const p = join(dir, n);
      writeFileSync(p, "{}\n");
      return p;
    };
    const plain = f("plain.json");
    const xattr = f("xattr.json");
    execFileSync("xattr", ["-w", "com.example.x", "1", xattr]);
    const acl = f("acl.json");
    execFileSync("chmod", ["+a", "group:everyone deny delete", acl]);
    const flagged = f("flagged.json");
    execFileSync("chflags", ["uchg", flagged]);
    const probe = (/** @type {string} */ p) => probeMetadata(p, "darwin", { uid: /** @type {number} */ (process.getuid?.()), gid: lstatSync(p).gid });
    try {
      assert.deepEqual(await probe(plain), { ok: true });
      const x = await probe(xattr);
      assert.ok(!x.ok && /extended attribute com\.example\.x/.test(x.reason), JSON.stringify(x));
      const a = await probe(acl);
      assert.ok(!a.ok && /has an ACL/.test(a.reason), JSON.stringify(a));
      const u = await probe(flagged);
      assert.ok(!u.ok && /file flags uchg/.test(u.reason), JSON.stringify(u));
    } finally {
      execFileSync("chflags", ["nouchg", flagged]);
      execFileSync("chmod", ["-N", acl]);
    }
  });
});

// ── Names, escaping, the extension test, the keep-on rule ────────────────────────────────────

test("names: 1–256 code units, equal to their trim, no C0, DEL, C1, U+2028 or U+2029", () => {
  for (const ok of ["a", "claude.ai Slack", "plugin:cloudflare:cloudflare", "x".repeat(256)]) assert.equal(nameProblem(ok), null, ok);
  for (const bad of ["", " a", "a ", "x".repeat(257), "a\nb", "a\u007Fb", "a\u0085b", "a\u2028b", "a\u2029b", 3, null]) assert.notEqual(nameProblem(bad), null, JSON.stringify(bad));
});

test("escaping: one line, backslash first, \\u{XXXX} for the rest", () => {
  assert.equal(esc("a\\b\nc\rd\te\u0001f\u2028g\u0085"), "a\\\\b\\nc\\rd\\te\\u{0001}f\\u{2028}g\\u{0085}");
});

test("extension test: outcomes and the first failing rule", async () => {
  await withTempDir(async (raw) => {
    const dir = realpathSync(raw);
    assert.equal(extensionTest(join(dir, "gone")).outcome, "missing-dir");
    mkdirSync(join(dir, "empty"));
    assert.equal(extensionTest(join(dir, "empty")).outcome, "no-package-json");
    mkdirSync(join(dir, "bad"));
    writeFileSync(join(dir, "bad", "package.json"), "[1]");
    assert.equal(extensionTest(join(dir, "bad")).outcome, "unreadable-package-json");
    const lib = ext(dir, "lib", { pkg: { title: undefined, icon: undefined } });
    assert.deepEqual([extensionTest(lib).outcome, extensionTest(lib).reason], ["not-extension", "no manifest name, title or icon"]);
    const noApi = ext(dir, "noapi", { pkg: { dependencies: { other: "1" } } });
    assert.equal(extensionTest(noApi).reason, "no @raycast/api dependency");
    const noEntry = ext(dir, "noentry", { pkg: { commands: [] } });
    assert.equal(extensionTest(noEntry).reason, "no commands, tools or MCP configuration");
    const tools = ext(dir, "tools", { pkg: { commands: undefined, tools: [{ name: "t" }] } });
    assert.equal(extensionTest(tools).outcome, "extension");
    const aiPkg = ext(dir, "aipkg", { pkg: { commands: undefined, ai: { mcp: {} } } });
    assert.equal(extensionTest(aiPkg).outcome, "extension");
    const yaml = ext(dir, "yaml", { pkg: { commands: undefined } });
    writeFileSync(join(yaml, "ai.yaml"), "instructions: |\n  mcp: not a key\n\"mcp\" :\n  servers: {}\n");
    assert.equal(extensionTest(yaml).outcome, "extension");
    const nested = ext(dir, "nested", { pkg: { commands: undefined } });
    writeFileSync(join(nested, "ai.yaml"), "instructions: |\n  mcp: not a key\n");
    assert.equal(extensionTest(nested).outcome, "not-extension");
    const json = ext(dir, "json", { pkg: { commands: undefined } });
    writeFileSync(join(json, "ai.json"), JSON.stringify({ mcp: { x: {} } }));
    assert.equal(extensionTest(json).outcome, "extension");
    const badJson = ext(dir, "badjson", { pkg: { commands: undefined } });
    writeFileSync(join(badJson, "ai.json"), "[]");
    assert.equal(extensionTest(badJson).outcome, "unreadable-ai-config");
  });
});

test("keep-on rule: slug from package.json name only, normalized, claude.ai stripped, short slugs dropped", () => {
  // The folder name is a local choice, not the extension's identity: raycast-docs (name raydocs)
  // must not keep claude.ai Claude Docs on through a "docs" folder slug.
  const docs = slugsFor({ name: "raydocs" });
  assert.deepEqual(docs, ["raydocs"]);
  assert.equal(belongsTo("claude.ai Claude Docs", docs), null);
  assert.equal(belongsTo("claude.ai Slack", docs), null);
  assert.deepEqual(slugsFor({ name: "Fathom" }), ["fathom"]);
  assert.deepEqual(slugsFor({}), []);
  const craft = slugsFor({ name: "craft" });
  assert.equal(belongsTo("claude.ai Reverse Claude Daily Notes in Craft", craft), "craft");
  assert.deepEqual(slugsFor({ name: "ab" }), []);
  assert.equal(belongsTo("claude.ai Product Hunt", slugsFor({ name: "producthunt" })), "producthunt");
});

// ── setup and list ────────────────────────────────────────────────────────────────────────────

test("setup: argument errors are ERROR args alone", async () => {
  await world(async ({ env }) => {
    for (const argv of [["mcp", "setup"], ["mcp", "setup", "--add", "a\u0001"], ["mcp", "setup", "--add", "x", "--remove", "x"], ["mcp", "allow", " pad", "--root", "."]]) {
      const r = await rx([...argv, "--json"], { env });
      assert.equal(r.code, 2, argv.join(" "));
      assert.deepEqual(r.json.results.map((/** @type {any} */ x) => `${x.verdict} ${x.id}`), ["ERROR args"], argv.join(" "));
    }
    assert.equal(existsSync(mcpPaths().config), false);
  });
});

test("setup --from imports disabledMcpServers read-only, unions --add, drops --remove, and writes 0600 in a 0700 directory", async () => {
  await world(async ({ dir, env, claudeJson }) => {
    const proj = join(dir, "proj");
    mkdirSync(proj);
    const cj = JSON.stringify({ projects: { [proj]: { disabledMcpServers: ["things", "claude.ai Slack", "things"] } } });
    writeFileSync(claudeJson, cj);
    const r = await rx(["mcp", "setup", "--from", proj, "--add", "MCP_DOCKER", "--remove", "things", "--json"], { env });
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(verdicts(r), { "mcp-config": "PASS", "claude-json": "PASS", "mcp-from": "PASS", "mcp-save": "PASS" });
    assert.deepEqual(r.json.data.after, ["MCP_DOCKER", "claude.ai Slack"]);
    assert.deepEqual(r.json.data.from, { dir: proj, key: proj, count: 2 });
    assert.equal(r.json.data.publication, "ok");
    const p = mcpPaths();
    assert.equal(lstatSync(p.dir).mode & 0o777, 0o700);
    assert.equal(lstatSync(p.list).mode & 0o777, 0o600);
    assert.equal(existsSync(p.lock), false, "the lock is released");
    assert.equal(readFileSync(claudeJson, "utf8"), cj, ".claude.json is untouched");
    const again = await rx(["mcp", "setup", "--add", "MCP_DOCKER", "--json"], { env });
    assert.match(result(again, "mcp-save").message, /^unchanged: 2 servers/);
    const list = await rx(["mcp", "list", "--json"], { env });
    assert.deepEqual(list.json.data.servers, ["MCP_DOCKER", "claude.ai Slack"]);
  });
});

test("setup --from: FAIL for no entry, an empty list, a non-array and invalid names; nothing written", async () => {
  await world(async ({ dir, env, claudeJson }) => {
    writeFileSync(claudeJson, JSON.stringify({ projects: { [join(dir, "e")]: { disabledMcpServers: [] }, [join(dir, "n")]: { disabledMcpServers: "x" }, [join(dir, "i")]: { disabledMcpServers: ["ok", " bad", 3] } } }));
    const cases = [["nope", /no entry for/], ["e", /absent or empty/], ["n", /is not an array/], ["i", /2 invalid names/]];
    for (const [d, re] of /** @type {[string, RegExp][]} */ (cases)) {
      const r = await rx(["mcp", "setup", "--from", join(dir, d), "--json"], { env });
      assert.equal(r.code, 1, d);
      assert.match(result(r, "mcp-from").message, re);
      assert.equal(result(r, "mcp-save").message, "not reached: mcp-from did not pass");
    }
    const r = await rx(["mcp", "setup", "--from", join(dir, "i"), "--json"], { env });
    assert.deepEqual(result(r, "mcp-from").details.map((/** @type {any} */ d) => d.text), ["index 1: has leading or trailing whitespace", "index 2: not a string"]);
    assert.equal(existsSync(mcpPaths().list), false);
  });
});

test("setup --remove of a name not in the list is a WARN with one detail; a removal that took effect names allow", async () => {
  await world(async ({ env }) => {
    storeList(["a", "b"]);
    const r = await rx(["mcp", "setup", "--remove", "a", "--remove", "zzz", "--json"], { env });
    assert.equal(r.code, 0);
    const save = result(r, "mcp-save");
    assert.equal(save.verdict, "WARN");
    assert.deepEqual(save.details.map((/** @type {any} */ d) => d.text), ["zzz is not in the list", "project files that already deny it keep it; use rx mcp allow a --root <dir> per project"]);
    assert.deepEqual(r.json.data.removed, ["a"]);
  });
});

test("list policy: a group-readable list or mcp/, a symlinked mcp/, a hard-linked or malformed list are ERROR mcp-config and never repaired", async () => {
  await world(async ({ dir, env }) => {
    const p = storeList(["a"]);
    chmodSync(p.list, 0o644);
    let r = await rx(["mcp", "list", "--json"], { env });
    assert.equal(r.code, 2);
    assert.match(result(r, "mcp-config").message, /chmod 600/);
    chmodSync(p.list, 0o600);
    chmodSync(p.dir, 0o755);
    r = await rx(["mcp", "list", "--json"], { env });
    assert.match(result(r, "mcp-config").message, /chmod 700/);
    chmodSync(p.dir, 0o700);
    linkSync(p.list, join(dir, "hard"));
    r = await rx(["mcp", "setup", "--add", "b", "--json"], { env });
    assert.match(result(r, "mcp-config").message, /2 hard links/);
    rmSync(join(dir, "hard"));
    const malformed = JSON.stringify({ version: 1, servers: ["b", "a"], exceptions: {}, updatedAt: new Date().toISOString() });
    writeFileSync(p.list, malformed);
    r = await rx(["mcp", "setup", "--add", "c", "--json"], { env });
    assert.equal(r.code, 2);
    assert.match(result(r, "mcp-config").message, /malformed: servers is not sorted/);
    assert.equal(readFileSync(p.list, "utf8"), malformed, "never overwritten");
    assert.equal(existsSync(p.lock), false);
    rmSync(p.dir, { recursive: true });
    mkdirSync(join(dir, "elsewhere"), { mode: 0o700 });
    symlinkSync(join(dir, "elsewhere"), p.dir);
    r = await rx(["mcp", "list", "--json"], { env });
    assert.match(result(r, "mcp-config").message, /is a symlink/);
  });
});

// ── apply ─────────────────────────────────────────────────────────────────────────────────────

test("apply: adds the list's servers after existing entries, keeps every other key, entry and its order, skips kept-on and excepted", async () => {
  await world(async ({ dir, env }) => {
    const original = { permissions: { allow: ["Bash(ls)"] }, deniedMcpServers: [{ serverName: "a", note: 1 }, { serverUrl: "https://x" }, "odd", { serverName: "a" }], enabledPlugins: { p: true }, outputStyle: "x" };
    const root = ext(dir, "raycast-craft", { settings: original, pkg: { name: "craft" } });
    storeList(["a", "b", "claude.ai Craft", "c"], { [root]: ["c"] });
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(r.code, 0, r.stdout);
    const doc = settingsOf(root);
    assert.deepEqual(Object.keys(doc), ["permissions", "deniedMcpServers", "enabledPlugins", "outputStyle"]);
    assert.deepEqual(doc.deniedMcpServers, [...original.deniedMcpServers, { serverName: "b" }]);
    assert.deepEqual(doc.permissions, original.permissions);
    const row = r.json.data.projects[0];
    assert.deepEqual([row.outcome, row.added, row.keptOn, row.excepted], ["written", ["b"], ["claude.ai Craft"], ["c"]]);
    assert.match(result(r, "mcp-plan").details[0].text, /\+1 b; kept on: claude\.ai Craft \(slug craft\); exception: c$/);
    assert.equal(result(r, "mcp-write").details.at(-1).text, "restart or start Claude Code sessions in these projects after this; a session open now keeps its servers until it restarts");
    assert.equal(existsSync(mcpPaths().lock), false);
    const again = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(result(again, "mcp-plan").message, "every project is up to date");
    assert.equal(result(again, "mcp-write").message, "nothing to change");
  });
});

test("apply: an absent deniedMcpServers is created at the end; a new folder and file are created 0755/0644", async () => {
  await world(async ({ dir, env }) => {
    const a = ext(dir, "alpha", { settings: { permissions: {}, outputStyle: "x" } });
    const b = ext(dir, "beta");
    storeList(["MCP_DOCKER"]);
    for (const root of [a, b]) assert.equal((await rx(["mcp", "apply", "--root", root, "--json"], { env })).code, 0);
    assert.deepEqual(Object.keys(settingsOf(a)), ["permissions", "outputStyle", "deniedMcpServers"]);
    assert.equal(readFileSync(join(b, SETTINGS), "utf8"), '{\n  "deniedMcpServers": [\n    {\n      "serverName": "MCP_DOCKER"\n    }\n  ]\n}\n');
    assert.equal(lstatSync(join(b, ".claude")).mode & 0o777, 0o755);
    assert.equal(lstatSync(join(b, SETTINGS)).mode & 0o777, 0o644);
  });
});

test("apply: an existing file keeps its permission bits", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: {} });
    chmodSync(join(root, SETTINGS), 0o600);
    storeList(["x"]);
    assert.equal((await rx(["mcp", "apply", "--root", root], { env })).code, 0);
    assert.equal(lstatSync(join(root, SETTINGS)).mode & 0o777, 0o600);
  });
});

test("apply: the gitignore gate FAILs a project whose own .gitignore does not exclude the file, and creates nothing in it", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { gitignore: "node_modules\n" });
    storeList(["x"]);
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(r.code, 1);
    assert.equal(result(r, "mcp-gitignore").verdict, "FAIL");
    assert.equal(result(r, "mcp-gitignore").details[0].text, `${root}: add the line .claude/settings.local.json to ${root}/.gitignore`);
    assert.equal(existsSync(join(root, ".claude")), false);
    assert.deepEqual([r.json.data.projects[0].outcome, r.json.data.projects[0].gitignored], ["not-gitignored", false]);
  });
});

test("apply: inspection refuses a symlinked .claude, a symlinked file, a hard-linked file and another owner's file", async () => {
  await world(async ({ dir, env }) => {
    storeList(["x"]);
    const target = join(dir, "target.json");
    writeFileSync(target, "{}\n");
    const cases = /** @type {[string, (root: string) => void, RegExp][]} */ ([
      ["dirlink", (root) => { mkdirSync(join(dir, "real-claude")); symlinkSync(join(dir, "real-claude"), join(root, ".claude")); }, /\.claude: it is a symlink/],
      ["filelink", (root) => { mkdirSync(join(root, ".claude")); symlinkSync(target, join(root, SETTINGS)); }, /settings\.local\.json: it is a symlink/],
      ["hardlink", (root) => { mkdirSync(join(root, ".claude")); linkSync(target, join(root, SETTINGS)); }, /it has 2 hard links/],
    ]);
    for (const [name, setup, re] of cases) {
      const root = ext(dir, name);
      setup(root);
      const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
      assert.equal(r.code, 1, name);
      assert.match(result(r, "mcp-files").details[0].text, re, name);
      assert.equal(readFileSync(target, "utf8"), "{}\n", name);
    }
    const owned = ext(dir, "owned", { settings: {} });
    const getuid = process.getuid;
    process.getuid = () => 4242424;
    try {
      const ins = await inspectProject(owned);
      assert.match(String(ins.refused), /\.claude: it is owned by uid \d+, not by you/);
      const r = await rx(["mcp", "list", "--json"], { env });
      assert.match(result(r, "mcp-config").message, /mcp is owned by uid \d+, not by you; move it aside/);
    } finally {
      process.getuid = getuid;
    }
  });
});

test("apply: the metadata probe refuses an ACL behind @, an extra xattr, a file flag and special mode bits; the file is untouched", { skip: !darwin }, async () => {
  await world(async ({ dir, env }) => {
    storeList(["x"]);
    /** @type {[string, (file: string) => void, RegExp][]} */
    const cases = [
      ["acl", (f) => execFileSync("chmod", ["+a", "group:everyone deny delete", f]), /has an ACL/],
      ["xattr", (f) => execFileSync("xattr", ["-w", "com.example.x", "1", f]), /extended attribute com\.example\.x/],
      ["flag", (f) => execFileSync("chflags", ["nodump", f]), /file flags nodump/],
      ["setuid", (f) => chmodSync(f, 0o4644), /setuid, setgid or sticky/],
    ];
    for (const [name, mark, re] of cases) {
      const root = ext(dir, name, { settings: {} });
      const f = join(root, SETTINGS);
      mark(f);
      const before = readFileSync(f, "utf8");
      try {
        const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
        assert.equal(r.code, 1, `${name}: ${r.stdout}`);
        assert.match(result(r, "mcp-files").details[0].text, re, name);
        assert.equal(readFileSync(f, "utf8"), before, name);
      } finally {
        if (name === "acl") execFileSync("chmod", ["-N", f]);
      }
    }
  });
});

test("apply: a file rx cannot rewrite without reformatting is refused", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: '{"a":1}\n' });
    storeList(["x"]);
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.match(result(r, "mcp-files").details[0].text, /without reformatting it/);
    assert.equal(readFileSync(join(root, SETTINGS), "utf8"), '{"a":1}\n');
  });
});

test("apply: the pre-rename recheck refuses a file that changed after inspection, writes nothing there and leaves no temp file", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: { a: 1 } });
    storeList(["x"]);
    const concurrent = JSON.stringify({ a: 2 }, null, 2) + "\n";
    _setProjectHooksForTests({ beforeCompare: (ins) => writeFileSync(ins.file, concurrent) });
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(r.code, 1, r.stdout);
    assert.equal(result(r, "mcp-write").verdict, "FAIL");
    assert.match(result(r, "mcp-write").details[0].text, /changed while rx was working; nothing written there/);
    assert.equal(readFileSync(join(root, SETTINGS), "utf8"), concurrent);
    assert.deepEqual(readdirSync(join(root, ".claude")), ["settings.local.json"]);
    assert.equal(r.json.data.projects[0].outcome, "write-refused");
  });
});

test("apply-all: an internal error stops committing; the project in progress is write-error, the rest aborted, the lock released", async () => {
  await world(async ({ dir, env, claudeJson }) => {
    const roots = ["a1", "a2", "a3"].map((n) => ext(dir, n, { settings: {} }));
    writeFileSync(claudeJson, JSON.stringify({ projects: Object.fromEntries(roots.map((r) => [r, {}])) }));
    storeList(["x"]);
    let calls = 0;
    _setProjectHooksForTests({ beforeCompare: () => { if (++calls === 2) throw new Error("boom"); } });
    const r = await rx(["mcp", "apply-all", "--json"], { env });
    assert.equal(r.code, 2);
    assert.deepEqual(r.json.data.projects.map((/** @type {any} */ p) => p.outcome), ["written", "write-error", "aborted"]);
    assert.equal(result(r, "mcp-write").verdict, "ERROR");
    assert.ok(result(r, "mcp-write").details.some((/** @type {any} */ d) => d.text === `${roots[2]}: not written; the run stopped after an error in ${roots[1]}`));
    assert.deepEqual(settingsOf(roots[1]), {});
    assert.deepEqual(readdirSync(join(roots[1], ".claude")), ["settings.local.json"]);
    assert.equal(existsSync(mcpPaths().lock), false);
  });
});

test("apply-all: canonical paths deduplicate aliases (one project, alias counted), and exceptions keyed by an alias apply", async () => {
  await world(async ({ dir, env, claudeJson }) => {
    const root = ext(dir, "alpha", { settings: {} });
    const alias = join(dir, "alias");
    symlinkSync(root, alias);
    writeFileSync(claudeJson, JSON.stringify({ projects: { [root]: {}, [alias]: {}, [join(dir, "gone")]: {}, [join(dir, "nopkg")]: {} } }));
    mkdirSync(join(dir, "nopkg"));
    storeList(["x", "y"], { [alias]: ["y"] });
    const r = await rx(["mcp", "apply-all", "--json"], { env });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(result(r, "mcp-targets").message, "1 of 4 project entries are Raycast extensions");
    assert.deepEqual(r.json.data.skipped, { alias: 1, "missing-dir": 1, "no-package-json": 1, "not-extension": 0, "unreadable-package-json": [], "unreadable-ai-config": [] });
    assert.equal(r.json.data.projects.length, 1);
    assert.deepEqual(settingsOf(root).deniedMcpServers, [{ serverName: "x" }]);
    const list = await rx(["mcp", "list", "--json"], { env });
    assert.deepEqual(list.json.data.exceptions, { [root]: ["y"] });
  });
});

test("dry runs and list create, change and delete nothing in the projects, rx's config or .claude.json, even transiently (scratch state under the OS temp dir is allowed)", async () => {
  await world(async ({ dir, env, claudeJson }) => {
    const root = ext(dir, "alpha", { settings: { deniedMcpServers: [{ serverName: "y" }] } });
    const fresh = ext(dir, "beta");
    writeFileSync(claudeJson, JSON.stringify({ projects: { [root]: { disabledMcpServers: ["z"] }, [fresh]: {} } }));
    const runs = [
      ["mcp", "setup", "--from", root, "--add", "q", "--dry-run"],
      ["mcp", "list"],
      ["mcp", "apply", "--root", fresh, "--dry-run"],
      ["mcp", "apply-all", "--dry-run"],
      ["mcp", "allow", "y", "--root", root, "--dry-run"],
      ["mcp", "allow", "y", "--undo", "--root", root, "--dry-run"],
    ];
    // Every directory and file under the world (projects, config, .claude.json) is read-only while
    // the runs happen: a create, change or delete there, even one undone before the run ends, fails
    // and surfaces as an ERROR. The gitignore check's scratch repo lives under os.tmpdir(), outside.
    /** @param {boolean} stored */
    const check = async (stored) => {
      const thaw = freeze(dir);
      try {
        const before = tree(dir);
        for (const argv of runs) {
          const r = await rx([...argv, "--json"], { env });
          assert.notEqual(r.code, 2, `${stored ? "list stored" : "no list"}: ${argv.join(" ")}: ${r.stdout}`);
          assert.deepEqual(tree(dir), before, argv.join(" "));
        }
      } finally {
        thaw();
      }
    };
    await check(false);
    assert.equal(existsSync(join(dir, "config")), false);
    storeList(["x", "y"], { [fresh]: ["x"] });
    await check(true);
    const plan = await rx(["mcp", "apply-all", "--dry-run", "--json"], { env });
    assert.equal(result(plan, "mcp-plan").message, "dry run: would add 2 entries across 2 projects");
    assert.deepEqual(plan.json.data.projects.map((/** @type {any} */ p) => [p.outcome, p.added, p.excepted]), [["planned", ["x"], []], ["planned", ["y"], ["x"]]]);
  });
});

// ── The lock ──────────────────────────────────────────────────────────────────────────────────

test("lock: an existing lock file, even empty, is ERROR mcp-config; it is never evicted and nothing is written", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: {} });
    const p = storeList(["x"]);
    for (const content of ["", JSON.stringify({ token: "0".repeat(32), pid: 1, startedAt: "2000-01-01T00:00:00.000Z" })]) {
      writeFileSync(p.lock, content);
      for (const argv of [["mcp", "apply", "--root", root], ["mcp", "setup", "--add", "y"], ["mcp", "allow", "x", "--root", root]]) {
        const r = await rx([...argv, "--json"], { env });
        assert.equal(r.code, 2, argv.join(" "));
        assert.equal(result(r, "mcp-config").message, `${p.lock} exists: another rx mcp may be running; if none is, delete ${p.lock}`);
        assert.ok(r.json.results.slice(1).every((/** @type {any} */ x) => x.message === "not reached: mcp-config did not pass"));
        assert.equal(readFileSync(p.lock, "utf8"), content, "never evicted");
      }
      assert.deepEqual(settingsOf(root), {});
      assert.deepEqual(JSON.parse(readFileSync(p.list, "utf8")).servers, ["x"]);
    }
    const dry = await rx(["mcp", "apply", "--root", root, "--dry-run", "--json"], { env });
    assert.equal(result(dry, "mcp-config").verdict, "PASS", "a dry run takes no lock");
  });
});

test("lock: a run releases only a lock that still holds its own token", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: {} });
    const p = storeList(["x"]);
    /** @type {string[]} */
    const seen = [];
    _setProjectHooksForTests({ beforeCompare: () => { seen.push(readFileSync(p.lock, "utf8")); writeFileSync(p.lock, JSON.stringify({ token: "f".repeat(32) })); } });
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(r.code, 0, r.stdout);
    assert.match(JSON.parse(seen[0]).token, /^[0-9a-f]{32}$/, "the lock was held during the write");
    assert.equal(readFileSync(p.lock, "utf8"), JSON.stringify({ token: "f".repeat(32) }), "a foreign token is left alone");
  });
});

// ── allow ─────────────────────────────────────────────────────────────────────────────────────

test("allow: removes every exact entry, leaves non-exact ones with a WARN, and records the exception", async () => {
  await world(async ({ dir, env }) => {
    const entries = [{ serverName: "x" }, { serverName: "x", note: "mine" }, { serverName: "y" }, { serverUrl: "https://x" }, { serverName: "x" }];
    const root = ext(dir, "alpha", { settings: { a: 1, deniedMcpServers: entries, z: 2 } });
    storeList(["x", "y"]);
    const r = await rx(["mcp", "allow", "x", "--root", root, "--json"], { env });
    assert.equal(r.code, 0, r.stdout);
    const allowed = result(r, "mcp-allow");
    assert.equal(allowed.verdict, "WARN");
    assert.equal(allowed.message, `1 other entry still deny x; edit ${join(root, SETTINGS)} by hand`);
    assert.equal(allowed.details.at(-1).text, `entries matching by serverUrl or serverCommand are not checked; if x stays off, look for them in ${join(root, SETTINGS)}`);
    assert.deepEqual(settingsOf(root), { a: 1, deniedMcpServers: [{ serverName: "x", note: "mine" }, { serverName: "y" }, { serverUrl: "https://x" }], z: 2 });
    assert.deepEqual([r.json.data.removed, r.json.data.nonExact, r.json.data.exception], [2, 1, "recorded"]);
    assert.deepEqual((await rx(["mcp", "list", "--json"], { env })).json.data.exceptions, { [root]: ["x"] });
    // A later apply skips the exception.
    const again = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(result(again, "mcp-plan").message, "every project is up to date");
    const rerun = await rx(["mcp", "allow", "x", "--root", root, "--json"], { env });
    assert.equal(result(rerun, "mcp-exception").message, "exception already recorded");
    // --undo removes the exception and touches no project file.
    const before = readFileSync(join(root, SETTINGS), "utf8");
    const undo = await rx(["mcp", "allow", "x", "--undo", "--root", root, "--json"], { env });
    assert.equal(result(undo, "mcp-files").message, "--undo touches no project file");
    assert.match(result(undo, "mcp-exception").message, /^removed exception x for .*; the next rx mcp apply denies it again$/);
    assert.equal(readFileSync(join(root, SETTINGS), "utf8"), before);
    assert.deepEqual((await rx(["mcp", "list", "--json"], { env })).json.data.exceptions, {});
  });
});

test("allow with no list stored removes exact entries and backs the file up, holding the lock while it writes, and records nothing", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: { deniedMcpServers: [{ serverName: "x" }] } });
    /** @type {boolean[]} */
    const lockedAt = [];
    _setProjectHooksForTests({ beforeBackup: () => lockedAt.push(existsSync(mcpPaths().lock)), beforeCommit: () => lockedAt.push(existsSync(mcpPaths().lock)) });
    const r = await rx(["mcp", "allow", "x", "--root", root, "--json"], { env });
    assert.deepEqual(lockedAt, [true, true], "the lock is held for the backup and the write");
    assert.equal(r.code, 0, r.stdout);
    assert.equal(result(r, "mcp-config").verdict, "N/A");
    assert.equal(result(r, "mcp-exception").verdict, "N/A");
    assert.equal(r.json.data.exception, "no-list");
    assert.deepEqual(settingsOf(root).deniedMcpServers, []);
    const p = mcpPaths();
    assert.deepEqual(readdirSync(p.dir), ["backups"], "no list, and the lock is released: only the backup");
    assert.equal(readFileSync(/** @type {string} */ (r.json.data.backup), "utf8"), JSON.stringify({ deniedMcpServers: [{ serverName: "x" }] }, null, 2) + "\n");
  });
});

test("allow with no list stored takes the lock when it will write: an existing lock is ERROR mcp-config and nothing is written; with nothing to remove it takes no lock", async () => {
  await world(async ({ dir, env }) => {
    const original = JSON.stringify({ deniedMcpServers: [{ serverName: "x" }] }, null, 2) + "\n";
    const root = ext(dir, "alpha", { settings: original });
    const p = mcpPaths();
    mkdirSync(p.dir, { recursive: true, mode: 0o700 });
    chmodSync(p.config, 0o700);
    chmodSync(p.dir, 0o700);
    writeFileSync(p.lock, "");
    const r = await rx(["mcp", "allow", "x", "--root", root, "--json"], { env });
    assert.equal(r.code, 2, r.stdout);
    assert.equal(result(r, "mcp-config").message, `${p.lock} exists: another rx mcp may be running; if none is, delete ${p.lock}`);
    assert.equal(readFileSync(join(root, SETTINGS), "utf8"), original);
    assert.deepEqual(readdirSync(p.dir), [".rx-lock"], "no backup, lock untouched");
    const none = await rx(["mcp", "allow", "zzz", "--root", root, "--json"], { env });
    assert.equal(none.code, 0, none.stdout);
    assert.equal(result(none, "mcp-config").verdict, "N/A");
    assert.equal(result(none, "mcp-allow").verdict, "N/A");
  });
});

test("allow: a list publication that fails after the project write is ERROR mcp-exception with the rerun instruction", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha one", { settings: { deniedMcpServers: [{ serverName: "x" }] } });
    const p = storeList(["x"]);
    const listBefore = readFileSync(p.list, "utf8");
    _setListHooksForTests({ beforeRename: () => { throw new Error("disk full"); } });
    const r = await rx(["mcp", "allow", "x", "--root", root, "--json"], { env });
    assert.equal(r.code, 2);
    assert.equal(result(r, "mcp-exception").message, `removed the deny from ${join(root, SETTINGS)} but could not record the exception; the next rx mcp apply denies x again; run rx mcp allow x --root '${root}' again`);
    assert.equal(readFileSync(p.list, "utf8"), listBefore);
    assert.deepEqual(readdirSync(p.dir).sort(), ["backups", "list.json"], "the temp and the lock are gone");
    _setListHooksForTests({ syncDir: () => { throw new Error("EIO"); } });
    const rerun = await rx(["mcp", "allow", "x", "--root", root, "--json"], { env });
    assert.equal(result(rerun, "mcp-allow").verdict, "N/A");
    assert.equal(result(rerun, "mcp-exception").verdict, "ERROR");
    assert.match(result(rerun, "mcp-exception").message, /saved in .*; directory sync failed, durability not confirmed$/);
    assert.equal(rerun.json.data.exception, "recorded");
  });
});

test("apply: mcp-keep-on WARNs about a server named after the extension that an entry already denies, and leaves it", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "raycast fathom", { pkg: { name: "fathom" }, settings: { deniedMcpServers: [{ serverName: "claude.ai Fathom" }] } });
    storeList(["claude.ai Fathom", "fathom", "other"]);
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(result(r, "mcp-keep-on").verdict, "WARN");
    assert.equal(result(r, "mcp-keep-on").details[0].text, `${root}: claude.ai Fathom (slug fathom); rx mcp allow 'claude.ai Fathom' --root '${root}' removes an exact entry; edit ${join(root, SETTINGS)} by hand for any other`);
    assert.deepEqual(settingsOf(root).deniedMcpServers, [{ serverName: "claude.ai Fathom" }, { serverName: "other" }]);
    assert.deepEqual([r.json.data.projects[0].keptOn, r.json.data.projects[0].alreadyDeniedOwn], [["fathom"], ["claude.ai Fathom"]]);
  });
});

test("apply: a root that is not an extension FAILs mcp-targets; a failed directory sync is ERROR written-unsynced and verify still runs", async () => {
  await world(async ({ dir, env }) => {
    storeList(["x"]);
    const lib = ext(dir, "lib", { pkg: { icon: undefined } });
    const r = await rx(["mcp", "apply", "--root", lib, "--json"], { env });
    assert.equal(r.code, 1);
    assert.equal(result(r, "mcp-targets").message, `${lib} is not a Raycast extension: not-extension: no manifest name, title or icon`);
    const root = ext(dir, "alpha", { settings: {} });
    _setProjectHooksForTests({ syncDir: () => { throw new Error("EIO"); } });
    const u = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(u.code, 2);
    assert.equal(result(u, "mcp-write").verdict, "ERROR");
    assert.equal(result(u, "mcp-write").details[0].text, `${join(root, SETTINGS)}: written; directory sync failed, durability not confirmed`);
    assert.equal(result(u, "mcp-verify").verdict, "PASS");
    assert.equal(u.json.data.projects[0].outcome, "written-unsynced");
  });
});

test("text messages escape paths onto one line; data carries the raw path", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "tab\there", { gitignore: null });
    storeList(["x"]);
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(result(r, "mcp-targets").message, `${dir}/tab\\there is a Raycast extension`);
    assert.equal(r.json.data.projects[0].path, root);
  });
});

// ── Codex round 1 ─────────────────────────────────────────────────────────────────────────────

test("F1: a .claude directory replaced by a symlink after inspection is refused before the temp file and before the rename; nothing lands outside the project", async () => {
  await world(async ({ dir, env }) => {
    storeList(["x"]);
    const outside = join(dir, "outside");
    mkdirSync(outside);
    /** @param {string} root */
    const swap = (root) => {
      renameSync(join(root, ".claude"), join(root, ".claude-moved"));
      symlinkSync(outside, join(root, ".claude"));
    };
    for (const [name, hook] of /** @type {const} */ ([["before-temp", "beforeCommit"], ["before-rename", "beforeCompare"]])) {
      const root = ext(dir, name);
      mkdirSync(join(root, ".claude"));
      _setProjectHooksForTests({ [hook]: () => swap(root) });
      const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
      assert.equal(r.code, 1, `${name}: ${r.stdout}`);
      const detail = result(r, "mcp-write").details[0].text;
      const row = r.json.data.projects[0];
      assert.deepEqual(readdirSync(outside), [], name);
      assert.equal(row.outcome, "write-refused", name);
      const replacedText = `${join(root, ".claude")} was replaced while rx was working; nothing written there; run the command again`;
      const moved = readdirSync(join(root, ".claude-moved"));
      if (hook === "beforeCommit") {
        // Refused before the temp file existed: nothing is left anywhere.
        assert.equal(detail, replacedText, name);
        assert.deepEqual(moved, [], name);
        assert.equal(row.leftoverTemp, null, name);
      } else {
        // The temp file was created in the folder that was then moved away. Node has no unlinkat,
        // so rx cannot delete it there; it names it instead.
        assert.equal(moved.length, 1, name);
        assert.match(moved[0], /^settings\.local\.json\.rx-\d+-[0-9a-f]{8}\.tmp$/, name);
        const st = lstatSync(join(root, ".claude-moved"));
        assert.deepEqual(row.leftoverTemp, { name: moved[0], dev: st.dev, ino: st.ino }, name);
        assert.equal(detail, `${replacedText}; rx's temp file ${moved[0]} remains inside the .claude directory that was moved away (dev ${st.dev}, ino ${st.ino}); delete it by hand`, name);
      }
    }
  });
});

test("F2: a short write that stops making progress never replaces the project file or the list", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: { keep: "this" } });
    const p = storeList(["x"]);
    const original = readFileSync(join(root, SETTINGS), "utf8");
    let calls = 0;
    /** @type {(fd: number, buf: Buffer, off: number, len: number) => number} */
    const short = (fd, buf, off, len) => (++calls === 1 ? writeSync(fd, buf, off, Math.max(1, Math.floor(len / 2))) : 0);
    _setProjectHooksForTests({ beforeCommit: () => _setWriteSyncForTests(short) });
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    _setWriteSyncForTests(null);
    assert.equal(r.code, 2, r.stdout);
    assert.match(result(r, "mcp-write").details[0].text, /not written: short write/);
    assert.equal(readFileSync(join(root, SETTINGS), "utf8"), original);
    assert.deepEqual(readdirSync(join(root, ".claude")), ["settings.local.json"]);
    const listBefore = readFileSync(p.list, "utf8");
    calls = 0;
    _setListHooksForTests({ beforePublish: () => _setWriteSyncForTests(short) });
    const s2 = await rx(["mcp", "setup", "--add", "y", "--json"], { env });
    _setWriteSyncForTests(null);
    assert.equal(s2.code, 2, s2.stdout);
    assert.match(result(s2, "mcp-save").details[0].text, /: not changed: short write/);
    assert.equal(readFileSync(p.list, "utf8"), listBefore);
    assert.deepEqual(readdirSync(p.dir).sort(), ["backups", "list.json"]);
  });
});

test("F3: a list edited, or created, while rx works is never overwritten; the publication check reports it", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: { deniedMcpServers: [{ serverName: "x" }] } });
    const p = storeList(["x"]);
    const edit = JSON.stringify({ version: 1, servers: ["hand", "x"], exceptions: {}, updatedAt: new Date().toISOString() }, null, 2) + "\n";
    _setProjectHooksForTests({ beforeCommit: () => writeFileSync(p.list, edit) });
    const r = await rx(["mcp", "allow", "x", "--root", root, "--json"], { env });
    assert.equal(r.code, 2, r.stdout);
    assert.equal(result(r, "mcp-exception").verdict, "ERROR");
    assert.equal(result(r, "mcp-exception").details[0].text, `${p.list} changed while rx was working; rx did not overwrite it, so that edit stands`);
    assert.equal(readFileSync(p.list, "utf8"), edit);
    _setProjectHooksForTests(null);
    rmSync(p.list);
    const appeared = "{ not even json\n";
    _setListHooksForTests({ beforeRename: () => writeFileSync(p.list, appeared, { mode: 0o600 }) });
    const s2 = await rx(["mcp", "setup", "--add", "y", "--json"], { env });
    assert.equal(s2.code, 2, s2.stdout);
    assert.equal(result(s2, "mcp-save").details[0].text, `${p.list} appeared while rx was working; rx did not overwrite it`);
    assert.equal(readFileSync(p.list, "utf8"), appeared);
    assert.equal(s2.json.data.after, null);
  });
});

test("F5: a file that is not valid UTF-8 is refused, even when its lossy decoding would round-trip", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: {} });
    const bytes = Buffer.concat([Buffer.from('{\n  "a": "'), Buffer.from([0xff]), Buffer.from('"\n}\n')]);
    writeFileSync(join(root, SETTINGS), bytes);
    storeList(["x"]);
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(r.code, 1, r.stdout);
    assert.equal(result(r, "mcp-files").details[0].text, `${root}: ${join(root, SETTINGS)} is not valid UTF-8; rx cannot rewrite it`);
    assert.ok(readFileSync(join(root, SETTINGS)).equals(bytes));
  });
});

test("F6: a config failure found at publication is the publication check's ERROR; mcp-config is never emitted twice", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: { deniedMcpServers: [{ serverName: "x" }] } });
    const p = storeList(["x"]);
    const ids = (/** @type {any} */ r) => r.json.results.map((/** @type {any} */ x) => x.id);
    _setProjectHooksForTests({ beforeCompare: () => chmodSync(p.dir, 0o755) });
    const r = await rx(["mcp", "allow", "x", "--root", root, "--json"], { env });
    chmodSync(p.dir, 0o700);
    assert.equal(r.code, 2, r.stdout);
    assert.deepEqual(ids(r), ["mcp-config", "mcp-targets", "mcp-files", "mcp-gitignore", "mcp-allow", "mcp-write", "mcp-verify", "mcp-exception"]);
    assert.equal(result(r, "mcp-config").verdict, "PASS");
    assert.equal(result(r, "mcp-exception").verdict, "ERROR");
    assert.match(result(r, "mcp-exception").details[0].text, /: not changed: .*has mode 0755; it must have no group or other bit: chmod 700/);
    _setProjectHooksForTests(null);
    _setListHooksForTests({ beforePublish: () => chmodSync(p.dir, 0o755) });
    const s2 = await rx(["mcp", "setup", "--add", "y", "--json"], { env });
    chmodSync(p.dir, 0o700);
    assert.deepEqual(ids(s2), ["mcp-config", "claude-json", "mcp-from", "mcp-save"]);
    assert.equal(result(s2, "mcp-save").verdict, "ERROR");
  });
});

test("F8: allow after a refused or failed write reports mcp-verify and mcp-exception as not reached", async () => {
  await world(async ({ dir, env }) => {
    storeList(["x"]);
    for (const [name, hooks] of /** @type {[string, Parameters<typeof _setProjectHooksForTests>[0]][]} */ ([
      ["write-refused", { beforeCompare: (ins) => writeFileSync(ins.file, JSON.stringify({ deniedMcpServers: [{ serverName: "x" }], b: 1 }, null, 2) + "\n") }],
      ["write-error", { beforeCommit: () => { throw new Error("boom"); } }],
    ])) {
      const root = ext(dir, name, { settings: { deniedMcpServers: [{ serverName: "x" }] } });
      _setProjectHooksForTests(hooks);
      const r = await rx(["mcp", "allow", "x", "--root", root, "--json"], { env });
      assert.notEqual(r.code, 0, name);
      assert.equal(r.json.data.removed, 1, name);
      assert.equal(result(r, "mcp-verify").message, "not reached: mcp-write did not pass", name);
      assert.equal(result(r, "mcp-exception").message, "not reached: mcp-write did not pass", name);
    }
  });
});

test("F9: an exception makes a later apply skip the server; --undo makes apply deny it again", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: { deniedMcpServers: [{ serverName: "x" }, { serverName: "y" }] } });
    storeList(["x", "y"]);
    assert.equal((await rx(["mcp", "allow", "x", "--root", root], { env })).code, 0);
    assert.deepEqual(settingsOf(root).deniedMcpServers, [{ serverName: "y" }], "no entry denies x any more");
    const skipped = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(result(skipped, "mcp-plan").message, "every project is up to date");
    assert.deepEqual(skipped.json.data.projects[0].excepted, ["x"]);
    assert.deepEqual(settingsOf(root).deniedMcpServers, [{ serverName: "y" }]);
    assert.equal((await rx(["mcp", "allow", "x", "--undo", "--root", root], { env })).code, 0);
    const restored = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(restored.code, 0, restored.stdout);
    assert.deepEqual(settingsOf(root).deniedMcpServers, [{ serverName: "y" }, { serverName: "x" }]);
  });
});

test("raw filesystem error messages are escaped onto one line too", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "tab\there", { settings: {} });
    storeList(["x"]);
    chmodSync(join(root, ".claude"), 0o000);
    try {
      const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
      const text = result(r, "mcp-files").details[0].text;
      assert.match(text, /EACCES/);
      assert.ok(!text.includes("\t"), JSON.stringify(text));
      assert.equal(r.json.data.projects[0].path, root, "data keeps the raw path");
    } finally {
      chmodSync(join(root, ".claude"), 0o755);
    }
  });
});

test("cleanup never deletes a file someone put at the temp file's path; it names the leftover instead", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: { a: 1 } });
    storeList(["x"]);
    /** @type {string | null} */
    let tmpName = null;
    _setProjectHooksForTests({
      beforeCompare: (ins) => {
        tmpName = /** @type {string} */ (readdirSync(ins.dir).find((n) => n.startsWith("settings.local.json.rx-")));
        renameSync(join(ins.dir, tmpName), join(root, "aside.tmp")); // rx's temp moves aside
        writeFileSync(join(ins.dir, tmpName), "REPLACEMENT\n"); // a different file takes its path
        writeFileSync(ins.file, JSON.stringify({ a: 2 }, null, 2) + "\n"); // and the compare refuses
      },
    });
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(r.code, 1, r.stdout);
    const name = /** @type {string} */ (/** @type {unknown} */ (tmpName));
    assert.equal(readFileSync(join(root, ".claude", name), "utf8"), "REPLACEMENT\n", "the replacement survives");
    assert.equal(
      result(r, "mcp-write").details[0].text,
      `${join(root, SETTINGS)} changed while rx was working; nothing written there; run the command again; rx's temp file ${name} could not be removed safely; it was replaced or moved; delete it by hand if it is rx's`,
    );
    assert.equal(r.json.data.projects[0].leftoverTemp.name, name);
  });
});

test("a commit-time filesystem error is escaped onto one line in the write detail", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "tab\there", { settings: {} });
    storeList(["x"]);
    // After inspection, the folder turns read-only, so creating the temp file fails (EACCES) with
    // a message that quotes the path, tab included.
    _setProjectHooksForTests({ beforeCommit: () => chmodSync(join(root, ".claude"), 0o555) });
    try {
      const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
      assert.equal(r.code, 2, r.stdout);
      const text = result(r, "mcp-write").details[0].text;
      assert.match(text, /not written: EACCES/);
      assert.ok(!text.includes("\t"), JSON.stringify(text));
      assert.ok(text.includes("tab\\there"), JSON.stringify(text));
    } finally {
      chmodSync(join(root, ".claude"), 0o755);
    }
  });
});

// ── Decision 15 (B): backups ─────────────────────────────────────────────────────────────────

/** @param {string} root */
const backupDir = (root) => join(mcpPaths().dir, "backups", createHash("sha256").update(root).digest("hex").slice(0, 16));

test("backup: apply backs up the exact original bytes, 0600 in a 0700 directory, before the project changes; the write detail and data name it", async () => {
  await world(async ({ dir, env }) => {
    const original = JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, "\u00e9": "x" }, null, 2) + "\n";
    const root = ext(dir, "alpha", { settings: original });
    storeList(["x"]);
    /** @type {string[]} */
    let seenAtCommit = [];
    _setProjectHooksForTests({
      beforeCommit: (ins) => {
        // Before the first project mutation, the backup already exists and the project is untouched.
        seenAtCommit = readdirSync(backupDir(root));
        assert.equal(readFileSync(ins.file, "utf8"), original);
      },
    });
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(r.code, 0, r.stdout);
    const backup = /** @type {string} */ (r.json.data.projects[0].backup);
    assert.equal(join(backup, ".."), backupDir(root));
    assert.match(backup.split("/").pop() ?? "", /^\d{8}T\d{6}Z-\d+-[0-9a-f]{4}\.json$/);
    assert.deepEqual(seenAtCommit.sort(), [String(backup.split("/").pop()), "project.txt"].sort());
    assert.ok(readFileSync(backup).equals(Buffer.from(original)), "byte-identical");
    assert.equal(lstatSync(backup).mode & 0o777, 0o600);
    assert.equal(lstatSync(backupDir(root)).mode & 0o777, 0o700);
    assert.equal(lstatSync(join(mcpPaths().dir, "backups")).mode & 0o777, 0o700);
    assert.equal(readFileSync(join(backupDir(root), "project.txt"), "utf8"), `${root}\n`);
    assert.equal(result(r, "mcp-write").details[0].text, `${join(root, SETTINGS)} (backup: ${backup})`);
    assert.notEqual(readFileSync(join(root, SETTINGS), "utf8"), original, "and then the project changed");
  });
});

test("backup: when the backup cannot be written, the project is write-refused and untouched", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: { a: 1 } });
    const p = storeList(["x"]);
    mkdirSync(join(p.dir, "backups"), { mode: 0o700 });
    chmodSync(join(p.dir, "backups"), 0o500); // private, but nothing can be created in it
    const before = readFileSync(join(root, SETTINGS), "utf8");
    try {
      const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
      assert.equal(r.code, 1, r.stdout);
      assert.equal(result(r, "mcp-write").verdict, "FAIL");
      assert.match(result(r, "mcp-write").details[0].text, new RegExp(`^could not back up ${join(root, SETTINGS).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}; rx wrote nothing to it: `));
      assert.deepEqual([r.json.data.projects[0].outcome, r.json.data.projects[0].backup], ["write-refused", null]);
      assert.equal(readFileSync(join(root, SETTINGS), "utf8"), before);
      assert.deepEqual(readdirSync(join(root, ".claude")), ["settings.local.json"]);
    } finally {
      chmodSync(join(p.dir, "backups"), 0o700);
    }
  });
});

test("backup: a new file has nothing to back up; a dry run creates no backups directory", async () => {
  await world(async ({ dir, env }) => {
    const fresh = ext(dir, "fresh");
    const existing = ext(dir, "existing", { settings: {} });
    const p = storeList(["x"]);
    const dry = await rx(["mcp", "apply", "--root", existing, "--dry-run", "--json"], { env });
    assert.equal(dry.code, 0);
    assert.equal(existsSync(join(p.dir, "backups")), false);
    const r = await rx(["mcp", "apply", "--root", fresh, "--json"], { env });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.data.projects[0].backup, null);
    assert.equal(result(r, "mcp-write").details[0].text, `${join(fresh, SETTINGS)} (backup: none, new file)`);
    assert.equal(existsSync(join(p.dir, "backups")), false);
  });
});

test("backup: retention keeps the newest 10 of rx's backups and never deletes another file or follows a symlink", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: {} });
    storeList(["x"]);
    const bd = backupDir(root);
    mkdirSync(bd, { recursive: true, mode: 0o700 });
    chmodSync(join(bd, ".."), 0o700);
    writeFileSync(join(bd, "project.txt"), `${root}\n`, { mode: 0o600 });
    const old = Array.from({ length: 11 }, (_, i) => `2020010${Math.floor(i / 10)}T00000${i % 10}Z-1-000${(i % 10).toString(16)}.json`);
    for (const n of old) writeFileSync(join(bd, n), "old\n", { mode: 0o600 });
    writeFileSync(join(bd, "notes.txt"), "mine\n");
    const target = join(dir, "precious.json");
    writeFileSync(target, "precious\n");
    symlinkSync(target, join(bd, "20000101T000000Z-1-abcd.json")); // the oldest name, but a symlink
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(r.code, 0, r.stdout);
    const left = readdirSync(bd).sort();
    const backups = left.filter((n) => /^\d{8}T\d{6}Z-\d+-[0-9a-f]{4}\.json$/.test(n) && !lstatSync(join(bd, n)).isSymbolicLink());
    assert.equal(backups.length, 10);
    assert.ok(!left.includes(old[0]) && !left.includes(old[1]), "the two oldest went");
    assert.ok(left.includes(String(String(r.json.data.projects[0].backup).split("/").pop())), "the new one stays");
    assert.ok(left.includes("notes.txt") && left.includes("project.txt") && left.includes("20000101T000000Z-1-abcd.json"));
    assert.equal(readFileSync(target, "utf8"), "precious\n");
  });
});

test("backup: allow backs up the file before it removes an entry", async () => {
  await world(async ({ dir, env }) => {
    const original = JSON.stringify({ deniedMcpServers: [{ serverName: "x" }, { serverName: "y" }] }, null, 2) + "\n";
    const root = ext(dir, "alpha", { settings: original });
    storeList(["x", "y"]);
    const r = await rx(["mcp", "allow", "x", "--root", root, "--json"], { env });
    assert.equal(r.code, 0, r.stdout);
    const backup = /** @type {string} */ (r.json.data.backup);
    assert.equal(join(backup, ".."), backupDir(root));
    assert.equal(readFileSync(backup, "utf8"), original);
    assert.deepEqual(settingsOf(root).deniedMcpServers, [{ serverName: "y" }]);
  });
});

// ── Codex review of the backups ───────────────────────────────────────────────────────────────

test("allow never commits without the lock, even when an entry appears after a first look found nothing to remove", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: { deniedMcpServers: [] } });
    const withEntry = JSON.stringify({ deniedMcpServers: [{ serverName: "x" }] }, null, 2) + "\n";
    let inspections = 0;
    /** @type {boolean[]} */
    const lockedAtCommit = [];
    _setProjectHooksForTests({
      afterInspect: (ins) => { if (++inspections === 1) writeFileSync(ins.file, withEntry); },
      beforeCommit: () => lockedAtCommit.push(existsSync(mcpPaths().lock)),
    });
    const r = await rx(["mcp", "allow", "x", "--root", root, "--json"], { env });
    assert.notEqual(r.code, 2, r.stdout);
    assert.deepEqual(lockedAtCommit.filter((l) => !l), [], "no commit ran without the lock");
  });
});

test("retention never deletes the backup it just made, even when the clock went backwards", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: {} });
    storeList(["x"]);
    const bd = backupDir(root);
    mkdirSync(bd, { recursive: true, mode: 0o700 });
    chmodSync(join(bd, ".."), 0o700);
    writeFileSync(join(bd, "project.txt"), `${root}\n`, { mode: 0o600 });
    const future = Array.from({ length: 10 }, (_, i) => `2099010${Math.floor(i / 10)}T00000${i % 10}Z-1-000${i}.json`);
    for (const n of future) writeFileSync(join(bd, n), "future\n", { mode: 0o600 });
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(r.code, 0, r.stdout);
    const backup = /** @type {string} */ (r.json.data.projects[0].backup);
    assert.ok(existsSync(backup), "the reported backup exists");
    const kept = readdirSync(bd).filter((n) => /^\d{8}T\d{6}Z-\d+-[0-9a-f]{4}\.json$/.test(n));
    assert.equal(kept.length, 10, "the new backup and the 9 newest others");
    assert.ok(!kept.includes(future[0]), "the oldest of the others went");
  });
});

test("backups refuse a backups directory swapped for a symlink after validation; nothing is created outside", async () => {
  await world(async ({ dir, env }) => {
    const original = JSON.stringify({ a: 1 }, null, 2) + "\n";
    const root = ext(dir, "alpha", { settings: original });
    const p = storeList(["x"]);
    const outside = join(dir, "outside");
    mkdirSync(outside, { mode: 0o700 });
    _setBackupHooksForTests({
      afterChain: () => {
        renameSync(join(p.dir, "backups"), join(p.dir, "backups-moved"));
        symlinkSync(outside, join(p.dir, "backups"));
      },
    });
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(r.code, 1, r.stdout);
    assert.match(result(r, "mcp-write").details[0].text, /^could not back up .*; rx wrote nothing to it: .*was replaced while rx was working/);
    assert.deepEqual(readdirSync(outside), [], "nothing created outside");
    assert.equal(readFileSync(join(root, SETTINGS), "utf8"), original);
  });
});

for (const [label, arm] of /** @type {[string, (root: string) => void][]} */ ([
  ["a short write", () => _setProjectHooksForTests({ beforeBackup: () => { let n = 0; _setWriteSyncForTests((fd, buf, off, len) => (++n === 1 ? writeSync(fd, buf, off, Math.max(1, Math.floor(len / 2))) : 0)); } })],
  ["an fsync failure", () => _setBackupHooksForTests({ beforeSync: () => { throw new Error("EIO: fsync"); } })],
  ["a read-back mismatch", () => _setBackupHooksForTests({ afterCreate: (file) => writeFileSync(file, "tampered\n") })],
])) {
  test(`backup: ${label} refuses the project and leaves it untouched`, async () => {
    await world(async ({ dir, env }) => {
      const original = JSON.stringify({ a: 1 }, null, 2) + "\n";
      const root = ext(dir, "alpha", { settings: original });
      storeList(["x"]);
      arm(root);
      const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
      _setWriteSyncForTests(null);
      assert.equal(r.code, 1, r.stdout);
      assert.match(result(r, "mcp-write").details[0].text, /^could not back up /);
      assert.deepEqual([r.json.data.projects[0].outcome, r.json.data.projects[0].backup], ["write-refused", null]);
      assert.equal(readFileSync(join(root, SETTINGS), "utf8"), original);
      const left = existsSync(backupDir(root)) ? readdirSync(backupDir(root)).filter((n) => n.endsWith(".json")) : [];
      assert.deepEqual(left, [], "no partial or unverified backup is left");
    });
  });
}

test("backup: a pruning failure is a WARN and the write proceeds", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: {} });
    storeList(["x"]);
    _setBackupHooksForTests({ beforePrune: () => { throw new Error("EPERM: prune"); } });
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(result(r, "mcp-write").verdict, "WARN");
    assert.ok(result(r, "mcp-write").details.some((/** @type {any} */ d) => /could not prune old backups: EPERM: prune/.test(d.text)));
    assert.deepEqual(settingsOf(root).deniedMcpServers, [{ serverName: "x" }]);
  });
});

// ── Codex recheck of the backups ──────────────────────────────────────────────────────────────

/** Seed a project's backup folder with its project.txt, as an earlier run would have. @param {string} root */
function seedBackupDir(root) {
  const bd = backupDir(root);
  mkdirSync(bd, { recursive: true, mode: 0o700 });
  chmodSync(join(bd, ".."), 0o700);
  writeFileSync(join(bd, "project.txt"), `${root}\n`, { mode: 0o600 });
  return bd;
}

test("backup: a short write of the backup itself refuses the project and leaves no partial backup", async () => {
  await world(async ({ dir, env }) => {
    const original = JSON.stringify({ a: 1 }, null, 2) + "\n";
    const root = ext(dir, "alpha", { settings: original });
    storeList(["x"]);
    const bd = seedBackupDir(root);
    _setProjectHooksForTests({ beforeBackup: () => { let n = 0; _setWriteSyncForTests((fd, buf, off, len) => (++n === 1 ? writeSync(fd, buf, off, Math.max(1, Math.floor(len / 2))) : 0)); } });
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    _setWriteSyncForTests(null);
    assert.equal(r.code, 1, r.stdout);
    assert.match(result(r, "mcp-write").details[0].text, /^could not back up .*short write/);
    assert.deepEqual(readdirSync(bd), ["project.txt"], "the partial backup was removed");
    assert.equal(readFileSync(join(root, SETTINGS), "utf8"), original);
  });
});

test("backup: a backup replaced by another file before verification is refused, and the replacement survives and is named", async () => {
  await world(async ({ dir, env }) => {
    const original = JSON.stringify({ a: 1 }, null, 2) + "\n";
    const root = ext(dir, "alpha", { settings: original });
    storeList(["x"]);
    /** @type {string} */
    let path = "";
    _setBackupHooksForTests({
      afterCreate: (file) => {
        path = file;
        renameSync(file, join(root, "rx-backup-aside.json"));
        writeFileSync(file, "someone else's\n", { mode: 0o600 });
      },
    });
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(r.code, 1, r.stdout);
    assert.equal(readFileSync(path, "utf8"), "someone else's\n", "the replacement survives");
    assert.match(result(r, "mcp-write").details[0].text, new RegExp(`was replaced while rx was working; rx left ${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} in place: it could not be removed safely`));
    assert.equal(r.json.data.projects[0].leftoverBackup, path);
    assert.equal(readFileSync(join(root, SETTINGS), "utf8"), original);
  });
});

test("backup: cleanup after a failed fsync never deletes through a backups directory swapped for a symlink", async () => {
  await world(async ({ dir, env }) => {
    const original = JSON.stringify({ a: 1 }, null, 2) + "\n";
    const root = ext(dir, "alpha", { settings: original });
    const p = storeList(["x"]);
    const outside = join(dir, "outside");
    /** @type {string} */
    let victim = "";
    _setBackupHooksForTests({
      beforeSync: (file) => {
        const id = backupDir(root).split("/").pop() ?? "";
        mkdirSync(join(outside, id), { recursive: true });
        victim = join(outside, id, file.split("/").pop() ?? "");
        writeFileSync(victim, "outside\n");
        renameSync(join(p.dir, "backups"), join(p.dir, "backups-moved"));
        symlinkSync(outside, join(p.dir, "backups"));
        throw new Error("EIO: fsync");
      },
    });
    const r = await rx(["mcp", "apply", "--root", root, "--json"], { env });
    assert.equal(r.code, 1, r.stdout);
    assert.equal(readFileSync(victim, "utf8"), "outside\n", "nothing outside was deleted");
    assert.match(result(r, "mcp-write").details[0].text, /EIO: fsync; rx left .* in place: it could not be removed safely/);
    assert.equal(readFileSync(join(root, SETTINGS), "utf8"), original);
  });
});

test("allow reruns under the lock and commits from fresh state: a change made between the passes is kept", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: { deniedMcpServers: [{ serverName: "x" }] } });
    let inspections = 0;
    /** @type {boolean[]} */
    const lockedAtCommit = [];
    _setProjectHooksForTests({
      afterInspect: (ins) => {
        // After the first (unlocked) pass, someone saves the file with another setting.
        if (++inspections === 1) writeFileSync(ins.file, JSON.stringify({ deniedMcpServers: [{ serverName: "x" }], keep: "between" }, null, 2) + "\n");
      },
      beforeCommit: () => lockedAtCommit.push(existsSync(mcpPaths().lock)),
    });
    const r = await rx(["mcp", "allow", "x", "--root", root, "--json"], { env });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(inspections, 2, "a second pass under the lock");
    assert.deepEqual(lockedAtCommit, [true]);
    assert.deepEqual(settingsOf(root), { deniedMcpServers: [], keep: "between" }, "committed from the refreshed state");
  });
});

test("every subcommand emits each of its check ids exactly once, in order", async () => {
  await world(async ({ dir, env }) => {
    const root = ext(dir, "alpha", { settings: {} });
    storeList(["x"]);
    const order = {
      apply: ["mcp-config", "claude-json", "mcp-targets", "mcp-files", "mcp-keep-on", "mcp-gitignore", "mcp-plan", "mcp-write", "mcp-verify"],
      allow: ["mcp-config", "mcp-targets", "mcp-files", "mcp-gitignore", "mcp-allow", "mcp-write", "mcp-verify", "mcp-exception"],
      setup: ["mcp-config", "claude-json", "mcp-from", "mcp-save"],
    };
    for (const argv of [["mcp", "apply", "--root", root], ["mcp", "apply", "--root", root, "--dry-run"], ["mcp", "allow", "x", "--root", root], ["mcp", "allow", "x", "--undo", "--root", root]])
      assert.deepEqual((await rx([...argv, "--json"], { env })).json.results.map((/** @type {any} */ x) => x.id), order[/** @type {"apply" | "allow"} */ (argv[1])], argv.join(" "));
    assert.deepEqual((await rx(["mcp", "setup", "--add", "y", "--json"], { env })).json.results.map((/** @type {any} */ x) => x.id), order.setup);
  });
});

test("inspect: a file path containing a line feed is refused before the probe", async () => {
  await withTempDir(async (raw) => {
    const root = join(realpathSync(raw), "a\nb");
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, SETTINGS), "{}\n");
    const ins = await inspectProject(root);
    assert.equal(ins.refused, "rx cannot probe a path containing a line break");
  });
});
