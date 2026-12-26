/**
 * Project rules for oxlint (`jsPlugins` in .oxlintrc.json). oxlint loads a
 * plugin from its default export, as ESLint does, so this file is the one place
 * with one.
 */

/**
 * Checks where an await stands: it must be a statement of its own, so the
 * reader sees each suspension point on its own line.
 *
 * @param {any} node - The AwaitExpression node
 * @returns {boolean} True when the await is the whole statement, a
 * declaration's initializer or a plain assignment
 */
const standsAlone = node => {
  const { parent } = node;
  switch (parent.type) {
    case 'ExpressionStatement':
    case 'ReturnStatement':
      return true;
    case 'VariableDeclarator':
      return parent.init === node;
    case 'AssignmentExpression':
      return (
        parent.operator === '=' &&
        parent.right === node &&
        parent.parent.type === 'ExpressionStatement'
      );
    default:
      return false;
  }
};

const awaitStatement = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Every await is a statement of its own: `const x = await f();`, never `g(await f())`',
    },
    messages: {
      alone: 'Move this await into its own statement (`const x = await f();`).',
    },
  },
  /**
   * Builds the rule's visitors.
   *
   * @param {any} context - The rule context oxlint passes
   * @returns {Record<string, (node: any) => void>} The visitors
   */
  create(context) {
    return {
      /**
       * Reports an await that is part of a larger expression.
       *
       * @param {any} node - The AwaitExpression node
       * @returns {void}
       */
      AwaitExpression(node) {
        if (!standsAlone(node)) {
          context.report({ node, messageId: 'alone' });
        }
      },
    };
  },
};

/** @import { RuleTester } from 'oxlint/plugins-dev' */
/** @typedef {Parameters<RuleTester['run']>[1]} Rule */
/** @typedef {NonNullable<Rule['create']>} Create */
/** @typedef {Parameters<Create>[0]} Context */
/** @typedef {ReturnType<Create>} Visitors */

/** @type {Rule} */
const noThen = {
  meta: {
    type: 'suggestion',
    messages: { await: 'Use await in place of a .then() chain.' },
  },
  /**
   * @param {Context} context - Lint diagnostics
   * @returns {Visitors} Calls, excluding reads such as a thenable check
   */
  create(context) {
    return {
      /**
       * @param {Parameters<NonNullable<Visitors['CallExpression']>>[0]} node - Possible continuation
       */
      CallExpression(node) {
        const { callee } = node;
        if (callee.type !== 'MemberExpression') {
          return;
        }
        const { property, computed } = callee;
        if (
          (!computed &&
            property.type === 'Identifier' &&
            property.name === 'then') ||
          (computed && property.type === 'Literal' && property.value === 'then')
        ) {
          context.report({ node: property, messageId: 'await' });
        }
      },
    };
  },
};

/**
 * Only search braced tag types. Examples in prose can describe dynamic
 * imports, and a type can itself contain nested object shapes.
 * @param {string} text - JSDoc comment body
 * @returns {boolean} Whether a type loads a module inline
 */
const inlineImport = text => {
  for (const match of text.matchAll(/@\w+[\s*]+\{/gu)) {
    let depth = 1;
    const start = match.index + match[0].length;
    for (let i = start; i < text.length && depth; i++) {
      if (text[i] === '{') {
        depth++;
      } else if (text[i] === '}') {
        depth--;
      }
      if (!depth && /\bimport\s*\(\s*['"]/u.test(text.slice(start, i))) {
        return true;
      }
    }
  }
  return false;
};

/** @type {Rule} */
const noInlineImportType = {
  meta: {
    type: 'suggestion',
    messages: { hoist: 'Use a JSDoc @import for this type.' },
  },
  /**
   * @param {Context} context - Module source and diagnostics
   * @returns {Visitors} One comment scan per file
   */
  create(context) {
    return {
      /** Comments are separate from the syntax tree. */
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (
            comment.type === 'Block' &&
            comment.value.startsWith('*') &&
            inlineImport(comment.value)
          ) {
            context.report({ loc: comment.loc, messageId: 'hoist' });
          }
        }
      },
    };
  },
};

export default {
  meta: { name: 'vespiary' },
  rules: {
    'await-statement': awaitStatement,
    'no-then': noThen,
    'no-inline-import-type': noInlineImportType,
  },
};
