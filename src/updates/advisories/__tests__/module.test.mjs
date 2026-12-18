import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createClusterModule } from '#cluster/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { debianHost, fakeSystem } from '../../__tests__/fake-system.mjs';
import { createUpdatesModule } from '../../index.mjs';
import { NODE_CORE_INDEX } from '../constants.mjs';
import { CORE_INDEX, GHSA } from './fixtures.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const BATCH = 'https://api.osv.dev/v1/querybatch';

describe('updates with advisories', () => {
  /** @type {TestDaemon} */
  let daemon;
  const host = debianHost();
  const deps = fakeSystem({
    ...host,
    posts: {
      [BATCH]: body => ({
        results: body.queries.map((/** @type {any} */ query) =>
          query.package.name === '@anthropic-ai/claude-code'
            ? { vulns: [{ id: GHSA.id, modified: GHSA.modified }] }
            : {}
        ),
      }),
    },
    registry: {
      ...host.registry,
      [`https://api.osv.dev/v1/vulns/${GHSA.id}`]: GHSA,
      [NODE_CORE_INDEX]: CORE_INDEX,
    },
  });

  /**
   * Checks this node now.
   *
   * @returns {Promise<any>} The report
   */
  const check = async () => {
    const response = await daemon.adminFetch('/api/v1/updates/check', {
      method: 'POST',
      body: {},
    });
    const body = await response.json();

    assert.equal(response.status, 200);

    return body.report;
  };

  /**
   * The URLs the node asked about advisories.
   *
   * @returns {string[]} The URLs
   */
  const advisoryCalls = () => [
    ...deps.posted.map(entry => entry.url),
    ...deps.fetched.filter(
      url => url.startsWith('https://api.osv.dev/') || url === NODE_CORE_INDEX
    ),
  ];

  before(async () => {
    daemon = await startTestDaemon({
      modules: [
        createClusterModule(),
        createUpdatesModule({
          deps,
          scanIntervalMs: 3_600_000,
          firstScanDelayMs: 3_600_000,
        }),
      ],
    });
  });

  after(async () => {
    await daemon.stop();
  });

  it('asks nothing while updates.advisories is off', async () => {
    await daemon.services.settings.update('updates', { advisories: false });

    const report = await check();

    assert.deepEqual(advisoryCalls(), []);
    assert.deepEqual(report.advisories, {
      enabled: false,
      checkedAt: null,
      error: null,
    });
    assert.ok(
      report.items.every((/** @type {any} */ item) => !('advisories' in item))
    );
  });

  it('reports the advisories of the installed versions and alerts once', async () => {
    await daemon.services.settings.update('updates', { advisories: true });

    const report = await check();
    const items = new Map(
      report.items.map((/** @type {any} */ item) => [item.id, item])
    );

    assert.equal(report.advisories.enabled, true);
    assert.equal(report.advisories.error, null);
    assert.deepEqual(
      items
        .get('agent:claude')
        .advisories.map((/** @type {any} */ entry) => entry.id),
      [GHSA.id]
    );
    assert.equal(items.get('system:node').advisories.length, 2);
    assert.equal(items.get('vespiary').advisories, undefined);

    const alert = await daemon.services.eventsLog.latest('alert');

    assert.equal(alert?.data.kind, 'updates.security');
    assert.match(String(alert?.data.text), /Claude Code \(1\), Node\.js \(1\)/);

    await check();

    const same = await daemon.services.eventsLog.latest('alert');

    assert.equal(same?.id, alert?.id);
  });
});
