import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { buildRows, clean, rowText } from "../src/status/board.mjs";

// The board's rules (docs/commands.md § rx status, "Rows" and "Sections"), on plain facts.

const NOW = Date.parse("2026-12-16T12:00:00Z");
const DAY = 86_400_000;
const ago = (/** @type {number} */ days) => new Date(NOW - days * DAY).toISOString();

/** @param {Record<string, any>} [o] @returns {import("../src/status/github.mjs").Pr} */
const pr = (o = {}) => /** @type {any} */ ({ number: 10, title: "Reliable tap installs", url: "https://x/10", author: "me", state: "OPEN", isDraft: false, reviewDecision: null, updatedAt: ago(1), mergedAt: null, mergeCommit: null, slugs: ["brew"], ...o });
const merged = (/** @type {Record<string, any>} */ o = {}) => pr({ state: "MERGED", mergedAt: ago(9), updatedAt: ago(1), mergeCommit: "abc", ...o });
/** @param {Record<string, any>} [o] @returns {import("../src/status/local.mjs").Checkout} */
const checkout = (o = {}) => /** @type {any} */ ({ slug: "brew", path: "/x/brew", description: null, changelogTop: null, handoff: false, dirty: false, ahead: false, lastActivityAt: ago(1), activityUnread: false, publicationPr: null, records: new Set(), ...o });
/** @param {{ checkouts?: any[], authored?: any[], inbound?: any[] }} o */
const rows = (o) => buildRows({ checkouts: [], authored: [], inbound: [], now: NOW, ...o });
/** The one row's text and section. @param {Parameters<typeof rows>[0]} o */
function one(o) {
  const r = rows(o);
  assert.equal(r.length, 1, JSON.stringify(r));
  return [r[0].section, rowText(r[0], NOW)];
}

test("each stage has one owner and one next action", () => {
  assert.deepEqual(one({ inbound: [pr({ author: "someone", slugs: ["karakeep"] })] }), ["reviews", "#10 (karakeep, by someone) · Reliable tap installs · 1d · you → have Claude review it, or push back on the approach"]);
  assert.deepEqual(one({ authored: [pr({ reviewDecision: "CHANGES_REQUESTED", isDraft: true })] }), ["claude", "brew · Reliable tap installs · Changes requested #10 · Claude → address the requested changes"]);
  assert.deepEqual(one({ authored: [pr({ isDraft: true, reviewDecision: "REVIEW_REQUIRED" })] }), ["claude", "brew · Reliable tap installs · Draft #10 · Claude → run raycast-pr-loop"]);
  assert.deepEqual(one({ authored: [pr()] }), ["others", "brew · Reliable tap installs · Waiting on review #10 · Raycast team → review"]);
  assert.deepEqual(one({ authored: [merged()], checkouts: [checkout()] }), ["claude", "brew · Reliable tap installs · Merged #10 · 9d · Claude → rx post-merge 10 --root /x/brew"]);
  assert.deepEqual(one({ authored: [pr({ state: "CLOSED" })] }), ["you", "brew · Reliable tap installs · Closed #10 · you → resume or retire it"]);
});

test("a Working row's goal: the unreleased CHANGELOG title, else the description marked [purpose], else goal missing", () => {
  const entry = { title: "Faster search", date: "{PR_MERGE_DATE}" };
  assert.deepEqual(one({ checkouts: [checkout({ changelogTop: entry, description: "Homebrew", handoff: true })] }), ["claude", "brew · Faster search · Working · Claude → read the goal and HANDOFF.md, propose the next step"]);
  assert.deepEqual(one({ checkouts: [checkout({ dirty: true, changelogTop: { title: "Old", date: "2026-01-01" }, description: "Homebrew" })] }), ["claude", "brew · Homebrew [purpose] · Working · Claude → read the goal, propose the next step"]);
  assert.deepEqual(one({ checkouts: [checkout({ ahead: true })] }), ["you", "brew · goal missing · Working · you → name the change in CHANGELOG.md"]);
  assert.deepEqual(rows({ checkouts: [checkout({ ahead: true })] })[0].goalSource, "missing");
  assert.deepEqual(rows({ checkouts: [checkout()] }), [], "no local work, no row");
});

