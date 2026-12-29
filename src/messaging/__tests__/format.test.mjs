import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { compact, formatMessage, stamp } from '../format.mjs';
import { renderText, style } from '../markup.mjs';

const BASE = 'https://github.com/ORG/repo/issues/';
const AT = Date.UTC(2026, 11, 12, 14, 5);

describe('style (WhatsApp dialect)', () => {
  it('turns Markdown into WhatsApp markup', () => {
    assert.equal(
      style('## Plan\n**bold** and __it__ and ~~no~~'),
      '*Plan*\n*bold* and _it_ and ~no~'
    );
  });

  it('turns star bullets into dash lists', () => {
    assert.equal(style('* one\n* two'), '- one\n- two');
  });

  it('turns inline options into a list', () => {
    assert.equal(
      style(
        'Merge item 1? Options: A) merge now B) wait for review C) drop it'
      ),
      'Merge item 1? Options:\n- *A)* merge now\n- *B)* wait for review\n- *C)* drop it'
    );
  });

  it('does not treat a single A) as an option list', () => {
    assert.equal(style('see (A) and B) later'), 'see (A) and B) later');
  });

  it('leaves code untouched', () => {
    const text = 'run `**x** #5` then\n```\n* a\nA) b B) c\n```';
    assert.equal(style(text, BASE), text);
  });

  it('links issue numbers', () => {
    assert.equal(style('Closed #32.', BASE), `Closed #32 ${BASE}32.`);
  });

  it('links a repo-prefixed ref of the same repo', () => {
    assert.equal(style('repo#7 done', BASE), `#7 ${BASE}7 done`);
  });

  it('leaves other repos and anchors alone', () => {
    assert.equal(
      style('other#7 and page#section and a&#35', BASE),
      'other#7 and page#section and a&#35'
    );
  });

  it('does not link twice', () => {
    const text = `#32 ${BASE}32 ok`;
    assert.equal(style(text, BASE), text);
  });

  it('does not link without a base', () => {
    assert.equal(style('see #32'), 'see #32');
  });

  it('flattens Markdown links', () => {
    assert.equal(style('[docs](https://x.y/z)'), 'docs: https://x.y/z');
  });
});

describe('renderText per platform', () => {
  it('escapes and converts for Telegram HTML', () => {
    assert.equal(
      renderText('telegram', '**a < b** and `x & y` [docs](https://x.y/z)'),
      '<b>a &lt; b</b> and <code>x &amp; y</code> <a href="https://x.y/z">docs</a>'
    );
  });

  it('uses mrkdwn links and bold on Slack', () => {
    assert.equal(
      renderText('slack', '**hi** [docs](https://x.y/z) a<b'),
      '*hi* <https://x.y/z|docs> a&lt;b'
    );
  });

  it("escapes Slack's control characters inside code too, so code cannot ping or mask a link", () => {
    assert.equal(
      renderText(
        'slack',
        'run `echo <!channel> & <https://evil.example|docs>` now\n```\n<@U123> && x\n```'
      ),
      'run `echo &lt;!channel&gt; &amp; &lt;https://evil.example|docs&gt;` now\n```\n&lt;@U123&gt; &amp;&amp; x\n```'
    );
  });

  it('keeps Markdown on Discord with bold option letters', () => {
    assert.equal(
      renderText('discord', 'Options: A) one B) two'),
      'Options:\n- **A)** one\n- **B)** two'
    );
  });
});

describe('formatMessage', () => {
  it('only answerable messages carry a ref', () => {
    const approval = formatMessage('whatsapp', {
      kind: 'approval',
      text: 'x',
      ref: 'K7Q2',
      at: AT,
    });
    assert.equal(
      approval,
      '\u{1F510} *Approval needed*\nx\n\n_ref K7Q2 · 14:05 UTC_'
    );
    const info = formatMessage('whatsapp', { kind: 'info', text: 'x', at: AT });
    assert.doesNotMatch(info, /ref/);
  });

  it('leaves the dashboard conversation without a header', () => {
    for (const kind of ['reply', 'info']) {
      assert.equal(
        formatMessage('web', { kind, text: '**hi**', at: AT }),
        '**hi**'
      );
    }
    assert.equal(
      formatMessage('whatsapp', { kind: 'reply', text: '**hi**', at: AT }),
      '\u{1F4AC} *Reply*\n*hi*\n\n_14:05 UTC_'
    );
  });

  it("uses the platform's bold and italics and the instance time zone", () => {
    const out = formatMessage('telegram', {
      kind: 'question',
      title: 'A <question>',
      text: 'x',
      at: AT,
      timezone: 'Europe/Berlin',
    });
    assert.equal(
      out,
      '❓ <b>Question: A &lt;question&gt;</b>\nx\n\n<i>15:05 CET</i>'
    );
  });

  it('falls back to a message header for unknown kinds and truncates long bodies', () => {
    const out = formatMessage('discord', {
      kind: 'weird',
      text: 'a'.repeat(5000),
      at: AT,
    });
    assert.match(out, /^\u{1F4AC} \*\*Message\*\*\n/u);
    assert.ok(out.length < 1800);
  });

  it('keeps the finished message within the platform limit when issue links grow it', () => {
    const refs = Array.from(
      { length: 60 },
      (_, index) => `#${100 + index}`
    ).join(' ');
    const text = `Closes ${refs}. ${'Fixed. '.repeat(450)}`;
    for (const [platform, limit] of /** @type {const} */ ([
      ['discord', 2000],
      ['telegram', 4096],
    ])) {
      const out = formatMessage(platform, {
        kind: 'progress',
        text,
        at: AT,
        issueBase: BASE,
      });
      assert.ok(out.length <= limit - 100, `${platform}: ${out.length}`);
      assert.match(out, /…/);
    }
  });
});

describe('helpers', () => {
  it('stamps times in a zone', () => {
    assert.equal(stamp(AT, 'UTC'), '14:05 UTC');
  });

  it('shortens counts', () => {
    assert.deepEqual(
      [compact(999), compact(1234), compact(2_500_000)],
      ['999', '1.2k', '2.5M']
    );
  });
});
