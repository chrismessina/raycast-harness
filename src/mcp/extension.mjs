// Which folders `rx mcp` treats as Raycast extensions, and which servers belong to one
// (docs/commands.md § rx mcp, "The extension test", "The keep-on rule").

import { readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { isObject } from "../util.mjs";

/**
 * @typedef {"extension" | "missing-dir" | "no-package-json" | "unreadable-package-json" | "unreadable-ai-config" | "not-extension"} Outcome
 * @typedef {{ outcome: Outcome, reason: string | null, pkg: Record<string, unknown> | null }} ExtensionTest
 */

/** A top-level `mcp` key in a block-mapping YAML root (the narrowed contract). */
const YAML_MCP = /^(mcp|"mcp"|'mcp')[ \t]*:/m;

/**
 * The extension test for a canonical folder.
 * @param {string} p canonical folder
 * @returns {ExtensionTest}
 */
export function extensionTest(p) {
  try {
    if (!statSync(p).isDirectory()) return { outcome: "missing-dir", reason: "not a directory", pkg: null };
  } catch {
    return { outcome: "missing-dir", reason: "the folder does not exist", pkg: null };
  }
  /** @type {string} */
  let text;
  try {
    if (!statSync(join(p, "package.json")).isFile()) return { outcome: "unreadable-package-json", reason: "package.json is not a regular file", pkg: null };
    text = readFileSync(join(p, "package.json"), "utf8");
  } catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    if (err.code === "ENOENT") return { outcome: "no-package-json", reason: "no package.json", pkg: null };
    return { outcome: "unreadable-package-json", reason: err.message, pkg: null };
  }
  /** @type {unknown} */
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch (e) {
    return { outcome: "unreadable-package-json", reason: `package.json does not parse: ${/** @type {Error} */ (e).message}`, pkg: null };
  }
  if (!isObject(pkg)) return { outcome: "unreadable-package-json", reason: "package.json is not a JSON object", pkg: null };
  const o = /** @type {Record<string, unknown>} */ (pkg);
  const hasApi = (/** @type {unknown} */ deps) => isObject(deps) && Object.prototype.hasOwnProperty.call(deps, "@raycast/api");
  if (!hasApi(o.dependencies) && !hasApi(o.devDependencies)) return { outcome: "not-extension", reason: "no @raycast/api dependency", pkg: o };
  const str = (/** @type {unknown} */ v) => typeof v === "string" && v.length > 0;
  if (!str(o.name) || !str(o.title) || !str(o.icon)) return { outcome: "not-extension", reason: "no manifest name, title or icon", pkg: o };
  const nonEmpty = (/** @type {unknown} */ v) => Array.isArray(v) && v.length > 0;
  if (nonEmpty(o.commands) || nonEmpty(o.tools) || (isObject(o.ai) && isObject(/** @type {Record<string, unknown>} */ (o.ai).mcp)))
    return { outcome: "extension", reason: null, pkg: o };
  // d. ai.yaml, e. ai.json: read only when a–c fail.
  try {
    if (YAML_MCP.test(readFileSync(join(p, "ai.yaml"), "utf8"))) return { outcome: "extension", reason: null, pkg: o };
  } catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    if (err.code !== "ENOENT") return { outcome: "unreadable-ai-config", reason: `ai.yaml: ${err.message}`, pkg: o };
  }
  /** @type {string | null} */
  let aiJson = null;
  try {
    aiJson = readFileSync(join(p, "ai.json"), "utf8");
  } catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    if (err.code !== "ENOENT") return { outcome: "unreadable-ai-config", reason: `ai.json: ${err.message}`, pkg: o };
  }
  if (aiJson !== null) {
    /** @type {unknown} */
    let ai;
    try {
      ai = JSON.parse(aiJson);
    } catch (e) {
      return { outcome: "unreadable-ai-config", reason: `ai.json does not parse: ${/** @type {Error} */ (e).message}`, pkg: o };
    }
    if (!isObject(ai)) return { outcome: "unreadable-ai-config", reason: "ai.json is not a JSON object", pkg: o };
    if (isObject(/** @type {Record<string, unknown>} */ (ai).mcp)) return { outcome: "extension", reason: null, pkg: o };
  }
  return { outcome: "not-extension", reason: "no commands, tools or MCP configuration", pkg: o };
}

/** Lowercase, then drop everything outside a-z0-9. @param {string} s */
const normalize = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * An extension's slugs: its package.json `name` and the folder's basename minus one leading
 * `raycast-`, each normalized; a slug under 3 characters is dropped.
 * @param {string} p canonical folder
 * @param {Record<string, unknown> | null} pkg
 * @returns {string[]}
 */
export function slugsFor(p, pkg) {
  const raw = [typeof pkg?.name === "string" ? pkg.name : "", basename(p).replace(/^raycast-/, "")];
  return [...new Set(raw.map(normalize).filter((s) => s.length >= 3))];
}

/**
 * The slug a server belongs to the extension through, or null: the server's match key (its name
 * minus one leading `claude.ai `, normalized) contains the slug.
 * @param {string} name
 * @param {string[]} slugs
 * @returns {string | null}
 */
export function belongsTo(name, slugs) {
  const key = normalize(name.replace(/^claude\.ai /, ""));
  return slugs.find((s) => key.includes(s)) ?? null;
}
