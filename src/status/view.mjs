// How `rx status` looks on a terminal (docs/commands.md § rx status, "On a terminal"): the same rows
// as the verdict lines, in columns, wrapped to the window. Pure: text in, text out.

import { styleText } from "node:util";
import { shellWord } from "../post-merge/push.mjs";
import { ageOf, clean } from "./board.mjs";

/** @typedef {import("./board.mjs").Row} Row */
/** @typedef {import("./recap.mjs").RecapLine} RecapLine */
/** @typedef {Parameters<typeof styleText>[0]} Style */
/** @typedef {{ text: string, style?: Style }} Span */

/** Below this much room for the goal and the next step, they go under the row instead of beside it. */
const MIN_TEXT = 72;
/** The width of an `--ext` label, with its gap. */
const LABEL = 11;
/** @type {Record<string, Style>} */
const STAGE_STYLE = { "Review requested": "red", "Changes requested": "red", Closed: "red", Draft: "gray", Working: "green", Merged: "magenta", "Waiting on review": "blue" };

const graphemes = new Intl.Segmenter();
// U+FE0F asks for the emoji form of a character that is otherwise one cell wide.
const WIDE = /\ufe0f|\p{Emoji_Presentation}|\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|[\u3000-\u303e\uff01-\uff60]/u;
/** @param {string} s @returns {string[]} */
const chars = (s) => Array.from(graphemes.segment(s), (g) => g.segment);
/** Terminal cells `s` takes. @param {string} s */
export const textWidth = (s) => chars(s).reduce((n, c) => n + (WIDE.test(c) ? 2 : 1), 0);

/**
 * Words on lines of at most `width` cells; a word longer than that is split. Never no lines.
 * @param {Span[]} spans @param {number} width @returns {Span[][]}
 */
export function wrap(spans, width) {
  /** @type {Span[][]} */
  const lines = [[]];
  let used = 0;
  const put = (/** @type {Span} */ word) => {
    const w = textWidth(word.text);
    if (used && used + 1 + w > width) { lines.push([]); used = 0; }
    used += (used ? 1 : 0) + w;
    /** @type {Span[]} */ (lines.at(-1)).push(word);
  };
  for (const { text, style } of spans) {
    for (const word of text.split(" ").filter(Boolean)) {
      if (textWidth(word) <= width) { put({ text: word, style }); continue; }
      let part = "";
      for (const c of chars(word)) {
        if (part && textWidth(part + c) > width) { put({ text: part, style }); part = ""; }
        part += c;
      }
      put({ text: part, style });
    }
  }
  return lines[0].length ? lines : [[{ text: "" }]];
}

/** Paths under `home` as `~/…`, at the start of a word. @param {string} s @param {string} home */
export const tilde = (s, home) => [" ", "("].reduce((t, c) => t.replaceAll(`${c}${home}/`, `${c}~/`), ` ${s}`).slice(1);

/**
 * Each checkout's name: its folder, after as many parent folders as tell it apart from the others.
 * @param {string[]} paths @returns {Map<string, string>} by path
 */
export function folderNames(paths) {
  const all = [...new Set(paths)].map((p) => ({ p, parts: p.split("/").filter(Boolean) }));
  const last = (/** @type {string[]} */ parts, /** @type {number} */ n) => parts.slice(-n).join("/");
  return new Map(all.map(({ p, parts }) => {
    let n = 1;
    while (n < parts.length && all.some((o) => o.p !== p && last(o.parts, n) === last(parts, n))) n++;
    return [p, last(parts, n)];
  }));
}

/**
 * The next step with its checkouts by name. A row with one checkout says `(in <folder>)` unless the
 * extension's name gives the folder away, which stands in for `--root`; one with several names them all.
 * @param {Row} r @param {Map<string, string>} names
 */
