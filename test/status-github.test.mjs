import { test } from "node:test";
import assert from "node:assert/strict";
import { setTransport } from "../src/pr/transport.mjs";
import { readFileSync } from "node:fs";
import { readGithub, summarize } from "../src/status/github.mjs";

// GitHub facts for `rx status` (docs/commands.md § rx status). The fake transport answers each
// search by its query string and throws on anything it does not expect.

const NOW = Date.parse("2026-12-16T12:00:00Z");
const R = "repo:raycast/extensions is:pr";
const OPEN = `${R} author:chris is:open sort:created-desc`;
const CLOSED = `${R} author:chris is:closed closed:>=2026-11-16 sort:created-desc`;
const INBOUND = `${R} is:open review-requested:chris sort:created-desc`;

/** A GraphQL PullRequest node. @param {number} number @param {Record<string, any>} [o] */
export function node(number, { paths = ["extensions/alpha/package.json"], more = false, ...o } = {}) {
  return { number, title: `PR ${number}`, url: `https://github.com/raycast/extensions/pull/${number}`, state: "OPEN", isDraft: false, reviewDecision: null, updatedAt: "2026-12-15T00:00:00Z", mergedAt: null, closedAt: null, mergeCommit: null, author: { login: "chris" }, files: { pageInfo: { hasNextPage: more }, nodes: paths.map((/** @type {string} */ path) => ({ path })) }, ...o };
}

/**
 * @template T
 * @param {{ searches?: Record<string, any[][] | Error>, pulls?: Record<number, any>, files?: Record<number, string[]>, login?: Error }} o pages per search
 * @param {(calls: string[]) => Promise<T>} fn
 */
async function withGithub({ searches = {}, pulls = {}, files = {}, login }, fn) {
  /** @type {string[]} */
  const calls = [];
  const prev = setTransport(/** @type {any} */ ({
    getJson: async (/** @type {string} */ p) => { if (login) throw login; assert.equal(p, "user"); return { login: "chris" }; },
    getJsonPages: async (/** @type {string} */ p) => { calls.push(p); return files[Number(/pulls\/(\d+)\/files\?per_page=100$/.exec(p)?.[1])].map((filename) => ({ filename })); },
    graphql: async (/** @type {string} */ query, /** @type {any} */ v) => {
      if (v.n !== undefined) { calls.push(`pull ${v.n}`); return { data: { repository: { pullRequest: pulls[v.n] ?? null } } }; }
      calls.push(`${v.q} @${v.after ?? ""}`);
      const pages = v.q in searches ? searches[v.q] : [[]];
      if (pages instanceof Error) throw pages;
      const i = Number(v.after ?? 0);
      return { data: { search: { pageInfo: { hasNextPage: i + 1 < pages.length, endCursor: String(i + 1) }, nodes: pages[i] } } };
    },
  }));
  try {
    return await fn(calls);
  } finally {
    setTransport(prev);
  }
}
const read = (/** @type {number[]} */ publicationPrs = []) => readGithub({ now: NOW, publicationPrs });
const numbers = (/** @type {any[]} */ prs) => prs.map((p) => p.number);

test("readGithub: pages every search to the end; the closed search starts 30 days before now", async () => {
  await withGithub({ searches: { [OPEN]: [[node(1)], [node(2)], [node(3)]], [CLOSED]: [[node(4, { state: "MERGED", mergedAt: "2026-12-01T00:00:00Z", mergeCommit: { oid: "abc" } })]], [INBOUND]: [[node(5, { author: null })]] } }, async () => {
    const r = await read();
    assert.deepEqual(r.errors, []);
    assert.deepEqual(numbers(r.authored), [1, 2, 3, 4]);
    assert.deepEqual(r.authored[3], { number: 4, title: "PR 4", url: "https://github.com/raycast/extensions/pull/4", author: "chris", state: "MERGED", isDraft: false, reviewDecision: null, updatedAt: "2026-12-15T00:00:00Z", mergedAt: "2026-12-01T00:00:00Z", closedAt: null, mergeCommit: "abc", summary: null, slugs: ["alpha"] });
    assert.deepEqual(numbers(r.inbound), [5]);
    assert.equal(r.inbound[0].author, null, "a deleted account has no author");
  });
});

test("readGithub: a PR with 101 files reads the rest over REST and keeps the second slug", async () => {
  const first = Array.from({ length: 100 }, (_, i) => `extensions/alpha/${i}.png`);
  await withGithub({ searches: { [OPEN]: [[node(1, { paths: first, more: true }), node(2, { paths: ["docs/x.md", "extensions/README.md"] })]] }, files: { 1: [...first, "extensions/beta/package.json"] } }, async () => {
    const r = await read();
    assert.deepEqual(r.authored.map((p) => p.slugs), [["alpha", "beta"], []]);
  });
});

