// Which folders `rx status` scans (docs/commands.md § rx status): $XDG_CONFIG_HOME/raycast-harness/
// fleet.json, `{ "parents": ["/abs/dir", …] }`. Only `rx status --setup` writes it.

import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ensurePrivateDir } from "../attest.mjs";
import { ArgError, RxError } from "../errors.mjs";
import { ifPresent, writeJsonAtomic, xdgBase } from "../state.mjs";

export const fleetPath = () => join(xdgBase("XDG_CONFIG_HOME", ".config"), "raycast-harness", "fleet.json");

/** The stored folders; null when none were ever configured. @returns {{ parents: string[] } | null} */
export function readFleet() {
  const file = fleetPath();
  let value;
  try {
    const text = ifPresent(() => readFileSync(file, "utf8"));
    if (text === null) return null;
    value = JSON.parse(text);
  } catch (e) {
    throw new RxError(`cannot read ${file}: ${/** @type {Error} */ (e).message}`, { id: "input" });
  }
  if (!Array.isArray(value?.parents) || !value.parents.every((/** @type {unknown} */ p) => typeof p === "string" && isAbsolute(p))) throw new RxError(`${file} must be { "parents": [absolute folders] }; fix or remove it by hand`, { id: "input" });
  return { parents: value.parents };
}

/** `path` with symlinks resolved; as given when it does not exist. @param {string} path */
export function realOr(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Add and remove folders, and write the list. `missing` holds the removals that were not in it.
 * @param {{ add: string[], remove: string[], cwd: string }} o
 * @returns {{ path: string, parents: string[], missing: string[] }}
 */
export function updateFleet({ add, remove, cwd }) {
  const adds = add.map((d) => resolve(cwd, d));
  const removes = remove.map((d) => resolve(cwd, d));
  for (const d of adds) {
    if (!statSync(d, { throwIfNoEntry: false })?.isDirectory()) throw new ArgError(`--add ${JSON.stringify(d)} is not a directory`);
    if (removes.some((r) => realOr(r) === realOr(d))) throw new ArgError(`${JSON.stringify(d)} is given to both --add and --remove`);
  }
  const before = readFleet()?.parents ?? [];
  /** @param {string[]} list @param {string} d */
  const has = (list, d) => list.some((p) => realOr(p) === realOr(d));
  const parents = before.filter((p) => !has(removes, p));
  for (const d of adds) if (!has(parents, d)) parents.push(d);
  const path = fleetPath();
  ensurePrivateDir(dirname(path), "config directory");
  writeJsonAtomic(path, { parents });
  return { path, parents, missing: removes.filter((d) => !has(before, d)) };
}
