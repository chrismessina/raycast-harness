import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fakeExtension, rx, withConfig } from "./helpers.mjs";
import { commit, initRepo } from "./upstream-fixtures.mjs";
import { setTransport } from "../src/pr/transport.mjs";
import { _setNowForTests } from "../src/commands/status.mjs";
import { _setClaudeForTests } from "../src/status/recap.mjs";
import { writeRecord } from "../src/post-merge/record.mjs";
import { fleetPath, readFleet } from "../src/status/fleet.mjs";

// `rx status` (docs/commands.md § rx status), end to end through the CLI.

/** @param {string} dir @param {string[]} names */
function folders(dir, ...names) {
  return names.map((n) => { mkdirSync(join(dir, n), { recursive: true }); return join(realpathSync(dir), n); });
}

// ---- --setup -----------------------------------------------------------------------------------

test("status --setup: two adds and a remove write fleet.json and print it", async () => {
  await withConfig(async (dir) => {
    const [a, b, c] = folders(dir, "a", "b", "c");
    const first = await rx(["status", "--setup", "--add", a, "--add", "b", "--add", `${a}/`, "--json"], { cwd: realpathSync(dir) });
    assert.equal(first.code, 0, first.stdout);
    assert.deepEqual(readFleet(), { parents: [a, b] });
    assert.deepEqual(first.json.data, { path: fleetPath(), parents: [a, b] });
    assert.equal(first.json.results[0].message, `saved ${fleetPath()}: 2 folder(s)`);
    assert.deepEqual(first.json.results[0].details.map((/** @type {any} */ d) => d.text), [a, b]);
    // The same directory holds the attestation key, which refuses group or other access.
    assert.equal(statSync(dirname(fleetPath())).mode & 0o777, 0o700);

    rmSync(a, { recursive: true });
    const second = await rx(["status", "--setup", "--add", c, "--remove", a, "--json"]);
    assert.equal(second.code, 0, second.stdout);
    assert.deepEqual(readFleet(), { parents: [b, c] });
  });
});

test("status --setup: a symlink to a folder already listed adds nothing; removing an unlisted folder is WARN", async () => {
  await withConfig(async (dir) => {
    const [a] = folders(dir, "a");
    symlinkSync(a, join(dir, "link"));
    await rx(["status", "--setup", "--add", a]);
    const r = await rx(["status", "--setup", "--add", join(dir, "link"), "--remove", join(dir, "nope"), "--json"]);
    assert.equal(r.json.results[0].verdict, "WARN");
    assert.match(r.json.results[0].message, /not in the list: .*nope/);
    assert.deepEqual(readFleet(), { parents: [a] });
  });
});

test("status --setup: a folder name with a line break prints on one line and is stored as it is", async () => {
  await withConfig(async (dir) => {
    const odd = join(realpathSync(dir), "a\nb");
    mkdirSync(odd);
    const r = await rx(["status", "--setup", "--add", odd, "--remove", join(dir, "c\nd"), "--json"]);
    assert.deepEqual(r.json.data.parents, [odd]);
    const [res] = r.json.results;
    assert.ok(!/\n/.test(res.message + res.details[0].text), JSON.stringify(res));
    for (const argv of [["--add", join(dir, "e\nf\u001b[2J")], ["--add", odd, "--remove", odd]]) {
      const bad = await rx(["status", "--setup", ...argv]);
      assert.equal(bad.code, 2);
      assert.ok(!bad.stdout.includes("\u001b") && bad.stdout.trim().split("\n").length === 1, JSON.stringify(bad.stdout));
    }
  });
});

