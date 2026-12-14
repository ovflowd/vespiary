/**
 * Project rules for oxlint (`jsPlugins` in .oxlintrc.json). oxlint loads a plugin from its default export, as ESLint
 * does, so this file is the one place with one.
 */

/**
 * Where an await may stand: a statement of its own, so the reader sees each suspension point on its own line.
 * @param {any} node
 */
function standsAlone(node) {
  const { parent } = node;
  switch (parent.type) {
    case "ExpressionStatement":
    case "ReturnStatement":
      return true;
    case "VariableDeclarator":
      return parent.init === node;
    case "AssignmentExpression":
      return parent.operator === "=" && parent.right === node && parent.parent.type === "ExpressionStatement";
    default:
      return false;
  }
}

const awaitStatement = {
  meta: {
    type: "suggestion",
    docs: { description: "Every await is a statement of its own: `const x = await f();`, never `g(await f())`" },
    messages: { alone: "Move this await into its own statement (`const x = await f();`)." },
  },
  /** @param {any} context */
  create(context) {
    return {
      /** @param {any} node */
      AwaitExpression(node) {
        if (!standsAlone(node)) context.report({ node, messageId: "alone" });
      },
    };
  },
};

export default {
  meta: { name: "vespiary" },
  rules: { "await-statement": awaitStatement },
};
