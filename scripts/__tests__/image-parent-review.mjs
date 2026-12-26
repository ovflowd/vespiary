import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { exportReview } from '#executor/review-export.mjs';

/** @import { WrapperRun } from '#executor/types.d.ts' */

// Fed to Node in /opt/vespiary so the image supplies the production modules.
it('exports the parent commit in the runtime image', async t => {
  assert.equal(process.getuid?.(), 10001);
  const status = await readFile('/proc/self/status', 'utf8');
  assert.match(status, /^CapBnd:\s+0+$/m);
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  assert.match(status, /^Seccomp:\s+2$/m);
  await using temp = await mkdtempDisposable(join(tmpdir(), 'review-'));
  const source = join(temp.path, 'source');
  const worktree = join(temp.path, 'worktree');
  const env = { PATH: process.env.PATH, HOME: temp.path };
  /**
   * @param {string[]} args - Git arguments within this fixture
   * @returns {string}
   */
  const git = (...args) =>
    execFileSync('git', args, { env, encoding: 'utf8', timeout: 5000 }).trim();

  git('init', '--quiet', source);
  await writeFile(join(source, 'fixture.txt'), 'parent commit\n');
  git('-C', source, 'add', 'fixture.txt');
  git(
    '-C',
    source,
    '-c',
    'user.name=Review fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Parent'
  );
  const commit = git('-C', source, 'rev-parse', 'HEAD');
  git('-C', source, 'worktree', 'add', '--quiet', '--detach', worktree, commit);

  for (const [kind, root] of [
    ['repository', source],
    ['worktree', worktree],
  ]) {
    await t.test(kind, async () => {
      await writeFile(join(root, 'fixture.txt'), 'working copy\n');
      const scratch = join(temp.path, `review-${kind}`);
      const cwd = join(scratch, 'export');
      await exportReview(
        /** @type {WrapperRun} */ (
          /** @type {unknown} */ ({
            spec: { cwd, review: { root, commit } },
            files: { scratch },
            env,
          })
        )
      );
      const exported = await readFile(join(cwd, 'fixture.txt'), 'utf8');
      assert.equal(exported, 'parent commit\n');
      await writeFile(join(cwd, 'fixture.txt'), 'review copy\n');
      const unchanged = await readFile(join(root, 'fixture.txt'), 'utf8');
      assert.equal(unchanged, 'working copy\n');
    });
  }
});
