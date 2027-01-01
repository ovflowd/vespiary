import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { readJson } from '#core/fs.mjs';
import { waitUntil } from '#test/wait.mjs';

import { SUPERVISOR } from '../constants.mjs';
import { requestPath } from '../system-updates.mjs';

const CLI = join(import.meta.dirname, '../../../bin/vespiary.mjs');

/** Stands in for an installed daemon that wants its request applied. */
const DAEMON = "setInterval(() => process.send('release'), 50);\n";

/**
 * Starts the supervisor of the official image over an installed release.
 *
 * @param {string} home - The data volume
 * @param {string} [daemon] - The release's program
 * @returns {Promise<{ log: () => string;
 * exitCode: () => number | null;
 * [Symbol.asyncDispose](): Promise<void>;
 * }>}
 */
const startSupervisor = async (home, daemon = DAEMON) => {
  const release = join(home, '.release-test/lib/node_modules/vespiary');
  await mkdir(join(release, 'bin'), { recursive: true });
  await writeFile(
    join(release, 'package.json'),
    JSON.stringify({ version: '999.0.0', type: 'module' })
  );
  await writeFile(join(release, 'bin/vespiary.mjs'), daemon);
  await writeFile(join(home, '.active-release'), release);

  const supervisor = spawn(process.execPath, [CLI, 'daemon'], {
    env: {
      PATH: process.env.PATH,
      VESPIARY_HOME: home,
      VESPIARY_IMAGE_SUPERVISOR: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const closed = once(supervisor, 'close');
  let log = '';
  supervisor.stderr.setEncoding('utf8').on('data', chunk => {
    log += chunk;
  });

  return {
    log: () => log,
    exitCode: () => supervisor.exitCode,
    /** Stops it and its daemon, which still write to the volume. */
    async [Symbol.asyncDispose]() {
      supervisor.kill();
      await closed;
    },
  };
};

describe(
  'the supervisor of the official image',
  { skip: process.platform === 'win32' && 'the image runs Linux' },
  () => {
    it('tells its daemon that it checks build provenance', async () => {
      await using home = await mkdtempDisposable(join(tmpdir(), 'vsp-image-'));
      const told = join(home.path, 'told');
      await using _supervisor = await startSupervisor(
        home.path,
        `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(told)}, process.env.VESPIARY_SUPERVISED);
setInterval(() => {}, 50);\n`
      );
      let said = '';

      await waitUntil(async () => {
        said = await readFile(told, 'utf8').catch(() => '');
        return said !== '';
      });
      assert.equal(said, SUPERVISOR);
    });

    for (const { what, spoil, said } of [
      {
        what: 'a request it cannot read',
        spoil: (/** @type {string} */ request) =>
          writeFile(request, '{"id":"first","vesp'),
        said: /JSON/,
      },
      {
        what: 'a result it cannot save',
        spoil: async (/** @type {string} */ request) => {
          await writeFile(request, '{"id":"first","vespiary":"none"}');
          await mkdir(`${request}.result/taken`, { recursive: true });
        },
        said: /request\.json\.result/,
      },
    ]) {
      it(`keeps its daemon after ${what}, and answers the next update`, async () => {
        await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-image-'));
        const request = requestPath(dir.path);
        await mkdir(dirname(request));
        await spoil(request);
        await using supervisor = await startSupervisor(dir.path);
        await waitUntil(() => said.test(supervisor.log()), {
          what: 'the failure',
        });

        await rm(`${request}.result`, { recursive: true, force: true });
        await writeFile(request, '{"id":"next","vespiary":"none"}');
        /** @type {{ id: string, ok: boolean, error: string } | null} */
        let result = null;
        await waitUntil(
          async () => {
            result = await readJson(`${request}.result`, null);

            return result?.id === 'next' || supervisor.exitCode() !== null;
          },
          { what: 'the next answer' }
        );
        assert.equal(supervisor.exitCode(), null, supervisor.log());
        assert.deepEqual(result, {
          id: 'next',
          ok: false,
          rolledBack: true,
          error: 'Error: Invalid release',
        });
      });
    }
  }
);