export function shortAction(r, names) {
  const nameOf = (/** @type {string} */ p) => names.get(p) ?? p;
  if (r.owner === "Raycast team") return r.action; // not a step anyone takes in a checkout
  if (r.checkout === null) {
    if (!r.checkouts.some((p) => r.action.includes(p))) return r.action + (r.checkouts.length ? ` (in ${r.checkouts.map(nameOf).join(" or ")})` : "");
    const paths = [...r.checkouts].sort((a, b) => b.length - a.length); // a path can start another one
    return paths.reduce((s, p) => s.replaceAll(p, () => nameOf(p)), r.action);
  }
  const name = nameOf(r.checkout);
  const where = ` (in ${r.checkout})`; // already there when the extension has several checkouts
  const root = ` --root ${shellWord(r.checkout)}`;
  const tail = [where, root].find((t) => r.action.endsWith(t)) ?? "";
  const obvious = tail !== where && [r.slug, `raycast-${r.slug}`].includes(name);
  return r.action.slice(0, r.action.length - tail.length) + (obvious ? "" : ` (in ${name})`);
}


/**
 * @typedef {{ message: string, details: { text: string }[] }} Said
 * @param {{
 *   scope: Said & { verdict: string }, errors: (Said & { id: string })[], sections: { name: string, empty: string, rows: Row[] }[],
 *   now: number, home: string, columns: number, color: boolean, recap: ((r: Row) => RecapLine[]) | null,
 *   aiRecap: { text: string, by: string } | { why: string } | null, checkouts: { name: string, lines: RecapLine[] }[] | null,
 * }} o `recap` and `checkouts`: set for one extension, whose rows and checkouts then print as labeled lines
 */