test("local work is not a second row while an open authored PR names its extension", () => {
  assert.deepEqual(rows({ checkouts: [checkout({ dirty: true })], authored: [pr()] }).map((r) => r.item), ["authored"]);
});

test("two items for one extension are two rows, each goal beside its own action", () => {
  const r = rows({ checkouts: [checkout({ changelogTop: { title: "Faster search", date: "{PR_MERGE_DATE}" } })], authored: [merged()], inbound: [pr({ number: 11, author: "someone", title: "Theirs" })] });
  assert.deepEqual(r.map((x) => [x.slug, x.goal, x.stage, x.section]), [
    ["brew", "Reliable tap installs", "Merged", "claude"],
    ["brew", "Faster search", "Working", "claude"],
    ["brew", "Theirs", "Review requested", "reviews"],
  ]);
});

test("a merged PR's checkout: none, one, several; a path the shell would split is quoted", () => {
  assert.deepEqual(one({ authored: [merged()], checkouts: [checkout({ slug: "other" })] }), ["claude", "brew · Reliable tap installs · Merged #10 · 9d · Claude → find or clone the brew checkout, then rx post-merge 10"]);
  assert.match(one({ authored: [merged()], checkouts: [checkout({ path: "/x/my brew" })] })[1], /--root '\/x\/my brew'$/);
  const two = rows({ authored: [merged()], checkouts: [checkout(), checkout({ path: "/y/brew" })] });
  assert.deepEqual([two[0].section, two[0].action, two[0].checkout, two[0].checkouts], ["you", "pick the checkout (/x/brew, /y/brew), then rx post-merge 10", null, ["/x/brew", "/y/brew"]]);
});

test("a merged PR leaves the board once any checkout of it holds its record, or a later merge replaces it", () => {
  assert.deepEqual(rows({ authored: [merged()], checkouts: [checkout(), checkout({ path: "/y/brew", records: new Set([10]) })] }), []);
  assert.deepEqual(rows({ authored: [merged()], checkouts: [checkout({ slug: "other", records: new Set([10]) })] }).length, 1, "another extension's record says nothing");
  const later = merged({ number: 12, mergedAt: ago(2) });
  assert.deepEqual(rows({ authored: [later, merged()] }).map((r) => r.pr), [12]);
  assert.deepEqual(rows({ authored: [later, merged()], checkouts: [checkout({ records: new Set([12]) })] }), [], "the later one's cleanup settles both");
  assert.deepEqual(rows({ authored: [later, merged({ slugs: ["brew", "other"] })] }).map((r) => r.pr), [12, 10], "the later merge does not cover `other`");
});

test("a printed command names the same path whatever characters it holds", () => {
  const path = "/x/it's\na\\b\u0085\u2028c";
  const command = /Claude → (.*)$/.exec(one({ authored: [merged()], checkouts: [checkout({ path })] })[1])?.[1] ?? "";
  assert.ok(!/[\p{Cc}\u2028]/u.test(command), command);
  for (const sh of ["/bin/zsh", "/bin/bash"].filter((s) => existsSync(s))) {
    assert.equal(execFileSync(sh, ["-c", command.replace(/^.* --root /, "printf %s ")], { encoding: "utf8" }), path, sh);
  }
});

test("a PR of several extensions, or of none, never gets a guessed checkout", () => {
  const [r] = rows({ authored: [merged({ slugs: ["brew", "other"] })], checkouts: [checkout()] });
  assert.deepEqual([r.slug, r.slugs, r.checkout, r.section, r.action], ["brew+other", ["brew", "other"], null, "you", "pick the checkout (/x/brew), then rx post-merge 10"]);
  assert.equal(rows({ authored: [pr({ slugs: [] })] })[0].slug, "(none)");
  assert.deepEqual(rows({ authored: [merged({ slugs: [] })] }), [], "no extension, no cleanup");
});

