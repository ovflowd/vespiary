import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { runCommand } from '#core/process.mjs';
import { SYSTEM_POOL } from '#executor/pool/cgroup.mjs';
import { tempDirectory } from '#test/temp.mjs';

import {
  MEMORY_SERVICE_UNIT,
  readInstalledCapacity,
  renderCapacityUnits,
} from '../capacity-units.mjs';

const UNIT = 'vespiary-agent@1.service';

/**
 * Runs the installed controller against a folder instead of the job slice.
 *
 * @param {string} pool - The folder
 * @param {string} line - The request
 * @returns {ReturnType<typeof runCommand>} What it did
 */
const control = (pool, line) => {
  const service = renderCapacityUnits('vespiary')[MEMORY_SERVICE_UNIT];
  const [, command = ''] = /^ExecStart=.* -c "(.*)"$/m.exec(service) ?? [];
  const script = command.replaceAll(/\\(.)|\$\$|%%/g, (match, escaped) =>
    escaped === 'n' ? '\n' : (escaped ?? match[0])
  );
  return runCommand(
    '/bin/bash',
    ['-c', script.replace(`pool=${SYSTEM_POOL}`, `pool='${pool}'`)],
    { input: `${line}\n`, timeoutMs: 10_000 }
  );
};

it('answers without failing where a job has no CPU controllers', async () => {
  await using pool = await tempDirectory('vsp-pool-');
  await mkdir(join(pool.path, UNIT));
  for (const request of [`cpu ${UNIT} 150 -`, `affinity ${UNIT} 0-1 -`]) {
    const { code, stdout, stderr } = await control(pool.path, request);
    assert.deepEqual(
      { code, stdout, stderr },
      { code: 0, stdout: 'unavailable\n', stderr: '' }
    );
  }
});

it('tightens a CPU quota and sets affinity where there are', async () => {
  await using pool = await tempDirectory('vsp-pool-');
  const dir = join(pool.path, UNIT);
  await mkdir(dir);
  await writeFile(join(dir, 'cpu.max'), 'max 100000\n');
  await writeFile(join(dir, 'cpuset.cpus'), '\n');
  for (const request of [
    `cpu ${UNIT} 150 -`,
    `cpu ${UNIT} 400 -`,
    `affinity ${UNIT} 0-1 -`,
  ]) {
    const { stdout } = await control(pool.path, request);
    assert.equal(stdout, 'ok\n', request);
  }
  const quota = await readFile(join(dir, 'cpu.max'), 'utf8');
  assert.equal(quota, '150000 100000\n');
  const cpus = await readFile(join(dir, 'cpuset.cpus'), 'utf8');
  assert.equal(cpus, '0-1\n');
});

it('installs units with what the dashboard set for the node', async () => {
  /** @type {Record<string, unknown>} */
  const answers = {
    '/cluster/info': { nodeId: 'n_1' },
    '/nodes/n_1/limits': { values: { maxTotal: '2G', memoryMax: '1G' } },
  };
  const client = /** @type {any} */ ({
    request: (/** @type {string} */ _method, /** @type {string} */ path) =>
      Promise.resolve(answers[path] ?? null),
  });
  const set = await readInstalledCapacity(client, undefined);
  assert.equal(set.limits.memoryMax, '1G');
  assert.equal(set.poolMax, '2G');

  // Root writes no unit with what the node itself refuses.
  answers['/nodes/n_1/limits'] = { values: { maxTotal: '999999G' } };
  const refused = await readInstalledCapacity(client, undefined);
  assert.equal(refused.poolMax, '75%');

  delete answers['/nodes/n_1/limits'];
  const own = await readInstalledCapacity(client, undefined);
  assert.equal(own.limits.memoryMax, null);
  assert.equal(own.poolMax, '75%');
});
