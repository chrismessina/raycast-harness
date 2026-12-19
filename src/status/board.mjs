// The board behind `rx status` (docs/commands.md § rx status): facts in, rows out. Pure: no I/O, and
// no verdict of another command is re-derived here.

import { stripVTControlCharacters } from "node:util";
import { PLACEHOLDER } from "../changelog/parse.mjs";
import { shellWord } from "../post-merge/push.mjs";
import { isWorking } from "./local.mjs";

/** @typedef {import("./github.mjs").Pr} Pr */
/** @typedef {import("./local.mjs").Checkout} Checkout */
/** @typedef {"you" | "claude" | "others" | "reviews" | "icebox"} Section */
/**
 * @typedef {{
 *   slug: string, slugs: string[], goal: string, goalSource: "pr-title" | "changelog" | "description" | "missing",
 *   item: "inbound" | "authored" | "local", stage: string, pr: number | null, url: string | null, author: string | null, summary: string | null,
 *   owner: "you" | "Claude" | "Raycast team", action: string, checkout: string | null, checkouts: string[],
 *   lastActivityAt: string | null, section: Section,
 * }} Row
 *   `slug` is for display (`a+b`, `(none)`); `slugs` is what `--ext` matches. `checkout` is set only
 *   when exactly one matches. `lastActivityAt` of a Merged row is the merge, since that is how long
 *   its cleanup has been owed; it is null when a matching checkout's activity could not be read.
 */

const DAY_MS = 86_400_000;
/** The stages that can go cold. A merged PR owes a cleanup and a review request has someone waiting. */
const CAN_GO_COLD = new Set(["Working", "Draft", "Changes requested", "Closed"]);
/** @type {Record<Row["owner"], Section>} */
const SECTION_OF = { you: "you", Claude: "claude", "Raycast team": "others" };

/**
 * One row per open item, sorted by extension.
 * @param {{ checkouts: Checkout[], authored: Pr[], inbound: Pr[], now: number }} o
 * @returns {Row[]}
 */
export function buildRows({ checkouts, authored, inbound, now }) {
  const rows = [
    ...authored.filter((p) => !isSettled(p, authored, checkouts)).map((p) => authoredRow(p, checkouts)),
    ...checkouts.filter((c) => isWorking(c) && !authored.some((p) => p.state === "OPEN" && p.slugs.includes(c.slug))).map((c) => localRow(c, checkouts)),
    ...inbound.map(inboundRow),
  ];
  for (const r of rows) if (CAN_GO_COLD.has(r.stage) && r.lastActivityAt !== null && now - Date.parse(r.lastActivityAt) > 7 * DAY_MS) r.section = "icebox";
  return rows.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)); // stable: authored, local, inbound within one
}

/**
 * Is there nothing left to do for this merged PR? A checkout recorded its cleanup, it touched no
 * extension, or a later PR of the same extensions merged: every release rewrites CHANGELOG.md, so
 * `rx post-merge` refuses the older one from then on and its row could never clear.
 * @param {Pr} p @param {Pr[]} authored @param {Checkout[]} checkouts
 */
function isSettled(p, authored, checkouts) {
  if (p.state !== "MERGED") return false;
  return p.slugs.length === 0
    || checkouts.some((c) => p.slugs.includes(c.slug) && c.records.has(p.number))
    || authored.some((q) => q.state === "MERGED" && String(q.mergedAt) > String(p.mergedAt) && p.slugs.every((s) => q.slugs.includes(s)));
}

/** @param {Pr} p */
const prFields = (p) => ({ slug: p.slugs.join("+") || "(none)", slugs: p.slugs, goal: p.title, goalSource: /** @type {const} */ ("pr-title"), pr: p.number, url: p.url, author: p.author, summary: p.summary ?? null });

/** @param {Pr} p @param {Checkout[]} checkouts @returns {Row} */
function authoredRow(p, checkouts) {
  const matching = checkouts.filter((c) => p.slugs.includes(c.slug));
  const only = p.slugs.length === 1 && matching.length === 1 ? matching[0] : null;
  const { stage, owner, action } = nextStep(p, matching, only);
  const lastActivityAt = p.state === "MERGED" ? p.mergedAt : matching.some((c) => c.activityUnread) ? null : [p.updatedAt, ...matching.map((c) => c.lastActivityAt ?? "")].reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
  return { ...prFields(p), item: "authored", stage, owner, action, checkout: only?.path ?? null, checkouts: matching.map((c) => c.path), lastActivityAt, section: SECTION_OF[owner] };
}

