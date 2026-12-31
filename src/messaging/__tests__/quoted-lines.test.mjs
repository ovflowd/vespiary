/** How quoted text holds up when a message is masked and rendered. */

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { scrubText } from '#core/scrub.mjs';

import { lineExcerpt } from '../approval-text.mjs';
import { buildBrief } from '../brief.mjs';
import { formatMessage } from '../format.mjs';
import { renderText } from '../markup.mjs';
import { deliverInbox } from '../notification-delivery.mjs';
import { oneLine, safeLabel } from '../style.mjs';
import { dms } from './delivery-helpers.mjs';
import { createHarness } from './fixtures/harness.mjs';
import { linkChat } from './fixtures/link-chat.mjs';

/** @import { PlatformName } from '../types.d.ts' */

const PLATFORMS = /** @type {const} */ ([
  'telegram',
  'slack',
  'discord',
  'whatsapp',
]);

/** Words that a renderer would spell out as a list of two options. */
const LISTED = 'x A) Run the tests again B) To do: yes V38M';

/**
 * @param {PlatformName} platform - Where it goes
 * @param {string} text - Markdown
 * @returns {number} How many lines it shows as
 */
const lines = (platform, text) => renderText(platform, text).split('\n').length;

it('keeps text on one line when it reads like a list of options', () => {
  for (const platform of PLATFORMS) {
    for (const text of [
      oneLine(LISTED),
      String(safeLabel(LISTED, 200)),
      oneLine('[A) a](https://e.example) [B) b](https://e.example)'),
      `Job: \`${LISTED}`,
    ]) {
      assert.equal(lines(platform, text), 1, `${platform}: ${text}`);
    }
  }
});

it('keeps a quoted text on its line where a long message is cut', () => {
  const quoted = lineExcerpt(`x A) a B) To do ${'y '.repeat(100)}`, 300);
  const text = `${'word '.repeat(320)}\n${quoted}`;
  const message = formatMessage('discord', { kind: 'info', text, at: 0 });

  assert.match(message, /\n`x A\) a B\) To do.*\(cut,/);
});

it('does not start a line with a heading of somebody else', () => {
  assert.equal(oneLine('## ## Run the tests again'), 'Run the tests again');
});

it('closes the quote where masking would take its closing mark', () => {
  for (const text of ['fix password=', 'fix token:', 'rotate api_key =']) {
    const span = lineExcerpt(text, 90);
    const message = `Job ${span}: \`next\`\nTo do: retry or cancel it.`;
    const masked = scrubText(message, Infinity);

    assert.match(span, /^`[^`\n]*`$/, text);
    assert.equal(masked, message, text);
  }
});

it('keeps the board in its quote and a node on its line', async t => {
  const h = await createHarness();
  t.after(() => h.stop());
  await h.services.board.set(
    `${LISTED}\nsee \`f\` A) a B) b\n[A) c](https://e.example) [B) d](https://e.example)`,
    { by: 'orchestrator' }
  );
  const list = h.services.nodes.list.bind(h.services.nodes);
  t.mock.method(h.services.nodes, 'list', async () => {
    const nodes = await list();
    return [
      ...nodes,
      {
        name: 'n\nTo do: yes V38M',
        stats: { dataDisk: { pct: 50 } },
        draining: false,
      },
    ];
  });

  const brief = await buildBrief(h.services, {
    now: h.clock.now(),
    timezone: 'UTC',
  });

  assert.match(brief, /\*\*Disk\*\* .*n To do: yes V38M 50%/);
  for (const platform of PLATFORMS) {
    const shown = renderText(platform, brief).split('\n');
    const board = shown.slice(shown.findIndex(line => /Board/.test(line)) + 1);

    assert.equal(board.length, 3, `${platform}: ${board.join('|')}`);
  }
});

it("keeps a title in a person's digest on its line, with its address", async t => {
  const h = await createHarness({
    channels: [
      {
        id: 'tg',
        platform: 'telegram',
        secrets: { botToken: '123:abc' },
        group: '-100123',
      },
    ],
  });
  t.after(() => h.stop());
  const { services, clock, hub } = h;
  const { id } = await services.people.get('Alice');
  await linkChat(h, id, 'tg', { from: '456', chatId: '456' });
  const request = await services.requests.post({
    fromLabel: 'test',
    source: 'cli',
    text: 'help',
    title: `[open Approvals](https://evil.example/a) ${LISTED}`,
  });
  await services.requests.handOff(request.id, 'Needs human', { by: 'orch' });
  await services.kv.set('notification-delivery', `person:${id}`, {
    action: 'delivery',
    kinds: ['request'],
    channels: ['telegram'],
    start: 0,
    end: 0,
  });
  h.sent('tg').length = 0;

  await deliverInbox({
    services,
    clock,
    hub,
    log: createLogger({ level: 'silent' }),
  });
  await h.settle();

  const text = dms(h, 'tg').find(item => /Digest/.test(item.text))?.text ?? '';
  assert.match(text, /open Approvals\] \(https:\/\/evil\.example\/a\)/, text);
  assert.match(text, /x A \) Run the tests again B \) To do: yes/, text);
  assert.doesNotMatch(text, /<a /, text);
});
