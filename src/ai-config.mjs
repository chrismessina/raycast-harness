// An extension's external AI configuration, read as `ray build` reads it (@raycast/api 2.5.1
// dist/commands/build: the first of these files that exists, its null values dropped, spread over
// package.json's `ai`). rx ships no YAML or JSON5 parser, so this answers one question: which
// top-level keys does the file set, and is each one's value empty?

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isObject } from "./util.mjs";

const FILES = ["ai.json", "ai.json5", "ai.yaml", "ai.yml"];

/** A top-level `key:` of a block-mapping YAML root, and the rest of its line. */
const YAML_KEY = /^(?:([\w-]+)|"([\w-]+)"|'([\w-]+)')[ \t]*:(?:[ \t]+(.*))?$/;

/** The first line of a block collection that has at least one entry: `- …`, or an indented `key:`. */
const YAML_ENTRY = /^(?:\s*-(?:\s|$)|\s+(?:[\w-]+|"[^"]*"|'[^']*')[ \t]*:(?:\s|$))/;

/**
 * The top-level keys of a YAML file whose root is a block mapping at column 0, where a nested key or
 * a block scalar's text is always indented. Each value is read only in a form that leaves no doubt:
 * null (left out), an empty string or list (""), or a block list or mapping with an entry (true). Any
 * other value is named in `unsure`. Null for any other root, or a second document.
 * @param {string} text
 * @returns {{ keys: Record<string, unknown>, unsure: string[] } | null}
 */
function yamlKeys(text) {
  /** @type {Record<string, unknown>} */
  const keys = {};
  /** @type {string[]} */
  const unsure = [];
  const lines = text.replace(/^\ufeff/, "").split(/\r?\n/).filter((l) => !/^\s*(?:#.*)?$/.test(l));
  if (/^---[ \t]*(?:#.*)?$/.test(lines[0] ?? "")) lines.shift();
  for (let i = 0, seen = false; i < lines.length; i++) {
    if (seen && /^(?:\s|-(?:\s|$))/.test(lines[i])) continue; // inside the value of the key above
    const m = lines[i].match(YAML_KEY);
    if (!m) return null;
    seen = true;
    const key = m[1] ?? m[2] ?? m[3];
    const value = (m[4] ?? "").replace(/(?:^|\s)#.*$/, "").trim();
    const next = lines[i + 1] ?? "";
    if (value === "" ? !/^(?:\s|-(?:\s|$))/.test(next) : /^(?:null|~)$/i.test(value)) continue;
    if (/^(?:""|''|\[\s*\])$/.test(value)) keys[key] = "";
    else if (value === "" && YAML_ENTRY.test(next)) keys[key] = true;
    else unsure.push(key);
  }
  return { keys, unsure };
}

/**
 * The external AI configuration of an extension: the file in effect, the keys it sets (null when the
 * file could not be read) and the keys whose value could not be. Null when there is no such file.
 * @param {string} root
 * @returns {{ file: string, keys: Record<string, unknown> | null, unsure: string[] } | null}
 */
export function readAiConfig(root) {
  for (const file of FILES) {
    /** @type {string} */
    let text;
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT") continue;
      return { file, keys: null, unsure: [] };
    }
    if (/\.ya?ml$/.test(file)) return { file, ...(yamlKeys(text) ?? { keys: null, unsure: [] }) };
    try {
      const v = JSON.parse(text);
      return { file, keys: isObject(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null)) : null, unsure: [] };
    } catch {
      return { file, keys: null, unsure: [] }; // JSON5 syntax, or not valid at all
    }
  }
  return null;
}
