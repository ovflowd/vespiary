import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { WindowsPoll } from '../windows-poll.mjs';

/** @import { ObservedWindow } from '#providers/types.d.ts' */
/** @import { WindowsSource } from '../windows-poll.mjs' */

/** @typedef {{id: string, readUsageWindows: (env: Record<string, string>) => Promise<(typeof WINDOW)[]>}} WindowAdapter */
/** @typedef {(namespace: string, key: string, value: unknown) => Promise<void>} SetValue */
/** @typedef {(namespace: string, key: string) => Promise<unknown>} GetValue */
/** @typedef {{reported: ObservedWindow[], source: WindowsSource}} WindowRecord */

const WINDOW = {
  kind: 'session',
  usedPercent: 30,
  resetsAt: null,
  windowMinutes: 300,
  observedAt: 1,
};

/**
 * A runtime with an in-memory kv, a manual clock and a recording spy.
 *
 * @returns {{
 *   runtime: {
 *     nodeId: string,
 *     now: number,
 *     clock: {now: () => number},
 *     getProvider: () => WindowAdapter,
 *     services: {kv: {set: SetValue, get: GetValue}},
 *     kvSet: (key: string, value: unknown) => Promise<void>,
 *     kvGet: (key: string) => Promise<unknown>,
 *     recordWindows: (reported: ObservedWindow[], source: WindowsSource) => Promise<void>
 *   },
 *   adapter: WindowAdapter,
 *   kv: Map<string, unknown>,
 *   reads: {env: Record<string, string>}[],
 *   recorded: WindowRecord[]
 * }}
 */
const fakeRuntime = () => {
  /** @type {Map<string, unknown>} */
  const kv = new Map();
  /** @type {{ env: Record<string, string> }[]} */
  const reads = [];
  const adapter = {
    id: 'codex',
    /**
     * @param {Record<string, string>} env
     * @returns {Promise<(typeof WINDOW)[]>}
     */
    readUsageWindows: async env => {
      reads.push({ env });
      return [WINDOW];
    },
  };
  /** @type {{ reported: ObservedWindow[], source: any }[]} */
  const recorded = [];
  const runtime = {
    nodeId: 'n1',
    now: 0,
    clock: { now: () => runtime.now },
    getProvider: () => adapter,
    services: {
      kv: {
        /** @param {string} namespace @param {string} key @param {unknown} value */
        set: async (namespace, key, value) => {
          kv.set(`${namespace}/${key}`, value);
        },
        /**
         * @param {string} namespace
         * @param {string} key
         * @returns {Promise<unknown>}
         */
        get: async (namespace, key) => kv.get(`${namespace}/${key}`),
      },
    },
    /** @param {string} key @param {unknown} value */
    kvSet: async (key, value) => {
      kv.set(`orchestrator/${key}`, value);
    },
    /**
     * @param {string} key
     * @returns {Promise<unknown>}
     */
    kvGet: async key => kv.get(`orchestrator/${key}`),
    /** @param {ObservedWindow[]} reported @param {any} source */
    recordWindows: async (reported, source) => {
      recorded.push({ reported, source });
      const windows = await source.adapter.readUsageWindows(source.env);
      assert.deepEqual(windows, [WINDOW]);
    },
  };

  return { runtime, adapter, kv, reads, recorded };
};

describe('WindowsPoll', () => {
  it('reads a session at most once a minute, keeping only paths, and again after adoption', async () => {
    const { runtime, adapter, kv, recorded } = fakeRuntime();
    const poll = new WindowsPoll(/** @type {any} */ (runtime));
    await poll.start(/** @type {any} */ (adapter), 'acc_1', {
      HOME: '/home/v',
      CODEX_HOME: '/v/accounts/acc_1',
      OPENAI_API_KEY: 'sk-secret',
    });
    assert.doesNotMatch(JSON.stringify([...kv.values()]), /sk-secret/);
    await poll.poll();
    runtime.now = 30_000;
    await poll.poll();
    assert.equal(recorded.length, 1);
    assert.deepEqual(recorded[0]?.source.env, {
      HOME: '/home/v',
      CODEX_HOME: '/v/accounts/acc_1',
    });
    assert.equal(recorded[0]?.source.accountId, 'acc_1');

    const adopted = new WindowsPoll(/** @type {any} */ (runtime));
    await adopted.adopt('codex');
    await adopted.poll();
    assert.equal(recorded.length, 2);
    assert.equal(recorded[1]?.source.accountId, 'acc_1');
    adopted.clear();
    runtime.now = 120_000;
    await adopted.poll();
    assert.equal(recorded.length, 2);

    const other = new WindowsPoll(/** @type {any} */ (runtime));
    await other.adopt('claude');
    await other.poll();
    assert.equal(recorded.length, 2);
  });

  it('reads nothing for a provider that writes no windows', async () => {
    const { runtime, recorded } = fakeRuntime();
    const poll = new WindowsPoll(/** @type {any} */ (runtime));
    await poll.start(/** @type {any} */ ({ id: 'grok' }), null, {});
    await poll.poll();
    assert.equal(recorded.length, 0);
  });
});