test("status --setup: a malformed fleet.json is ERROR input and is left as it was", async () => {
  await withConfig(async (dir) => {
    const [a] = folders(dir, "a");
    mkdirSync(dirname(fleetPath()), { recursive: true, mode: 0o700 });
    for (const bad of ["{", "[]", '{"parents":"x"}', '{"parents":[1]}', '{"parents":["relative"]}']) {
      writeFileSync(fleetPath(), bad);
      const r = await rx(["status", "--setup", "--add", a, "--json"]);
      assert.equal(r.code, 2, bad);
      assert.equal(r.json.results[0].id, "input", r.stdout);
      assert.ok(r.json.results[0].message.includes(fleetPath()));
      assert.equal(readFileSync(fleetPath(), "utf8"), bad);
    }
  });
});

test("status: flags that do not go together, or a folder that is not one, are ERROR args and write nothing", async () => {
  await withConfig(async (dir) => {
    const [a] = folders(dir, "a");
    writeFileSync(join(dir, "file"), "");
    for (const argv of [["--add", a], ["--remove", a], ["--setup"], ["--setup", "--add", a, "--ext", "x"], ["--setup", "--add", a, "--recent", "3"], ["--recent", "0"], ["--recent", "x"], ["--recent", "3", "--ext", "x"], ["--ai"], ["--section", "nope"], ["--setup", "--add", a, "--section", "you"], ["--setup", "--add", a, "--remove", a], ["--setup", "--add", join(dir, "file")], ["--setup", "--add", join(dir, "missing")]]) {
      const r = await rx(["status", ...argv, "--json"]);
      assert.equal(r.code, 2, argv.join(" "));
      assert.equal(r.json.results[0].id, "args", `${argv.join(" ")}: ${r.stdout}`);
    }
    assert.equal(existsSync(fleetPath()), false);
  });
});

// ---- the board ---------------------------------------------------------------------------------

const NOW = Date.parse("2026-12-16T12:00:00Z");
const SECTIONS = ["status-you", "status-claude", "status-others", "status-reviews", "status-icebox"];
/** @param {number} number @param {string} slug @param {Record<string, any>} [o] */
const node = (number, slug, o = {}) => ({ number, title: `PR ${number}`, url: `https://x/${number}`, state: "OPEN", isDraft: false, reviewDecision: null, updatedAt: "2026-12-15T12:00:00Z", mergedAt: null, mergeCommit: null, author: { login: "someone" }, files: { pageInfo: { hasNextPage: false }, nodes: [{ path: `extensions/${slug}/package.json` }] }, ...o });

/**
 * A configured folder holding `brew` (local work) and `fetch` (clean), and a fake GitHub.
 * @param {{ open?: any[] | Error, closed?: any[], inbound?: any[], configure?: boolean }} o
 * @param {(fx: { dir: string, parent: string, brew: string, fetch: string, status: (...argv: string[]) => ReturnType<typeof rx> }) => Promise<void>} fn
 */
async function withBoard({ open = [], closed = [], inbound = [], configure = true }, fn) {
  await withConfig(async (tmp) => {
    const dir = realpathSync(tmp);
    const [parent] = folders(dir, "parent");
    const brew = fakeExtension(parent, "brew", { description: "Homebrew\nfor Raycast" });
    const fetch = fakeExtension(parent, "fetch");
    for (const root of [brew, fetch]) { await initRepo(root); await commit(root, {}, "first"); }
    writeFileSync(join(brew, "new.ts"), "x");
    if (configure) await rx(["status", "--setup", "--add", parent]);
    _setNowForTests(() => NOW);
    const prev = setTransport(/** @type {any} */ ({
      getJson: async () => ({ login: "chris" }),
      graphql: async (/** @type {string} */ _, /** @type {any} */ { q }) => {
        const nodes = q.includes("review-requested") ? inbound : q.includes("is:closed") ? closed : open;
        if (nodes instanceof Error) throw nodes;
        return { data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } };
      },
    }));
    try {
      await fn({ dir, parent, brew, fetch, status: (...argv) => rx(["status", ...argv], { cwd: dir }) });
    } finally {
      setTransport(prev);
      _setNowForTests(null);
    }
  });
}
/** @param {any} json */
const byId = (json) => Object.fromEntries(json.results.map((/** @type {any} */ r) => [r.id, r]));

