import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { InlineCode } from '../markdown.mjs';
import { toggleTask } from '../markdown/extensions.mjs';
import { boundMarkdown, MARKDOWN_LIMITS } from '../markdown/limits.mjs';
import { parseMarkdown, textOfMarkdown } from '../markdown/parse.mjs';
import { renderNodes } from '../markdown/render.mjs';
import { imageTarget, safeHref } from '../markdown/urls.mjs';

/** @import { MarkdownProps, Node } from '../markdown/types.d.ts' */

const origin = 'https://vespiary.example';

/** @param {Node[]} nodes - Markdown AST
 * @returns {Node[]} Flattened tree */
const walk = nodes => nodes.flatMap(node => [node, ...walk(node.children)]);
/** @param {string} source - Markdown document */
const kinds = source => walk(parseMarkdown(source)).map(node => node.kind);
/**
 * Renders a Markdown sample with the specified surface settings.
 * @param {string} source - Markdown document
 * @param {MarkdownProps} [props] - Surface settings
 */
const rendered = (source, props = {}) =>
  renderNodes(parseMarkdown(source), {
    props: { source, ...props },
    prefix: 'preview',
    headings: new Map(),
    firstHeading: 3,
  });

describe('CommonMark and GFM', () => {
  it('handles reference links, loose and tight lists, and nested emphasis', () => {
    const source =
      '[commonmark][spec]\n\n[spec]: https://spec.commonmark.org/\n\n3. ***one***\n\n4. two';
    const nodes = walk(parseMarkdown(source));
    assert.equal(
      nodes.find(node => node.kind === 'a')?.href,
      'https://spec.commonmark.org/'
    );
    assert.equal(nodes.find(node => node.kind === 'ol')?.start, 3);
    assert.deepEqual(kinds('- ***one***\n- two'), [
      'ul',
      'li',
      'group',
      'em',
      'strong',
      'text',
      'li',
      'group',
      'text',
    ]);
  });

  it('parses GFM tables, autolinks, strikethrough, tasks and footnotes', () => {
    const source =
      '| Left | Center | Right |\n| :-- | :-: | --: |\n| a | b | c |\n\n- [x] ship ~~today~~\n- [ ] test\n\nwww.example.com [^spec]\n\n[^spec]: A footnote.';
    const nodes = walk(parseMarkdown(source));
    assert.deepEqual(
      nodes.filter(node => node.kind === 'th').map(node => node.align),
      ['left', 'center', 'right']
    );
    assert.deepEqual(
      nodes.filter(node => node.kind === 'li').map(node => node.checked),
      [true, false]
    );
    assert.ok(nodes.some(node => node.kind === 's'));
    assert.equal(
      nodes.find(node => node.kind === 'a')?.href,
      'http://www.example.com'
    );
    assert.equal(nodes.find(node => node.kind === 'footnote_ref')?.start, 1);
    assert.equal(nodes.find(node => node.kind === 'footnote_open')?.id, '1');
  });

  it('recognizes safe details, alerts and hard breaks', () => {
    const source =
      '<details>\n<summary>**Read on**</summary>\n\nMore  \ntext\nsoft\n\n</details>\n\n> [!TIP]\n> Try it.';
    const tree = parseMarkdown(source);
    assert.deepEqual(
      tree.map(node => node.kind),
      ['details', 'blockquote']
    );
    assert.equal(tree[1]?.info, 'tip');
    const nodes = walk(tree);
    assert.ok(nodes.some(node => node.kind === 'hardbreak'));
    assert.ok(nodes.some(node => node.kind === 'softbreak'));
    assert.equal(
      nodes.find(node => node.kind === 'summary')?.children[0]?.kind,
      'strong'
    );
  });

  it('leaves unfinished fences readable and recognizes a table once its delimiter arrives', () => {
    assert.equal(
      parseMarkdown('```mermaid\nflowchart LR\n')?.[0]?.incomplete,
      true
    );
    assert.equal(
      parseMarkdown('```mermaid\nflowchart LR\n```')?.[0]?.incomplete,
      false
    );
    assert.equal(parseMarkdown('| A | B |\n| ---')?.[0]?.kind, 'p');
    assert.equal(parseMarkdown('| A | B |\n| --- | --- |')?.[0]?.kind, 'table');
  });

  it('keeps content cached and limits show-more prefixes without splitting surrogate pairs', () => {
    assert.equal(parseMarkdown('**cached**'), parseMarkdown('**cached**'));
    assert.deepEqual(boundMarkdown('A🎉B', 2), {
      source: 'A�',
      truncated: true,
    });
    assert.equal(
      boundMarkdown('a'.repeat(MARKDOWN_LIMITS.maxChars + 1)).source.length,
      MARKDOWN_LIMITS.maxChars
    );
  });

  it('updates the task marker on its source line and preserves line endings', () => {
    assert.equal(
      toggleTask('- [ ] first\r\n  - [X] child\r\nText [ ]', 1, false),
      '- [ ] first\r\n  - [ ] child\r\nText [ ]'
    );
    assert.equal(toggleTask('> - [ ] quoted', 0, true), '> - [x] quoted');
  });

  it('only applies a task change to the revision that produced the checkbox', () => {
    const source = '- [ ] First\n- [ ] Second';
    const newer = `- [ ] Inserted\n${source}`;
    /** @type {((current: string) => string) | undefined} */
    let updateSource;
    const [list] = rendered(source, {
      /** Captures the edit for the editor to apply to its current draft. */
      onTaskToggle: update => {
        updateSource = update;
      },
    });
    const second = list.props.children[1].props.children[0];
    second.props.onChange();
    assert.ok(updateSource);
    assert.equal(updateSource(newer), newer);
    assert.equal(updateSource(source), '- [ ] First\n- [x] Second');
  });

  it('uses the same parser for plain-text announcements and code-only hints', () => {
    assert.equal(
      textOfMarkdown('# Title\n\nSome **text** and [a link](#/jobs/1).'),
      'Title Some text and a link.'
    );
    const hint = InlineCode({ text: '**literal** `inline`' });
    assert.ok(Array.isArray(hint));
    assert.equal(hint[0], '**literal** ');
    assert.equal(/** @type {any} */ (hint[1]).type, 'code');
  });
});

