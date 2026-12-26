import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DAY_MS, HOUR_MS, MINUTE_MS } from '#core/constants.mjs';

import { DEFAULT_TIMING } from '../whatsapp-lib.mjs';
import { WhatsAppNumbers } from '../whatsapp-numbers.mjs';
import { silentLog } from './fixtures/fakes.mjs';

/** @import { USyncQuery } from '@whiskeysockets/baileys' */
/** @import { TestContext } from 'node:test' */

const ALICE = '15555550100';
const BOB = '15555550101';
const LID = '98765432101234@lid';
const OTHER_LID = '98765432109999@lid';

/**
 * @param {string} phone
 * @returns {string}
 */
const jid = phone => `${phone}@s.whatsapp.net`;

/**
 * @param {TestContext} t
 * @returns
 * {{ state: { people: string[]; connected: boolean; answer: () => Promise<{ list: { id: string; lid?: string }[] } | undefined>; }; asked: string[][]; numbers: WhatsAppNumbers; later: (ms: number) => Promise<void>; }}
 */
const setup = t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_765_000_000_000 });
  const state = {
    people: [ALICE],
    connected: true,
    /** @type {() => Promise<any>} */
    answer: async () => ({ list: [{ id: jid(ALICE), lid: LID }] }),
  };
  /** @type {string[][]} */
  const asked = [];
  const socket = {
    /**
     * @param {USyncQuery} query
     * @returns {ReturnType<typeof state.answer>}
     */
    executeUSyncQuery: query => {
      assert.deepEqual(
        [query.context, query.protocols.map(({ name }) => name)],
        ['background', ['lid']]
      );
      asked.push(query.users.map(({ id }) => String(id)));
      return state.answer();
    },
  };
  const numbers = new WhatsAppNumbers({
    socket: () => (state.connected ? /** @type {any} */ (socket) : null),
    phones: async () => state.people,
    timing: { ...DEFAULT_TIMING, numberAskMs: 20 },
    log: silentLog,
  });
  /** @param {number} ms */
  const later = async ms => {
    t.mock.timers.setTime(Date.now() + ms);
    await numbers.check();
  };
  return { state, asked, numbers, later };
};

