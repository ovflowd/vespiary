import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { advisoryAlert, alertAdvisories, fixableIds } from '../alerts.mjs';

/** @import { Advisory } from '../types.d.ts' */

/** @type {Advisory} */
const FIXABLE = {
  id: 'GHSA-1',
  aliases: [],
  severity: 'high',
  score: null,
  cvss: null,
  summary: null,
  fixed: '2.1.251',
  url: 'https://osv.dev/vulnerability/GHSA-1',
};

const LOOKED_UP = { enabled: true, checkedAt: 1, error: null };

/**
 * A report with Claude Code's advisories.
 *
 * @param {Advisory[] | undefined} advisories - Claude Code's advisories,
 * undefined when none were looked up
 * @param {any} [status] - How the lookup went
 * @returns {any} The report
 */
const report = (advisories, status = LOOKED_UP) => ({
  nodeId: 'n1',
  checkedAt: 1,
  latestCheckedAt: null,
  last: null,
  items: [{ id: 'agent:claude', label: 'Claude Code', advisories }],
  advisories: status,
});

/**
 * A module context with an in-memory store and event log.
 *
 * @returns {any} The context, with what it appended
 */
const fakeContext = () => {
  /** @type {Map<string, unknown>} */
  const kv = new Map();
  /** @type {any[]} */
  const appended = [];

  return {
    appended,
    nodeId: 'n1',
    log: { warn: () => {} },
    services: {
      kv: {
        get: async (/** @type {string} */ _ns, /** @type {string} */ key) =>
          structuredClone(kv.get(key)),
        compareAndSet: async (
          /** @type {string} */ _ns,
          /** @type {string} */ key,
          /** @type {unknown} */ expected,
          /** @type {unknown} */ value
        ) => {
          if (JSON.stringify(kv.get(key)) !== JSON.stringify(expected)) {
            return false;
          }

          if (value === undefined) {
            kv.delete(key);
          } else {
            kv.set(key, value);
          }

          return true;
        },
      },
      nodes: { get: async () => ({ id: 'n1', name: 'build-1' }) },
      eventsLog: {
        append: async (
          /** @type {string} */ type,
          /** @type {any} */ event
        ) => {
          appended.push({ type, ...event });
        },
      },
    },
  };
};

describe('advisory alerts', () => {
  it('names only advisories with a fix', () => {
    assert.deepEqual(
      fixableIds(report([FIXABLE, { ...FIXABLE, id: 'GHSA-0', fixed: null }])),
      ['agent:claude:GHSA-1']
    );
  });

  it('alerts once per new advisory and once when they are resolved', async () => {
    const ctx = fakeContext();

    await alertAdvisories(ctx, report([FIXABLE]));
    await alertAdvisories(ctx, report([FIXABLE]));
    assert.equal(ctx.appended.length, 1);
    assert.deepEqual(ctx.appended[0], {
      type: 'alert',
      subject: { kind: 'node', id: 'n1' },
      data: {
        level: 'warn',
        kind: 'updates.security',
        text: 'build-1 has 1 security advisory fixed in a newer version: Claude Code (1). Updates lists them.',
        nodeId: 'n1',
      },
    });

    await alertAdvisories(
      ctx,
      report(undefined, { ...LOOKED_UP, error: 'api.osv.dev: down' })
    );
    assert.equal(ctx.appended.length, 1, 'a failed lookup resolves nothing');

    await alertAdvisories(ctx, report([]));
    assert.equal(ctx.appended.length, 2);
    assert.equal(ctx.appended[1].data.kind, 'updates.security.resolved');
    assert.equal(ctx.appended[1].data.level, 'info');

    await alertAdvisories(ctx, report([]));
    assert.equal(ctx.appended.length, 2);
  });

  it('resolves what a lookup that worked no longer finds, while another source fails', async () => {
    const ctx = fakeContext();
    const failing = { ...LOOKED_UP, error: 'Node.js security database: 404' };

    await alertAdvisories(ctx, report([FIXABLE], failing));
    await alertAdvisories(ctx, report([], failing));
    assert.equal(ctx.appended.length, 2);
    assert.equal(ctx.appended[1].data.kind, 'updates.security.resolved');

    await alertAdvisories(ctx, report([FIXABLE], failing));
    assert.equal(ctx.appended.length, 3, 'one that comes back alerts again');
    assert.equal(ctx.appended[2].data.kind, 'updates.security');
  });

  it('says nothing and forgets the advisories once the lookup is off', async () => {
    const ctx = fakeContext();

    await alertAdvisories(ctx, report([FIXABLE]));
    await alertAdvisories(
      ctx,
      report([], { enabled: false, checkedAt: null, error: null })
    );
    assert.equal(ctx.appended.length, 1);

    await alertAdvisories(ctx, report([FIXABLE]));
    assert.equal(ctx.appended.length, 2, 'turned on again, it alerts anew');
  });

  it('has nothing to say when nothing changed', () => {
    assert.equal(
      advisoryAlert({ name: 'x', report: report([]), previous: [], ids: [] }),
      null
    );
  });
});