describe('Markdown trust boundaries', () => {
  for (const [href, target, defaultTarget] of [
    ['#/queue', '_blank', undefined],
    ['/#/queue', '_blank', '_blank'],
    ['/help', '_blank', '_blank'],
    ['#section', undefined, undefined],
  ]) {
    it(`sets the draft-friendly link target for ${href}`, () => {
      const source = `[Read more](${href})`;
      /** @param {boolean} openRouteLinksInNewTab - Whether the surface has a draft */
      const getLink = openRouteLinksInNewTab =>
        rendered(source, { openRouteLinksInNewTab })[0].props.children[0].props;
      assert.equal(getLink(true).target, target);
      assert.equal(getLink(false).target, defaultTarget);
      assert.equal(getLink(true).rel, 'noopener noreferrer nofollow');
    });
  }

  it('renders markup-shaped input exclusively as text', () => {
    const corpus = [
      '<script>example</script>',
      '<svg><title>placeholder</title><foreignObject><p>nested</p></foreignObject></svg>',
      '<math><mtext><table><tr><td>nested</td></tr></table></mtext></math>',
      '<p onclick="example">attributes</p>',
      '<details open><summary>raw attributes</summary></details>',
      '&lt;img alt="encoded"&gt;',
      '＜iframe＞unicode＜/iframe＞',
      '<form><input name="attributes"></form>',
      '<template><style>body { color: red }</style></template>',
    ];
    for (const sample of corpus) {
      const nodes = walk(parseMarkdown(sample));
      assert.ok(
        nodes.every(node => ['p', 'text'].includes(node.kind)),
        sample
      );
      const output = rendered(sample);
      assert.equal(output[0]?.type, 'p');
    }
  });

  it('forces safe destinations and fixed external link attributes', () => {
    const [
      {
        props: {
          children: [link],
        },
      },
    ] = rendered('[site](https://example.org)');
    assert.deepEqual(
      { href: link.props.href, rel: link.props.rel, target: link.props.target },
      {
        href: 'https://example.org/',
        rel: 'noopener noreferrer nofollow',
        target: '_blank',
      }
    );
    assert.equal(safeHref('#/jobs/job'), '#/jobs/job');
    assert.equal(
      safeHref('mailto:docs@example.com'),
      'mailto:docs@example.com'
    );
    for (const value of [
      'javascript:',
      'data:text/plain,test',
      'file:///path',
      'https://user@example.com',
      '//example.com',
      '/\\example.com',
      'https://a.example/\u202etest',
    ]) {
      assert.equal(safeHref(value), null, value);
    }
  });

  it('permits only supported data images and the local artifact prefix', () => {
    assert.equal(
      imageTarget('data:image/png;base64,AAAA', origin)?.kind,
      'local'
    );
    assert.equal(imageTarget('data:image/svg+xml;base64,AAAA', origin), null);
    assert.equal(
      imageTarget(
        `data:image/png;base64,${'A'.repeat(MARKDOWN_LIMITS.dataImageChars)}`,
        origin
      ),
      null
    );
    assert.equal(
      imageTarget('/api/v1/jobs/j_123/artifacts/plot.png', origin)?.kind,
      'local'
    );
    assert.equal(imageTarget('/api/v1/jobs/j_123/settings', origin), null);
    assert.equal(
      imageTarget('https://images.example.com/plot.png', origin)?.kind,
      'remote'
    );
  });
});
