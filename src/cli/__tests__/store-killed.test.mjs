/**
 * Kills `store move` before each step in turn, and runs it again or undoes it.
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createTestSchema, PG_URL } from '#test/stores.mjs';

import {
  configured,
  everyStep,
  jobCount,
  node,
  startsOn,
  useFilledStore,
} from './fixtures/killed.mjs';

const PG = { skip: !PG_URL && 'VESPIARY_TEST_PG_URL is not set' };

useFilledStore();

/**
 * @typedef {(n: any) => Promise<{ to: string, env: Record<string, string>,
 * store: any, [Symbol.asyncDispose]: () => Promise<void> }>} Target
 */

/**
 * A move to a target, killed at one step, then run again or undone.
 *
 * @param {Target} target - Makes a new target
 * @param {{ at: number, way: 'again' | 'undo' }} how - The step, and what
 * follows
 * @returns {Promise<boolean>} Whether the command was killed
 */
const killedMove = async (target, { at, way }) => {
  await using other = await target(undefined);
  await using n = await node(other.env);
  const to = other.to || join(n.home, 'other.db');
  const next = other.store || { driver: 'sqlite', url: to };
  const old = { driver: 'sqlite', url: n.database };
  const move = ['store', 'move', to, '--yes'];
  const first = await n.command(move, at);
  const { killed } = first;

  if (!killed) {
    assert.equal(first.code, 0, first.stderr);
  }

  // Never nothing, and never the old one beside a config naming the new.
  const now = await configured(n);
  const found = await startsOn(now);
  assert.ok(
    found === 'refuses' || found === jobCount(),
    `step ${at}: ${found}`
  );

  if (now.url !== old.url) {
    const left = await startsOn(old);
    assert.equal(left, 'refuses', `step ${at}: two databases start`);
  }

  if (way === 'again' && killed) {
    const again = await n.command(move);
    const done = again.code === 0 || /uses .* already/.test(again.stderr);
    assert.ok(done, `step ${at}, again: ${again.stderr}`);

    const ended = await configured(n);
    const inNew = await startsOn(next);
    const inOld = await startsOn(old);
    assert.equal(ended.driver, next.driver, `step ${at}`);
    assert.deepEqual([inNew, inOld], [jobCount(), 'refuses'], `step ${at}`);
  } else if (way === 'undo') {
    const undo = await n.command(['store', 'undo']);
    const nothing = /no move to undo/.test(undo.stderr);
    assert.ok(undo.code === 0 || nothing, `step ${at}: ${undo.stderr}`);

    const ended = await configured(n);
    const back = await startsOn(ended);
    assert.equal(ended.url, old.url, `step ${at}`);
    assert.equal(back, jobCount(), `step ${at}`);
  }

  return killed;
};

/**
 * The move to a target, killed at each step, then run again or undone.
 *
 * @param {Target} target - Makes a new target
 * @returns {Promise<void>}
 */
const killedMoves = async target => {
  const steps = await everyStep(async at => {
    const [killed] = await Promise.all([
      killedMove(target, { at, way: 'again' }),
      killedMove(target, { at, way: 'undo' }),
    ]);

    return Boolean(killed);
  });

  assert.ok(steps > 4, `${steps} steps`);
};

/**
 * Each case runs the command once per step it can be killed at, which takes a
 * slow machine far longer than a test is given by default.
 */
const SLOW = { timeout: 10 * 60_000 };

// Each case runs processes of its own on files of its own: side by side.
describe(
  'a command on the database that is killed',
  { concurrency: true },
  () => {
    it('leaves a move that can be run again or undone', SLOW, async () => {
      await killedMoves(async () => ({
        to: '',
        env: {},
        store: null,
        [Symbol.asyncDispose]: async () => {},
      }));
    });

    it(
      'leaves a move to PostgreSQL that can be run again or undone',
      { ...PG, ...SLOW },
      async () => {
        await killedMoves(async () => {
          const schema = await createTestSchema(String(PG_URL));

          return {
            to: 'env:TARGET',
            env: { TARGET: schema.url },
            store: { driver: 'postgres', url: schema.url },
            [Symbol.asyncDispose]: async () => {
              await schema[Symbol.asyncDispose]();
            },
          };
        });
      }
    );

    it(
      'leaves a move from PostgreSQL that can be run again',
      { ...PG, ...SLOW },
      async () => {
        const steps = await everyStep(async at => {
          await using schema = await createTestSchema(String(PG_URL));
          await using n = await node({ TARGET: schema.url });
          const old = { driver: 'postgres', url: schema.url };
          const next = { driver: 'sqlite', url: n.database };
          const there = await n.command([
            'store',
            'move',
            'env:TARGET',
            '--yes',
          ]);
          const move = ['store', 'move', 'sqlite', '--yes'];
          const first = await n.command(move, at);
          const now = await configured(n);
          const found = await startsOn(now);

          assert.equal(there.code, 0, there.stderr);
          assert.ok(
            found === 'refuses' || found === jobCount(),
            `step ${at}: ${found}`
          );

          if (now.driver === 'sqlite') {
            const left = await startsOn(old);
            assert.equal(left, 'refuses', `step ${at}: two databases start`);
          }

          if (first.killed) {
            const again = await n.command(move);
            const done =
              again.code === 0 || /uses .* already/.test(again.stderr);
            assert.ok(done, `step ${at}, again: ${again.stderr}`);
          }

          const ended = await configured(n);
          const inNew = await startsOn(next);
          const inOld = await startsOn(old);
          assert.equal(ended.driver, 'sqlite', `step ${at}`);
          assert.deepEqual(
            [inNew, inOld],
            [jobCount(), 'refuses'],
            `step ${at}`
          );

          return first.killed;
        });

        assert.ok(steps > 3, `${steps} steps`);
      }
    );
  }
);
