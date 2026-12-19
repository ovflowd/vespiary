import { realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';

/** @import {LaunchSpec, Supervisor} from './types.d.ts' */

/**
 * Run in the isolated wrapper before the daemon acquires push credentials.
 * @param {LaunchSpec} spec - Validated job launch
 * @param {Pick<Supervisor,'run'|'kill'|'reason'>} supervisor - Job process group
 * @param {import('node:fs/promises').FileHandle} log - Job stderr
 * @param {NodeJS.ProcessEnv} environment - Agent environment
 * @returns {Promise<string|null>} Blocking error
 */
export const runGitHooks = async (spec, supervisor, log, environment) => {
  if (!spec.prePush?.length) {
    return null;
  }
  if (!spec.shared) {
    return 'Git hooks require an isolated agent user';
  }
  const root = await realpath(spec.cwd);
  const env = { PATH: environment.PATH, HOME: environment.HOME, CI: 'true' };
  for (const hook of spec.prePush) {
    const [command, ...args] = hook.command;
    await log.write(`[pre-push] ${JSON.stringify(hook.command)}\n`);
    const cwd = await realpath(join(root, hook.cwd)).catch(() => null);
    let failed = true;
    if (cwd && !relative(root, cwd).split('/').includes('..')) {
      let expired = false;
      const timer = setTimeout(() => {
        expired = true;
        supervisor.kill();
      }, hook.timeoutSeconds * 1000);
      try {
        const result = await supervisor.run(command, args, {
          cwd,
          env,
          stdio: ['ignore', log.fd, log.fd],
        });
        failed = expired || result.code !== 0;
      } finally {
        clearTimeout(timer);
      }
    }
    if (failed) {
      const message = `pre-push ${command} failed (${hook.failure})`;
      await log.write(`[vespiary] ${message}\n`);
      if (hook.failure === 'block' || supervisor.reason !== 'exit') {
        return message;
      }
    }
  }
  return null;
};
