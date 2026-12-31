import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { anchorsOf } from '#scripts/docs/markdown.mjs';
import { renderMarkdown } from '#scripts/docs/site.mjs';

import core from '../../../vendor/highlight/core.mjs';
import { toggleTask } from '../markdown/extensions.mjs';
import { headingTarget, sectionUrl } from '../markdown/heading-links.mjs';
import { highlight } from '../markdown/highlight.mjs';
import { InlineCode } from '../markdown/inline-code.mjs';
import { boundMarkdown, MARKDOWN_LIMITS } from '../markdown/limits.mjs';
import { parseMarkdown, textOfMarkdown } from '../markdown/parse.mjs';
import { words } from '../markdown/references.mjs';
import { findHeading, renderNodes } from '../markdown/render.mjs';
import { imageTarget, safeHref } from '../markdown/urls.mjs';
import { inlineReferences } from '../reference-inline.mjs';

/** @import { MarkdownProps, Node } from '../markdown/types.d.ts' */

/** @param {Node[]} nodes - Markdown AST
 * @returns {Node[]} Flattened tree */
const walk = nodes => nodes.flatMap(node => [node, ...walk(node.children)]);
/**
 * @param {string} source - Markdown document
 * @returns {string[]} The kinds of Markdown nodes visited in document order.
 */
const kinds = source => walk(parseMarkdown(source)).map(node => node.kind);
/**
 * Renders a Markdown sample with the specified surface settings.
 * @param {string} source - Markdown document
 * @param {MarkdownProps} [props] - Surface settings
 * @returns {ReturnType<typeof renderNodes>} The rendered Markdown blocks with the requested surface settings.
 */
const rendered = (source, props = {}) =>
  renderNodes(parseMarkdown(source), {
    props: { source, ...props },
    prefix: 'preview',
    firstHeading: 3,
  });

/**
 * Reads the heading element IDs from rendered blocks.
 * @param {string} source - Markdown document
 * @param {MarkdownProps} [props] - Surface settings
 * @returns {string[]} Heading IDs in document order
 */
const headingIds = (source, props) =>
  rendered(source, props).map(node => node.props.children[0].props.id);

/**
 * Counts a heading's rendered children.
 * @param {MarkdownProps} props - Surface settings
 * @returns {number} Heading and copy control count
 */
const copies = props =>
  rendered('# Notes', props)[0].props.children.filter(Boolean).length;

