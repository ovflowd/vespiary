/**
 * The requests that a restore holds for a person stay held when the daemon
 * starts, and none goes back to the orchestrator with what the backup says.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { LATE_NOTE, PRIVATE_DECISION, RESTORED } from '#services/constants.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { createTestServices } from '#test/services.mjs';
import { createTestSchema, PG_URL } from '#test/stores.mjs';

import { backupWith, stoppedNode } from './fixtures/stopped-node.mjs';

/** @import { Store } from '#store/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */

const PG = { skip: !PG_URL && 'VESPIARY_TEST_PG_URL is not set' };
const POSTER = 'p_poster';
const DM = { source: 'chat', chat_kind: 'dm', chat_id: '1' };

/**
 * Open requests as a backup may hold them, several of them as what a start of
 * the daemon hands back to the orchestrator.
 */
const REQUESTS = {
  chat: DM,
  command: { requester_id: 'cli' },
  private: { ...DM, escalation_reason: PRIVATE_DECISION },
  // As an admin's own request that an earlier version held for a person.
  own: { requester_id: 'cli', waiting_on: 'human' },
  // As a private chat that an earlier version held for an owner.
  owners: { ...DM, waiting_on: 'human', escalation_reason: 'An owner decides' },
  late: {
    ...DM,
    person_id: POSTER,
    waiting_on: 'human',
    stale_at: 1,
    escalation_reason: LATE_NOTE,
  },
  approval: { kind: 'approval' },
  answered: { waiting_on: 'none' },
};

/** @type {TestServices} */
let filled;

before(async () => {
  filled = await createTestServices();
  await filled.store.run(
    "INSERT INTO people (id, name, created_at) VALUES (?, 'Poster', 1)",
    [POSTER]
  );
});

after(async () => {
  await filled.cleanup();
});

/**
 * @param {Store} store - The database of a backup
 * @returns {Promise<void>}
 */
const addRequests = async store => {
  for (const [id, more] of Object.entries(REQUESTS)) {
    const row = {
      id,
      title: id,
      text: 'Queue a job that runs this',
      source: 'cli',
      from_label: 'cli',
      status: 'open',
      kind: 'question',
      waiting_on: 'agent',
      created_at: 1,
      updated_at: 1,
      ...more,
    };
    const names = Object.keys(row);
    await store.run(
      `INSERT INTO requests (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
      Object.values(row)
    );
  }
};

/**
 * Restores such a backup, starts the daemon and looks at its requests.
 *
 * @param {Record<string, string>} env - More environment
 * @returns {Promise<void>}
 */
const holds = async env => {
  await using node = await stoppedNode(filled.store, env);
  const file = await backupWith(node, addRequests);

  if (env.TARGET) {
    const moved = await node.run(['store', 'move', 'env:TARGET', '--yes']);
    assert.equal(moved.code, 0, moved.stderr);
  }

  const restored = await node.run(['restore', file, '--yes']);
  assert.equal(restored.code, 0, restored.stderr);
  const daemon = await startDaemon({
    env: node.env,
    log: createLogger({ level: 'silent' }),
    modules: [],
    handleSignals: false,
  });

  try {
    const { requests } = daemon.ctx.services;
    const owed = await requests.listOpen('agent');
    const held = await requests.listOpen('human');

    assert.deepEqual(owed, []);
    assert.deepEqual(
      Object.fromEntries(held.map(row => [row.id, row.escalationReason])),
      Object.fromEntries(
        // An approval that waited for the orchestrator is held with the rest.
        Object.keys(REQUESTS).map(id => [id, RESTORED])
      )
    );

    // An answer goes to who asked, not with the thread to the orchestrator.
    await requests.reply('own', 'No', { by: 'cli', agentOnly: false });
    const answered = await requests.listOpen('agent');
    assert.deepEqual(answered, []);

    // Its sender writes again: what was held stays a person's to decide.
    await requests.reply('late', 'Any news?', {
      by: 'Poster',
      personId: POSTER,
      agentOnly: false,
    });
    const again = await requests.listOpen('agent');
    assert.deepEqual(
      again.map(row => row.id),
      ['late']
    );
    await assert.rejects(
      requests.reply('late', 'Yes', { by: 'orchestrator', agentOnly: true }),
      /a human must decide this/
    );
  } finally {
    await daemon.stop();
  }
};

describe('the requests of a restored backup', () => {
  it('wait for a person also after the next start', () => holds({}));

  it('do so in PostgreSQL too', PG, async () => {
    await using schema = await createTestSchema(String(PG_URL));
    await holds({ TARGET: schema.url });
  });
});