test("status: the board, in order, with pending work never a failure", async () => {
  const merged = { state: "MERGED", mergedAt: "2026-12-07T12:00:00Z" };
  await withBoard({ closed: [node(1, "fetch", merged)], inbound: [node(2, "karakeep")] }, async ({ brew, fetch, status }) => {
    const r = await status("--json");
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.json.results.map((/** @type {any} */ x) => [x.id, x.verdict, x.message]), [
      ["status-scope", "PASS", "3 open item(s) across 3 extension(s) · 2 checkout(s) in 1 folder(s) · GitHub read in full"],
      ["status-you", "N/A", "YOU · nothing waiting on you"],
      ["status-claude", "PASS", "CLAUDE · 2"],
      ["status-others", "N/A", "OTHERS · nothing waiting on anyone else"],
      ["status-reviews", "PASS", "REVIEW REQUESTS · 1"],
      ["status-icebox", "N/A", "ICEBOX · nothing has gone cold"],
    ]);
    assert.deepEqual(byId(r.json)["status-claude"].details.map((/** @type {any} */ d) => d.text), [
      "brew · Homebrew for Raycast [purpose] · Working · Claude → read the goal, propose the next step",
      `fetch · PR 1 · Merged #1 · 9d · Claude → rx post-merge 1 --root ${fetch}`,
    ]);
    assert.match(r.stderr, /reading local checkouts…\n.*read 2 checkout\(s\); reading GitHub…/, "never silent while it reads");
    assert.deepEqual([r.json.data.partial, r.json.data.configured, r.json.data.rows[0].checkout, r.json.data.rows[0].goal], [false, true, brew, "Homebrew\nfor Raycast"]);

    await writeRecord(fetch, { pr: 1, mergeCommit: "abc", outcome: "complete", at: "2026-12-08T00:00:00Z" });
    assert.equal((await status("--json")).json.data.rows.some((/** @type {any} */ x) => x.pr === 1), false, "a recorded cleanup leaves the board");
  });
});

test("status: a failed source is ERROR and every section says partial; the rest stays", async () => {
  await withBoard({ open: new Error("HTTP 502"), inbound: [node(2, "karakeep")] }, async ({ parent, brew, status }) => {
    const r = await status("--json");
    assert.equal(r.code, 2);
    const by = byId(r.json);
    assert.deepEqual([by["status-github"].verdict, by["status-github"].message], ["ERROR", "your open PRs: HTTP 502"]);
    assert.match(by["status-scope"].message, /^partial: 2 open item/);
    for (const id of SECTIONS) assert.ok(by[id].message.endsWith("(partial)"), by[id].message);
    assert.equal(by["status-claude"].message, "CLAUDE · 1 (partial)");
    assert.equal(by["status-you"].message, "YOU · none found (partial)");
    assert.equal(by["status-reviews"].details.length, 1);

    writeFileSync(join(brew, "package.json"), "{");
    const local = byId((await status("--json")).json);
    assert.equal(local["status-claude"].message, "CLAUDE · none found (partial)");
    assert.ok(local["status-local"].message.includes(join(parent, "brew", "package.json")));
  });
});

test("status: with no folders configured it reads GitHub and says how to add one, exit 0", async () => {
  await withBoard({ configure: false, inbound: [node(2, "karakeep")] }, async ({ status }) => {
    const r = await status("--json");
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.data.configured, false);
    assert.deepEqual(byId(r.json)["status-scope"].details, [{ text: "local folders not configured; add one with rx status --setup --add <dir>" }]);
    assert.equal(r.json.data.rows.length, 1);
  });
});

