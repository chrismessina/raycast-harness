// GitHub facts for `rx status` (docs/commands.md § rx status): the user's own raycast/extensions PRs
// and the PRs that request their review. Each search is read to its last page or not at all.

import { RxError } from "../errors.mjs";
import { transport } from "../pr/transport.mjs";

/**
 * @typedef {{
 *   number: number, title: string, url: string, author: string | null, state: "OPEN" | "CLOSED" | "MERGED", isDraft: boolean,
 *   reviewDecision: string | null, updatedAt: string, mergedAt: string | null, closedAt: string | null, mergeCommit: string | null, summary: string | null, slugs: string[],
 * }} Pr  `slugs`: the extensions whose files it changes, sorted; `summary`: its description's first paragraph
 */

const CLOSED_WINDOW_MS = 30 * 86_400_000;
const FIELDS = "number title body url state isDraft reviewDecision updatedAt mergedAt closedAt mergeCommit{oid} author{login} files(first:100){pageInfo{hasNextPage} nodes{path}}";
const SEARCH = `query($q:String!,$after:String){search(type:ISSUE,first:50,query:$q,after:$after){pageInfo{hasNextPage endCursor} nodes{... on PullRequest{${FIELDS}}}}}`;
const PULL = `query($n:Int!){repository(owner:"raycast",name:"extensions"){pullRequest(number:$n){${FIELDS}}}}`;

/**
 * @param {{ now: number, publicationPrs: number[] }} o `publicationPrs`: PRs the checkouts' publication records name
 * @returns {Promise<{ authored: Pr[], inbound: Pr[], errors: string[] }>} each error names the read that failed; none of its rows are kept
 */
export async function readGithub({ now, publicationPrs }) {
  /** @type {string[]} */
  const errors = [];
  /** @template T @param {string} what @param {() => Promise<T>} read @returns {Promise<T | null>} */
  const attempt = async (what, read) => {
    try {
      return await read();
    } catch (e) {
      errors.push(`${what}: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`);
      return null;
    }
  };

  const login = await attempt("the GitHub account", async () => {
    const user = await transport().getJson("user");
    if (typeof user?.login !== "string") throw new RxError("the response has no login", { id: "github" });
    return user.login;
  });
  if (login === null) return { authored: [], inbound: [], errors };

  // Sorted by creation, so a PR updated mid-read cannot move between pages.
  const prs = (/** @type {string} */ q) => `repo:raycast/extensions is:pr ${q} sort:created-desc`;
  const since = new Date(now - CLOSED_WINDOW_MS).toISOString().slice(0, 10);
  const [open, closed, inbound] = await Promise.all([
    attempt("your open PRs", () => search(prs(`author:${login} is:open`))),
    attempt("your closed PRs", () => search(prs(`author:${login} is:closed closed:>=${since}`))),
    attempt("review requests", () => search(prs(`is:open review-requested:${login}`))),
  ]);
  const authored = new Map([...(open ?? []), ...(closed ?? [])].map((p) => [p.number, p]));
  for (const n of new Set(publicationPrs)) {
    if (authored.has(n)) continue;
    const pr = await attempt(`PR #${n}`, async () => {
      const found = (await graphql(PULL, { n }))?.repository?.pullRequest;
      if (!found) throw new RxError("not found in raycast/extensions", { id: "github" });
      return toPr(found);
    });
    // The search's own window, so a record does not keep a long-closed PR on the board.
    if (pr && !(pr.state === "CLOSED" && String(pr.closedAt).slice(0, 10) < since)) authored.set(n, pr);
  }
  return { authored: [...authored.values()], inbound: inbound ?? [], errors };
}

/** Every PR a search matches. @param {string} q @returns {Promise<Pr[]>} */
async function search(q) {
  /** @type {Pr[]} */
  const out = [];
  /** @type {string | null} */
  let after = null;
  do {
    /** @type {any} */
    const page = (await graphql(SEARCH, after === null ? { q } : { q, after }))?.search;
    if (!Array.isArray(page?.nodes)) throw new RxError("the search response has no nodes", { id: "github" });
    for (const node of page.nodes) out.push(await toPr(node));
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after !== null);
  return out;
}

/** The response's `data`; a GraphQL error is a failure even beside partial data. @param {string} query @param {Record<string, string | number>} variables */
async function graphql(query, variables) {
  const r = await transport().graphql(query, variables);
  if (r?.errors?.length) throw new RxError(String(r.errors[0]?.message ?? "GraphQL error"), { id: "github" });
  return r?.data;
}

/** @param {any} node @returns {Promise<Pr>} */
async function toPr(node) {
  /** @type {string[]} */
  const paths = node.files?.pageInfo?.hasNextPage
    ? (await transport().getJsonPages(`repos/raycast/extensions/pulls/${node.number}/files?per_page=100`)).map((f) => f.filename)
    : (node.files?.nodes ?? []).map((/** @type {{ path: string }} */ f) => f.path);
  const slugs = [...new Set(paths.flatMap((p) => /^extensions\/([^/]+)\//.exec(p)?.[1] ?? []))].sort();
  const { number, title, url, state, isDraft, reviewDecision, updatedAt, mergedAt, closedAt } = node;
  return { number, title, url, author: node.author?.login ?? null, state, isDraft, reviewDecision, updatedAt, mergedAt, closedAt, mergeCommit: node.mergeCommit?.oid ?? null, summary: summarize(node.body), slugs };
}

/** Markdown as one line of plain text: links keep their words; bold, underline and code marks go. @param {string} s */
export const plain = (s) => s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();
/** `s` at most `n` characters, with `…` when cut. @param {string} s @param {number} n */
export const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A list item's marker. */
const ITEM = /^\s*([-*+]|\d+[.)]) +/;

/**
 * What a PR's description says first, as plain text, at most 280 characters: its first paragraph or
 * list item, from the Description section when there is one. Null when only the template is there:
 * comments, headings, images and checklists say nothing.
 * @param {unknown} body
 */
export function summarize(body) {
  if (typeof body !== "string") return null;
  const text = body.replace(/\r\n/g, "\n").replace(/<!--[\s\S]*?-->/g, "").replace(/!\[[^\]]*\](\([^)]*\)|\[[^\]]*\])?/g, "");
  const section = /^##? +Description\b.*\n([\s\S]*?)(?=^##? |(?![\s\S]))/im.exec(text)?.[1] ?? text;
  for (const block of section.split(/\n\s*\n/)) {
    const lines = block.split("\n").filter((l) => l.trim() && !/^\s*(#|[-*+] \[[ xX]\]|\[[^\]]+\]: )/.test(l));
    const next = ITEM.test(lines[0] ?? "") ? lines.findIndex((l, i) => i > 0 && ITEM.test(l)) : -1;
    const prose = plain((next < 0 ? lines : lines.slice(0, next)).join(" ").replace(ITEM, ""));
    if (prose) return cut(prose, 280);
  }
  return null;
}
