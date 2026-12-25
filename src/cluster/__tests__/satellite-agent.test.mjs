import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ownBuild } from '#core/build.mjs';
import { createLogger } from '#core/logger.mjs';

import { createSatelliteAgent } from '../satellite.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { RemoteQueueClient } from '../types.d.ts' */

describe('satellite agent', () => {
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
