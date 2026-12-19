import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { assertLinear } from '#test/scaling.mjs';

import { MAX_DEPTH, parseInline, safeHref } from '../inline.mjs';
import { parseMarkdown } from '../parse.mjs';

/** @import { MdInline } from '../types.d.ts' */

/**
 * The inline nodes of a text that is one paragraph.
 *
 * @param {string} text - Markdown
 * @returns {MdInline[]} The paragraph's children
 */
const inline = text => parseInline(text, 0);

/**
 * Every link address anywhere in a tree.
 *
 * @param {unknown} node - Blocks, inline nodes or arrays of them
 * @returns {string[]} The hrefs
 */
const hrefs = node => {
  if (Array.isArray(node)) {
    return node.flatMap(hrefs);
  }

  if (!node || typeof node !== 'object') {
    return [];
  }

  const own = 'href' in node ? [String(node.href)] : [];

  return [...own, ...Object.values(node).flatMap(hrefs)];
};

describe('safeHref', () => {
  it('keeps web, e-mail and in-app addresses', () => {
    assert.equal(
      safeHref('https://example.com/a?b=1'),
      'https://example.com/a?b=1'
    );
    assert.equal(safeHref('HTTP://Example.com'), 'http://example.com/');
    assert.equal(safeHref('mailto:a@example.com'), 'mailto:a@example.com');
    assert.equal(safeHref('#/jobs/j_1'), '#/jobs/j_1');
  });

  it('refuses script, data, file, relative and protocol-relative addresses', () => {
    for (const href of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      ' javascript:alert(1)',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      '//evil.example',
      '/api/v1/queue',
      'relative/path',
      '#top',
      'https://exa mple.com',
      'https://example.com/\u0000',
      'https:/\\evil.example',
      'https://github.com@evil.example',
      'https://u:p@evil.example',
      '',
    ]) {
      assert.equal(safeHref(href), null, href);
    }
  });
});

