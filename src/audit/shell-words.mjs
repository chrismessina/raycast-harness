// How the guard reads shell text: one lexer (quotes, escapes, `$'…'`, `$"…"`), the bodies of
// substitutions, and spellsWord, which says whether any literal reading of a command contains a
// given word. Nothing is executed or looked up: `$VAR`, `$(…)` output and globs stay as written.
// test/guard-spelling.test.mjs checks spellsWord against bash and zsh on generated spellings.

/**
 * What bash makes of the inside of one `$'…'` span (`\t` a tab, `\x70` and `\160` a `p`); a NUL
 * ends it.
 * @param {string} body
 */
function decodeEscapes(body) {
  const simple = /** @type {Record<string, string>} */ ({ a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" });
  const decoded = body.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|c[\s\S]|[\s\S])/g, (_, /** @type {string} */ e) => {
    if (/^[xuU]/.test(e) && e.length > 1) {
      const point = parseInt(e.slice(1), 16);
      return point > 0x10ffff ? "\ufffd" : String.fromCodePoint(point);
    }
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8) & 255);
    if (e[0] === "c" && e.length === 2) return String.fromCharCode(e.charCodeAt(1) & 31);
    return simple[e] ?? e;
  });
  return decoded.split("\0")[0];
}

/**
 * Replace each `$'…'` span of a text with the single-quoted literal it stands for, any quote it
 * produced escaped (`'\''`). For checks that read the text as a whole; shellWords decodes the spans
 * it meets itself.
 * @param {string} command
 */
export function decodeAnsiC(command) {
  return command.replace(/\$'((?:[^'\\]|\\[\s\S])*)'/g, (_, body) => "'" + decodeEscapes(body).replace(/'/g, "'\\''") + "'");
}

/** Characters a backslash escapes inside double quotes (POSIX); before any other, it is literal. */
const DQ_ESCAPES = new Set(['"', "\\", "$", "`"]);

/** Unquoted characters that end a word: whitespace and the operators `; & | < > ( )`. */
const WORD_BREAK = /[\s;&|<>()]/;

/**
 * Index of the first `close` at or after `from` that no backslash escapes, or the text's end.
 * @param {string} text @param {number} from @param {string} close
 */
function closing(text, from, close) {
  let i = from;
  while (i < text.length && text[i] !== close) i += text[i] === "\\" ? 2 : 1;
  return Math.min(i, text.length);
}

/**
 * Split a command into words as shellWords does, keeping for each character whether it was quoted
 * or escaped (a quoted brace or comma does not expand).
 * @param {string} command
 * @returns {{ text: string, quoted: boolean[] }[]}
 */
function lex(command) {
  /** @type {{ text: string, quoted: boolean[] }[]} */
  const words = [];
  let text = "";
  /** @type {boolean[]} */
  let quoted = [];
  let inWord = false;
  const add = (/** @type {string} */ s, /** @type {boolean} */ q) => {
    text += s;
    for (let k = 0; k < s.length; k++) quoted.push(q);
    inWord = true;
  };
  const end = () => {
    if (inWord) words.push({ text, quoted });
    text = "";
    quoted = [];
    inWord = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "$" && command[i + 1] === "'") {
      const stop = closing(command, i + 2, "'");
      add(decodeEscapes(command.slice(i + 2, stop)), true);
      i = stop;
    } else if (c === "$" && command[i + 1] === '"') {
      continue; // `$"…"` is a double-quoted string
    } else if (c === "'") {
      const close = command.indexOf("'", i + 1);
      const stop = close < 0 ? command.length : close;
      add(command.slice(i + 1, stop), true);
      i = stop;
    } else if (c === '"') {
      inWord = true;
      for (i++; i < command.length && command[i] !== '"'; i++) {
        const d = command[i];
        if (d === "\\" && i + 1 < command.length) {
          const n = command[i + 1];
          if (n === "\n") { i++; continue; }
          if (n === "\r" && command[i + 2] === "\n") { i += 2; continue; }
          if (DQ_ESCAPES.has(n)) { add(n, true); i++; continue; }
        }
        add(d, true);
      }
    } else if (c === "\\") {
      const n = command[i + 1];
      if (n === undefined) { add(c, true); continue; }
      if (n === "\n") { i++; continue; }
      if (n === "\r" && command[i + 2] === "\n") { i += 2; continue; }
      add(n, true);
      i++;
    } else if (WORD_BREAK.test(c)) {
      end();
    } else {
      add(c, false);
    }
  }
  end();
  return words;
}

