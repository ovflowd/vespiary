/** @import { VespiaryEvent } from '#core/types.d.ts' */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createProject, createTestServices } from '#test/services.mjs';

import { watchExhaustion } from '../exhaustion.mjs';

/** @import { ExecutorRuntime } from '../types.d.ts' */

const HOUR = 3_600_000;

/** @type {Awaited<ReturnType<typeof createTestServices>>} */
let t;
let leader = true;
beforeEach(async () => {
  t = await createTestServices();
  leader = true;
});
afterEach(() => t.cleanup());

/**
 * The parts of the executor runtime the watch reads.
 * @returns {ExecutorRuntime}
 */
const runtime = () =>
  /** @type {ExecutorRuntime} */ (
    /** @type {unknown} */ ({
      ctx: { isLeader: () => leader, services: t.services },
    })
  );

/**
 * @param {string} kind
 * @returns {VespiaryEvent[]}
 */
const alerts = kind =>
  t.eventsOf('alert').filter(event => event.data.kind === kind);

describe('provider exhaustion alerts', () => {
  it('never lists the queue, also while a limited provider has no queued job', async context => {
    const accounts = t.services.accounts;
    const { id } = await accounts.create({
      provider: 'claude',
      label: 'a',
      authKind: 'cli_login',
    });
    const list = context.mock.method(t.services.queue, 'list');
    const until = t.clock.now() + HOUR;
    await accounts.setCooldown(id, { until, error: 'x' });
    await watchExhaustion(runtime());
    await watchExhaustion(runtime());
    assert.equal(list.mock.callCount(), 0);
  });

  it('raises one alert while every account of a needed provider is limited, and one when it comes back', async () => {
    const project = await createProject(t.services);
    const accounts = t.services.accounts;
    const a = await accounts.create({
      provider: 'claude',
      label: 'a',
      authKind: 'cli_login',
    });
    const b = await accounts.create({
      provider: 'claude',
      label: 'b',
      authKind: 'cli_login',
    });
    const now = t.clock.now();
    await accounts.setCooldown(a.id, { until: now + 2 * HOUR, error: 'x' });
    await accounts.setCooldown(b.id, { until: now + 3 * HOUR, error: 'x' });

    // Nothing queued needs claude: no alert yet.
    await watchExhaustion(runtime());
    assert.equal(alerts('executor.provider_exhausted').length, 0);

    await t.services.queue.enqueue(
      { project: project.name, title: 'x', prompt: 'x', provider: 'claude' },
      { by: 'test' }
    );
    leader = false;
    await watchExhaustion(runtime());
    assert.equal(alerts('executor.provider_exhausted').length, 0);

    leader = true;
    for (let round = 0; round < 3; round += 1) {
      await watchExhaustion(runtime());
      t.clock.advance(10 * 60_000);
    }

    const [exhausted, ...more] = alerts('executor.provider_exhausted');
    assert.equal(more.length, 0);
    assert.equal(exhausted?.data.provider, 'claude');
    assert.equal(exhausted?.data.level, 'warn');
    assert.match(String(exhausted?.data.text), /resets 2026-01-01 02:00 UTC/);
    assert.equal(alerts('executor.provider_available').length, 0);

    t.clock.advance(2 * HOUR);
    await watchExhaustion(runtime());
    await watchExhaustion(runtime());
    const available = alerts('executor.provider_available');
    assert.equal(available.length, 1);
    assert.equal(available[0]?.data.provider, 'claude');
    assert.equal(alerts('executor.provider_exhausted').length, 1);
  });
});
