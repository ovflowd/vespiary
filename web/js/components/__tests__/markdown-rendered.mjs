import { buildQueries, queryAllByAttribute } from 'storybook/test';

import { MARKDOWN_LIMITS } from '../markdown/limits.mjs';

const [, , , , findByMarkdownRendered] = buildQueries(
  queryAllByAttribute.bind(null, 'data-markdown-rendered'),
  (_root, value) => `Found multiple Markdown previews with rendered=${value}`,
  (_root, value) => `Missing a Markdown preview with rendered=${value}`
);

/**
 * Waits for the worker deadline and allows time to commit the result to the DOM.
 * @param {HTMLElement} root - Container of a single Markdown preview
 * @returns {Promise<HTMLElement>} Promise for the matching control once it appears in the story.
 */
export const findRenderedMarkdown = root =>
  findByMarkdownRendered(root, 'true', undefined, {
    timeout: MARKDOWN_LIMITS.workerTimeoutMs + 1000,
  });
