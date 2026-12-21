/**
 * ESLint rule: a search-bar dropdown keeps the user's choice between launches.
 *
 * `List.Dropdown` and `Grid.Dropdown` start from their first item on every launch unless they set
 * `storeValue`, or are controlled with `value` (then the component owns the state and can keep it
 * in `useCachedState`). `Form.Dropdown` is not a filter and is left alone.
 */
import { attribute, elementName, hasSpread, isFalse } from "../lib/jsx-ast.mjs";

/** @type {import("eslint").Rule.RuleModule} */
export default {
  meta: {
    type: "suggestion",
    docs: { description: "A List or Grid dropdown sets storeValue, or is controlled with value", recommended: true },
    schema: [],
    messages: { forgets: "This dropdown forgets the user's choice at every launch; add `storeValue`, or control it with `value` kept in `useCachedState`." },
  },
  create(context) {
    return {
      /** @param {any} node */
      JSXOpeningElement(node) {
        const name = elementName(node);
        if (name !== "List.Dropdown" && name !== "Grid.Dropdown") return;
        if (hasSpread(node) || attribute(node, "value")) return;
        const stored = attribute(node, "storeValue");
        if (!stored || isFalse(stored)) context.report({ node, messageId: "forgets" });
      },
    };
  },
};
