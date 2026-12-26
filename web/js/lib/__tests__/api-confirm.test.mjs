import assert from 'node:assert/strict';
import { beforeEach, it } from 'node:test';

import { api } from '../api.mjs';
import { settleConfirmation, waitingConfirmation } from '../sudo.mjs';

/** @import { TestContext } from 'node:test' */

/** Whether the server holds a fresh confirmation. */
let confirmed = false;
/** @type {{ method: string, body: any }[]} */
let sent = [];

/**
 * @param {string} sentence - What the server says would happen
 * @returns {Response} A response refusing with the sentence.
 */
const refusal = sentence =>
  Response.json(
    { error: { code: 'E_CONFIRM', message: sentence } },
    { status: 403 }
  );

/**
 * Lets the refused requests reach the prompt.
 * @returns {Promise<any>} Settles after the wait.
 */
const settled = () => new Promise(resolve => setTimeout(resolve, 5));

beforeEach(t => {
  confirmed = false;
  sent = [];
  /** @type {TestContext} */ (t).mock.method(
    globalThis,
    'fetch',
    async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      const body = init.body ? JSON.parse(String(init.body)) : null;
      sent.push({ method: String(init.method), body });

      return confirmed
        ? Response.json({ done: url })
        : refusal(`Do ${body?.what}`);
    }
  );
});

it('shows what would happen, and sends the same request once more when confirmed', async () => {
  const answer = api.post('/tokens', { what: 'this' });
  await settled();
  assert.deepEqual(waitingConfirmation.value?.sentences, ['Do this']);
  assert.equal(sent.length, 1, 'nothing is sent while the prompt waits');
  confirmed = true;
  settleConfirmation(true);
  const result = await answer;
  assert.deepEqual(result, { done: '/api/v1/tokens' });
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(waitingConfirmation.value, null);
});

it('changes nothing when the person declines', async () => {
  const answer = api.del('/tokens');
  await settled();
  settleConfirmation(false);
  await assert.rejects(answer, {
    code: 'E_CONFIRM',
    message: /nothing was changed/,
  });
  assert.equal(sent.length, 1);
});

it('does not ask twice for one request', async () => {
  const answer = api.post('/tokens', { what: 'this' });
  await settled();
  settleConfirmation(true);
  await assert.rejects(answer, { code: 'E_CONFIRM', message: /Do this/ });
  assert.equal(sent.length, 2);
  assert.equal(waitingConfirmation.value, null);
});

it('asks once for requests refused together, naming each', async () => {
  const answers = ['one', 'two', 'two'].map(what =>
    api.post('/tokens', { what })
  );
  await settled();
  assert.deepEqual(waitingConfirmation.value?.sentences, ['Do one', 'Do two']);
  confirmed = true;
  settleConfirmation(true);
  const results = await Promise.all(answers);
  assert.equal(results.length, 3);
  assert.equal(sent.length, 6);
});
