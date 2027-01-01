import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import { accountHome } from '../accounts.mjs';
import { agentStats } from '../agent-report.mjs';
import { registerDetector } from '../detector.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Detector, DetectResult } from '../types.d.ts' */

/**
 * What the fake detector finds, by provider; the rest is not installed.
 *
 * @returns {Record<string, DetectResult>} The CLIs
 */
const found = () => ({
  claude: {
    installed: true,
    version: `2.1.0${'9'.repeat(60)}`,
    authenticated: true,
    detail: 'read /home/someone/.claude',
  },
  codex: { installed: true, version: '0.180.0', authenticated: false },
  opencode: { installed: true, version: '1.0.0' },
});

/**
 * A satellite whose CLIs a fake detector finds, so none is run.
 *
 * @param {TestServices} t - Its services
 * @param {Record<string, DetectResult>} clis - What it finds
 * @returns {ModuleContext} Its context
 */
const satellite = (t, clis) => {
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      nodeId: t.nodeId,
      paths: t.paths,
      services: t.services,
      log: createLogger({ level: 'silent' }),
      config: { cluster: { mode: 'satellite', capacity: 2 } },
    })
  );
  registerDetector(
    ctx,
    /** @type {Detector} */ (
      /** @type {unknown} */ ({
        detect: async (/** @type {string} */ id) =>
          clis[id] ?? { installed: false, detail: `${id} is not on PATH` },
      })
    )
  );

  return ctx;
};

/**
 * The first report of a satellite that matches.
 *
 * @param {ModuleContext} ctx - The satellite
 * @param {(agents: Record<string, any>) => boolean} [matches] - What to wait
 * for
 * @returns {Promise<Record<string, any>>} Its entries by provider
 */
const report = async (ctx, matches = () => true) => {
  /** @type {Record<string, any>} */
  let agents = {};
  await waitUntil(() => {
    const list = agentStats(ctx).agents;
    agents = Object.fromEntries((list ?? []).map(entry => [entry.id, entry]));

    return Boolean(list) && matches(agents);
  });

  return agents;
};

for (const driver of DRIVERS) {
  describe(
    `agent report (${driver})`,
    { skip: process.platform !== 'linux' },
    () => {
      it('reports each CLI without paths, errors or a long version', async () => {
        await using t = await createTestServices({ driver });
        const ctx = satellite(t, found());

        assert.deepEqual(agentStats(ctx), {});
        const agents = await report(ctx);

        assert.deepEqual(Object.keys(agents), [
          'claude',
          'codex',
          'opencode',
          'grok',
          'copilot',
        ]);
        assert.equal(agents.claude.detected.version.length, 40);
        assert.equal(agents.claude.detected.authenticated, true);
        assert.equal(agents.codex.detected.authenticated, false);
        assert.equal(agents.opencode.detected.authenticated, undefined);
        assert.deepEqual(agents.codex.login, { needed: true });
        assert.equal(agents.grok.detected.installed, false);
        assert.doesNotMatch(JSON.stringify(agents), /home|PATH/);
      });

      it('says what its jobs would find: the accounts, then its own login', async () => {
        await using t = await createTestServices({ driver });
        const ctx = satellite(t, found());
        const { id } = await t.services.accounts.create({
          provider: 'codex',
          label: 'team',
          authKind: 'cli_login',
        });
        const { id: claude } = await t.services.accounts.create({
          provider: 'claude',
          label: 'work',
          authKind: 'cli_login',
        });

        // Accounts without a login: jobs would use them, not the CLI's own.
        const before = await report(ctx);
        assert.equal(before.codex.detected.authenticated, false);
        assert.equal(before.claude.detected.authenticated, false);

        const home = accountHome(t.paths.home, id);
        await mkdir(home, { recursive: true, mode: 0o700 });
        await writeFile(join(home, 'auth.json'), '{"made":"up"}');
        await report(ctx, agents => agents.codex.detected.authenticated);

        // Switched off by the primary: no falling back to the CLI's own login.
        await t.services.accounts.update(claude, { enabled: false });
        await t.services.kv.set('primary-accounts', claude, { at: 1 });
        const off = await report(ctx);
        assert.equal(off.claude.detected.authenticated, false);

        // One of this node's own leaves the CLI's login in use.
        await t.services.kv.delete('primary-accounts', claude);
        await report(ctx, agents => agents.claude.detected.authenticated);
      });

      it('leaves the report out when it cannot look', async () => {
        await using t = await createTestServices({ driver });
        const ctx = satellite(t, found());
        await report(ctx);

        t.services.accounts.list = async () => {
          throw new Error('the store is busy');
        };

        await waitUntil(() => agentStats(ctx).agents === undefined);
      });
    }
  );
}
