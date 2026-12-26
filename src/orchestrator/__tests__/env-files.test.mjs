import assert from 'node:assert/strict';
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { createOrchestratorModule } from '../index.mjs';
import { wipeLeftoverEnvFiles } from '../tmux/launch.mjs';
import { createFakeProvider, createFakeTmux } from './fixtures/fakes.mjs';

/**
 * @param {string} run - The daemon's `run` folder
 * @returns {Promise<string[]>}
 */
const envFiles = async run => {
  const names = await readdir(run);

  return names.filter(name => name.includes('.env.json'));
};

describe('environment files', () => {
  it('are gone after a start that failed', async () => {
    const tmux = createFakeTmux();
    let tries = 0;
    /** @type {string[]} */
    let during = [];
    await using daemon = await startTestDaemon({
      modules: [
        createOrchestratorModule({
          tmux: {
            ...tmux,
            newSession: async () => {
              tries += 1;
              during = await envFiles(join(daemon.home, 'run'));
              throw new Error('tmux new-session failed');
            },
          },
          getProvider: () => createFakeProvider(),
          sleep: async () => {},
          tickMs: 0,
        }),
      ],
    });
    const response = await daemon.adminFetch('/api/v1/orchestrator/start', {
      method: 'POST',
      body: {},
    });
    assert.ok(tries > 0, `never tried: ${response.status}`);
    assert.equal(during.length, 1, 'the launcher gets a file');
    const left = await envFiles(join(daemon.home, 'run'));
    assert.deepEqual(left, []);
  });

  it('from before the start are removed, others stay', async () => {
    await using dir = await tempDirectory('env-files-');
    const run = join(dir.path, 'run');
    await mkdir(run);
    const old = [
      'orchestrator-0123456789abcdef.env.json',
      'login-0123456789abcdef.env.json',
      '.orchestrator-0123456789abcdef.env.json.a1b2c3d4e5f6.tmp',
    ];
    const kept = [
      'orchestrator-fedcba9876543210.env.json',
      'vespiary.sock',
      'notes.env.json',
      'login-0123456789abcdef.env.json.bak',
    ];
    for (const name of [...old, ...kept]) {
      await writeFile(join(run, name), '{}');
    }
    const before = new Date(Date.now() - 60_000);
    for (const name of [...old, ...kept.slice(1)]) {
      await utimes(join(run, name), before, before);
    }
    // One that cannot be removed stops neither the others nor the caller.
    const odd = 'login-00ff.env.json';
    await mkdir(join(run, odd));
    await utimes(join(run, odd), before, before);
    const wiped = await wipeLeftoverEnvFiles(run, Date.now() - 1000);
    assert.deepEqual(wiped, { removed: old.length, failed: [odd] });
    const names = await readdir(run);
    assert.deepEqual(names.toSorted(), [...kept, odd].toSorted());
    const none = await wipeLeftoverEnvFiles(join(dir.path, 'none'), Date.now());
    assert.deepEqual(none, { removed: 0, failed: [] });
  });

  it('from before the start are gone once the daemon runs, which starts whatever it finds', async () => {
    const old = 'orchestrator-0a.env.json';
    const odd = Array.from({ length: 12 }, (_, i) => `login-${i}.env.json`);
    const before = new Date(Date.now() - 3_600_000);
    /** @type {string[]} */
    const lines = [];
    await using daemon = await startTestDaemon({
      log: createLogger({ destination: { write: line => lines.push(line) } }),
      modules: [
        {
          name: 'leftovers',
          rootRoutes: async (_app, { paths }) => {
            await writeFile(join(paths.run, old), '{}');
            for (const name of odd) {
              await mkdir(join(paths.run, name));
            }
            for (const name of [old, ...odd]) {
              await utimes(join(paths.run, name), before, before);
            }
          },
        },
      ],
    });
    const left = await envFiles(join(daemon.home, 'run'));
    assert.deepEqual(left.toSorted(), odd.toSorted());
    // The warning names ten, however many there are.
    const warning = lines.filter(line => line.includes('could not remove'));
    assert.equal(warning.length, 1);
    assert.match(
      warning[0] ?? '',
      /"failed":"(?:login-\d+\.env\.json, ){10}2 more"/
    );
  });
});
