/**
 * ESLint rule: a List or Grid that loads or searches says what an empty result means.
 *
 * Without an EmptyView, Raycast shows its own "No Results", including before the user has searched
 * and while the first page is still loading. An EmptyView lets the view say "Search YC", "Loading…"
 * or "No fonts match" instead.
 *
 * Read per file: any name in the file ending in `EmptyView` or `EmptyState` (`List.EmptyView`, a
 * local `<ErrorEmptyView>`, a `renderEmptyView()` helper), or shaped like `NoAccountsView`, counts,
 * so the rule reports only a file with no empty view at all. It cannot tell whether an EmptyView's words fit the state; that needs a person.
 */
import { attribute, elementName, hasSpread } from "../lib/jsx-ast.mjs";

const EMPTY_VIEW = /Empty(View|State)$|^No[A-Z]\w*(View|State)$/;

/** @type {import("eslint").Rule.RuleModule} */
export default {
  meta: {
    type: "suggestion",
    docs: { description: "A List or Grid that loads or searches has an EmptyView", recommended: true },
    schema: [],
    messages: { missing: "This {{name}} loads or searches but the file has no EmptyView, so Raycast says \"No Results\" before there is anything to find; add `<{{name}}.EmptyView>`." },
  },
  create(context) {
    /** @type {{ node: any, name: string }[]} */
    const views = [];
    let explained = false;
    const seen = (/** @type {any} */ node) => { if (EMPTY_VIEW.test(node.name)) explained = true; };
    return {
      Identifier: seen,
      JSXIdentifier: seen,
      /** @param {any} node */
      JSXOpeningElement(node) {
        const name = elementName(node);
        if ((name !== "List" && name !== "Grid") || hasSpread(node)) return;
        if (attribute(node, "isLoading") || attribute(node, "onSearchTextChange")) views.push({ node, name });
      },
      "Program:exit"() {
        if (!explained) for (const { node, name } of views) context.report({ node, messageId: "missing", data: { name } });
      },
    };
  },
};