export function renderBoard({ scope, errors, sections, now, home, columns, color, recap, aiRecap, checkouts }) {
  const paint = (/** @type {Style | undefined} */ style, /** @type {string} */ s) => (color && style && s ? styleText(style, s, { validateStream: false }) : s);
  const line = (/** @type {Span[]} */ spans) => spans.map((s) => paint(s.style, s.text)).join(" ");
  /** @type {string[]} */
  const out = [];
  const block = (/** @type {Span[]} */ spans, indent = 0) => {
    for (const l of wrap(spans, Math.max(1, columns - indent))) out.push(" ".repeat(indent) + line(l));
  };
  const says = (/** @type {Span[]} */ head, /** @type {Said} */ { message, details }, /** @type {Style | undefined} */ style) => {
    block([...head, { text: message, style }]);
    for (const d of details) block([{ text: tilde(clean(d.text), home), style: "dim" }], 2);
  };

  const all = sections.flatMap((s) => s.rows);
  const names = folderNames(all.flatMap((r) => r.checkouts));
  const labeled = (/** @type {RecapLine[]} */ lines) => {
    for (const l of lines) {
      const label = paint("dim", l.label.padEnd(LABEL));
      // A path, URL or command stays whole on its own line, so that it can be copied; the terminal folds it if it must.
      if (l.whole) { out.push(`    ${label}${shown(l)}`); continue; }
      wrap([{ text: clean(tilde(l.text, home)), style: l.label === "Next" ? "cyan" : undefined }], Math.max(1, columns - 4 - LABEL)).forEach((w, i) => out.push(`    ${i ? " ".repeat(LABEL) : label}${line(w)}`));
    }
  };
  /** A whole line as shown: home as `~` only where nothing else could change. @param {RecapLine} l */
  const shown = (l) => clean(l.label === "Path" && l.text.startsWith(`${home}/`) ? `~${l.text.slice(home.length)}` : l.label === "Run" && !/['"$\\]/.test(l.text) ? tilde(l.text, home) : l.text);
  const slugWidth = Math.min(26, Math.max(0, ...all.map((r) => textWidth(clean(r.slug)))));
  const stageOf = (/** @type {Row} */ r) => (r.pr === null ? r.stage : `${r.stage} #${r.pr}`);
  const stageWidth = Math.max(0, ...all.map((r) => stageOf(r).length));
  const ageWidth = Math.max(0, ...all.map((r) => (ageOf(r, now) ?? "").length));
  const room = columns - 2 - slugWidth - 2 - stageWidth - 2 - ageWidth - 2;
  const goalOf = (/** @type {Row} */ r) => clean(r.goal + (r.item === "inbound" ? ` (by ${r.author ?? "a deleted account"})` : r.goalSource === "description" ? " [purpose]" : ""));
  // The heading already says whose step it is, except where a section mixes owners.
  const nextOf = (/** @type {Row} */ r) => `${r.section === "icebox" || r.section === "others" ? `${r.owner} →` : "→"} ${clean(shortAction(r, names))}`;
  // The goal and the next step are as wide as their longest text; when both don't fit, the next step
  // gives way first, down to its share.
  const goalText = Math.max(0, ...all.map((r) => textWidth(goalOf(r))));
  const nextWidth = Math.min(Math.max(0, ...all.map((r) => textWidth(nextOf(r)))), Math.max(Math.floor((room - 2) * 0.42), room - 2 - goalText));
  const goalWidth = Math.min(goalText, room - 2 - nextWidth);

  const row = (/** @type {Row} */ r) => {
    const cold = r.section === "icebox";
    const age = ageOf(r, now) ?? "";
    /** @type {Span} */
    const slug = { text: clean(r.slug), style: cold ? undefined : "bold" };
    /** @type {Span} */
    const stage = { text: stageOf(r), style: cold ? "gray" : STAGE_STYLE[r.stage] };
    /** @type {Span} */
    const goal = { text: goalOf(r), style: cold ? "dim" : undefined };
    /** @type {Span} */
    const next = { text: nextOf(r), style: cold ? "gray" : "cyan" };
    if (recap) {
      block([slug, stage, { text: age, style: "dim" }], 2);
      labeled(recap(r));
      return;
    }
    if (room < MIN_TEXT) {
      block([slug, stage, { text: age, style: "dim" }], 2);
      block([goal], 4);
      block([next], 4);
      return;
    }
    const widths = [slugWidth, stageWidth, ageWidth, goalWidth, nextWidth];
    const cells = [[slug], [stage], [{ text: age, style: /** @type {Style} */ ("dim") }], [goal], [next]].map((c, i) => wrap(c, Math.max(1, widths[i])));
    for (let i = 0; i < Math.max(...cells.map((c) => c.length)); i++) {
      let text = " ";
      let gap = 1;
      cells.forEach((c, k) => {
        const spans = c[i] ?? [];
        const w = textWidth(spans.map((s) => s.text).join(" "));
        if (w) { text += " ".repeat(gap) + line(spans); gap = 0; }
        gap += widths[k] - w + 2;
      });
      out.push(text);
    }
  };

  says(scope.verdict === "PASS" ? [] : [{ text: scope.verdict, style: ["bold", "red"] }], scope, "dim");
  if (aiRecap && "text" in aiRecap) {
    out.push("");
    block([{ text: `Recap by ${aiRecap.by}`, style: "bold" }]);
    for (const p of aiRecap.text.split(/\n+/)) block([{ text: clean(p) }], 2);
  } else if (aiRecap) block([{ text: "Recap ·", style: "bold" }, { text: clean(aiRecap.why), style: "dim" }]);
  if (checkouts && !checkouts.length) {
    out.push("");
    block([{ text: "CHECKOUTS", style: "bold" }, { text: "·", style: "dim" }, { text: `none found${errors.length ? " (partial)" : ""}`, style: "dim" }]);
  } else if (checkouts) {
    out.push("");
    block([{ text: "CHECKOUTS", style: ["bold", "underline"] }, { text: "·", style: "dim" }, { text: String(checkouts.length), style: "bold" }]);
    for (const { name, lines } of checkouts) {
      block([{ text: clean(name), style: "bold" }], 2);
      labeled(lines);
    }
  }
  for (const { name, empty, rows } of sections) {
    out.push("");
    if (!rows.length) { block([{ text: name, style: "bold" }, { text: "·" , style: "dim" }, { text: empty, style: "dim" }]); continue; }
    block([{ text: name, style: ["bold", "underline"] }, { text: "·", style: "dim" }, { text: String(rows.length), style: "bold" }]);
    rows.forEach(row);
  }
  if (errors.length) out.push("");
  for (const e of errors) says([{ text: "ERROR", style: ["bold", "red"] }, { text: e.id, style: "red" }], { ...e, message: tilde(e.message, home) }, undefined);
  if (!recap && all.some((r) => r.checkouts.length)) {
    out.push("");
    block([{ text: "Full paths and commands for one extension: rx status --ext <slug>", style: "dim" }]);
  }
  return out.join("\n") + "\n";
}