/** @param {Pr} p @param {Checkout[]} matching @param {Checkout | null} only @returns {Pick<Row, "stage" | "owner" | "action">} */
function nextStep(p, matching, only) {
  if (p.state === "MERGED") {
    const stage = "Merged";
    if (only) return { stage, owner: "Claude", action: `rx post-merge ${p.number} --root ${shellWord(only.path)}` };
    if (matching.length === 0) return { stage, owner: "Claude", action: `find or clone the ${p.slugs.join("+")} checkout, then rx post-merge ${p.number}` };
    return { stage, owner: "you", action: `pick the checkout (${matching.map((c) => c.path).join(", ")}), then rx post-merge ${p.number}` };
  }
  if (p.state === "CLOSED") return { stage: "Closed", owner: "you", action: "resume or retire it" };
  if (p.reviewDecision === "CHANGES_REQUESTED") return { stage: "Changes requested", owner: "Claude", action: "address the requested changes" };
  if (p.isDraft) return { stage: "Draft", owner: "Claude", action: "run raycast-pr-loop" };
  return { stage: "Waiting on review", owner: "Raycast team", action: "review" };
}

/** @param {Pr} p @returns {Row} */
const inboundRow = (p) => ({ ...prFields(p), item: "inbound", stage: "Review requested", owner: "you", action: "have Claude review it, or push back on the approach", checkout: null, checkouts: [], lastActivityAt: p.updatedAt, section: "reviews" });

/** @param {Checkout} c @param {Checkout[]} checkouts @returns {Row} */
function localRow(c, checkouts) {
  const [goal, goalSource] = /** @type {[string, Row["goalSource"]]} */ (
    c.changelogTop?.date === PLACEHOLDER && c.changelogTop.title ? [c.changelogTop.title, "changelog"] : c.description ? [c.description, "description"] : [c.changelogUnread ? "goal unknown: CHANGELOG.md could not be read" : "goal missing", "missing"]
  );
  const owner = goalSource === "missing" ? "you" : "Claude";
  const step = goalSource === "missing" ? (c.changelogUnread ? "fix CHANGELOG.md so it can be read" : "name the change in CHANGELOG.md") : `read the goal${c.handoff ? " and HANDOFF.md" : ""}, propose the next step`;
  const where = checkouts.some((o) => o !== c && o.slug === c.slug) ? ` (in ${c.path})` : "";
  return { slug: c.slug, slugs: [c.slug], goal, goalSource, item: "local", stage: "Working", pr: null, url: null, author: null, summary: null, owner, action: step + where, checkout: c.path, checkouts: [c.path], lastActivityAt: c.lastActivityAt, section: SECTION_OF[owner] };
}

/**
 * The rows of the `n` extensions touched last, newest first. An extension is as recent as its
 * newest row; one whose activity is unknown ranks last. Review requests are other people's
 * extensions with someone waiting, so they always stay and count toward nothing.
 * @param {Row[]} rows @param {number} n
 */
export function mostRecent(rows, n) {
  /** @type {Map<string, number>} */
  const newest = new Map();
  for (const r of rows) if (r.item !== "inbound") newest.set(r.slug, Math.max(newest.get(r.slug) ?? 0, r.lastActivityAt === null ? 0 : Date.parse(r.lastActivityAt)));
  const order = [...newest].sort((a, b) => b[1] - a[1]).slice(0, n).map(([slug]) => slug);
  return [...order.flatMap((slug) => rows.filter((r) => r.item !== "inbound" && r.slug === slug)), ...rows.filter((r) => r.item === "inbound")];
}

/** A displayed field on one line, whatever its source put in it; a terminal escape goes whole. @param {string} s */
export const clean = (s) => stripVTControlCharacters(s).replace(/[\p{Cc}\u2028\u2029]+/gu, " ");

/** The row's age where it matters, as `9d`; else null. @param {Row} r @param {number} now */
export function ageOf(r, now) {
  const days = r.lastActivityAt === null ? 0 : Math.floor((now - Date.parse(r.lastActivityAt)) / DAY_MS);
  return days > 0 && (r.section === "icebox" || !CAN_GO_COLD.has(r.stage)) && r.section !== "others" ? `${days}d` : null;
}

/** The row as one line of text. @param {Row} r @param {number} now */
export function rowText(r, now) {
  const age = ageOf(r, now) ?? [];
  const next = `${r.owner} → ${r.action}`;
  const fields = r.item === "inbound"
    ? [`#${r.pr} (${r.slug}, by ${r.author ?? "a deleted account"})`, r.goal, age, next].flat()
    : [r.slug, r.goalSource === "description" ? `${r.goal} [purpose]` : r.goal, r.pr === null ? r.stage : `${r.stage} #${r.pr}`, age, next].flat();
  return fields.map(clean).join(" · ");
}
