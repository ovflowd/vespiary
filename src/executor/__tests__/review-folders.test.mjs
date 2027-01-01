import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { rebuiltHome } from '../review-folders.mjs';

const skip =
  (process.platform !== 'linux' || process.getuid?.() === 0) &&
  'needs Linux and a user whom file modes can keep out';

it(
  'builds again from the folder the user may not read, and puts back what runs',
  {
    skip,
  },
  async t => {
    const made = await mkdtemp(join(tmpdir(), 'review-folders-'));
    const root = await realpath(made);
    const user = join(root, 'user');
    const home = join(user, '.local', 'share', 'vespiary');
    const bin = join(user, '.local', 'bin');
    const tool = join(user, '.local', 'share', 'tool', 'v1');
    t.after(async () => {
      await chmod(user, 0o700);
      await rm(root, { recursive: true, force: true });
    });
    for (const dir of [home, bin, tool, join(user, 'Documents')]) {
      await mkdir(dir, { recursive: true });
    }
    await writeFile(join(tool, 'tool'), '');
    await symlink(join(tool, 'tool'), join(bin, 'tool'));
    // As an admin links a CLI for every user into /usr/local/bin.
    const system = join(root, 'system');
    const cli = join(user, 'cli', 'v1');
    for (const dir of [system, cli]) {
      await mkdir(dir, { recursive: true });
    }
    await writeFile(join(cli, 'agent'), '');
    await symlink(join(cli, 'agent'), join(system, 'agent'));
    const shortcut = join(user, 'shortcut');
    await symlink(join(user, '.local'), shortcut);
    // Passed through, not read, as the agent user finds the daemon user's home.
    await chmod(user, 0o100);

    const args = rebuiltHome(join(home, 'jobs', 'j_1', 'scratch'), [
      'sh',
      bin,
      join(user, '.nvm', 'bin', 'node'),
      '/usr/bin',
      system,
      shortcut,
    ]);

    assert.deepEqual(args.slice(0, 2), ['--tmpfs', user]);
    const bound = new Set(args.filter(arg => arg.startsWith(`${root}/`)));
    for (const path of [
      bin,
      join(user, '.local', 'share', 'tool'),
      join(user, '.nvm'),
      join(user, 'cli'),
      join(home, 'repos'),
      join(home, 'jobs', 'j_1'),
    ]) {
      assert.ok(bound.has(path), path);
    }
    // Nothing that holds Vespiary's home, and nothing a review does not run.
    for (const path of [
      join(user, '.local'),
      join(user, '.local', 'share'),
      shortcut,
      join(user, 'Documents'),
      home,
      join(home, 'accounts'),
    ]) {
      assert.ok(!bound.has(path), path);
    }
  }
);