test("status: text, md and json carry one result each for a title with a pipe and a line break", async () => {
  await withBoard({ open: [node(3, "fetch", { title: "a|b\nc" })] }, async ({ status }) => {
    const [text, md, json] = [await status(), await status("--format", "md"), await status("--json")];
    assert.deepEqual([text.code, md.code, json.code], [0, 0, 0]);
    assert.match(text.stdout, /^ {7}fetch · a\|b c · Waiting on review #3 · Raycast team → review$/m);
    assert.match(md.stdout, /a\\\|b c/);
    assert.equal(json.json.data.rows.find((/** @type {any} */ x) => x.pr === 3).goal, "a|b\nc");
  });
});

test("status --ext: one extension's rows with their sources, a PR of two extensions under either", async () => {
  const both = node(4, "fetch", { files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "extensions/fetch/a" }, { path: "extensions/otty/a" }] } });
  await withBoard({ open: [both], inbound: [node(2, "karakeep")] }, async ({ brew, status }) => {
    const r = byId((await status("--ext", "brew", "--json")).json);
    assert.deepEqual(r["status-claude"].details.map((/** @type {any} */ d) => d.text.split(": ")[0]), ["brew · Homebrew for Raycast [purpose] · Working · Claude → read the goal, propose the next step", "  For", "  Next"]);
    assert.deepEqual(r["status-checkouts"].details.map((/** @type {any} */ d) => d.text.split(": ")[0]), ["brew", "  Left off", "  Path"]);
    assert.equal(r["status-checkouts"].details[2].text, `  Path: ${brew}`);
    assert.equal(r["status-reviews"].verdict, "N/A");
    for (const slug of ["fetch", "otty"]) assert.deepEqual((await status("--ext", slug, "--json")).json.data.rows.map((/** @type {any} */ x) => x.pr), [4], slug);
    const none = await status("--ext", "nope", "--json");
    assert.equal(none.code, 0);
    assert.deepEqual([byId(none.json)["status-scope"].verdict, byId(none.json)["status-scope"].message], ["WARN", "no open item or checkout found for nope"]);
  });
});

test("status: writes nothing: every checkout's bytes and the config are unchanged", async () => {
  await withBoard({ open: [node(3, "fetch")] }, async ({ dir, fetch, status }) => {
    await writeRecord(fetch, { pr: 1, mergeCommit: "abc", outcome: "complete", at: "2026-12-08T00:00:00Z" });
    const bytes = () => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort().map((f) => [f, readFileSync(f).toString("base64")]);
    const before = bytes();
    assert.equal((await status()).code, 0);
    assert.deepEqual(bytes(), before);
  });
});

test("status: a terminal gets the laid-out board; a pipe, --format and --json are unchanged by it", async () => {
  await withBoard({ closed: [node(1, "fetch", { state: "MERGED", mergedAt: "2026-12-07T12:00:00Z" })] }, async ({ dir, fetch, status }) => {
    const terminal = { columns: 100, color: false };
    const onTty = (/** @type {string[]} */ ...argv) => rx(["status", ...argv], { cwd: dir, terminal });
    const tty = await onTty();
    assert.equal(tty.code, 0);
    assert.ok(!/^PASS/m.test(tty.stdout) && !tty.stdout.includes(fetch), tty.stdout);
    assert.match(tty.stdout, /rx post-merge 1$/m);
    const piped = await status();
    assert.ok(piped.stdout.includes(`rx post-merge 1 --root ${fetch}`));
    assert.equal((await onTty("--format", "text")).stdout, piped.stdout);
    assert.equal((await onTty("--json")).stdout, (await status("--json")).stdout);
    writeFileSync(join(fetch, "package.json"), "{");
    const failed = await onTty();
    assert.equal(failed.code, 2);
    assert.match(failed.stdout, /ERROR.*status-local/);
  });
});

test("status --recent: the scope says what was left out, and an empty section does not claim there is nothing", async () => {
  const open = [node(3, "fetch", { updatedAt: "2026-12-16T11:00:00Z" }), node(4, "otty", { isDraft: true, updatedAt: "2026-12-15T12:00:00Z" })];
  await withBoard({ open, configure: false }, async ({ status }) => {
    const r = await status("--recent=1", "--json");
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.json.data.rows.map((/** @type {any} */ x) => x.pr), [3]);
    const by = byId(r.json);
    assert.match(by["status-scope"].message, /^1 of 2 open item\(s\), the 1 most recent of 2 extension\(s\) · /);
    assert.equal(by["status-claude"].message, "CLAUDE · none among the most recent");
  });
});