describe('parseMarkdown blocks', () => {
  it('yields no blocks for empty or blank text', () => {
    assert.deepEqual(parseMarkdown(''), []);
    assert.deepEqual(parseMarkdown('  \n\n\t'), []);
  });

  it('renders the board of the bug report as paragraphs and lists', () => {
    const blocks = parseMarkdown(
      [
        '**Running:** nothing. **Queued:** nothing.',
        '',
        '**Infrastructure: ready**',
        '- All 3 job nodes are online.',
        '- Push to `elementra` works (`vespiary/smoke3-1`, `-2`).',
        '',
        '**Next**',
        '- Waiting for the first real task.',
      ].join('\n')
    );
    assert.deepEqual(
      blocks.map(block => block.type),
      ['paragraph', 'paragraph', 'list', 'paragraph', 'list']
    );
    assert.deepEqual(blocks[0], {
      type: 'paragraph',
      children: [
        { type: 'strong', children: ['Running:'] },
        ' nothing. ',
        { type: 'strong', children: ['Queued:'] },
        ' nothing.',
      ],
    });
    const list = /** @type {any} */ (blocks[2]);
    assert.equal(list.ordered, false);
    assert.equal(list.loose, false);
    assert.equal(list.items.length, 2);
    assert.deepEqual(list.items[1][0].children, [
      'Push to ',
      { type: 'code', text: 'elementra' },
      ' works (',
      { type: 'code', text: 'vespiary/smoke3-1' },
      ', ',
      { type: 'code', text: '-2' },
      ').',
    ]);
  });

  it('parses headings, rules and quotes', () => {
    const blocks = parseMarkdown(
      '# Title #\n### Sub\n#hashtag\n\n---\n\n> quoted\nlazy line\n> > inner'
    );
    assert.deepEqual(blocks[0], {
      type: 'heading',
      level: 1,
      children: ['Title'],
    });
    assert.deepEqual(blocks[1], {
      type: 'heading',
      level: 3,
      children: ['Sub'],
    });
    assert.deepEqual(blocks[2], { type: 'paragraph', children: ['#hashtag'] });
    assert.deepEqual(blocks[3], { type: 'rule' });
    const quote = /** @type {any} */ (blocks[4]);
    assert.equal(quote.type, 'quote');
    assert.deepEqual(quote.children[0].children, [
      'quoted',
      { type: 'break' },
      'lazy line',
    ]);
    assert.equal(quote.children[1].type, 'quote');
  });

  it('keeps fenced code verbatim, closed or not', () => {
    assert.deepEqual(parseMarkdown('```js\n  **x** <b>\n```\nafter'), [
      { type: 'code', lang: 'js', text: '  **x** <b>' },
      { type: 'paragraph', children: ['after'] },
    ]);
    assert.deepEqual(parseMarkdown('~~~\nopen\n```\nstill code'), [
      { type: 'code', lang: '', text: 'open\n```\nstill code' },
    ]);
  });

  it('nests lists indented by two or four spaces and keeps ordered starts', () => {
    const [list] = /** @type {any[]} */ (
      parseMarkdown('3. three\n4. four\n  - two spaces\n    - four spaces')
    );
    assert.equal(list.ordered, true);
    assert.equal(list.start, 3);
    assert.equal(list.items.length, 2);
    const nested = list.items[1][1];
    assert.equal(nested.type, 'list');
    assert.equal(nested.ordered, false);
    assert.equal(nested.items[0][1].type, 'list');
  });

  it('marks a list loose when its items are separated by blank lines', () => {
    const [tight] = /** @type {any[]} */ (parseMarkdown('- a\n- b'));
    const [loose] = /** @type {any[]} */ (parseMarkdown('- a\n\n- b'));
    assert.equal(tight.loose, false);
    assert.equal(loose.loose, true);
    assert.equal(loose.items.length, 2);
  });

  it('starts a new list when the bullet changes, and lets text end a list', () => {
    const blocks = parseMarkdown('- a\n* b\n\nafter');
    assert.deepEqual(
      blocks.map(block => block.type),
      ['list', 'list', 'paragraph']
    );
  });

  it('only lets an ordered list starting at 1 interrupt a paragraph', () => {
    assert.equal(parseMarkdown('It happened in\n2024. was a year').length, 1);
    assert.equal(parseMarkdown('Steps:\n1. one').length, 2);
  });

  it('keeps line breaks inside a paragraph', () => {
    assert.deepEqual(parseMarkdown('one  \ntwo\\\nthree'), [
      {
        type: 'paragraph',
        children: ['one', { type: 'break' }, 'two', { type: 'break' }, 'three'],
      },
    ]);
  });

  it('parses tables with alignment and pads short rows', () => {
    const [table] = /** @type {any[]} */ (
      parseMarkdown('| a | b | c |\n|:--|:-:|--:|\n| 1 | `x\\|y` |\n\nafter')
    );
    assert.equal(table.type, 'table');
    assert.deepEqual(table.align, ['left', 'center', 'right']);
    assert.deepEqual(table.head, [['a'], ['b'], ['c']]);
    assert.deepEqual(table.rows, [
      [['1'], [{ type: 'code', text: 'x|y' }], []],
    ]);
  });

  it('needs a delimiter row with as many cells to make a table', () => {
    const blocks = parseMarkdown('a | b\n--- | --- | ---');
    assert.notEqual(blocks[0]?.type, 'table');
  });

  it('accepts CRLF line endings and leading tabs', () => {
    const [list] = /** @type {any[]} */ (parseMarkdown('- a\r\n\t- b\r\n'));
    assert.equal(list.items[0][1].type, 'list');
  });

  it('stops nesting at MAX_DEPTH and keeps the rest as text', () => {
    const deep = `${'>'.repeat(MAX_DEPTH * 50)} bottom`;
    /** @type {any} */
    let node = parseMarkdown(deep)[0];
    let quotes = 0;
    while (node?.type === 'quote') {
      quotes += 1;
      node = node.children[0];
    }

    assert.equal(quotes, MAX_DEPTH);
    assert.equal(node.type, 'paragraph');
  });
});

