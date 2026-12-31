/** @import { FileHandle } from 'fs/promises' */

import { lstat, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { openNoFollow } from '#core/file-entry.mjs';
import { readTextFile } from '#core/fs.mjs';
import { createKeyedLocks, every } from '#core/schedule.mjs';
import { LOGIN_FILE_MAX_BYTES } from '#providers/constants.mjs';
import { GROK_CONFIG_FILE } from '#providers/grok/constants.mjs';
import { loginKey, parseLogin } from '#providers/login-files.mjs';
import { getProvider } from '#providers/registry.mjs';

import { ACCOUNT_DIR, FIX_ACCOUNT_DIR, STOP_POLL_MS } from './constants.mjs';
import { shareFile } from './files.mjs';
import { levelLogins } from './login-copies.mjs';

/** @import { LoginCopy, WrapperRun } from './types.d.ts' */

/**
 * Opens the directory a job's CLI keeps its login in. Jobs can write around it,
 * so on Linux its files are reached through the open directory: a link put in
 * its place would lead this process, outside the sandbox, into another account's
 * files.
 *
 * @param {string} target - The directory
 * @returns {Promise<{ handle: FileHandle; uid: number; path: string; }>}
 * The open handle, owner ID, and path usable while that handle is held.
 */
export const openTarget = async target => {
  const opened = await openNoFollow(target, 'directory');
  if (!opened) {
    throw new Error(`${target} is not a directory`);
  }

  return {
    handle: opened.handle,
    uid: opened.uid,
    path:
      process.platform === 'linux'
        ? `/proc/self/fd/${opened.handle.fd}`
        : target,
  };
};

/**
 * Stage the lent login after setup, so the provider can write its config
 * without a writable mount outside scratch. Grok also needs the generated
 * MCP config. Only login files can return through the normal lending checks.
 *
 * @param {WrapperRun} run - Current attempt
 * @returns {Promise<(ended:boolean)=>Promise<void>>} Levels the staged login
 * with the job's own copy, for the last time once the review ended
 */
export const stageReviewAccount = async ({
  files,
  env,
  adapter,
  spec,
  mode,
}) => {
  const home = join(files.dir, ACCOUNT_DIR);
  const target = await mkdtemp(join(files.scratch, 'account-'));
  const pinned = await openTarget(target);
  const logins = adapter?.loginFiles ?? [];
  const names =
    spec.provider === 'grok' ? [...logins, GROK_CONFIG_FILE] : logins;
  const shape = adapter?.storedLogin;
  /** @type {(LoginCopy & { own: string })[]} */
  const copies = [];
  for (const name of names) {
    const own = join(home, name);
    const text = await readTextFile(own, { maxBytes: LOGIN_FILE_MAX_BYTES });
    if (text !== null) {
      const path = join(pinned.path, name);
      await writeFile(path, text, { flag: 'wx', mode: 0o600 });
      if (logins.includes(name)) {
        const file = parseLogin(text, shape);
        const lent = { key: loginKey(file), owner: file.login?.owner ?? null };
        copies.push({ own, path, mode: 0o600, lent });
      }
    }
  }
  for (const key of adapter?.credentialEnv ?? []) {
    if (env[key] === home) {
      env[key] = target;
    }
  }
  return async ended => {
    try {
      const stat = await lstat(target);
      if (!stat.isDirectory() || !shape) {
        return;
      }
      for (const copy of copies) {
        copy.ended = ended;
        await levelLogins({ path: copy.own, mode }, [copy], {
          shape,
          now: Date.now(),
        });
      }
    } finally {
      if (ended) {
        await pinned.handle.close();
      }
    }
  };
};

/**
 * Keeps the login a job's CLI uses in step with the daemon's copy of it while
 * the agent runs. A review has a staged login of its own. Any other isolated
 * job's CLI writes the shared one, but closed to the daemon when it renews it.
 *
 * @param {WrapperRun} run - Current attempt
 * @returns {Promise<(() => Promise<void>) | undefined>} Ends it with one last
 * pass; undefined when the CLI uses the account's own home
 */
export const tendLogin = async run => {
  const { files, spec, adapter } = run;
  if (!spec.shared && !spec.review?.account) {
    return undefined;
  }

  const fix = spec.gate?.firstFix?.invocation;
  const fixLogins = fix ? getProvider(fix.provider).loginFiles : [];
  const shared = [
    ...(adapter?.loginFiles ?? []).map(name => join(ACCOUNT_DIR, name)),
    ...fixLogins.map(name => join(FIX_ACCOUNT_DIR, name)),
  ];
  /** @type {(ended: boolean) => Promise<void>} */
  let pass = async () => {
    for (const path of shared) {
      await shareFile(join(files.dir, path));
    }
  };
  if (spec.review?.account) {
    pass = await stageReviewAccount(run);
  }

  const locks = createKeyedLocks();
  const timer = every(
    STOP_POLL_MS,
    () => locks.run('login', () => pass(false)),
    // The next pass tries again.
    () => {}
  );

  return () => {
    clearInterval(timer);

    return locks.run('login', () => pass(true));
  };
};
