import { test } from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { buildRows, mostRecent } from "../src/status/board.mjs";
import { folderNames, renderBoard, shortAction, textWidth, tilde, wrap } from "../src/status/view.mjs";

// The terminal view of `rx status` (docs/commands.md § rx status, "On a terminal"). What it looks
// like is for a person to judge; these pin that nothing is lost, overflows or leaks an escape.

const NOW = Date.parse("2026-12-16T12:00:00Z");
const ago = (/** @type {number} */ days) => new Date(NOW - days * 86_400_000).toISOString();
/** @param {Record<string, any>} o @returns {any} */
const pr = (o) => ({ number: 10, title: "Reliable tap installs", url: "https://x/10", author: "me", state: "OPEN", isDraft: false, reviewDecision: null, updatedAt: ago(1), mergedAt: null, mergeCommit: null, slugs: ["brew"], ...o });
const merged = (/** @type {Record<string, any>} */ o) => pr({ state: "MERGED", mergedAt: ago(9), ...o });
/** @param {Record<string, any>} o @returns {any} */
const checkout = (o) => ({ slug: "brew", path: "/home/me/code/raycast-brew", description: "Homebrew", changelogTop: null, handoff: false, dirty: false, ahead: false, lastActivityAt: ago(1), activityUnread: false, publicationPr: null, records: new Set(), ...o });
const rows = (/** @type {any} */ o) => buildRows({ checkouts: [], authored: [], inbound: [], now: NOW, ...o });

/** @param {any[]} list @param {Record<string, any>} [o] */
const view = (list, o = {}) => renderBoard({
  scope: { verdict: "PASS", message: "1 open item(s)", details: [] }, errors: [], now: NOW, home: "/home/me", columns: 180, color: false, recap: null, aiRecap: null, checkouts: null,
  sections: [{ name: "CLAUDE", empty: "nothing", rows: list }], ...o,
});

test("wrap: whole words, a word longer than the line is split, wide characters count double", () => {
  const lines = (/** @type {string} */ s, /** @type {number} */ w) => wrap([{ text: s }], w).map((l) => l.map((x) => x.text).join(" "));
  assert.deepEqual(lines("one two three", 7), ["one two", "three"]);
  assert.deepEqual(lines("a abcdefgh b", 4), ["a", "abcd", "efgh", "b"]);
  assert.deepEqual(lines("", 4), [""]);
  assert.equal(textWidth("日本 🍺e\u0301"), 8);
  assert.deepEqual(["⚠️", "❤️", "1️⃣", "🇺🇸", "👩‍💻", "⚠", "é"].map(textWidth), [2, 2, 2, 2, 2, 1, 1]);
  assert.deepEqual(lines("日本語", 4), ["日本", "語"]);
});

test("no line is wider than the terminal at any width, and every word survives", () => {
  const list = rows({
    authored: [merged({ title: "Search Mode dropdown, fix dead-end search row ".repeat(4) }), pr({ number: 11, slugs: ["a-rather-long-extension-name-that-overflows", "otty"], title: "日本語のタイトル" })],
    checkouts: [checkout({})],
  });
  for (const columns of [20, 40, 80, 120, 180, 300]) {
    const out = view(list, { columns });
    for (const l of out.split("\n")) assert.ok(textWidth(l) <= columns, `${columns}: ${textWidth(l)} ${l}`);
    const joined = out.replace(/\s+/g, "");
    assert.equal(joined.match(/dropdown/g)?.length, 4, String(columns));
  }
});