describe('parseInline', () => {
  it('parses emphasis, strikethrough and nested emphasis', () => {
    assert.deepEqual(inline('*a* _b_ **c** __d__ ~~e~~ ***f***'), [
      { type: 'em', children: ['a'] },
      ' ',
      { type: 'em', children: ['b'] },
      ' ',
      { type: 'strong', children: ['c'] },
      ' ',
      { type: 'strong', children: ['d'] },
      ' ',
      { type: 'del', children: ['e'] },
      ' ',
      { type: 'strong', children: [{ type: 'em', children: ['f'] }] },
    ]);
  });

  it('leaves snake_case, lone asterisks and unclosed delimiters alone', () => {
    assert.deepEqual(inline('snake_case_name'), ['snake_case_name']);
    assert.deepEqual(inline('5 * 3 * 2'), ['5 * 3 * 2']);
    assert.deepEqual(inline('**not closed'), ['**not closed']);
    assert.deepEqual(inline('~single~'), ['~single~']);
  });

  it('keeps code spans literal, emphasis and HTML included', () => {
    assert.deepEqual(inline('`**x** <b>` and `` a ` b ``'), [
      { type: 'code', text: '**x** <b>' },
      ' and ',
      { type: 'code', text: 'a ` b' },
    ]);
    assert.deepEqual(inline('`unclosed'), ['`unclosed']);
  });

  it('does not close emphasis inside a code span', () => {
    assert.deepEqual(inline('*a `*` b*'), [
      { type: 'em', children: ['a ', { type: 'code', text: '*' }, ' b'] },
    ]);
  });

  it('honours backslash escapes', () => {
    assert.deepEqual(inline('\\*not em\\* \\[x](y) a\\b'), [
      '*not em* [x](y) a\\b',
    ]);
  });

  it('parses links with titles, angle brackets and parentheses', () => {
    assert.deepEqual(inline('[the *docs*](https://example.com/a_(b) "t")'), [
      {
        type: 'link',
        href: 'https://example.com/a_(b)',
        children: ['the ', { type: 'em', children: ['docs'] }],
      },
    ]);
    assert.deepEqual(inline('[x](<https://example.com/a b>)'), ['x']);
    assert.deepEqual(inline('[job](#/jobs/j_1)'), [
      { type: 'link', href: '#/jobs/j_1', children: ['job'] },
    ]);
  });

  it('autolinks bare and bracketed URLs without trailing punctuation', () => {
    assert.deepEqual(
      inline('See https://example.com/x. Or <https://a.example/b>!'),
      [
        'See ',
        {
          type: 'link',
          href: 'https://example.com/x',
          children: ['https://example.com/x'],
        },
        '. Or ',
        {
          type: 'link',
          href: 'https://a.example/b',
          children: ['https://a.example/b'],
        },
        '!',
      ]
    );
    assert.deepEqual(inline('(https://example.com/a)'), [
      '(',
      {
        type: 'link',
        href: 'https://example.com/a',
        children: ['https://example.com/a'],
      },
      ')',
    ]);
  });

  it('does not nest links', () => {
    const [link] = /** @type {any[]} */ (
      inline('[see https://inner.example](https://outer.example)')
    );
    assert.equal(link.href, 'https://outer.example/');
    assert.deepEqual(link.children, ['see https://inner.example']);
  });

  it('turns images into links so nothing is fetched', () => {
    assert.deepEqual(inline('![a chart](https://example.com/c.png)'), [
      {
        type: 'link',
        href: 'https://example.com/c.png',
        children: ['a chart'],
      },
    ]);
    assert.deepEqual(inline('![](https://example.com/c.png)'), [
      {
        type: 'link',
        href: 'https://example.com/c.png',
        children: ['https://example.com/c.png'],
      },
    ]);
  });
});

/**
 * Evict the inline parser's last bracket map before each scan.
 *
 * @param {string} input - Pathological Markdown
 */
const scan = input => {
  parseMarkdown('[]');
  parseMarkdown(input);
};

describe('untrusted input', () => {
  it('keeps raw HTML as text', () => {
    const text =
      '<script>alert(1)</script><img src=x onerror=alert(1)> <a href="javascript:x">y</a>';
    assert.deepEqual(parseMarkdown(text), [
      { type: 'paragraph', children: [text] },
    ]);
  });

  it('drops links and images with unsafe addresses, keeping their text', () => {
    const blocks = parseMarkdown(
      [
        '[click](javascript:alert(1))',
        '[click](JAVASCRIPT:alert(1))',
        '[click]( javascript:alert(1) )',
        '[click](<javascript:alert(1)>)',
        '[click](java&#x09;script:alert(1))',
        '[click](data:text/html;base64,PHNjcmlwdD4=)',
        '[click](vbscript:x)',
        '[click](//evil.example)',
        '![x](javascript:alert(1))',
        '![x](data:image/svg+xml,<svg onload=alert(1)>)',
        '<javascript:alert(1)>',
        'javascript:alert(1)',
      ].join('\n')
    );
    assert.deepEqual(hrefs(blocks), []);
  });

  it('only ever yields safe hrefs, whatever the input', () => {
    const blocks = parseMarkdown(
      '[a](https://ok.example) [b](mailto:x@y.z) https://bare.example ' +
        '[c](javascript:void(0)) <data:text/html,x> [d](#/queue)'
    );
    assert.deepEqual(hrefs(blocks), [
      'https://ok.example/',
      'mailto:x@y.z',
      'https://bare.example/',
      '#/queue',
    ]);
  });

  it('scales linearly on pathological input', () => {
    const inputs = [
      '*a '.repeat(30_000),
      '_a '.repeat(30_000),
      '**a '.repeat(25_000),
      '`a ``'.repeat(20_000),
      '['.repeat(90_000),
      '[a]('.repeat(20_000),
      `${'>'.repeat(90_000)}x`,
      `${'- '.repeat(40_000)}x`,
      '  - x\n'.repeat(5000),
      '| a |\n'.repeat(5000),
    ];
    for (const input of inputs) {
      const small = input.slice(-Math.ceil(input.length / 4));
      assertLinear(
        () => scan(small),
        () => scan(input),
        JSON.stringify(input.slice(0, 12))
      );
    }
  });
});
