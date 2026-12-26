import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { createPaths } from '#core/paths.mjs';

import { JAIL_RETRY_MS } from '../constants.mjs';
import { dropJail, JailError, useJail } from '../git-jail/index.mjs';
import { canFinish, jailBroke, sandboxProblemOf } from '../jail-health.mjs';

/** @import {TestContext} from 'node:test' */
/** @import { ExecutorRuntime } from '../types.d.ts' */

/**
 * An executor with a Git jail, as far as its health looks at one.
 *
 * @param {TestContext} t - Cleanup
 * @returns {Promise<{ runtime: ExecutorRuntime, home: string, alerts: string[], time: { now: number } }>}
 * The runtime, its home, the alerts it raised and its clock
 */
const node = async t => {
  const home = await mkdtemp(join(tmpdir(), 'jail-health-'));
  const paths = createPaths(home);
  /** @type {string[]} */
  const alerts = [];
  const time = { now: 1000 };
  const runtime = /** @type {ExecutorRuntime} */ (
    /** @type {unknown} */ ({
      paths,
      isolated: true,
      flags: { jailBroken: null, ready: true, notReady: null },
      log: { warn() {} },
      ctx: {
        nodeId: 'n_one',
        clock: { now: () => time.now },
        config: { cluster: { nodeName: 'one' } },
        services: {
          eventsLog: {
            /**
             * @param {string} _type - The event
             * @param {{ data: { text: string } }} event - What it says
             */
            append: async (_type, { data }) => {
              alerts.push(data.text);
            },
          },
        },
      },
    })
  );
  t.after(async () => {
    dropJail(paths);
    await rm(home, { recursive: true, force: true });
  });

  return { runtime, home, alerts, time };
};

it('takes a jail that cannot even be tried for one that does not work', async t => {
  const { runtime, home, alerts, time } = await node(t);
  // No folder can be made for the try, as on a full disk.
  await writeFile(join(home, 'repos'), '');
  useJail(runtime.paths, '/bin/true');
  assert.equal(sandboxProblemOf('n_one'), undefined, 'nobody tried yet');

  const ready = await canFinish(runtime);
  assert.equal(ready, false);
  assert.equal(runtime.flags.ready, false);
  assert.match(
    String(runtime.flags.notReady),
    /^Git cannot run in its sandbox: /
  );
  assert.equal(sandboxProblemOf('n_one'), runtime.flags.notReady);
  assert.equal(alerts.length, 1);

  // Nothing is tried again for each job that ended meanwhile.
  await rm(join(home, 'repos'));
  time.now += JAIL_RETRY_MS - 1;
  const still = await canFinish(runtime);
  assert.equal(still, false);
  assert.equal(alerts.length, 1);

  // A job that ended waits for Git alone, not for the node to get ready.
  time.now += 1;
  const works = await canFinish(runtime);
  assert.equal(works, true);
  assert.equal(runtime.flags.ready, false);
  assert.equal(sandboxProblemOf('n_one'), '', 'it works, and says so');
  assert.deepEqual(alerts.slice(1), ['Git runs in its sandbox again on one']);
});

it('lets a job wait for a full disk only while the jail does not work either', async t => {
  const { runtime, home } = await node(t);
  const full = Object.assign(new Error('ENOSPC: no space left on device'), {
    code: 'ENOSPC',
  });
  const refused = join(home, 'refused');
  await writeFile(
    refused,
    '#!/bin/sh\necho "bwrap: Can\'t mkdir /newroot: No space left on device" >&2\nexit 1\n',
    { mode: 0o700 }
  );
  const works = join(home, 'works');
  await writeFile(works, '#!/bin/sh\nexit 0\n', { mode: 0o700 });

  useJail(runtime.paths, works);
  for (const error of [full, new JailError('made up')]) {
    const waits = await jailBroke(runtime, error);
    assert.equal(waits, false);
  }
  assert.equal(runtime.flags.ready, true);
  assert.equal(sandboxProblemOf('n_one'), '');

  useJail(runtime.paths, refused);
  const other = await jailBroke(runtime, new Error('made up'));
  assert.equal(other, false);
  const waits = await jailBroke(runtime, full);
  assert.equal(waits, true);
  assert.match(
    String(runtime.flags.notReady),
    /No space left on device; free space on its disk$/
  );
});