test("the board names folders, not paths, and every checkout shown stays told apart", () => {
  const short = (/** @type {any[]} */ list) => list.map((r) => shortAction(r, folderNames(list.flatMap((r) => r.checkouts))));
  const two = [checkout({}), checkout({ path: "/home/me/code/raycast-brew-2" })];
  assert.deepEqual(short(rows({ authored: [merged({})], checkouts: two })), ["pick the checkout (raycast-brew, raycast-brew-2), then rx post-merge 10"]);
  // The folder is said when the extension's name does not already give it.
  const only = (/** @type {string} */ path) => rows({ authored: [merged({})], checkouts: [checkout({ path })] });
  assert.deepEqual(short(only("/home/me/code/raycast-brew")), ["rx post-merge 10"]);
  assert.deepEqual(short(only("/home/me/code/brew")), ["rx post-merge 10"]);
  assert.deepEqual(short(only("/home/me/code/taps")), ["rx post-merge 10 (in taps)"]);
  const taps = { path: "/home/me/code/taps" };
  assert.deepEqual(short(rows({ checkouts: [checkout({ ...taps, dirty: true })] })), ["read the goal, propose the next step (in taps)"]);
  assert.deepEqual(short(rows({ authored: [pr({ isDraft: true })], checkouts: [checkout(taps)] })), ["run raycast-pr-loop (in taps)"]);
  assert.deepEqual(short(rows({ authored: [pr({ reviewDecision: "CHANGES_REQUESTED" })], checkouts: [checkout(taps)] })), ["address the requested changes (in taps)"]);
  assert.deepEqual(short(rows({ authored: [pr({})], checkouts: [checkout(taps)] })), ["review"], "nobody here runs that step");
  assert.deepEqual(short(rows({ checkouts: [checkout({ dirty: true }), checkout({ ...taps, dirty: true })] })), ["read the goal, propose the next step (in raycast-brew)", "read the goal, propose the next step (in taps)"]);
  for (const o of [{ isDraft: true }, { reviewDecision: "CHANGES_REQUESTED" }, { state: "CLOSED" }]) {
    assert.match(short(rows({ authored: [pr(o)], checkouts: two }))[0], / \(in raycast-brew or raycast-brew-2\)$/);
    assert.match(short(rows({ authored: [pr({ ...o, slugs: ["brew", "otty"] })], checkouts: [checkout(taps)] }))[0], / \(in taps\)$/);
    assert.ok(!short(rows({ authored: [pr(o)] }))[0].includes("(in"), "no checkout, nothing to name");
  }
  // Two folders of one name, in one row or across rows, take as many parents as tell them apart.
  const same = [checkout({ path: "/home/me/a/raycast-brew", dirty: true }), checkout({ path: "/b/raycast-brew", dirty: true })];
  assert.match(short(rows({ authored: [merged({})], checkouts: same }))[0], /\(a\/raycast-brew, b\/raycast-brew\)/);
  assert.deepEqual(short(rows({ checkouts: same })).map((s) => s.slice(s.indexOf("(in"))), ["(in a/raycast-brew)", "(in b/raycast-brew)"]);
  // A folder name is text, never a replacement pattern.
  assert.deepEqual(short(rows({ authored: [merged({})], checkouts: [checkout({ path: "/a/$`" }), checkout({ path: "/b/$&" })] })), ["pick the checkout ($`, $&), then rx post-merge 10"]);
  assert.ok(!view(rows({ authored: [merged({})], checkouts: [checkout({})] })).includes("/home/me"));
});

test("--ext: labeled lines; a path or URL is alone on its line after its label and never wraps", () => {
  const [r] = rows({ authored: [merged({})], checkouts: [checkout({})] });
  const recap = () => [{ label: "For", text: "a goal ".repeat(12).trim() }, { label: "Run", text: "rx post-merge 10 --root /home/me/code/raycast-brew", whole: true }, { label: "PR", text: "https://x/10", whole: true }];
  const out = view([r], { columns: 40, recap });
  assert.ok(out.split("\n").some((l) => /^ {4}Run {8}rx post-merge 10 --root ~\/code\/raycast-brew$/.test(l)), out);
  assert.match(out, /^ {4}PR {9}https:\/\/x\/10$/m);
  assert.ok(out.split("\n").filter((l) => l.includes("a goal")).length > 1, "prose wraps");
  for (const l of out.split("\n")) if (/~\/|\/home/.test(l)) assert.match(l, /^ {4}(Run|Path|PR) /, l);
  assert.equal(tilde("(/home/me/a, /home/me/b) /home/meg/c", "/home/me"), "(~/a, ~/b) /home/meg/c");
});

