import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRows } from "../src/status/board.mjs";
import { ago, checkoutLines, checkoutRecaps, recapLines } from "../src/status/recap.mjs";
import { folderNames } from "../src/status/view.mjs";

// The facts `rx status --ext` recaps an item with (docs/commands.md § rx status, "--ext").

const NOW = Date.parse("2026-12-16T12:00:00Z");
const at = (/** @type {number} */ minutes) => new Date(NOW - minutes * 60_000).toISOString();
/** @param {Record<string, any>} o @returns {any} */
const pr = (o) => ({ number: 35509, title: "Update video-downloader extension", url: "https://github.com/raycast/extensions/pull/35509", author: "me", state: "OPEN", isDraft: true, reviewDecision: null, updatedAt: at(60), mergedAt: null, mergeCommit: null, summary: "Save a video's subtitles as an .srt file.", slugs: ["video-downloader"], ...o });
/** @param {Record<string, any>} o @returns {any} */
const checkout = (o) => ({ slug: "video-downloader", path: "/home/me/code/raycast-video-downloader-subtitles", description: "Download videos", changelogTop: { title: "Subtitles", date: "{PR_MERGE_DATE}", bullets: ["A new Download Subtitles action", "A sidebar", "Tags"] }, handoff: true, handoffLine: "Handoff: subtitles", dirty: false, ahead: false, lastActivityAt: at(49), activityUnread: false, publicationPr: null, records: new Set(), branch: "feature/subtitles", lastCommit: { subject: "chore: update raycast-downloader to 0.5.0", at: at(49) }, changed: 0, ...o });
const lines = (/** @type {any} */ o, /** @type {any[]} */ cs) => {
  const [row] = buildRows({ checkouts: cs, authored: o ? [pr(o)] : [], inbound: [], now: NOW });
  return recapLines(row, folderNames(cs.map((c) => c.path)), NOW).map((l) => [l.label, l.text]);
};

test("ago: minutes, hours, days", () => {
  assert.deepEqual([0.5, 49, 150, 60 * 49].map((m) => ago(at(m), NOW)), ["just now", "49 min ago", "2 h ago", "2 d ago"]);
});

test("an item: what it is for, the merge, the next step and its PR; the checkout facts are not repeated here", () => {
  assert.deepEqual(lines({}, [checkout({})]), [
    ["For", "Save a video's subtitles as an .srt file. (PR description)"],
    ["Next", "Claude → run raycast-pr-loop (in raycast-video-downloader-subtitles)"],
    ["PR", "https://github.com/raycast/extensions/pull/35509"],
  ]);
  const two = [checkout({}), checkout({ path: "/home/me/code/raycast-video-downloader" })];
  assert.deepEqual(lines({ summary: null, state: "MERGED", isDraft: false, mergedAt: at(2880) }, two), [
    ["For", "Update video-downloader extension (PR title)"],
    ["Merged", "2 d ago; no readable cleanup record found"],
    ["Next", "you → pick the checkout (raycast-video-downloader-subtitles, raycast-video-downloader), then rx post-merge 35509"],
    ["PR", "https://github.com/raycast/extensions/pull/35509"],
  ]);
  assert.deepEqual(lines(null, [checkout({ dirty: true })]).slice(0, 2), [["For", "Subtitles (CHANGELOG.md)"], ["Next", "Claude → read the goal and HANDOFF.md, propose the next step (in raycast-video-downloader-subtitles)"]]);
  const unread = { dirty: true, changelogTop: null, changelogUnread: true, handoff: false, handoffLine: null };
  assert.deepEqual(lines(null, [checkout({ ...unread, description: null })]).slice(0, 2).map(([, t]) => t), ["goal unknown: CHANGELOG.md could not be read", "you → fix CHANGELOG.md so it can be read (in raycast-video-downloader-subtitles)"]);
  assert.equal(lines(null, [checkout(unread)])[0][1], "Download videos (package.json description)");
  const merged = lines({ state: "MERGED", isDraft: false, mergedAt: at(60) }, [checkout({})]);
  assert.deepEqual(merged.filter(([l]) => ["Next", "Run"].includes(l)), [["Next", "Claude → clean up after the merge"], ["Run", "rx post-merge 35509 --root /home/me/code/raycast-video-downloader-subtitles"]]);
});

test("a checkout: where it was left, what is unreleased as plain text, the handoff, then its path", () => {
  const facts = (/** @type {any} */ c) => checkoutLines(checkout(c), NOW).map((l) => [l.label, l.text]);
  assert.deepEqual(facts({ changelogTop: { title: "Subtitles", date: "{PR_MERGE_DATE}", bullets: ["A new **Download Subtitles** action saves `.srt` files, see [the docs](https://x)", "b", "c"] } }), [
    ["Left off", "49 min ago on feature/subtitles: \"chore: update raycast-downloader to 0.5.0\"; nothing uncommitted"],
    ["Unreleased", "Subtitles: A new Download Subtitles action saves .srt files, see the docs (+2 more)"],
    ["Handoff", "Handoff: subtitles"],
    ["Path", "/home/me/code/raycast-video-downloader-subtitles"],
  ]);
  assert.deepEqual(facts({ branch: null, changed: 1, changelogTop: { title: "Old", date: "2026-01-01", bullets: [] }, handoffLine: null }).slice(0, 2), [["Left off", "49 min ago, detached: \"chore: update raycast-downloader to 0.5.0\"; 1 file uncommitted"], ["Path", "/home/me/code/raycast-video-downloader-subtitles"]]);
  assert.equal(facts({ lastCommit: null, branch: null, changed: null, handoffLine: null })[0][1], "unknown: not under git, or git could not read it");
  assert.equal(facts({ lastCommit: null, branch: null, changed: 2, handoffLine: null })[0][1], "no commits read; 2 files uncommitted");
  assert.match(facts({ changelogTop: { title: "T", date: "{PR_MERGE_DATE}", bullets: ["x".repeat(300)] } })[1][1], /^T: x{159}…$/);
});

test("checkouts: an unreleased entry another checkout already printed is named, not repeated; one that differs is printed", () => {
  const entry = (/** @type {string[]} */ ...bullets) => ({ title: "Subtitles", date: "{PR_MERGE_DATE}", bullets });
  const cs = [["a", entry("x", "y")], ["b", entry("x", "y")], ["c", entry("x", "z")], ["d", entry("x", "y")]].map(([n, changelogTop]) => checkout({ path: `/code/${n}`, changelogTop, handoffLine: null }));
  const got = checkoutRecaps(cs, folderNames(cs.map((c) => c.path)), NOW);
  assert.deepEqual(got.map((c) => [c.name, c.path, c.lines.find((l) => l.label === "Unreleased")?.text]), [
    ["a", "/code/a", "Subtitles: x (+1 more)"],
    ["b", "/code/b", "same as a"],
    ["c", "/code/c", "Subtitles: x (+1 more)"],
    ["d", "/code/d", "same as a"],
  ]);
  const released = checkout({ changelogTop: { title: "Old", date: "2026-01-01", bullets: [] } });
  assert.ok(checkoutRecaps([released, { ...released, path: "/code/z" }], new Map(), NOW).every((c) => c.lines.every((l) => l.label !== "Unreleased")));
});
