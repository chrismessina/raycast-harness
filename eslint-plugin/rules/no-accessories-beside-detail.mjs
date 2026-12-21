/**
 * ESLint rule: a row in a List that can show its detail pane drops or shortens its accessories
 * while the pane is open.
 *
 * With the pane open a row has about half its width, so tags and dates cut the title down to a few
 * characters. The fix is an `accessories` value that depends on the same flag as `isShowingDetail`:
 *
 *   <List isShowingDetail={showDetail}>
 *     <List.Item accessories={showDetail ? undefined : accessories} />
 *
 * Reported only when the row is written inside the List and its accessories can be read there
 * (inline, or a `const` in scope). A row built in another component is not seen, and a view nested
 * inside the List (an `Action.Push` target) is left to its own check.
 */
import { attribute, attributeValue, constInit, elementName, isFalse, unwrap, walk } from "../lib/jsx-ast.mjs";

const VIEWS = new Set(["List", "Grid", "Detail", "Form"]);

/** @type {import("eslint").Rule.RuleModule} */
export default {
  meta: {
    type: "suggestion",
    docs: { description: "Drop or shorten a row's accessories while the List's detail pane is open", recommended: true },
    schema: [],
    messages: {
      crowded: "These accessories stay while the detail pane is open and squeeze the title; make them depend on the `isShowingDetail` flag, e.g. `showDetail ? undefined : accessories`.",
    },
  },

  create(context) {
    const sourceCode = context.sourceCode;

    /** The names that switch the pane on: `showDetail` in `items.length > 0 && showDetail`. @param {any} node @returns {string[]} */
    function flags(node) {
      if (node === true) return [];
      node = unwrap(node);
      switch (node.type) {
        case "Identifier": return [node.name];
        case "MemberExpression": return node.computed ? [] : [node.property.name];
        case "UnaryExpression": return flags(node.argument);
        case "LogicalExpression": return [...flags(node.left), ...flags(node.right)];
        case "ConditionalExpression": return [...flags(node.test), ...flags(node.consequent), ...flags(node.alternate)];
        default: return [];
      }
    }

    /** Can this evaluate to an array literal with something in it? @param {any} node @returns {boolean} */
    function showsSomething(node) {
      node = unwrap(node);
      switch (node?.type) {
        case "ArrayExpression": return node.elements.length > 0;
        case "ConditionalExpression": return showsSomething(node.consequent) || showsSomething(node.alternate);
        case "LogicalExpression": return showsSomething(node.left) || showsSomething(node.right);
        default: return false;
      }
    }

    return {
      /** @param {any} node */
      JSXElement(node) {
        if (elementName(node.openingElement) !== "List") return;
        const pane = attribute(node.openingElement, "isShowingDetail");
        if (!pane || isFalse(pane)) return;
        const names = new Set(flags(attributeValue(pane)));
        const otherView = (/** @type {any} */ n) => n.type === "JSXElement" && VIEWS.has(elementName(n.openingElement) ?? "");
        for (const child of walk(sourceCode, node, otherView)) {
          if (child.type !== "JSXOpeningElement" || elementName(child) !== "List.Item") continue;
          const attr = attribute(child, "accessories");
          if (!attr?.value) continue;
          let value = attributeValue(attr);
          if (value.type === "Identifier") value = constInit(sourceCode, value);
          if (!showsSomething(value)) continue;
          if ([...walk(sourceCode, value)].some((n) => n.type === "Identifier" && names.has(n.name))) continue;
          context.report({ node: attr, messageId: "crowded" });
        }
      },
    };
  },
};
