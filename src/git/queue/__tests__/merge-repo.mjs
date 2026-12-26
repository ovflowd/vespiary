import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { git } from '#executor/git.mjs';

/**
 * @param {string} home - Scratch directory
 * @returns {Promise<{ source: string; run: (...args: string[]) => Promise<string>; head: string; base: string; moved: string; }>}
 */
export async function repository(home) {
  const cwd = join(home, 'remote.git');
  await mkdir(cwd);
  /**
   * @param {string[]} args - Git arguments
   * @returns {Promise<string>}
   */
  const run = async (...args) => {
    const out = await git(args, {
      cwd,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        // Signing writes temporary files, and /tmp can be read-only.
        TMPDIR: home,
        // The competing commit contains 401, which can look like an HTTP error.
        GIT_AUTHOR_DATE: '1700000044 +0000',
        GIT_COMMITTER_DATE: '1700000044 +0000',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 't@example.org',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 't@example.org',
      },
    });
    return out.trim();
  };
  await run('init', '--bare', '-b', 'main');
  const tree = await run('hash-object', '-t', 'tree', '-w', '/dev/null');
  const base = await run('commit-tree', tree, '-m', 'base');
  const head = await run('commit-tree', tree, '-p', base, '-m', 'integration');
  const moved = await run('commit-tree', tree, '-p', base, '-m', 'other');
  await run('push', cwd, `${base}:refs/heads/main`, `${head}:refs/heads/topic`);
  return { source: `file://${cwd}`, run, head, base, moved };
}
