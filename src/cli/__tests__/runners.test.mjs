import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';

import { createRunnersModule } from '#runners/index.mjs';
import { SQLITE_BUSY_TIMEOUT_MS } from '#store/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { restartNote } from '../commands/runners-live.mjs';
import { cli } from './fixtures/cli.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

describe('vespiary runners with a kind this Vespiary does not know', () => {
  /** @type {TestDaemon} */
  let d;

  before(async () => {
    const runners = createRunnersModule();

    d = await startTestDaemon({
      // Routes only: the reconciler would drive systemd.
      modules: [{ name: runners.name, routes: runners.routes }],
    });
    const nodes = await d.services.nodes.list();
    const pool = await d.services.runners.addPool({
      node: nodes[0]?.id ?? '',
      kind: 'claude',
      name: 'future',
      instances: 1,
      secret: 'env-secret',
    });
    // As a newer member of the cluster would have stored it: the service
    // refuses a kind it does not know.
    const db = new DatabaseSync(d.daemon.ctx.paths.db, {
      timeout: SQLITE_BUSY_TIMEOUT_MS,
    });
    db.prepare('UPDATE runner_pools SET kind = ? WHERE id = ?').run(
      'future',
      pool.id
    );
    db.close();
  });

  after(() => d.stop());

  /**
   * Runs the CLI against the test daemon.
   *
   * @param {string[]} args - The arguments
   * @returns {ReturnType<typeof cli>} The result
   */
  const run = args =>
    cli(args, { env: { VESPIARY_SOCKET: d.socket }, cwd: d.home });

  it('says a running Claude pool keeps its old environment secret until it restarts', async () => {
    const nodes = await d.services.nodes.list();
    const pool = await d.services.runners.addPool({
      node: nodes[0]?.id ?? '',
      kind: 'claude',
      name: 'rotated',
      instances: 1,
      secret: 'env-secret',
    });
    await d.services.runners.setDesired(pool.id, { desired: 'running' });

    const set = await cli(
      ['runners', 'set', 'rotated', '--secret', 'env:NEW'],
      {
        env: { VESPIARY_SOCKET: d.socket, NEW: 'new-env-secret' },
        cwd: d.home,
      }
    );
    assert.equal(set.code, 0, set.stderr);
    assert.match(
      `${set.stdout}${set.stderr}`,
      /rotated keeps its old environment secret until it restarts: vespiary runners restart rotated\n/
    );
    await d.services.runners.setDesired(pool.id, { desired: 'stopped' });
    await d.services.runners.removePool(pool.id);
  });

  it('shows the pool and removes it once stopped, as the API and the dashboard do', async () => {
    const shown = await run(['runners', 'show', 'future']);
    assert.equal(shown.code, 0, shown.stderr);

    const asked = await run(['runners', 'rm', 'future']);
    assert.notEqual(asked.code, 0);
    assert.match(asked.stderr, /does not know the kind future/);
    assert.doesNotMatch(asked.stderr, /unknown runner kind/);
    assert.doesNotMatch(asked.stderr, /stored .* stays/);

    const removed = await run(['runners', 'rm', 'future', '--yes']);
    assert.equal(removed.code, 0, removed.stderr);
    const pools = await d.services.runners.listPools();
    assert.equal(
      pools.some(pool => pool.name === 'future'),
      false
    );
  });
});

describe('the restart note of runners set', () => {
  const running = { name: 'p', desired: 'running', status: {} };

  it('names what a running pool reads only when it starts, by its kind', () => {
    const claude = { ...running, kind: 'claude' };
    assert.equal(
      restartNote(claude, { options: {} }, true),
      'p keeps its old options and environment secret until it restarts: vespiary runners restart p'
    );
    assert.equal(restartNote(claude, { mcp: false }), null, 'per session');
    assert.equal(
      restartNote({ ...running, kind: 'codex' }, { options: {}, mcp: true }),
      'p keeps its old options and MCP access until it restarts: vespiary runners restart p (it asks first, since running Codex turns end)'
    );
  });

  it('says nothing for a stopped pool, or a kind that reads its secret each time', () => {
    assert.equal(
      restartNote({ ...running, kind: 'claude', desired: 'stopped' }, {}, true),
      null
    );
    assert.equal(
      restartNote({ ...running, kind: 'github' }, { options: {} }, true),
      null
    );
  });
});
