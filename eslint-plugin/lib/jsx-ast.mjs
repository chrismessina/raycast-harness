// AST helpers shared by the UI rules: name a JSX element, read its attributes, and follow a
// variable to what it was declared as. All of them answer "unknown" rather than guess.

/** `List` for `<List>`, `List.Item` for `<List.Item>`, null for anything deeper. @param {any} opening */
export function elementName(opening) {
  const n = opening.name;
  if (n.type === "JSXIdentifier") return n.name;
  if (n.type === "JSXMemberExpression" && n.object.type === "JSXIdentifier") return `${n.object.name}.${n.property.name}`;
  return null;
}

/** The JSX attribute `name`, or undefined. @param {any} opening @param {string} name */
export function attribute(opening, name) {
  return opening.attributes.find((/** @type {any} */ a) => a.type === "JSXAttribute" && a.name.name === name);
}

/** Props arrive through `{...props}`, so an absent attribute proves nothing. @param {any} opening */
export const hasSpread = (opening) => opening.attributes.some((/** @type {any} */ a) => a.type === "JSXSpreadAttribute");

const TRANSPARENT = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion", "ChainExpression"]);

/** The value under TypeScript's `as`, `satisfies` and `!`, and under `?.`. @param {any} node */
export function unwrap(node) {
  while (node && TRANSPARENT.has(node.type)) node = node.expression;
  return node;
}

/**
 * An attribute's expression: `true` for a bare `flag`, the node inside `{…}`, or the literal.
 * @param {any} attr
 */
export function attributeValue(attr) {
  if (!attr.value) return true;
  return unwrap(attr.value.type === "JSXExpressionContainer" ? attr.value.expression : attr.value);
}

/** The attribute is written `x={false}`. @param {any} attr */
export function isFalse(attr) {
  const v = attributeValue(attr);
  return v !== true && v.type === "Literal" && v.value === false;
}

/**
 * The initializer of a `const` this identifier names, or null (a prop, a `let`, an import).
 * @param {import("eslint").SourceCode} sourceCode @param {any} id
 */
export function constInit(sourceCode, id) {
  for (let scope = /** @type {any} */ (sourceCode.getScope(id)); scope; scope = scope.upper) {
    const variable = scope.set.get(id.name);
    if (!variable) continue;
    const def = variable.defs.length === 1 ? variable.defs[0] : null;
    return def?.type === "Variable" && def.parent.kind === "const" && def.node.id.type === "Identifier" ? def.node.init : null;
  }
  return null;
}

/**
 * Every node under `node`, itself included, leaving out any subtree `skip` refuses.
 * @param {import("eslint").SourceCode} sourceCode @param {any} node @param {(n: any) => boolean} [skip] @returns {Generator<any>}
 */
export function* walk(sourceCode, node, skip) {
  yield node;
  for (const key of sourceCode.visitorKeys[node.type] ?? []) {
    for (const child of [node[key]].flat()) if (child && !skip?.(child)) yield* walk(sourceCode, child, skip);
  }
}