test("status --section: only the sections asked for, as a comma list or repeated", async () => {
  await withBoard({ open: [node(3, "fetch")], inbound: [node(2, "karakeep")] }, async ({ status }) => {
    for (const argv of [["--section", "reviews,others"], ["--section", "reviews", "--section", "others"], ["--section=others,reviews"]]) {
      const r = await status(...argv, "--json");
      assert.equal(r.code, 0, r.stdout);
      assert.deepEqual(r.json.results.map((/** @type {any} */ x) => x.id), ["status-scope", "status-others", "status-reviews"], argv.join(" "));
      assert.deepEqual(r.json.data.rows.map((/** @type {any} */ x) => x.pr), [3, 2]);
    }
  });
});

test("status --ext --ai: Claude's recap comes first; a failure to get one is a WARN and the board still prints", async () => {
  await withBoard({ open: [node(3, "fetch")] }, async ({ status }) => {
    /** @type {string[]} */
    const prompts = [];
    _setClaudeForTests(async (prompt) => { prompts.push(prompt); return { ok: true, text: "We were\u001b[2J fixing fetch." }; });
    try {
      const r = await status("--ext", "fetch", "--ai", "--json");
      assert.equal(r.code, 0, r.stdout);
      const rec = byId(r.json)["status-recap"];
      assert.deepEqual([rec.verdict, rec.message, rec.details.map((/** @type {any} */ d) => d.text)], ["PASS", "recap by Claude (haiku)", ["We were fixing fetch."]]);
      assert.equal(r.json.data.aiRecap, "We were\u001b[2J fixing fetch.");
      assert.match(prompts[0], /PR 3/);
      _setClaudeForTests(async () => ({ ok: false, why: "claude is not installed" }));
      const failed = await status("--ext", "fetch", "--ai", "--json");
      assert.equal(failed.code, 0);
      assert.deepEqual([byId(failed.json)["status-recap"].verdict, byId(failed.json)["status-recap"].message], ["WARN", "no recap: claude is not installed"]);
      assert.equal(byId(failed.json)["status-others"].details.length > 0, true);
    } finally {
      _setClaudeForTests(null);
    }
  });
});

test("status --ext --section: what a filter hides is not called absent, nor what could not be read", async () => {
  await withBoard({ open: [node(7, "otty")] }, async ({ parent, status }) => {
    const scope = byId((await status("--ext", "otty", "--section", "you", "--json")).json)["status-scope"];
    assert.equal(scope.verdict, "PASS", scope.message);
    assert.equal(byId((await status("--ext", "otty", "--section", "you", "--ai", "--json")).json)["status-recap"].message, "no recap: no item found in the selected sections");
    assert.match(scope.message, /^0 open item\(s\) in you /);
    writeFileSync(join(parent, "fetch", "package.json"), "{");
    const r = byId((await status("--ext", "fetch", "--json")).json);
    assert.deepEqual([r["status-checkouts"].verdict, r["status-checkouts"].message], ["N/A", "CHECKOUTS · none found (partial)"]);
    assert.equal(r["status-scope"].message, "partial: no open item or checkout found for fetch");
    assert.match((await rx(["status", "--ext", "fetch"], { terminal: { columns: 100, color: false } })).stdout, /^CHECKOUTS · none found \(partial\)$/m);
    /** @type {string[]} */
    const prompts = [];
    _setClaudeForTests(async (p) => { prompts.push(p); return { ok: true, text: "x" }; });
    try { await status("--ext", "otty", "--ai"); } finally { _setClaudeForTests(null); }
    assert.match(prompts[0], /^Could not be read, so what they would say is unknown:\n {2}cannot read .*fetch\/package\.json/m);
  });
});
