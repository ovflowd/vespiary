// Runs inside the reviewer's sandbox, under the same permissions as its tests.
// No result or command from a review is ever executed by the daemon.
import { mkdirSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { leadGroups } from '#core/process-group.mjs';
import { runCommand } from '#core/process.mjs';
import { scrubText } from '#core/scrub.mjs';

export const reproductionModuleUrl = import.meta.url;

/** @param {string} home - Scratch home of the review agent
 * @param {(string|null)[]} pins - Reviewed, previous and original base revisions */
export async function reproduce(home, [head, previous, base]) {
  const [command, ...args] = process.argv.slice(2);
  const scratch = realpathSync(join(home, '..'));
  const folder = relative(join(scratch, 'export'), process.cwd());
  if (!command || folder.split(sep).includes('..')) {
    throw new Error('Run a focused test command from the review export.');
  }
  const attempt = claim(scratch);
  leadGroups();
  /** Keep the same argument vector across revisions. Leave interpretation of
   * diagnostics to the reviewer who chose the test.
   * @param {string|null} sha - Full revision or unavailable
   * @param {string|null} [directory] - Scratch export
   * @returns {Promise<{sha:string,exit:number|null}|null>} Observed exit status */
  async function run(sha, directory = sha) {
    if (!sha || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha)) {
      return null;
    }
    const exported = directory ?? sha;
    const cwd = join(scratch, exported, folder);
    try {
      if (realpathSync(cwd) !== cwd) {
        return null;
      }
    } catch {
      return null;
    }
    const tmp = join(attempt, exported);
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    process.stderr.write(`\nTesting ${sha}\n`);
    const signal = AbortSignal.timeout(30000);
    const result = await runCommand(command, args, {
      cwd,
      env: { PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, CI: '1' },
      timeoutMs: 0,
      signal,
    });
    const diagnostic = scrubText(
      [result.stdout, result.stderr, result.error].filter(Boolean).join('\n'),
      2000
    );
    process.stderr.write(`${diagnostic}\n`);
    if (signal.aborted) {
      process.stderr.write('Timed out after 30000 ms.\n');
      return { sha, exit: null };
    }
    return { sha, exit: result.code };
  }
  const current = await run(head, 'export');
  const before = await run(previous === head ? null : previous);
  let original = before;
  if (base !== previous) {
    original = await run(base === head ? null : base);
  }
  process.stdout.write(
    JSON.stringify({
      command: [command, ...args].join(' '),
      head: current,
      previous: before,
      base: original,
    })
  );
}

/** Claim one of four attempts, including tests which time out.
 * @param {string} scratch - Attempt directory
 * @returns {string} A fresh temporary directory */
function claim(scratch) {
  for (let i = 0; i < 4; i++) {
    const path = join(scratch, `reproduction-${i}`);
    try {
      mkdirSync(path, { mode: 0o700 });
      return path;
    } catch (error) {
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'EEXIST'
      )) {
        throw error;
      }
    }
  }
  throw new Error('Review reproduction budget exhausted.');
}
