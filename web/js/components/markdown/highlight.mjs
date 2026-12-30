import core from '../../../vendor/highlight/core.mjs';
import { MARKDOWN_LIMITS } from './limits.mjs';

/**
 * Highlights Mermaid declarations even when its drawing engine rejects a block.
 * @returns {object} The Mermaid source grammar
 */
const mermaidGrammar = () => ({
  keywords:
    'flowchart graph sequenceDiagram classDiagram stateDiagram-v2 erDiagram gantt pie gitGraph mindmap subgraph end participant branch commit checkout accTitle accDescr',
  contains: [
    { className: 'comment', begin: '%%', end: '$' },
    { className: 'string', begin: '"', end: '"' },
  ],
});

/**
 * Reads the text of the tokens back, without what nests too deep to draw.
 * @param {any[]} tokens - Highlight.js token tree
 * @param {number} levels - Levels that can still be drawn
 * @returns {string} The text the page would show
 */
const drawable = (tokens, levels) =>
  tokens
    .map(token => {
      if (typeof token === 'string') {
        return token;
      }
      return levels > 0 ? drawable(token.children, levels - 1) : '';
    })
    .join('');

/**
 * The Diff grammar takes every `---` and `+++` line for a file header, also a
 * changed `--i;` or `++i;`. In a hunk, only the two together are one.
 * @param {any[]} tokens - Tokens of a diff
 * @returns {any[]} Tokens with those lines as removed and added
 */
const changedLines = tokens => {
  let hunk = false;
  return tokens.map((token, index) => {
    const line = typeof token === 'string' ? token : token.children.join('');
    hunk ||= /^@@ /mu.test(line);
    if (
      !hunk ||
      token.scope !== 'comment' ||
      !/^(?:-{3}|\+{3})/u.test(line) ||
      (line.startsWith('--- ') &&
        tokens[index + 2]?.children?.[0].startsWith('+++ ')) ||
      (line.startsWith('+++ ') &&
        tokens[index - 2]?.children?.[0].startsWith('--- '))
    ) {
      return token;
    }
    return { ...token, scope: line.startsWith('-') ? 'deletion' : 'addition' };
  });
};

/**
 * Highlights code using self-hosted grammars. Tokens replace the plain text,
 * so they only count if they hold all of it: highlight.js returns what it has
 * so far when it fails, and crafted code nests deeper than a page can draw.
 * @param {string} text - Code
 * @param {string} language - Canonical grammar name
 * @returns {Promise<any[] | null>} Token tree, null to keep the plain text
 */
export const highlight = async (text, language) => {
  if (language === 'mermaid') {
    core.registerLanguage(language, mermaidGrammar);
  } else {
    const grammar = new URL(
      `../../../vendor/highlight/${language}.mjs`,
      import.meta.url
    );
    const definition = await import(/* @vite-ignore */ grammar.href);
    core.registerLanguage(language, definition.default);
  }
  const tokens = core.highlight(text, { language })._emitter.rootNode.children;
  if (drawable(tokens, MARKDOWN_LIMITS.maxNesting) !== text) {
    return null;
  }
  return language === 'diff' ? changedLines(tokens) : tokens;
};