/**
 * Split a command into words the way bash does before it removes quotes, then remove them: single
 * quotes are literal; `$'…'` is decoded; inside double quotes (and `$"…"`) a backslash escapes only
 * `" \\ $` and a backtick (and a newline, which it removes); outside quotes a backslash escapes the
 * next character, a space included (a backslash-newline is a continuation). Unquoted whitespace and
 * `; & | < > ( )` separate words. No expansion is performed: `$VAR` and `{a,b}` stay as written.
 * @param {string} command
 * @returns {string[]}
 */
export function shellWords(command) {
  return lex(command).map((w) => w.text);
}

/**
 * The parts of a text whose quoting the word reading gets wrong, as they were written, each to be
 * read on its own: every `$(…)` that starts inside double quotes (its own quotes look like the outer
 * string ending), every backtick body (after the one round of backslash removal backticks do), and
 * what follows a comment that holds a quote (`# don't`). An unclosed one runs to the end.
 * An unquoted `$(…)` needs no entry: the lexer reads its inside in place.
 * @param {string} text
 * @returns {string[]}
 */
function innerTexts(text) {
  /** @type {string[]} */
  const texts = [];
  // A frame is a double-quoted string, or a command context: the text itself (start -1) or a `$(…)`.
  /** @type {{ dq: boolean, start: number, depth: number }[]} */
  const stack = [{ dq: false, start: -1, depth: 0 }];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const top = stack[stack.length - 1];
    if (c === "\\") i++;
    else if (c === "`") {
      const stop = closing(text, i + 1, "`");
      texts.push(text.slice(i + 1, stop).replace(top.dq ? /\\([$`\\"])/g : /\\([$`\\])/g, "$1"));
      i = stop;
    } else if (top.dq) {
      if (c === '"') stack.pop();
      else if (c === "$" && text[i + 1] === "(") stack.push({ dq: false, start: ++i + 1, depth: 0 });
    } else if (c === '"') stack.push({ dq: true, start: -1, depth: 0 });
    else if (c === "$" && text[i + 1] === "'") i = closing(text, i + 2, "'");
    else if (c === "'") {
      i = text.indexOf("'", i + 1);
      if (i < 0) break;
    } else if (c === "#" && (i === 0 || WORD_BREAK.test(text[i - 1]))) {
      const line = text.indexOf("\n", i);
      if (line < 0) break;
      if (/["'`]/.test(text.slice(i, line))) texts.push(text.slice(line + 1));
      i = line;
    } else if (c === "(") top.depth++;
    else if (c === ")") {
      if (top.depth > 0) top.depth--;
      else if (stack.length > 1) {
        texts.push(text.slice(top.start, i));
        stack.pop();
      }
    }
  }
  for (const f of stack) if (f.start >= 0) texts.push(text.slice(f.start));
  return texts;
}

/**
 * Find the brace expansions of one word: for each character that takes part, `"{"`, `","` or `"}"`,
 * and for a range's opening brace the range itself. Pairing follows bash: a group needs a comma or a
 * range; a nested `{x}` is literal, and an outermost `{x}` stays open (`{x},b}` is `x}` and `b`).
 * @param {{ text: string, quoted: boolean[] }} word
 */
function braces({ text, quoted }) {
  /** @type {Map<number, "{" | "," | "}" | { letters: string, close: number }>} */
  const roles = new Map();
  /** @type {{ at: number, commas: number[] }[]} */
  const open = [];
  for (let i = 0; i < text.length; i++) {
    if (quoted[i]) continue;
    const top = open[open.length - 1];
    if (text[i] === "{") open.push({ at: i, commas: [] });
    else if (!top) continue;
    else if (text[i] === ",") top.commas.push(i);
    else if (text[i] === "}") {
      const range = top.commas.length === 0 && i - top.at < 40 ? text.slice(top.at + 1, i).match(/^(?:([a-z])\.\.([a-z])|-?\d+\.\.-?\d+)(?:\.\.-?\d+)?$/i) : null;
      if (range) {
        // A number never spells a letter, so a numeric range is read as one digit.
        const [a, b] = [range[1] ?? "0", range[2] ?? "0"].map((x) => x.charCodeAt(0)).sort((x, y) => x - y);
        roles.set(top.at, { letters: String.fromCharCode(...Array.from({ length: b - a + 1 }, (_, k) => a + k)), close: i });
      } else if (top.commas.length > 0) {
        roles.set(top.at, "{");
        for (const k of top.commas) roles.set(k, ",");
        roles.set(i, "}");
      } else if (open.length === 1) continue;
      open.pop();
    }
  }
  return roles;
}

/**
 * What splits a shell word into the tokens spellsWord compares: the shell's own word breaks (a
 * quoted `"ray publish"` or `'npm run publish;echo'` is still read as separate words), plus the
 * characters that start a substitution or an assignment, and literal braces. `/`, `.`, `-` and `_`
 * do not split, so a path segment or a file name that contains the word is not the word.
 */
const TOKEN_BREAK = /[\s;&|<>()`$={}]/;

/**
 * Does any brace expansion of this word contain `target` as a token? The expansions are never
 * listed (a JSON body would have millions): the word is walked once with the SET of places a token
 * could have reached, and a `{a,b}` group walks each alternative from the same set. Bit n is "the
 * first n letters of target, so far"; the last bit is "some other token".
 * @param {{ text: string, quoted: boolean[] }} word
 * @param {string} target lowercase
 */
function expandsTo(word, target) {
  const whole = 1 << target.length;
  const other = whole << 1;
  const roles = braces(word);
  const step = (/** @type {number} */ from, /** @type {string} */ c) => {
    let to = 0;
    for (let n = 0; n < target.length; n++) if (from & (1 << n)) to |= target[n] === c ? 1 << (n + 1) : other;
    return from & (whole | other) ? to | other : to;
  };
  /** @type {{ from: number, out: number }[]} */
  const groups = [];
  let at = 1;
  const text = word.text.toLowerCase();
  for (let i = 0; i < text.length; i++) {
    const role = roles.get(i);
    const group = groups[groups.length - 1];
    if (role === "{") groups.push({ from: at, out: 0 });
    else if (role === ",") {
      group.out |= at;
      at = group.from;
    } else if (role === "}") {
      at |= group.out;
      groups.pop();
    } else if (role) {
      at = [...role.letters.toLowerCase()].reduce((to, c) => to | step(at, c), 0);
      i = role.close;
    } else if (TOKEN_BREAK.test(text[i])) {
      if (at & whole) return true;
      at = 1;
    } else if (!/["'\\]/.test(text[i])) at = step(at, text[i]);
  }
  return (at & whole) !== 0;
}

/**
 * Does the command spell `target` as a word of its own, in any quoting, escaping or brace expansion,
 * at any depth of nested shells? A word that still holds quotes, escapes or braces once unquoted may
 * itself be a command (`bash -c '…'`), so it is read again, as is each of innerTexts;
 * every such text is shorter than the one it came from. Deliberately broad: a quoted brace pattern
 * that spells the word counts. Words built at run time are not read.
 * @param {string} command
 * @param {string} target lowercase letters
 */
export function spellsWord(command, target) {
  const texts = new Set([command]);
  for (const text of texts) {
    for (const word of lex(text)) {
      if (expandsTo(word, target)) return true;
      if (word.text !== text && /["'\\{`]/.test(word.text)) texts.add(word.text);
    }
    for (const inner of innerTexts(text)) texts.add(inner);
  }
  return false;
}