test("readGithub: a failed search names itself and drops only its rows, pages already read included", async () => {
  await withGithub({ searches: { [OPEN]: new Error("HTTP 502\nsecond line"), [INBOUND]: [[node(5)]], [CLOSED]: [[node(4, { state: "CLOSED" })]] } }, async () => {
    const r = await read();
    assert.deepEqual(r.errors, ["your open PRs: HTTP 502"]);
    assert.deepEqual([numbers(r.authored), numbers(r.inbound)], [[4], [5]]);
  });
  await withGithub({ searches: { [OPEN]: [[node(1)], /** @type {any} */ (undefined)] } }, async () => {
    const r = await read();
    assert.equal(r.errors.length, 1);
    assert.deepEqual(r.authored, []);
  });
});

test("readGithub: a GraphQL error is a failure, not an empty list", async () => {
  const prev = setTransport(/** @type {any} */ ({ getJson: async () => ({ login: "chris" }), graphql: async () => ({ data: null, errors: [{ message: "rate limited" }] }) }));
  try {
    assert.equal((await read()).errors.length, 3);
  } finally {
    setTransport(prev);
  }
});

test("readGithub: without the login nothing is searched", async () => {
  await withGithub({ login: new Error("not logged in") }, async (calls) => {
    const r = await read([9]);
    assert.deepEqual(r, { authored: [], inbound: [], errors: ["the GitHub account: not logged in"] });
    assert.deepEqual(calls, []);
  });
});

test("readGithub: a publication PR the searches missed is read by number, with its files; a listed one is not read again", async () => {
  const old = node(9, { state: "MERGED", mergedAt: "2026-06-01T00:00:00Z", paths: ["extensions/beta/package.json"] });
  await withGithub({ searches: { [OPEN]: [[node(1)]] }, pulls: { 9: old } }, async (calls) => {
    const r = await read([1, 9, 9]);
    assert.deepEqual(r.authored.map((p) => [p.number, p.slugs]), [[1, ["alpha"]], [9, ["beta"]]]);
    assert.deepEqual(calls.filter((c) => c.startsWith("pull ")), ["pull 9"]);
  });
  await withGithub({}, async () => assert.deepEqual((await read([8])).errors, ["PR #8: not found in raycast/extensions"]));
});

test("readGithub: a publication record's PR closed unmerged before the window is left out; on its first day, or merged, it stays", async () => {
  const pulls = {
    6: node(6, { state: "CLOSED", closedAt: "2026-11-15T23:59:59Z" }),
    7: node(7, { state: "CLOSED", closedAt: "2026-11-16T00:00:00Z" }),
    8: node(8, { state: "MERGED", mergedAt: "2026-05-01T00:00:00Z", closedAt: "2026-05-01T00:00:00Z" }),
  };
  await withGithub({ pulls }, async () => {
    const r = await read([6, 7, 8]);
    assert.deepEqual([r.errors, numbers(r.authored)], [[], [7, 8]]);
  });
});

test("readGithub: a PR's summary is the first paragraph of its description, without markup or template comments", async () => {
  const body = "<!-- Please describe -->\n## Description\n\nVideo Downloader can now save **subtitles** as an `.srt` file,\non their own or with [every download](https://x).\n\nSecond paragraph.\n\n## Screencast\n";
  await withGithub({ searches: { [OPEN]: [[node(1, { body }), node(2, { body: "## Description\n\n<!-- only a comment -->\n" }), node(3, { body: "x".repeat(400) })]], [CLOSED]: [[]], [INBOUND]: [[]] } }, async () => {
    const { authored } = await readGithub({ now: NOW, publicationPrs: [] });
    assert.deepEqual(authored.map((p) => p.summary), ["Video Downloader can now save subtitles as an .srt file, on their own or with every download.", null, `${"x".repeat(279)}…`]);
  });
});

test("summarize: the template left empty says nothing; only the Description section is read, past images and checklists", () => {
  const template = readFileSync(new URL("./fixtures/pr/pull_request_template.md", import.meta.url), "utf8");
  for (const t of [template, template.replace(/\r?\n/g, "\r\n")]) {
    assert.equal(summarize(t), null);
    assert.equal(summarize(t.replace(/(## Description\r?\n)/, "$1\r\nFixes the search row.\r\n")), "Fixes the search row.");
  }
  assert.equal(summarize("## Description\n\n![Screenshot](https://x/a.png)\n\n- [x] done\n\n## Screencast\n\nhttps://x/video\n"), null);
  assert.equal(summarize("## Description\n\n### New\n\n- Adds a\n  sidebar\n- b\n"), "Adds a sidebar");
  for (const list of ["- Add search\n- Fix crash", "* Add search\n\n* Fix crash", "1. Add search\n2. Fix crash"]) assert.equal(summarize(`## Description\n\n${list}\n`), "Add search", list);
  assert.equal(summarize("## Description\n\n![shot][1]\n\nProse.\n\n[1]: https://x/a.png\n"), "Prose.");
  assert.equal(summarize("## Description\n\n![Screenshot]\n\nSave subtitles.\n\n[Screenshot]: https://x/a.png\n"), "Save subtitles.");
  assert.equal(summarize("No headings at all."), "No headings at all.");
});
