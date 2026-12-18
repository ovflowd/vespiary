import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MAX_MARKDOWN_CHARS } from '../../lib/markdown/parse.mjs';
import { InlineCode, Markdown } from '../markdown.mjs';

/** Props the renderer may set; anything else would be a way in. */
const ALLOWED_PROPS = new Set([
  'children',
  'class',
  'href',
  'rel',
  'start',
  'tabindex',
  'target',
  'title',
]);

/**
 * Serializes Preact nodes to HTML the way the DOM would see them, escaping
 * text, so a test reads like the page.
 *
 * @param {any} node - A Preact node, string or array
 * @returns {string} The HTML
 */
const toHtml = node => {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return '';
  }

  if (Array.isArray(node)) {
    return node.map(toHtml).join('');
  }

  if (typeof node !== 'object') {
    return String(node)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
  }

  const { children, ...props } = node.props;
  const attributes = Object.entries(props)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([name, value]) => ` ${name}="${String(value)}"`)
    .join('');
  if (node.type === 'br' || node.type === 'hr') {
    return `<${node.type}${attributes}>`;
  }

  return `<${node.type}${attributes}>${toHtml(children)}</${node.type}>`;
};

/**
 * Every element of a rendered tree.
 *
 * @param {any} node - A Preact node, string or array
 * @returns {any[]} The elements, depth first
 */
const elements = node => {
  if (Array.isArray(node)) {
    return node.flatMap(elements);
  }

  if (!node || typeof node !== 'object') {
    return [];
  }

  return [node, ...elements(node.props.children)];
};

/**
 * Renders Markdown to HTML.
 *
 * @param {string} text - Markdown
 * @returns {string} The HTML
 */
const render = text => toHtml(Markdown({ text }));

describe('Markdown', () => {
  it('renders the board as paragraphs and lists instead of raw marks', () => {
    assert.equal(
      render('**Infrastructure: ready**\n- One `elementra`\n- Two'),
      '<div class="markdown"><p><strong>Infrastructure: ready</strong></p>' +
        '<ul><li>One <code>elementra</code></li><li>Two</li></ul></div>'
    );
  });

  it('wraps loose list items in paragraphs and keeps ordered starts', () => {
    assert.equal(
      render('3. a\n\n4. b'),
      '<div class="markdown"><ol start="3"><li><p>a</p></li>' +
        '<li><p>b</p></li></ol></div>'
    );
  });

  it('shifts headings below the card title', () => {
    assert.equal(
      render('# One\n###### Six'),
      '<div class="markdown"><h3>One</h3><h6>Six</h6></div>'
    );
  });

  it('renders code, quotes, rules and line breaks', () => {
    assert.equal(
      render('```\n<b>x</b>\n```\n> q\n\n---\na\nb'),
      '<div class="markdown"><pre tabindex="0"><code>&lt;b&gt;x&lt;/b&gt;</code></pre>' +
        '<blockquote><p>q</p></blockquote><hr><p>a<br>b</p></div>'
    );
  });

  it('renders tables with alignment classes', () => {
    assert.equal(
      render('| a | b |\n|---|--:|\n| 1 | 2 |'),
      '<div class="markdown"><div class="table-wrap" tabindex="0"><table>' +
        '<thead><tr><th>a</th><th class="align-right">b</th></tr></thead>' +
        '<tbody><tr><td>1</td><td class="align-right">2</td></tr></tbody>' +
        '</table></div></div>'
    );
  });

  it('opens external links apart from the dashboard and in-app links in place', () => {
    assert.equal(
      render('[docs](https://example.com) [job](#/jobs/j_1)'),
      '<div class="markdown"><p><a href="https://example.com/" ' +
        'title="https://example.com/" target="_blank" ' +
        'rel="noopener noreferrer">docs</a> ' +
        '<a href="#/jobs/j_1">job</a></p></div>'
    );
  });

  it('escapes HTML and drops unsafe links', () => {
    const html = render(
      '<img src=x onerror=alert(1)> [x](javascript:alert(1)) ' +
        '![y](data:image/svg+xml,<svg>) <script>alert(1)</script>'
    );
    assert.doesNotMatch(html, /<(?:img|script|svg)/i);
    assert.doesNotMatch(html, /href="(?:javascript|data):/i);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  });

  it('never sets props other than a few known-safe ones', () => {
    const tree = Markdown({
      text: [
        '# h',
        '**b** *i* ~~s~~ `c` [l](https://example.com) ![i](https://example.com/i.png)',
        '1. a',
        '   - b',
        '> q',
        '| a |',
        '|:-:|',
        '| 1 |',
        '```',
        'code',
        '```',
        '<div onclick="x" style="y">',
      ].join('\n'),
    });
    for (const element of elements(tree)) {
      for (const prop of Object.keys(element.props)) {
        assert.ok(ALLOWED_PROPS.has(prop), `${element.type} got ${prop}`);
      }

      assert.notEqual(element.type, 'img');
    }
  });

  it('adds extra classes and treats a missing text as empty', () => {
    assert.equal(
      toHtml(Markdown({ text: null, class: 'small' })),
      '<div class="markdown small"></div>'
    );
  });

  it('shows a text too long to parse as plain text', () => {
    const text = `**${'a'.repeat(MAX_MARKDOWN_CHARS)}**`;
    const node = /** @type {any} */ (Markdown({ text }));
    assert.equal(node.type, 'pre');
    assert.equal(node.props.class, 'prose');
    assert.equal(node.props.children, text);
  });
});

/**
 * Renders one line of server text to HTML.
 *
 * @param {string | null} text - The line
 * @returns {string} The HTML
 */
const line = text => toHtml(InlineCode({ text }));

describe('InlineCode', () => {
  it('shows code spans as code instead of backticks', () => {
    assert.equal(
      line('host key not pinned yet: `vespiary integrations pin file:web`'),
      'host key not pinned yet: <code>vespiary integrations pin file:web</code>'
    );
    assert.equal(line('a ``b ` c`` d'), 'a <code>b ` c</code> d');
  });

  it('keeps every other character as written', () => {
    const text =
      'see https://example.com/x_y *not* [a](javascript:alert(1)) C:\\tmp\\ __b__ ~~c~~ an `open';
    assert.equal(
      line(text),
      text
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
    );
  });

  it('never makes HTML or links of server text', () => {
    const tree = InlineCode({
      text: '<img src=x onerror=alert(1)> `<script>alert(1)</script>` [x](https://evil.example)',
    });
    const found = elements(tree);
    assert.deepEqual(
      found.map(element => element.type),
      ['code']
    );
    assert.deepEqual(Object.keys(found[0].props), ['children']);
    assert.equal(found[0].props.children, '<script>alert(1)</script>');
  });

  it('treats a missing line as empty and a huge one as plain text', () => {
    assert.equal(line(null), '');
    const text = `\`${'a'.repeat(MAX_MARKDOWN_CHARS)}\``;
    assert.equal(InlineCode({ text }), text);
  });
});
