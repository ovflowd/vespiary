import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { waitUntil } from '#test/wait.mjs';

import { createHarness, GROUP, PHONES } from './fixtures/harness.mjs';

/** @import { SentItem } from '../platforms/memory.mjs' */
/** @import { Harness } from './fixtures/harness.mjs' */

/** @type {Harness | null} */
let h = null;

afterEach(async () => {
  await h?.stop();
  h = null;
});

/**
 * @param {Harness} harness
 * @param {Record<string, unknown>[]} channels
 */
const configure = async (harness, channels) => {
  await harness.services.settings.update('messaging', { channels });
  await harness.hub.reconcile();
};

const CHANNEL = { id: 'wa', platform: 'whatsapp', group: GROUP, dm: true };

/**
 * @param {Harness} harness
 * @returns {SentItem[]}
 */
const answers = harness =>
  harness
    .sent()
    .filter(item => 'text' in item && item.text.includes('It merged.'));

/**
 * Answers a question whose channel is gone by then, then brings it back.
 *
 * @param {Record<string, unknown>[]} meanwhile - The channels at the answer
 * @returns {Promise<number>}
 */
const answerWithout = async meanwhile => {
  const harness = await createHarness();
  h = harness;
  await harness.receive({
    from: PHONES.carol,
    chatKind: 'dm',
    chatId: PHONES.carol,
    text: 'did it merge?',
  });
  const [request] = await harness.services.requests.listOpen();
  assert.ok(request);
  await configure(harness, meanwhile);
  await harness.services.requests.reply(request.id, 'It merged.', {
    by: 'orchestrator',
  });
  await harness.hub.sweepReplies();
  await configure(harness, [CHANNEL]);
  await waitUntil(() => harness.hub.describe('wa').status === 'connected');
  await harness.hub.sweepReplies();
  return answers(harness).length;
};

describe('replies for a channel that is not running', () => {
  it('waits while the channel is switched off', async () => {
    const sent = await answerWithout([{ ...CHANNEL, enabled: false }]);
    assert.equal(sent, 1);
  });

  it('drops them once the channel is removed', async () => {
    const sent = await answerWithout([]);
    assert.equal(sent, 0);
  });
});
