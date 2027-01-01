import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { after, describe, it } from 'node:test';

import { createPaths } from '#core/paths.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';
import { socketPath } from '#test/socket.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { LAUNCH_FILE } from '../constants.mjs';
import { withLastWords } from '../last-words.mjs';
import { checkStart, launchProblem } from '../launch-probe.mjs';
import { startBlock } from '../start-probe.mjs';

const temp = await tempDirectory('launch-probe-');
after(() => temp.remove());
const paths = createPaths(temp.path);

/**
 * @param {string} id - The job
 * @returns {Promise<ReturnType<typeof paths.job>>} A job folder with its
 * launch file
 */
const jobFolder = async id => {
  const files = paths.job(id);
  await mkdir(files.scratch, { recursive: true });
  await writeFile(`${files.dir}/${LAUNCH_FILE}`, '{}');

  return files;
};

describe('what stops every job of a node', () => {
  const skip = process.getuid?.() === 0 && 'root reads and writes all';

  it('is nothing where the job folder works, or one job alone is at fault', async () => {
    await jobFolder('fine');
    const fine = await launchProblem(temp.path, 'fine');
    const gone = await launchProblem(temp.path, 'gone');

    assert.deepEqual([fine, gone], [null, null]);
  });

  it(
    'is a launch file it may not read or a folder it may not write',
    {
      skip,
    },
    async () => {
      const closed = await jobFolder('closed');
      await chmod(`${closed.dir}/${LAUNCH_FILE}`, 0);
      const unread = await launchProblem(temp.path, 'closed');
      const still = await jobFolder('still');
      await chmod(still.dir, 0o500);
      const unwritten = await launchProblem(temp.path, 'still');
      await chmod(still.dir, 0o700);

      assert.match(String(unread), /^EACCES: .*launch\.json/);
      assert.match(String(unwritten), /^EACCES: .*\.start-/);
    }
  );

  it('names the CLIs this user does not find', async () => {
    await jobFolder('check');
    const check = await checkStart(temp.path, {
      op: 'check',
      jobId: 'check',
      env: { PATH: SYSTEM_PATH },
      commands: ['sh', 'vsp-no-such-cli', '/bin/sh'],
    });

    assert.equal(check.problem, null);
    assert.deepEqual(check.missing, ['vsp-no-such-cli']);
  });
});

describe('a wrapper that throws', () => {
  it("leaves its line in the job's stderr log, without its keys", async () => {
    const files = await jobFolder('dies');
    const run = withLastWords(async () => {
      throw new Error('EROFS: read-only file system, open pid\nand more');
    });

    await assert.rejects(
      run({ jobId: 'dies', home: temp.path, env: {} }),
      /EROFS/
    );
    const log = await readFile(files.stderr, 'utf8');
    assert.equal(log, 'vespiary: EROFS: read-only file system, open pid\n');
  });
});

describe('a launcher that does not know the try', () => {
  it('keeps no node from leasing', async t => {
    // As an older Vespiary does with a request it cannot read.
    const server = createServer(connection => connection.destroy());
    const socket = socketPath(temp.path, 'old.sock');
    server.listen(socket);
    await once(server, 'listening');
    t.after(() => server.close());
    let warned = 0;
    const runtime = {
      isolated: true,
      paths,
      isolation: { socket },
      baseEnv: {},
      flags: { launchTripped: null },
      log: { warn: () => (warned += 1) },
    };

    const block = await startBlock(/** @type {any} */ (runtime));

    assert.deepEqual([block, warned], [null, 1]);
  });
});