test("--ext: each checkout once, by folder, before the sections", () => {
  const c = checkout({});
  const out = view([], { recap: () => [], checkouts: [{ name: "raycast-brew", path: c.path, lines: [{ label: "Left off", text: "49 min ago" }, { label: "Path", text: c.path, whole: true }] }] });
  assert.match(out, /^CHECKOUTS · 1\n {2}raycast-brew\n {4}Left off {3}49 min ago\n {4}Path {7}~\/code\/raycast-brew$/m);
  assert.ok(out.indexOf("CHECKOUTS") < out.indexOf("CLAUDE"));
});

test("an AI recap, when given, comes first and says who wrote it", () => {
  const out = view([], { aiRecap: { text: "We were adding subtitles.", by: "Claude (haiku)" } });
  assert.match(out, /^Recap by Claude \(haiku\)\n {2}We were adding subtitles\.$/m);
});

test("color only adds escapes, and a title cannot add its own", () => {
  const list = rows({ authored: [pr({ title: "red\u001b[31m alert\nnext" })] });
  const plain = view(list);
  const colored = view(list, { color: true });
  assert.ok(!plain.includes("\u001b"));
  assert.ok(colored.includes("\u001b[") && !colored.includes("\u001b[31m alert"));
  assert.equal(stripVTControlCharacters(colored), plain);
});

test("a failed read, an empty section and a warning are all said", () => {
  const out = view([], { scope: { verdict: "WARN", message: "no open item", details: [{ text: "a hint" }] }, errors: [{ id: "status-local", message: "2 reads failed", details: [{ text: "cannot read /home/me/x" }] }] });
  for (const s of ["WARN", "no open item", "a hint", "CLAUDE", "nothing", "ERROR", "status-local", "2 reads failed", "cannot read ~/x"]) assert.ok(out.includes(s), `${s}\n${out}`);
});

test("mostRecent: the n extensions touched last with all their items, newest first; review requests always stay", () => {
  const list = rows({
    authored: [pr({ number: 1, slugs: ["old"], updatedAt: ago(20), isDraft: true }), pr({ number: 2, slugs: ["b"], updatedAt: ago(3) }), merged({ number: 3, slugs: ["a"], mergedAt: ago(30) })],
    checkouts: [checkout({ slug: "a", path: "/x/a", dirty: true, lastActivityAt: ago(1) }), checkout({ slug: "unread", path: "/x/u", dirty: true, lastActivityAt: null, activityUnread: true })],
    inbound: [pr({ number: 9, slugs: ["theirs"], updatedAt: ago(90) })],
  });
  const got = (/** @type {number} */ n) => mostRecent(list, n).map((r) => [r.slug, r.pr]);
  assert.deepEqual(got(2), [["a", 3], ["a", null], ["b", 2], ["theirs", 9]]);
  assert.deepEqual(got(1), [["a", 3], ["a", null], ["theirs", 9]]);
  assert.equal(mostRecent(list, 99).length, list.length);
  assert.ok(!got(3).some(([s]) => s === "unread"), "an unknown activity time ranks last");
});

test("columns are as wide as their text: a wide window does not push the next step away from the goal", () => {
  const list = rows({ authored: [merged({ title: "Short goal" }), pr({ number: 11, slugs: ["otty"], title: "A longer goal here" })], checkouts: [checkout({})] });
  const at = (/** @type {number} */ columns) => view(list, { columns }).split("\n").filter((l) => l.includes("→"));
  assert.match(at(300)[0], /Short goal {10}→ /);
  assert.match(at(300)[1], /A longer goal here {2}(→|Raycast team →) /);
  assert.deepEqual(at(300), at(200), "past the text's own width, the window's width changes nothing");
  // A goal too long for one line leaves a short next step its whole width.
  const long = view(rows({ authored: [pr({ title: "word ".repeat(80).trim() })] }), { columns: 140 }).split("\n").filter((l) => l.includes("word"));
  assert.match(long[0], /→ review$/);
  assert.equal(long.length, 5, "82 columns for the goal, not 60");
});
