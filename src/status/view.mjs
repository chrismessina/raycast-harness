// How `rx status` looks on a terminal (docs/commands.md § rx status, "On a terminal"): the same rows
// as the verdict lines, in columns, wrapped to the window. Pure: text in, text out.

import { basename } from "node:path";
import { styleText } from "node:util";
import { shellWord } from "../post-merge/push.mjs";
import { ageOf, clean } from "./board.mjs";

/** @typedef {import("./board.mjs").Row} Row */
/** @typedef {Parameters<typeof styleText>[0]} Style */
/** @typedef {{ text: string, style?: Style }} Span */

/** Below this much room for the goal and the next step, they go under the row instead of beside it. */
const MIN_TEXT = 72;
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
 * How each checkout in `rows` is named: its folder, or its path when another one shown has a folder
 * of the same name.
 * @param {Row[]} rows @param {string} home @returns {Map<string, string>} by path
 */
export function folderNames(rows, home) {
  const paths = [...new Set(rows.flatMap((r) => r.checkouts))];
  const names = paths.map((p) => basename(p));
  return new Map(paths.map((p, i) => [p, names.indexOf(names[i]) === names.lastIndexOf(names[i]) ? names[i] : tilde(p, home)]));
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

/** The next step whole, to copy: `~` stands for home only where the shell expands it, so never in a quoted path. @param {Row} r @param {string} home */
export const fullAction = (r, home) => (r.checkout !== null && r.action.endsWith(` ${shellWord(r.checkout)}`) && shellWord(r.checkout) !== r.checkout ? r.action : tilde(r.action, home));

/**
 * @typedef {{ message: string, details: { text: string }[] }} Said
 * @param {{
 *   scope: Said & { verdict: string }, errors: (Said & { id: string })[], sections: { name: string, empty: string, rows: Row[] }[],
 *   now: number, home: string, columns: number, color: boolean, source: ((r: Row) => string) | null,
 * }} o `source`: set for one extension, whose rows then show their whole command and where their facts came from
 */
export function renderBoard({ scope, errors, sections, now, home, columns, color, source }) {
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
  const names = folderNames(all, home);
  const slugWidth = Math.min(26, Math.max(0, ...all.map((r) => textWidth(clean(r.slug)))));
  const stageOf = (/** @type {Row} */ r) => (r.pr === null ? r.stage : `${r.stage} #${r.pr}`);
  const stageWidth = Math.max(0, ...all.map((r) => stageOf(r).length));
  const ageWidth = Math.max(0, ...all.map((r) => (ageOf(r, now) ?? "").length));
  const room = columns - 2 - slugWidth - 2 - stageWidth - 2 - ageWidth - 2;

  const row = (/** @type {Row} */ r) => {
    const cold = r.section === "icebox";
    const age = ageOf(r, now) ?? "";
    /** @type {Span} */
    const slug = { text: clean(r.slug), style: cold ? undefined : "bold" };
    /** @type {Span} */
    const stage = { text: stageOf(r), style: cold ? "gray" : STAGE_STYLE[r.stage] };
    const by = r.item === "inbound" ? ` (by ${r.author ?? "a deleted account"})` : r.goalSource === "description" ? " [purpose]" : "";
    /** @type {Span} */
    const goal = { text: clean(r.goal + by), style: cold ? "dim" : undefined };
    // The heading already says whose step it is, except where a section mixes owners.
    const arrow = cold || r.section === "others" ? `${r.owner} →` : "→";
    /** @type {Span} */
    const next = { text: `${arrow} ${clean(source ? fullAction(r, home) : shortAction(r, names))}`, style: cold ? "gray" : "cyan" };
    if (source || room < MIN_TEXT) {
      block([slug, stage, { text: age, style: "dim" }], 2);
      block([goal], 4);
      // Whole, so that it can be copied; the terminal folds it if it has to.
      if (source) out.push(`    ${line([next])}`);
      else block([next], 4);
      if (source) block([{ text: tilde(clean(source(r)).trim(), home), style: "dim" }], 4);
      return;
    }
    const nextWidth = Math.floor((room - 2) * 0.42);
    const widths = [slugWidth, stageWidth, ageWidth, room - 2 - nextWidth, nextWidth];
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
  for (const { name, empty, rows } of sections) {
    out.push("");
    if (!rows.length) { block([{ text: name, style: "bold" }, { text: "·" , style: "dim" }, { text: empty, style: "dim" }]); continue; }
    block([{ text: name, style: ["bold", "underline"] }, { text: "·", style: "dim" }, { text: String(rows.length), style: "bold" }]);
    rows.forEach(row);
  }
  if (errors.length) out.push("");
  for (const e of errors) says([{ text: "ERROR", style: ["bold", "red"] }, { text: e.id, style: "red" }], { ...e, message: tilde(e.message, home) }, undefined);
  if (!source && all.some((r) => r.checkouts.length)) {
    out.push("");
    block([{ text: "Full paths and commands for one extension: rx status --ext <slug>", style: "dim" }]);
  }
  return out.join("\n") + "\n";
}
