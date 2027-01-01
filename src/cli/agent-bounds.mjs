import { appendFile, chmod, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { writeFileAtomic } from '#core/atomic-write.mjs';
import { UNIT_METADATA_DENY } from '#core/constants.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { readTextFile } from '#core/fs.mjs';
import { runCommand } from '#core/process.mjs';

import { AGENT_USER, ETC_DIR, SYSTEM_UNIT_DIR } from './constants.mjs';
import { portRule } from './systemd.mjs';

/** @import { ServiceOptions } from './types.d.ts' */

const CRON_DENY = join(ETC_DIR, 'cron.deny');
const AT_DENY = join(ETC_DIR, 'at.deny');

/**
 * Whether adding a name to cron's list changes nothing for anybody else.
 * Without a list cron is open to every user on some distributions and to root
 * alone on others. It is asked as `nobody`, whose processes the agent user
 * cannot tamper with.
 *
 * @param {NodeJS.ProcessEnv} env - The environment the commands run in
 * @returns {Promise<boolean>} True when there is a list, or cron is open
 */
const takesCronList = async env => {
  const exists = await pathExists(CRON_DENY);
  if (exists) {
    return true;
  }

  const asked = await runCommand(
    'setpriv',
    [
      '--reuid=nobody',
      '--regid=65534',
      '--clear-groups',
      '--',
      'crontab',
      '-l',
    ],
    { env }
  );

  return asked.code === 0 || /no crontab for/i.test(asked.stderr);
};

/**
 * Adds a user to a list of users, once.
 *
 * @param {string} file - The list, one name a line
 * @param {string} user - The account
 * @returns {Promise<void>}
 */
const listUser = async (file, user) => {
  const current = await readTextFile(file);
  const text = current ?? '';
  if (text.split('\n').includes(user)) {
    return;
  }

  const start = text === '' || text.endsWith('\n') ? '' : '\n';
  await appendFile(file, `${start}${user}\n`);
  if (current === null) {
    // `crontab` ignores a list its user cannot read.
    await chmod(file, 0o644);
  }
};

/**
 * Keeps a job user from cron and `at`, so that the limits of its slice cover
 * all it starts. `at` without a list is root's alone, and a new one would open
 * it to everybody else, so none is made.
 *
 * @param {string} user - The account
 * @param {NodeJS.ProcessEnv} env - The environment the commands run in
 * @returns {Promise<string[]>} Hints for the admin
 */
const denyScheduledJobs = async (user, env) => {
  const cron = await takesCronList(env);
  if (cron) {
    await listUser(CRON_DENY, user);
  }

  const at = await pathExists(AT_DENY);
  if (at) {
    await listUser(AT_DENY, user);
  }

  const old = await runCommand('crontab', ['-l', '-u', user], { env });

  return old.code === 0
    ? [
        `${user} has a crontab, which Vespiary never makes: look at it with crontab -l -u ${user} | cat -v, remove it with crontab -r -u ${user}`,
      ]
    : [];
};

/**
 * Puts the metadata line and the daemon's port on a job user's slice, where
 * its own service manager and rootless Docker run. The first holds for what
 * starts there from then on. The port is closed to all of them at the reload,
 * except to one that already listens on it.
 *
 * @param {{ user: string, uid: string }} account - The job user
 * @param {{ env: NodeJS.ProcessEnv, port: number }} options - The environment
 * systemctl runs in, and where the daemon listens
 * @returns {Promise<string[]>} A hint about what already runs there
 */
const closeSlice = async ({ user, uid }, { env, port }) => {
  const file = join(SYSTEM_UNIT_DIR, `user-${uid}.slice.d`, 'vespiary.conf');
  const text = ['[Slice]', UNIT_METADATA_DENY, ...portRule(port), ''].join(
    '\n'
  );
  const previous = await readTextFile(file);
  if (previous === text) {
    return [];
  }

  await mkdir(dirname(file), { recursive: true, mode: 0o755 });
  await writeFileAtomic(file, text, { mode: 0o644 });

  const manager = `user@${uid}.service`;
  const running = await runCommand('systemctl', ['is-active', manager], {
    env,
  });

  const publishing = port
    ? `. Elsewhere only a container that already publishes port ${port} needs that`
    : '';

  return running.code === 0
    ? [
        `on a cloud machine, what ${user} already runs, such as its rootless Docker and containers, reaches the metadata service until systemctl restart ${manager}, which restarts them${publishing}`,
      ]
    : [];
};

/**
 * Bounds what a job user starts outside its jobs' units: its own service
 * manager and rootless Docker through its slice, and cron and `at`. Needs
 * root, and does nothing until the user exists.
 *
 * @param {string} user - The account
 * @param {{ env: NodeJS.ProcessEnv, port: number }} options - The environment
 * the commands run in, and the daemon's port
 * @returns {Promise<string[]>} Hints for the admin
 */
export const boundJobUser = async (user, { env, port }) => {
  const account = await runCommand('getent', ['passwd', user], { env });
  const uid = account.code === 0 ? account.stdout.split(':')[2] : undefined;
  if (!uid) {
    return [];
  }

  const hints = await closeSlice({ user, uid }, { env, port });

  try {
    const scheduled = await denyScheduledJobs(user, env);

    return [...hints, ...scheduled];
  } catch (error) {
    // The units still go in: without them jobs reach more, not less.
    const reason = error instanceof Error ? error.message : String(error);

    return [...hints, `could not keep ${user} from cron and at: ${reason}`];
  }
};

/**
 * @param {Pick<ServiceOptions, 'scope' | 'env' | 'listen'>} options - The
 * install
 * @returns {Promise<string[]>} Hints about the agent user
 */
export const boundAgentUser = async ({ scope, env, listen }) => {
  if (scope !== 'system') {
    return [];
  }

  const hints = await boundJobUser(AGENT_USER, { env, port: listen.port });

  return hints;
};
