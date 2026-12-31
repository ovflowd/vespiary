import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { githubInstallOptions, githubManifest } from '../install.mjs';
import { installRunner } from '../release.mjs';
import { renderSlotPrepare } from '../slot-scripts.mjs';

describe('slot-prepare', () => {
  it("copies the runner out of the daemon's cache without the daemon's own marker, which slot users may not be able to read", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vespiary-slot-prepare-'));

    try {
      const root = join(dir, 'root');
      const layout = join(dir, 'layout');
      const archive = join(dir, 'runner.tar.gz');
      const version = '2.339.1';
      const filename = `actions-runner-linux-x64-${version}.tar.gz`;
      await mkdir(join(layout, 'bin'), { recursive: true });
      await writeFile(join(layout, 'bin', 'Runner.Listener'), '#!/bin/sh\n', {
        mode: 0o755,
      });
      await writeFile(join(layout, '.hidden'), 'x\n');
      await symlink('Runner.Listener', join(layout, 'bin', 'link'));

      const packed = spawnSync('tar', ['-C', layout, '-czf', archive, '.']);
      assert.equal(packed.status, 0, String(packed.stderr));

      // As the install makes it. The kernel keeps the bit on what is extracted
      // when the daemon's user is in the slots' group, as this test's is.
      await mkdir(join(root, 'ci', 'cache'), { recursive: true });
      await chmod(join(root, 'ci', 'cache'), 0o2750);

      const bytes = await readFile(archive);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const download = {
        version,
        filename,
        sha256,
        url: `https://github.com/${filename}`,
      };
      const deps = { fetch: async () => new Response(bytes) };
      // As the daemon's unit runs it.
      const umask = process.umask(0o077);

      try {
        await installRunner(root, download, deps);
      } finally {
        process.umask(umask);
      }

      const cached = join(root, 'ci', 'cache', version);

      for (const path of [cached, join(cached, 'bin')]) {
        const { mode } = await stat(path);
        assert.equal(mode & 0o7777, 0o750, path);
      }

      const pointer = join(root, 'ci', 'cache', 'current');
      const written = await stat(pointer);
      assert.equal(written.mode & 0o777, 0o640);

      // Left owner-only by an earlier version, with this runner cached.
      await chmod(pointer, 0o600);
      await installRunner(root, download, deps);
      const repaired = await stat(pointer);
      assert.equal(repaired.mode & 0o777, 0o640);

      await chmod(join(cached, '.vespiary-sha256'), 0o000);
      await mkdir(join(root, 'ci', 'slots', '1'), { recursive: true });
      await mkdir(join(root, 'ci', 'events', '1'), { recursive: true });

      const manifest = githubManifest(
        githubInstallOptions({ maxSlots: 1, arch: 'x64', root }, null),
        null
      );
      const result = spawnSync(
        'bash',
        ['-c', renderSlotPrepare(manifest), 'slot-prepare', '1'],
        {
          env: {
            PATH: process.env.PATH,
            VESPIARY_CI_REGISTER: join(dir, 'none'),
          },
          encoding: 'utf8',
        }
      );
      assert.equal(result.status, 0, result.stderr);

      const runner = join(root, 'ci', 'slots', '1', 'runner');
      const names = await readdir(runner);
      const link = await readlink(join(runner, 'bin', 'link'));
      assert.deepEqual(names.toSorted(), ['.hidden', 'bin']);
      assert.equal(link, 'Runner.Listener');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