describe('CommonMark and GFM', () => {
  it('caps nesting across block and inline tokens while preserving readable text', () => {
    const body = `${'**inner '.repeat(60)}center${' end**'.repeat(60)}`;
    for (const [mode, prefix] of /** @type {const} */ ([
      ['inline', ''],
      ['block', ''],
      ['block', '> > > '],
    ])) {
      const source = `${prefix}${body} after **sibling**`;
      const nodes = parseMarkdown(source, mode);
      let level = nodes;
      let depth = 0;
      while (level.some(node => node.children.length)) {
        depth += 1;
        level = level.flatMap(node => node.children);
      }
      assert.equal(depth, MARKDOWN_LIMITS.maxNesting, mode);
      assert.equal(
        walk(nodes)
          .map(node => node.text ?? '')
          .join(''),
        `${'inner '.repeat(60)}center${' end'.repeat(60)} after sibling`
      );
      const sibling = walk(nodes).find(node => node.text === 'sibling');
      assert.ok(sibling);
      assert.ok(
        walk(nodes).some(
          node => node.kind === 'strong' && node.children.includes(sibling)
        )
      );
    }
  });

  it('keeps the text of lists and quotes nested too deep to show', () => {
    /** @param {string} source - Markdown document
     * @returns {string} All its visible text */
    const visible = source =>
      walk(parseMarkdown(source))
        .map(node => node.text ?? '')
        .join('');

    for (const marker of ['- ', '1. ', '> ', '> - ']) {
      for (const levels of [11, 12, 23, 24, 25, 2000]) {
        const nested = `${marker.repeat(levels)}Send the token.`;
        const text = visible(`${nested}\n\nThe last line.`);

        assert.match(text, /Send the token\./, `${marker}${levels}`);
        assert.match(text, /The last line\./, `${marker}${levels}`);
      }
    }
    const lines = Array.from({ length: 20 }, (_, level) => {
      const indent = '  '.repeat(level);
      return `${indent}- Level ${level}.\n\n${indent}  # Heading ${level}.\n`;
    });
    const text = visible(`${lines.join('\n')}\nThe last line.`);
    for (let level = 0; level < 20; level++) {
      assert.ok(text.includes(`Level ${level}.`));
      assert.ok(text.includes(`Heading ${level}.`));
    }
    assert.match(text, /The last line\./);

    const [list] = parseMarkdown(
      `${'- '.repeat(11)}a\n${'  '.repeat(11)}- b\n`
    );
    const deepest = walk([list]).findLast(node => node.kind === 'li');
    assert.deepEqual(
      deepest?.children.map(node => [node.kind, node.children[0]?.text]),
      [
        ['p', 'a'],
        ['p', '- b'],
      ]
    );
  });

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

  it('keeps footnote numbering and backlinks intact during details code span lookahead', () => {
    for (const intro of ['Intro ^[note] `x`', '[^a]: note\n\nIntro [^a] `x`']) {
      const source = `${intro}\n<details>\n<summary>Example</summary>\nBody\n</details>`;
      const nodes = walk(parseMarkdown(source));
      assert.deepEqual(
        nodes
          .filter(node => node.kind === 'footnote_open')
          .map(node => node.id),
        ['1'],
        source
      );
      for (const kind of ['footnote_ref', 'footnote_anchor']) {
        assert.deepEqual(
          nodes
            .filter(node => node.kind === kind)
            .map(node => [node.start, node.line]),
          [[1, 0]],
          source
        );
      }
    }
  });

  it('keeps the text of footnotes inside other footnotes', () => {
    for (const [source, notes] of /** @type {const} */ ([
      ['See ^[a ^[b ^[c]]] ^[d].', ['a [2]', 'b [3]', 'c', 'd']],
      ['See ^[a [^x]] [^x].\n\n[^x]: b', ['a [2]', 'b']],
      [
        'See [^x] [^y].\n\n[^x]: a\n\n    [^y]: b\n\n        c\n\n    d\n\ne',
        ['ad', 'bc'],
      ],
    ])) {
      const nodes = walk(parseMarkdown(source));
      assert.deepEqual(
        nodes
          .filter(node => node.kind === 'footnote_open')
          .map(node =>
            walk(node.children)
              .map(({ kind, start, text }) =>
                kind === 'footnote_ref' ? `[${start}]` : (text ?? '')
              )
              .join('')
          ),
        notes,
        source
      );
    }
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

  it('matches details tags within their container and preserves code and prose', () => {
    const open = '<details>\n<summary>Summary</summary>';
    const close = '</details>';
    for (const [sample, source, hasDetails, code] of /** @type {const} */ ([
      [
        'lazy quote continuation',
        `> ${open.replace('\n', '\n> ')}\nOutside prose.\n${close}`,
        false,
      ],
      [
        'quote without a summary inside it',
        `> ${open}\n> Outside prose.\n> ${close}`,
        false,
      ],
      [
        'lazy list continuation',
        `- ${open.replace('\n', '\n  ')}\nOutside prose.\n  ${close}`,
        false,
      ],
      [
        'close after a list item',
        `- ${open.replace('\n', '\n  ')}\n\nOutside prose.\n${close}`,
        false,
      ],
      [
        'close inside a child list',
        `${open}\n- Child\n  ${close}\n\nOutside prose.`,
        false,
      ],
      [
        'quote with a matching close',
        `> ${open.replace('\n', '\n> ')}\n> Body\n> ${close}\n\nOutside prose.`,
        true,
      ],
      [
        'list with a matching close',
        `- ${open.replace('\n', '\n  ')}\n\n  Body\n  ${close}\n\nOutside prose.`,
        true,
      ],
      [
        'close after a child list',
        `${open}\n- Body\n${close}\nOutside prose.`,
        true,
      ],
      [
        'close after a table',
        `${open}\n| Heading |\n| --- |\n| Body |\n${close}\nOutside prose.`,
        true,
      ],
      [
        'backtick fence',
        `${open}\n\`\`\`\`html\n${close}\n\`\`\`\n<details>\n\`\`\`\`\nBody\n${close}\nOutside prose.`,
        true,
        `${close}\n\`\`\`\n<details>\n`,
      ],
      [
        'tilde fence inside a child list',
        `${open}\n- ~~~html\n  ${close}\n  ~~~\nBody\n${close}\nOutside prose.`,
        true,
        `${close}\n`,
      ],
      [
        'indented code',
        `${open}\n\n\t${close}\n\nBody\n${close}\nOutside prose.`,
        true,
        `${close}\n`,
      ],
      [
        'unclosed fence',
        `${open}\n~~~html\n${close}\nOutside prose.\n`,
        false,
        `${close}\nOutside prose.\n`,
      ],
    ])) {
      const nodes = walk(parseMarkdown(source));
      const details = nodes.find(node => node.kind === 'details');
      assert.equal(Boolean(details), hasDetails, sample);
      assert.ok(
        nodes.some(node => node.text?.includes('Outside prose.')),
        sample
      );
      assert.equal(
        walk(details?.children ?? []).some(node =>
          node.text?.includes('Outside prose.')
        ),
        false,
        sample
      );
      if (code) {
        assert.ok(
          nodes.some(node => node.kind === 'code' && node.text === code),
          sample
        );
      }
    }
  });

  for (const tag of ['<details>', '</details>']) {
    it(`keeps ${tag} inside a multiline code span in a disclosure`, () => {
      const source = [
        '<details>',
        '<summary>Summary</summary>',
        '``before `',
        tag,
        'after``',
        '',
        'Body prose.',
        '</details>',
        'Outside prose.',
      ].join('\n');
      const nodes = parseMarkdown(source);
      assert.deepEqual(
        nodes.map(node => node.kind),
        ['details', 'p']
      );
      const body = walk(nodes[0].children);
      assert.ok(
        body.some(
          node =>
            node.kind === 'code_inline' &&
            node.text === `before \` ${tag} after`
        )
      );
      assert.ok(body.some(node => node.text === 'Body prose.'));
      assert.equal(nodes[1].children[0].text, 'Outside prose.');
    });

    it(`keeps ${tag} inside a multiline code span in an image description`, () => {
      const nodes = parseMarkdown(
        [
          '<details>',
          '<summary>Summary</summary>',
          '![`start',
          tag,
          'end`](https://example.org)',
          '',
          'Body',
          '</details>',
          'Outside',
        ].join('\n')
      );
      assert.deepEqual(
        nodes.map(node => node.kind),
        ['details', 'p']
      );
      const body = walk(nodes[0].children);
      assert.equal(
        body.find(node => node.kind === 'image')?.text,
        `start ${tag} end`
      );
      assert.ok(body.some(node => node.text === 'Body'));
      assert.equal(nodes[1].children[0].text, 'Outside');
    });
  }

  it('protects disclosure tags in lazy list and quote code spans', () => {
    for (const [prefix, continuation] of [
      ['- ', ''],
      ['1. ', ''],
      ['> ', ''],
      ['> Intro\n>\n> ', '> '],
    ]) {
      for (const tag of ['</details>', '<details>']) {
        const source = `<details>\n<summary>Example</summary>\n${prefix}\`start\n${tag}\n${continuation}end\`\n\nBody\n</details>\nOutside`;
        const nodes = parseMarkdown(source);
        assert.deepEqual(
          nodes.map(node => node.kind),
          ['details', 'p'],
          source
        );
        const body = walk(nodes[0].children);
        assert.equal(
          body.find(node => node.kind === 'code_inline')?.text,
          `start ${tag} end`,
          source
        );
        assert.ok(
          body.some(node => node.text === 'Body'),
          source
        );
        assert.equal(nodes[1].children[0].text, 'Outside');
      }
    }
  });

  it('protects disclosure tags in inline footnote code spans', () => {
    for (const tag of ['</details>', '<details>']) {
      const source = `<details>\n<summary>Example</summary>\nSee ^[note \`start\n${tag}\nend\`].\n\nBody\n</details>\nOutside`;
      const nodes = parseMarkdown(source);
      assert.deepEqual(
        nodes.map(node => node.kind),
        ['details', 'p', 'footnote_block_open'],
        source
      );
      const body = walk(nodes[0].children);
      assert.ok(
        body.some(node => node.text === 'Body'),
        source
      );
      assert.equal(body.find(node => node.kind === 'footnote_ref')?.start, 1);
      assert.equal(
        walk(nodes[2].children).find(node => node.kind === 'code_inline')?.text,
        `start ${tag} end`
      );
    }
  });

  it('keeps complete disclosure markup literal in multiline code spans', () => {
    const tags = ['<details>', '<summary>Example</summary>', '</details>'];
    for (const [first, rest] of [
      ['', ''],
      ['- ', '  '],
      ['> ', '> '],
    ]) {
      for (const image of [false, true]) {
        const source = [
          '<details>',
          '<summary>Outer</summary>',
          first + (image ? '![`start' : '`start'),
          ...tags.map(tag => rest + tag),
          rest + (image ? 'end`](https://example.org)' : 'end`'),
          '</details>',
          'Outside',
        ].join('\n');
        const nodes = parseMarkdown(source);
        assert.deepEqual(
          nodes.map(node => node.kind),
          ['details', 'p'],
          source
        );
        const body = walk(nodes[0].children);
        assert.ok(!body.some(node => node.kind === 'details'), source);
        const kind = image ? 'image' : 'code_inline';
        assert.deepEqual(
          body.filter(node => node.kind === kind).map(node => node.text),
          [`start ${tags.join(' ')} end`],
          source
        );
      }
    }
  });

  it('uses the disclosure closer when backticks do not form a code span', () => {
    for (const [before, after] of [
      ['``before', 'after`'],
      ['\\`before', 'after`'],
      ['`before', '\nafter`'],
    ]) {
      const source = `<details>\n<summary>Summary</summary>\n${before}\n</details>\n${after}`;
      const nodes = parseMarkdown(source);
      assert.deepEqual(
        nodes.map(node => node.kind),
        ['details', 'p']
      );
      assert.equal(nodes[1].children[0].text, after.trim());
    }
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
    ['/#/queue', '_blank', undefined],
  ]) {
    it(`sets the draft-friendly link target for ${href}`, () => {
      const source = `[Read more](${href})`;
      /**
       * @param {boolean} openRouteLinksInNewTab - Whether the surface has a draft
       * @returns {{ target?: string, rel?: string }} The rendered anchor attributes under the selected route-link policy.
       */
      const getLink = openRouteLinksInNewTab =>
        rendered(source, { openRouteLinksInNewTab })[0].props.children[0].props
          .children.props;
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

  it('reads long runs of marks and footnotes without freezing the page', () => {
    const run = MARKDOWN_LIMITS.maxChars - 20;
    const started = performance.now();
    for (const source of [
      '.'.repeat(run),
      '-'.repeat(run),
      `a/${'.'.repeat(run)}`,
      `https://example.com/${','.repeat(run)}a`,
    ]) {
      words(source, { source }, false);
      inlineReferences(source, true);
    }
    textOfMarkdown('^[a]'.repeat(run / 4));
    assert.ok(performance.now() - started < 2000);
  });

  it('uses the permitted destination for link, chip, and image tooltips', () => {
    const destination = 'https://example.org/';
    for (const [source, props, label] of /** @type {const} */ ([
      ['[Guide](https://example.org "Documentation")', {}, 'Guide'],
      ['@guide', { resolveReference: () => ({ href: destination }) }, '@guide'],
      ['![Chart](https://example.org "Documentation")', {}, 'Chart'],
      ['![Chart](http://example.org "Documentation")', {}, 'Chart'],
    ])) {
      /** @type {any[]} */
      const children = rendered(source, props)[0].props.children;
      const tip = children
        .flat(2)
        .find(node => node?.props?.children?.type === 'a');
      const link = tip?.props.children;
      const href = source.includes('(http:')
        ? 'http://example.org/'
        : destination;
      assert.ok(link, source);
      assert.equal(link.props.href, href, source);
      assert.equal(tip.props.content, href, source);
      assert.equal(link.props.target, '_blank', source);
      assert.equal(link.props.rel, 'noopener noreferrer nofollow', source);
      assert.equal(link.props.src, undefined, source);
      assert.equal(String(link.props.children), label, source);
    }
    assert.equal(safeHref('#/jobs/job'), '#/jobs/job');
    assert.equal(safeHref('/#/jobs/job'), '#/jobs/job');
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
      '/help',
      '#section',
      '/\\example.com',
      'https://a.example/\u202etest',
    ]) {
      assert.equal(safeHref(value), null, value);
    }
    for (const [source, props, label] of /** @type {const} */ ([
      ['[Guide](/help)', {}, 'Guide'],
      ['@guide', { resolveReference: () => ({ href: '/help' }) }, '@guide'],
    ])) {
      /** @type {any[]} */
      const children = rendered(source, props)[0].props.children;
      assert.equal(children.flat(Infinity).join(''), label, source);
    }
    const [image] = rendered('![Chart](data:image/png;base64,AAAA)')[0].props
      .children;
    assert.equal(image.type, 'span');
    assert.equal(image.props.src, undefined);
  });

  it('lets images and references supply links when the outer destination is rejected', () => {
    const image = 'https://example.org/chart.png';
    const profile = 'https://example.org/guide';
    const outer = 'https://example.org/docs';
    for (const [label, text, destination] of [
      [`![Chart](${image})`, 'Chart', image],
      ['@guide', '@guide', profile],
    ]) {
      for (const [href, expected] of [
        ['/help', destination],
        [outer, outer],
      ]) {
        const source = `[${label}](${href})`;
        /** @type {any[]} */
        const children = rendered(source, {
          resolveReference: () => ({ href: profile, label: text }),
        })[0].props.children;
        const content = children.flat(Infinity).filter(node => node !== '');
        assert.equal(content.length, 1, source);
        const link = content[0].props.children;
        assert.equal(link?.type, 'a', source);
        assert.equal(link.props.href, expected, source);
        assert.equal(
          [link.props.children].flat(Infinity).join(''),
          text,
          source
        );
      }
    }
  });

  it('renders only the permitted link for autolinks and footnotes in link labels', () => {
    const outer = 'https://example.net/';
    /**
     * Flattens rendered phrasing content so nested anchors are counted too.
     * @param {any} content - Rendered children
     * @returns {any[]} Element and text descendants
     */
    const descendants = content =>
      [content]
        .flat(Infinity)
        .flatMap(node =>
          typeof node === 'string'
            ? [node]
            : [node, ...descendants(node.props.children)]
        );

    for (const [label, text, inner] of [
      ['<https://example.org>', 'https://example.org', 'https://example.org/'],
      ['copy ^[note]', 'copy [1]', '#preview-footnote-1'],
    ]) {
      for (const [href, expected] of [
        [outer, outer],
        ['/help', inner],
      ]) {
        const source = `[${label}](${href})`;
        const [paragraph] = rendered(source);
        const content = descendants(paragraph.props.children);
        const links = content.filter(node => node?.type === 'a');
        assert.deepEqual(
          links.map(link => link.props.href),
          [expected],
          source
        );
        const labelContent =
          href === outer ? descendants(links[0].props.children) : content;
        assert.equal(
          labelContent.filter(node => typeof node === 'string').join(''),
          text,
          source
        );
      }
    }
  });

  it('leaves unavailable job artifact images as text without a request destination', () => {
    for (const path of [
      '/api/v1/jobs/j_123/artifacts/plot.png',
      '/api/v1/jobs/j_123/artifacts/charts/plot.png',
      '/api/v1/jobs/j_123/settings',
    ]) {
      const [image] = rendered(`![Chart](${path})`)[0].props.children;
      assert.equal(imageTarget(path), null, path);
      assert.equal(image.type, 'span', path);
      assert.equal(image.props.children, 'Chart · Image unavailable', path);
      assert.equal(image.props.src, undefined, path);
      assert.equal(image.props.href, undefined, path);
    }
  });
});

describe('Code highlighting', () => {
  /**
   * @param {any[]} tokens - Highlight.js token tree
   * @returns {string} Its text
   */
  const textOf = tokens =>
    tokens
      .map(token =>
        typeof token === 'string' ? token : textOf(token.children)
      )
      .join('');

  it('returns tokens that hold all of the code', async () => {
    const code = 'const total = `${run("a")} of ${count}`; // Done.\n';
    const tokens = await highlight(code, 'javascript');
    assert.equal(textOf(tokens ?? []), code);
    assert.ok(tokens?.some(token => token.scope === 'keyword'));
    const diagram = await highlight('flowchart LR\nA --> B\n', 'mermaid');
    assert.equal(textOf(diagram ?? []), 'flowchart LR\nA --> B\n');
  });

  it('tells a changed --i or ++i in a hunk from a file header', async () => {
    const header = '--- a/x\n+++ b/x\n';
    const hunk = '@@ -1 +1 @@\n---i;\n+++i;\n--- old\n';
    const diff = `${header}${hunk}${header}${hunk}`;
    const tokens = await highlight(diff, 'diff');
    assert.equal(textOf(tokens ?? []), diff);
    const file = [
      ['--- a/x', 'comment'],
      ['+++ b/x', 'comment'],
      ['---i;', 'deletion'],
      ['+++i;', 'addition'],
      ['--- old', 'deletion'],
    ];
    assert.deepEqual(
      tokens
        ?.filter(token => typeof token !== 'string')
        .map(token => [token.children[0], token.scope]),
      [...file, ...file]
    );
  });

  it('returns none for code nested deeper than a page can draw', async () => {
    for (const [language, open, close] of /** @type {const} */ ([
      ['bash', '"$(', ')"'],
      ['javascript', '`${', '}`'],
      ['python', 'f"{', '}"'],
      ['rust', '/*', '*/'],
    ])) {
      const shallow = `${open.repeat(5)} 1 ${close.repeat(5)}\nlast\n`;
      const tokens = await highlight(shallow, language);
      assert.equal(textOf(tokens ?? []), shallow, language);
      const deep = `${open.repeat(900)} 1 ${close.repeat(900)}\nlast\n`;
      const none = await highlight(deep, language);
      assert.equal(none, null, language);
    }
  });

  it('returns none when highlight.js gives up halfway', async context => {
    context.mock.method(core, 'highlight', () => ({
      _emitter: { rootNode: { children: ['echo first'] } },
    }));
    const tokens = await highlight('echo first\necho last', 'bash');
    assert.equal(tokens, null);
  });
});

describe('Markdown heading links', () => {
  it('keys headings by source line so IDs survive duplicates and longer previews', () => {
    const ids = headingIds('# Step\n\n# Step\n\n# Step 2\n\n## Last');
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(ids.slice(0, 3), [
      'preview-heading-0',
      'preview-heading-2',
      'preview-heading-4',
    ]);
    assert.deepEqual(
      headingIds('# Step\n\n# Step\n\n# Step 2'),
      ids.slice(0, 3)
    );
    assert.deepEqual(headingIds('# [Release notes][rn]\n\n[rn]: /notes'), [
      headingIds('# [Release notes][rn]')[0],
    ]);
  });

  it('offers copy controls only to documents that opt in with a stable prefix', () => {
    assert.equal(copies({}), 1);
    assert.equal(copies({ anchorPrefix: 'result' }), 1);
    assert.equal(copies({ anchorPrefix: 'result', copyHeadingLinks: true }), 2);
  });

  it('reads versioned and legacy heading targets for the document', () => {
    assert.deepEqual(
      headingTarget(
        new URLSearchParams('md-v2=md-result-heading-3&md=md-result-notes'),
        'result'
      ),
      { id: 'md-result-heading-3', legacy: false }
    );
    assert.deepEqual(
      headingTarget(new URLSearchParams('md=md-result-notes'), 'result'),
      { id: 'md-result-notes', legacy: true }
    );
    for (const query of [
      'md-v2=md-help-heading-3',
      'md=md-help-heading-3',
      'md-v2=md-result-notes',
      'keep=1',
    ]) {
      assert.equal(
        headingTarget(new URLSearchParams(query), 'result'),
        null,
        query
      );
    }
  });

  it('writes the versioned link and drops a legacy one while keeping the route', () => {
    const original = globalThis.window;
    Object.assign(globalThis, {
      window: {
        location: {
          href: 'https://vespiary.example/#/jobs/j_1?keep=1&md=md-result-old',
        },
      },
    });
    try {
      const url = new URL(sectionUrl('md-result-heading-6'));
      const [path, query] = url.hash.split('?');
      assert.equal(path, '#/jobs/j_1');
      const params = new URLSearchParams(query);
      assert.equal(params.get('keep'), '1');
      assert.equal(params.get('md-v2'), 'md-result-heading-6');
      assert.equal(params.has('md'), false);
    } finally {
      Object.assign(globalThis, { window: original });
    }
  });

  it('resolves current and legacy links to the heading and the block to reveal', () => {
    const source = `Intro\n\n# Step\n\n- item\n\n  ## Step\n\n# Other`;
    const nodes = parseMarkdown(source);
    assert.deepEqual(
      findHeading(nodes, 'md-result', {
        id: 'md-result-heading-6',
        legacy: false,
      }),
      { id: 'md-result-heading-6', block: 2 }
    );
    assert.deepEqual(
      findHeading(nodes, 'md-result', {
        id: 'md-result-step-2',
        legacy: true,
      }),
      { id: 'md-result-heading-6', block: 2 }
    );
    assert.equal(
      findHeading(nodes, 'md-result', {
        id: 'md-result-heading-99',
        legacy: false,
      }),
      null
    );
  });

  it('gives docs headings unique anchors, including GitHub-style suffix clashes', () => {
    for (const [headings, expected] of [
      [
        ['Setup', 'Setup', 'Setup-1'],
        ['setup', 'setup-1', 'setup-1-1'],
      ],
      [
        ['Setup', 'Setup-1', 'Setup'],
        ['setup', 'setup-1', 'setup-2'],
      ],
    ]) {
      const source = headings.map(title => `# ${title}`).join('\n\n');
      const { html, ids } = renderMarkdown('sample.md', source);
      assert.deepEqual(
        [...html.matchAll(/<h1 id="([^"]+)"/g)].map(match => match[1]),
        expected
      );
      assert.deepEqual([...ids], expected);
      assert.deepEqual([...anchorsOf(source)], expected);
    }
  });
});
