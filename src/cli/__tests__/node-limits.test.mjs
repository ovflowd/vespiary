import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';

import { cli } from './fixtures/cli.mjs';

/** @import { CliResult } from './fixtures/cli.mjs' */
/** @import { TestDaemon } from '#test/types.d.ts' */

const GIB = 1024 ** 3;

/** @type {TestDaemon} */
let d;

/**
 * @param {...string} args - What follows `nodes limits`
 * @returns {Promise<CliResult>} The result
 */
const limits = (...args) =>
  cli(['nodes', 'limits', ...args], { env: { VESPIARY_SOCKET: d.socket } });

/**
 * @param {...string} args - What follows `nodes limits`
 * @returns {Promise<Record<string, unknown>>} What is set afterwards
 */
const values = async (...args) => {
  const result = await limits(...args, '--json');

  assert.equal(result.code, 0, result.stderr);

  return result.json().values;
};

before(async () => {
  d = await startTestDaemon();
  await d.services.nodes.register({
    id: 'n_box',
    name: 'box',
    role: 'satellite',
    version: '0.3.0',
  });
  await d.services.nodes.heartbeat('n_box', {
    stats: {
      memory: { total: 16 * GIB },
      cpu: { cores: 4 },
      nodeLimits: {
        own: { jobs: 4 },
        inForce: { jobs: 4 },
        applied: {},
        above: [],
        isolated: false,
      },
    },
  });
});

after(() => d.stop());

describe('nodes limits', () => {
  it('changes only the values it is given', async () => {
    const set = await values('n_box', '--jobs', '2', '--memory-max', '8g');
    assert.deepEqual(set, { jobs: 2, memoryMax: '8G' });

    const more = await values('n_box', '--cores', '1.5');
    assert.deepEqual(more, { jobs: 2, memoryMax: '8G', cores: 1.5 });

    const less = await values('n_box', '--jobs', '');
    assert.deepEqual(less, { memoryMax: '8G', cores: 1.5 });

    const only = await values('n_box', '--clear', '--tasks-max', '512');
    assert.deepEqual(only, { tasksMax: 512 });

    const none = await values('n_box', '--clear');
    assert.deepEqual(none, {});
  });

  it('shows what is set beside what the node has', async () => {
    const result = await limits('n_box', '--jobs', '3');

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /jobs +3 +4 +4/);
    assert.match(result.stdout, /not taken these yet/);
  });

  it('says why a value is refused', async () => {
    const refused = await limits('n_box', '--cores', '64');
    const typo = await limits('n_box', '--cores', 'many');

    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /more than 4/);
    assert.match(typo.stderr, /must be a number/);
  });
});
