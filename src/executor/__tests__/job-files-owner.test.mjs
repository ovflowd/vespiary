/** @import {ExecJob} from '../types.d.ts' */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as files from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, mock } from 'node:test';

import { createPaths } from '#core/paths.mjs';

const { default: defaultExport, ...namedExports } = /** @type {any} */ (files);

// What the kernel answers for a hard link to a file, link or pipe of another
// user (fs.protected_hardlinks), which a job can leave in the place of a log.
// The suite runs as one user, so the call stands in for it.
mock.module('node:fs/promises', {
  defaultExport,
  namedExports: {
    ...namedExports,
    link: async () => {
      throw Object.assign(new Error('EPERM: operation not permitted, link'), {
        code: 'EPERM',
      });
    },
  },
});

const { resetAttempt } = await import('../job-files.mjs');

it("keeps the logs of the last attempt where another user's file, link or pipe is in their place", async t => {
  const home = await files.mkdtemp(join(tmpdir(), 'job-files-owner-'));
  t.after(() => files.rm(home, { recursive: true, force: true }));
  const paths = createPaths(home);
  const job = /** @type {ExecJob} */ ({ id: 'j_one' });
  const at = paths.job(job.id);
  await files.mkdir(at.dir, { recursive: true });
  await files.writeFile(join(home, 'elsewhere'), 'kept');
  await files.writeFile(at.output, 'the last attempt', { mode: 0o600 });
  await files.symlink(join(home, 'elsewhere'), at.stderr);
  execFileSync('mkfifo', [at.setup]);

  await resetAttempt(paths, job);

  const left = await files.readdir(at.dir);
  for (const log of [at.output, at.stderr, at.setup]) {
    const name = log.slice(at.dir.length + 1);
    assert.ok(!left.includes(name), `${name} is out of the way`);
    assert.ok(left.some(other => other.startsWith(`${name}.`)));
  }
  const kept = await files.readFile(join(home, 'elsewhere'), 'utf8');
  assert.equal(kept, 'kept');
  const [archive] = left.filter(name => name.startsWith('output.jsonl.'));
  const text = await files.readFile(join(at.dir, archive), 'utf8');
  assert.equal(text, 'the last attempt');
});
