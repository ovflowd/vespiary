import { appendFile, chmod, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { unavailable } from '#core/errors.mjs';
import { readTextFile } from '#core/fs.mjs';
import { commandFailure, minimalEnv, runCommand } from '#core/process.mjs';
import { requireOwnDir } from '#runners/own-dir.mjs';

/** @import { InstallStep } from '#runners/types.d.ts' */

/** How long one install command may take (rootless Docker setup pulls). */
const STEP_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Adds a line to a list, once.
 *
 * @param {string} path - The list, such as `/etc/cron.deny`
 * @param {string} line - The line
 * @returns {Promise<void>}
 */
const addLine = async (path, line) => {
  const current = await readTextFile(path);
  const text = current ?? '';

  if (text.split('\n').includes(line)) {
    return;
  }

  // An admin's list may end without a newline: two names would join.
  const start = text === '' || text.endsWith('\n') ? '' : '\n';

  await appendFile(path, `${start}${line}\n`, { mode: 0o644 });
};

/** Commands whose failure means the thing already exists. */
const IDEMPOTENT = new Set(['useradd', 'groupadd', 'usermod']);

/**
 * Runs an install plan as root, in directories that only root can change.
 *
 * @param {InstallStep[]} steps - The plan
 * @param {{ env: NodeJS.ProcessEnv, onStep?: (step: InstallStep) => void }}
 * options - The environment and a progress callback
 * @returns {Promise<void>}
 */
export const runRunnerInstall = async (steps, options) => {
  const env = minimalEnv(options.env);

  for (const step of steps) {
    options.onStep?.(step);

    if (step.kind === 'line') {
      await addLine(step.path, step.line);
      continue;
    }

    if (step.kind !== 'run') {
      // Also one of root's that is there already is checked.
      await requireOwnDir(
        step.kind === 'dir' && step.owner === 'root'
          ? step.path
          : dirname(step.path)
      );
    }

    if (step.kind === 'write') {
      await mkdir(dirname(step.path), { recursive: true, mode: 0o755 });
      // By a rename: a reset that runs now goes on reading the old script.
      await writeFileAtomic(step.path, step.content, { mode: step.mode });
      await chmod(step.path, step.mode);
      continue;
    }

    const argv =
      step.kind === 'dir'
        ? [
            'install',
            '-d',
            '-o',
            step.owner,
            '-g',
            step.group,
            '-m',
            step.mode.toString(8),
            step.path,
          ]
        : step.argv;
    const [command = '', ...args] = argv;
    const result = await runCommand(command, args, {
      env,
      timeoutMs: STEP_TIMEOUT_MS,
    });

    if (result.code !== 0 && !IDEMPOTENT.has(command)) {
      throw unavailable(`${argv.join(' ')}: ${commandFailure(result)}`);
    }
  }
};
