import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { InlineCode } from '../markdown.mjs';
import { toggleTask } from '../markdown/extensions.mjs';
import { boundMarkdown, MARKDOWN_LIMITS } from '../markdown/limits.mjs';
import { parseMarkdown, textOfMarkdown } from '../markdown/parse.mjs';
import { renderNodes } from '../markdown/render.mjs';
import { imageTarget, safeHref } from '../markdown/urls.mjs';

/** @import { MarkdownProps, Node } from '../markdown/types.d.ts' */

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
      const link = children.flat(2).find(node => node?.type === 'a');
      const href = source.includes('(http:')
        ? 'http://example.org/'
        : destination;
      assert.ok(link, source);
      assert.equal(link.props.href, href, source);
      assert.equal(link.props.title, href, source);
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
        const [link] = content;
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
