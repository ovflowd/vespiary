import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ownBuild } from '#core/build.mjs';
import { createLogger } from '#core/logger.mjs';
import { registerDetector } from '#providers/detector.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createSatelliteAgent } from '../satellite.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { RemoteQueueClient } from '../types.d.ts' */

describe('satellite agent', () => {
  for (const driver of DRIVERS) {
    it(`heartbeats with its agent CLIs once it has looked (${driver})`, async () => {
      await using t = await createTestServices({ driver });
      await t.services.nodes.register({
        id: t.nodeId,
        name: 'sat',
        role: 'satellite',
        version: '1',
      });
      /** @type {any[]} */
      const beats = [];
      const ctx = /** @type {ModuleContext} */ (
        /** @type {unknown} */ ({
          nodeId: t.nodeId,
          paths: t.paths,
          services: t.services,
          log: createLogger({ level: 'silent' }),
          config: {
            cluster: {
              mode: 'satellite',
              nodeName: 'sat',
              labels: [],
              capacity: 2,
              capabilities: ['agents'],
            },
            executor: { agentUser: null },
          },
        })
      );
      registerDetector(
        ctx,
        /** @type {any} */ ({
          detect: async () => ({ installed: true, version: '1.2.3' }),
        })
      );
      const client = /** @type {RemoteQueueClient} */ (
        /** @type {unknown} */ ({
          baseUrl: 'https://primary.test',
          join: async () => ({ primary: { instance: 'in_1' } }),
          nodeHeartbeat: async (/** @type {any} */ { stats }) => {
            beats.push(stats);

            return { draining: false };
          },
        })
      );
      const agent = createSatelliteAgent(ctx, { client });

      await waitUntil(async () => {
        await agent.runOnce();

        return Boolean(beats.at(-1)?.agents);
      });

      // The first heartbeat does not wait for the CLIs.
      assert.equal(beats[0].agents, undefined);
      if (process.platform === 'linux') {
        assert.deepEqual(beats.at(-1).agents[0].detected, {
          installed: true,
          version: '1.2.3',
          authenticated: undefined,
        });
      }
    });
  }

  it('says so when the primary holds other labels for it', async () => {
    /** @type {any[]} */
    const warned = [];
    const log = /** @type {any} */ ({
      child: () => log,
      info: () => {},
      debug: () => {},
      warn: (/** @type {any} */ data) => warned.push(data),
    });
    /**
     * @param {string[]} kept - The labels the primary answers with
     * @returns {Promise<void>}
     */
    const joins = async kept => {
      const ctx = /** @type {ModuleContext} */ (
        /** @type {unknown} */ ({
          nodeId: 'nd_sat',
          log,
          config: {
            cluster: { nodeName: 'sat', labels: ['big', 'gpu'], capacity: 2 },
            executor: { agentUser: null },
          },
          services: {},
        })
      );
      const client = /** @type {RemoteQueueClient} */ (
        /** @type {unknown} */ ({
          baseUrl: 'https://primary.test',
          join: async () => ({
            node: { name: 'sat', labels: kept },
            primary: { instance: 'in_1' },
          }),
        })
      );
      await createSatelliteAgent(ctx, { client }).runOnce();
    };

    await joins(['gpu', 'big']);
    assert.deepEqual(
      warned.filter(data => data.kept),
      []
    );
    await joins(['big']);

    assert.deepEqual(
      warned.filter(data => data.kept),
      [{ configured: ['big', 'gpu'], kept: ['big'] }]
    );
  });

  it('heartbeats without its job limit when it cannot work it out', async () => {
    /** @type {any[]} */
    const beats = [];
    let recording = false;
    let active = true;
    const reading = {
      provider: 'codex',
      accountId: 'account',
      label: 'Team',
      windows: [
        {
          kind: 'weekly',
          usedPercent: 30,
          observedAt: 1000,
          resetsAt: null,
          windowMinutes: 10080,
        },
      ],
    };
    const ctx = /** @type {ModuleContext} */ (
      /** @type {unknown} */ ({
        nodeId: 'nd_sat',
        log: createLogger({ level: 'silent' }),
        config: {
          cluster: {
            nodeName: 'sat',
            labels: [],
            capacity: 2,
            capabilities: ['agents'],
          },
          executor: { agentUser: null },
        },
        services: {
          usageWindows: {
            list: async () => {
              if (!recording) {
                throw new Error('the store is busy');
              }
              return active ? [reading] : [];
            },
          },
          nodes: {
            get: async () => ({
              capabilities: ['agents'],
              draining: false,
              stats: { at: 1 },
            }),
          },
          settings: {
            get: async () => {
              throw new Error('the store is busy');
            },
          },
          runners: { slotsInUse: async () => 0 },
        },
      })
    );
    const client = /** @type {RemoteQueueClient} */ (
      /** @type {unknown} */ ({
        baseUrl: 'https://primary.test',
        join: async () => ({ primary: { instance: 'in_1' } }),
        nodeHeartbeat: async (/** @type {any} */ body) => {
          beats.push(body);

          return { draining: false };
        },
      })
    );
    const agent = createSatelliteAgent(ctx, { client });

    const reached = await agent.runOnce();

    const build = await ownBuild();
    assert.equal(reached, true);
    const stats = { at: 1, build, agentUser: false, rulesProblem: null };
    assert.deepEqual(beats.slice(), [{ stats }]);

    recording = true;
    await agent.runOnce();
    assert.deepEqual(beats[1]?.stats.codexLimits, [reading]);
    active = false;
    await agent.runOnce();
    assert.deepEqual(beats[2]?.stats.codexLimits, []);
  });
});