describe('the numbers in People', () => {
  it('are asked for once, together, and not again until something changes', async t => {
    const { state, asked, numbers, later } = setup(t);
    state.people = [ALICE, BOB];
    state.answer = async () => ({
      list: [
        { id: jid(ALICE), lid: LID },
        { id: OTHER_LID, lid: jid(BOB) },
      ],
    });
    assert.equal(numbers.isComplete(), false);
    await numbers.check({ connected: true });
    await later(MINUTE_MS);
    await later(HOUR_MS);
    assert.deepEqual(asked, [[jid(ALICE), jid(BOB)]]);
    assert.equal(numbers.isComplete(), true);
    assert.equal(numbers.phoneOf(LID), ALICE);
    assert.equal(numbers.phoneOf(OTHER_LID), BOB, 'either way round');
    assert.equal(numbers.phoneOf('5@lid'), '');
  });

  it('are asked for again when they change, over a new connection and after a day', async t => {
    const { state, asked, numbers, later } = setup(t);
    await numbers.check({ connected: true });
    state.people = [ALICE, BOB];
    state.answer = async () => ({
      list: [
        { id: jid(ALICE), lid: LID },
        { id: jid(BOB), lid: OTHER_LID },
      ],
    });
    await later(1000);
    assert.equal(numbers.phoneOf(OTHER_LID), BOB);
    await numbers.check({ connected: true });
    await later(DAY_MS - 1000);
    assert.equal(asked.length, 3);
    // Alice's number has moved to another account.
    state.answer = async () => ({ list: [{ id: jid(ALICE), lid: '7@lid' }] });
    await later(1000);
    assert.equal(asked.length, 4);
    assert.equal(numbers.phoneOf(LID), '');
    assert.equal(numbers.phoneOf('7@lid'), ALICE);
  });

  it('without a LID in the answer are asked for again after an hour', async t => {
    const { state, asked, numbers, later } = setup(t);
    state.people = [ALICE, BOB];
    await numbers.check({ connected: true });
    assert.equal(numbers.isComplete(), true);
    await later(HOUR_MS - 1000);
    assert.equal(asked.length, 1);
    await later(1000);
    assert.equal(asked.length, 2);
  });

  for (const [name, answer] of /** @type {[string, () => Promise<any>][]} */ ([
    ['takes too long', () => new Promise(() => {})],
    ['fails', () => Promise.reject(new Error('Connection Closed'))],
    ['is an error', async () => undefined],
  ])) {
    it(`are asked for again after a minute when the answer ${name}`, async t => {
      const { state, asked, numbers, later } = setup(t);
      const { answer: good } = state;
      state.answer = answer;
      await numbers.check({ connected: true });
      await later(MINUTE_MS - 1000);
      assert.equal(asked.length, 1);
      assert.equal(numbers.isComplete(), false);
      assert.equal(numbers.phoneOf(LID), '');
      state.answer = good;
      await later(1000);
      assert.equal(asked.length, 2);
      assert.equal(numbers.phoneOf(LID), ALICE);
      // The next answers fail: the last good one holds for two days.
      state.answer = answer;
      await later(DAY_MS);
      assert.equal(numbers.phoneOf(LID), ALICE);
      await later(DAY_MS);
      assert.equal(numbers.phoneOf(LID), '');
      assert.equal(numbers.isComplete(), false);
    });
  }

  it('stay known when a later answer leaves them out, until People does', async t => {
    const { state, numbers } = setup(t);
    await numbers.check({ connected: true });
    state.answer = async () => ({ list: [] });
    await numbers.check({ connected: true });
    assert.equal(numbers.phoneOf(LID), ALICE);
    state.people = [BOB];
    await numbers.check({ connected: true });
    assert.equal(numbers.phoneOf(LID), '');
  });

  it('are forgotten two days after WhatsApp last named them', async t => {
    const { state, numbers, later } = setup(t);
    await numbers.check({ connected: true });
    state.answer = async () => ({ list: [] });
    for (let hour = 1; hour < 48; hour++) {
      await later(HOUR_MS);
    }
    assert.equal(numbers.phoneOf(LID), ALICE);
    await later(HOUR_MS);
    assert.equal(numbers.phoneOf(LID), '');
  });

  it('are asked for less and less often without an answer', async t => {
    const { state, asked, numbers, later } = setup(t);
    state.answer = async () => undefined;
    await numbers.check({ connected: true });
    for (let minute = 0; minute < 24 * 60; minute++) {
      await later(MINUTE_MS);
    }
    assert.equal(asked.length, 29);
  });

  it('are only asked for while connected', async t => {
    const { state, asked, numbers, later } = setup(t);
    state.connected = false;
    await numbers.check();
    assert.deepEqual(asked, []);
    state.connected = true;
    await later(1000);
    assert.equal(asked.length, 1);
  });

  for (const [name, list] of /** @type {[string, any[]][]} */ ([
    ['another number', [{ id: jid('15555550199'), lid: LID }]],
    [
      'two LIDs for the number',
      [
        { id: jid(ALICE), lid: LID },
        { id: jid(ALICE), lid: OTHER_LID },
      ],
    ],
    [
      'the LID for two numbers',
      [
        { id: jid(ALICE), lid: LID },
        { id: jid(BOB), lid: LID },
      ],
    ],
    ['no LID', [{ id: jid(ALICE) }]],
    ['two numbers', [{ id: jid(ALICE), lid: jid(BOB) }]],
  ])) {
    it(`name nobody when the answer has ${name}`, async t => {
      const { state, numbers } = setup(t);
      state.people = [ALICE, BOB];
      state.answer = async () => ({ list });
      await numbers.check({ connected: true });
      assert.equal(numbers.phoneOf(LID), '');
      assert.equal(numbers.phoneOf(OTHER_LID), '');
    });
  }
});
