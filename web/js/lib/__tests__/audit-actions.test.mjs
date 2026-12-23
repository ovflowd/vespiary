import assert from 'node:assert/strict';
import { glob, readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { actionsReading, AUDIT_ACTIONS } from '../audit-actions.mjs';

/** An action that the source names in full. */
const LITERAL =
  /(?:\baction: |\baudit(?:Command)?\(\w+, |\n\s+action:[^`,;]*[?:]\s+)'([a-z][\w.-]*\.[\w.-]+)'/g;

/** An action put together from a name and a choice. */
const BUILT = /\baction: `([\w.-]+)\.\$\{/g;

/**
 * What the choices are, by the name before them.
 *
 * @type {Record<string, string[]>}
 */
const CHOICES = {
  approval: ['approve', 'deny', 'cancel'],
  followup: ['dismiss', 'reopen'],
  job: ['park', 'resume', 'retry'],
  'mcp-server': [
    'install',
    'remove',
    'save',
    'scope',
    'source',
    'sync',
    'hub',
    'import',
    'refresh',
    'export',
  ],
  memory: [
    'create',
    'update',
    'import',
    'pin',
    'archive',
    'restore',
    'delete',
    'approve',
    'reject',
    'merge',
  ],
  merge: [
    'add',
    'up',
    'down',
    'priority',
    'approve',
    'remove',
    'retry',
    'reconcile',
    'pause',
    'resume',
    'grant',
    'revoke',
    'automatic',
    'manual',
    'fix',
    'retry-failed',
    'remove-failed',
    'retired',
    'landed',
    'landed-equivalent',
    'not-landed',
  ],
  'messaging.channel': ['connect', 'disconnect', 'logout'],
  node: ['drain', 'undrain'],
  'node.files': ['accept', 'reject'],
  orchestrator: ['start', 'stop', 'restart'],
  'orchestrator.doctor': ['wake', 'recover', 'alert'],
  review: ['pause', 'resume', 'cancel'],
  runner: ['start', 'stop', 'drain'],
  'source.write': ['applied', 'conflict', 'failed', 'denied'],
  'updates.cluster': [
    'start',
    'pause',
    'resume',
    'cancel',
    'drain',
    'install',
    'checking',
    'healthy',
    'offline',
    'failed',
    'cancelled',
    'complete',
  ],
};

describe('the words for audited actions', () => {
  it('covers every action the daemon records', async () => {
    const actions = new Set(
      Object.entries(CHOICES).flatMap(([name, choices]) =>
        choices.map(choice => `${name}.${choice}`)
      )
    );
    const built = new Set();
    for await (const file of glob('src/**/*.mjs', {
      exclude: ['**/__tests__/**'],
    })) {
      const source = await readFile(file, 'utf8');
      for (const [, action = ''] of source.matchAll(LITERAL)) {
        actions.add(action);
      }
      for (const [, name] of source.matchAll(BUILT)) {
        built.add(name);
      }
    }
    assert.deepEqual([...built].filter(name => !CHOICES[name]).toSorted(), []);
    assert.deepEqual(
      [...actions].filter(action => !AUDIT_ACTIONS.has(action)).toSorted(),
      []
    );
  });

  it('reads as words, never as the code', () => {
    for (const [code, title] of AUDIT_ACTIONS) {
      assert.match(title, /^[A-Z][^._@{}]+$/, code);
      assert.notEqual(
        title.toLowerCase(),
        code.replaceAll(/[._-]/g, ' '),
        code
      );
    }
  });

  it('finds an action by its words and by its code', () => {
    assert.deepEqual(actionsReading('added a passkey'), ['auth.passkey.add']);
    assert.deepEqual(actionsReading('auth.passkey.add'), ['auth.passkey.add']);
    assert.deepEqual(actionsReading('Auth passkey add'), ['auth.passkey.add']);
    assert.ok(actionsReading('cancelled a job').includes('queue.cancel'));
    assert.deepEqual(actionsReading('  '), []);
    assert.deepEqual(actionsReading('nothing of the kind'), []);
  });
});
