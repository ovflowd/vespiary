import assert from 'node:assert/strict';
import { it } from 'node:test';

import { webFiles } from '#test/web-sources.mjs';

import { MarkdownHelpLink } from '../markdown-field.mjs';

it('keeps all dashboard Markdown help links in the shared GitHub guide component', async () => {
  const files = await webFiles();
  const url =
    'https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax';
  const occurrences = files
    .filter(({ file }) => file.startsWith('js/'))
    .flatMap(({ file, text }) =>
      [...text.matchAll(/Markdown help/g)].map(() => file)
    );
  assert.deepEqual(occurrences, ['js/components/markdown-editor-parts.mjs']);
  const { children: link } = MarkdownHelpLink().props;
  assert.equal(link.type, 'a');
  assert.equal(link.props.href, url);
  assert.equal(link.props.target, '_blank');
  assert.equal(link.props.rel, 'noopener noreferrer');
});
