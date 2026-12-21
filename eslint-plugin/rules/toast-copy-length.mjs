/**
 * ESLint rule: a toast or HUD is a few words, not a paragraph.
 *
 * Raycast truncates a long toast title and a HUD wraps, so the end of the sentence, usually the
 * useful part, is lost. Put the detail behind the toast's action (Copy Error) and keep the title
 * short.
 *
 * The defaults come from measurement (2026-12-20): 95% of the 528 literal toast titles across one
 * developer's extensions are 44 characters or shorter and the longest is 66. 60 leaves room for a
 * title that names a product and clears every one its author wrote himself.
 *
 * Only fixed text is counted: a template's `${…}` parts are left out, so its real length is at
 * least what is reported. Strings built elsewhere (a variable, a helper) are not read.
 *
 */
import { unwrap } from "../lib/jsx-ast.mjs";

/** @type {import("eslint").Rule.RuleModule} */
export default {
  meta: {
    type: "suggestion",
    docs: { description: "Keep toast titles, toast messages and HUDs short enough to read at a glance", recommended: true },
    schema: [
      {
        type: "object",
        properties: { maxTitle: { type: "integer", minimum: 1 }, maxMessage: { type: "integer", minimum: 1 } },
        additionalProperties: false,
      },
    ],
    messages: {
      long: "Toast {{part}} has {{length}} characters of fixed text (limit {{max}}); say it in a few words and move the detail behind an action.",
    },
  },

  create(context) {
    const options = /** @type {{ maxTitle?: number, maxMessage?: number } | undefined} */ (context.options[0]);
    const limits = { title: options?.maxTitle ?? 60, message: options?.maxMessage ?? 100 };

    /** Report each literal that `node` can evaluate to. @param {any} node @param {"title" | "message"} part */
    function check(node, part) {
      node = unwrap(node);
      if (!node) return;
      if (node.type === "ConditionalExpression") { check(node.consequent, part); check(node.alternate, part); return; }
      if (node.type === "LogicalExpression") { check(node.left, part); check(node.right, part); return; }
      const text = node.type === "Literal" && typeof node.value === "string" ? node.value
        : node.type === "TemplateLiteral" ? node.quasis.map((/** @type {any} */ q) => q.value.cooked).join("") : null;
      if (text !== null && text.length > limits[part])
        context.report({ node, messageId: "long", data: { part, length: String(text.length), max: String(limits[part]) } });
    }

    /** @param {any} obj */
    function checkOptions(obj) {
      obj = unwrap(obj);
      if (obj?.type !== "ObjectExpression") return;
      for (const p of obj.properties) {
        const key = p.type !== "Property" || p.computed ? null : p.key.type === "Identifier" ? p.key.name : p.key.value;
        if (key === "title" || key === "message") check(p.value, key);
      }
    }

    return {
      /** @param {any} node */
      CallExpression(node) {
        const name = node.callee.type === "Identifier" ? node.callee.name : null;
        const [first, second, third] = node.arguments;
        if (name === "showHUD") check(first, "title");
        else if (name === "showFailureToast") checkOptions(second);
        else if (name === "showToast") {
          if (unwrap(first)?.type === "ObjectExpression") checkOptions(first);
          else { check(second, "title"); check(third, "message"); } // showToast(style, title, message)
        }
      },
      /** @param {any} node */
      NewExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "Toast") checkOptions(node.arguments[0]);
      },
      /** `toast.title = …` on a variable named for a toast. @param {any} node */
      AssignmentExpression(node) {
        const { left, right } = node;
        if (left.type !== "MemberExpression" || left.computed || left.object.type !== "Identifier" || !/toast$/i.test(left.object.name)) return;
        if (left.property.name === "title" || left.property.name === "message") check(right, left.property.name);
      },
    };
  },
};
