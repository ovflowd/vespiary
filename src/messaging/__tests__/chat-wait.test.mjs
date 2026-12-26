import assert from 'node:assert/strict';
/** @import { ChatWaitCause } from '../chat-wait.d.ts' */
/** @import { VespiaryEvent } from '../../core/types.d.ts' */
import { it } from 'node:test';

import { createTestServices } from '#test/services.mjs';

import { chatWait } from '../chat-wait.mjs';
import { WEB_DELAY_MS } from '../constants.mjs';

it('says after a minute why the orchestrator has not answered', async () => {
  await using t = await createTestServices();
  const { services, clock, paths } = t;
  const deps = { services, clock, paths };
  const person = await services.people.create({
    name: 'Robin',
    roles: ['owner'],
  });
  const nothing = await chatWait(deps, person);
  assert.equal(nothing, null);

  const request = await services.requests.post({
    text: 'Tell me more',
    source: 'chat',
    channelId: 'web',
    chatKind: 'dm',
    personId: person.id,
    fromLabel: 'Robin via Vespiary (web) DM',
  });
  const sentAt = request.createdAt;
  /**
   * The cause the chat shows now.
   * @returns {Promise<ChatWaitCause | null | undefined>}
   */
  const cause = async () => {
    const wait = await chatWait(deps, person);

    return wait?.cause;
  };
  /**
   * @param {string} state - What the orchestrator last recorded
   * @returns {Promise<VespiaryEvent>}
   */
  const enter = state =>
    services.eventsLog.append('orchestrator.state', {
      data: { orchestratorId: 'main', state, error: 'names a project' },
    });

  await enter('working');
  const early = await cause();
  assert.equal(early, null);
  clock.advance(WEB_DELAY_MS);

  for (const [state, expected] of [
    ['working', 'busy'],
    ['starting', 'busy'],
    ['idle', 'stale'],
    ['stale', 'stale'],
    ['needs_login', 'login'],
    ['needs_setup', 'setup'],
    ['failed', 'failed'],
    ['nudge pending submit', 'prompt'],
    ['stopped', 'stopped'],
  ]) {
    await enter(String(state));
    const found = await cause();
    assert.equal(found, expected, state);
  }

  await enter('idle');
  await services.kv.set('orchestrator', 'guard', { wakeReason: 'dialog open' });
  const dialog = await cause();
  assert.equal(dialog, 'prompt');
  await services.kv.set('orchestrator', 'guard', { usageLimit: { since: 1 } });
  const limited = await cause();
  assert.equal(limited, 'limit');
  await services.kv.set('orchestrator', 'manualStop', true);
  const byHand = await cause();
  assert.equal(byHand, 'stopped');
  await services.kv.delete('orchestrator', 'manualStop');
  await services.settings.update(
    'orchestrator',
    { enabled: false },
    { by: 'test' }
  );
  const disabled = await cause();
  assert.equal(disabled, 'stopped');

  await services.requests.recordWake([request]);
  const delivered = await chatWait(deps, person);
  assert.deepEqual(delivered, {
    requestId: request.id,
    since: sentAt,
    delivered: true,
    cause: 'stopped',
  });
  clock.advance(WEB_DELAY_MS);
  await services.requests.handOff(request.id, 'Needs a person', { by: 'orch' });
  const passed = await chatWait(deps, person);
  assert.equal(passed?.cause, 'owner');
  assert.equal(passed?.since, sentAt, 'still when the person wrote it');
  await services.requests.reply(request.id, 'Here it is', { by: 'orch' });
  const answered = await chatWait(deps, person);
  assert.equal(answered, null);
});