test("ICEBOX: more than 7 days without activity, for work that can go cold", () => {
  const draft = (/** @type {string | null} */ updatedAt) => rows({ authored: [pr({ isDraft: true, updatedAt })] })[0].section;
  assert.equal(draft(ago(7)), "claude");
  assert.equal(draft(new Date(NOW - 7 * DAY - 1).toISOString()), "icebox");
  assert.equal(draft(new Date(NOW + 3 * DAY).toISOString()), "claude");
  const old = ago(30);
  const sections = (/** @type {any} */ o) => rows(o).map((r) => r.section);
  assert.deepEqual(sections({ authored: [pr({ state: "CLOSED", updatedAt: old })] }), ["icebox"]);
  assert.deepEqual(sections({ authored: [pr({ reviewDecision: "CHANGES_REQUESTED", updatedAt: old })] }), ["icebox"]);
  assert.deepEqual(sections({ checkouts: [checkout({ dirty: true, lastActivityAt: old })] }), ["icebox"]);
  assert.deepEqual(sections({ checkouts: [checkout({ dirty: true, lastActivityAt: null })] }), ["you"], "activity that cannot be read never reads as cold");
  assert.deepEqual(sections({ authored: [pr({ updatedAt: old })] }), ["others"]);
  assert.deepEqual(one({ authored: [merged({ mergedAt: old })] })[0], "claude");
  assert.deepEqual(one({ inbound: [pr({ updatedAt: old })] })[0], "reviews");
  assert.match(one({ authored: [pr({ isDraft: true, updatedAt: ago(12) })] })[1], /^brew · Reliable tap installs · Draft #10 · 12d · Claude → /);
});

test("the newest activity in any matching checkout keeps a draft warm", () => {
  const authored = [pr({ isDraft: true, updatedAt: ago(20) })];
  assert.equal(rows({ authored, checkouts: [checkout()] })[0].section, "claude");
  assert.equal(rows({ authored, checkouts: [checkout(), checkout({ path: "/y", lastActivityAt: ago(30) })] })[0].section, "claude");
  assert.equal(rows({ authored, checkouts: [checkout({ lastActivityAt: ago(15) }), checkout({ path: "/y", lastActivityAt: ago(30) })] })[0].section, "icebox");
  const two = [checkout({ lastActivityAt: null, activityUnread: true }), checkout({ path: "/y", lastActivityAt: ago(30) })];
  assert.equal(rows({ authored, checkouts: two })[0].section, "claude", "any matching checkout may hold it");
  assert.equal(rows({ authored: [pr({ isDraft: true, updatedAt: ago(20), slugs: ["brew", "other"] })], checkouts: [checkout()] })[0].section, "claude", "one match counts for a PR of two extensions");
  const unread = rows({ authored, checkouts: [checkout({ lastActivityAt: null, activityUnread: true })] })[0];
  assert.deepEqual([unread.section, unread.lastActivityAt], ["claude", null], "a checkout git could not read may hold newer work");
});

test("two checkouts with local work name themselves", () => {
  const r = rows({ checkouts: [checkout({ dirty: true, description: "Homebrew" }), checkout({ path: "/y/brew", dirty: true, description: "Homebrew" })] });
  assert.deepEqual(r.map((x) => x.action), ["read the goal, propose the next step (in /x/brew)", "read the goal, propose the next step (in /y/brew)"]);
});

test("clean: line breaks and control characters become one space, and every displayed field goes through it", () => {
  assert.equal(clean("a|b\nc\u0007d\r\n\u2028e"), "a|b c d e");
  const [r] = rows({ authored: [pr({ title: "Two\nlines" })] });
  assert.equal(r.goal, "Two\nlines");
  assert.match(rowText(r, NOW), /^brew · Two lines · /);
});
