import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { AGENT_CLIS } from '#test/constants.mjs';

/** @import { SlotHost } from './types.d.ts' */

/** Paths of the host that a reset script must never reach from a test. */
const REAL_PATH = /(?<![\w./-])\/(?:proc|run|tmp|var|sys|etc|dev\/(?!null))/;

/**
 * The commands that stand in for root's. None of them may touch the machine
 * the test runs on: no process is ended, and the script's paths outside the
 * runners' root lead into the host's directory.
 *
 * Those that work on files do it, and log who ran them: `root`, or `user`
 * once `setpriv` changed the user. Before each of root's, a process of the
 * slot that is still there gets its turn (`survivor`). What only root may
 * write (`only-root`) is open while root's commands run. A file called
 * `of-a-container` stands for one of a subordinate id, in a directory of
 * such an id: the slot's user cannot delete it.
 *
 * @param {string} host - The host's directory
 * @returns {Record<string, string>} The scripts, by command
 */
const shims = host => {
  const say = (/** @type {string} */ name) =>
    `echo "\${AS_USER:-root} ${name} $*" >>${host}/calls`;
  const real = (/** @type {string} */ name) => `${say(name)}
[ -z "\${AS_USER:-}" ] || exec /usr/bin/${name} "$@"
[ ! -e ${host}/survivor ] || LOOKED=$(cat ${host}/looked 2>/dev/null) /usr/bin/bash ${host}/survivor
/usr/bin/chmod -R u+w ${host}/only-root
/usr/bin/${name} "$@"
rc=$?
/usr/bin/chmod -R u-w ${host}/only-root
exit $rc`;

  return {
    id: 'exec /usr/bin/id "$1"',
    setpriv:
      'while [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done\nshift\nAS_USER=user exec "$@"',
    systemctl: 'exit 0',
    pkill: 'exit 0',
    pgrep: 'exit 1',
    crontab: 'exit 0',
    chown: say('chown'),
    // Root looks at a directory of the slot before it keeps its images.
    stat: `echo yes >${host}/looked\nexec /usr/bin/stat "$@"`,
    install: `args=()\nwhile [ $# -gt 0 ]; do case $1 in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac; done\nset -- "\${args[@]}"\n${real('install')}`,
    // Root deletes in a directory closed to writing too.
    rm: `if [ -z "\${AS_USER:-}" ]; then
  for a; do if [ -d "$a" ] && [ ! -L "$a" ]; then /usr/bin/chmod -R u+rwX "$a"; fi; done
else
  for a; do shift; [ "\${a##*/}" = of-a-container ] || set -- "$@" "$a"; done
fi
${real('rm')}`,
    // Root reads a file that is closed to everybody else.
    tar: `[ -n "\${AS_USER:-}" ] || /usr/bin/chmod -R u+rX "$2"\n${real('tar')}`,
    ...Object.fromEntries(
      ['cp', 'find', 'mv', 'chmod'].map(name => [name, real(name)])
    ),
  };
};

/**
 * A make-believe host for root's reset scripts, which run as they are
 * rendered. Root and the slot's user are both this user; what tells them
 * apart is who may write in `only-root`.
 *
 * @param {string} dir - A scratch directory
 * @returns {SlotHost} The host
 */
export const createSlotHost = dir => {
  const host = join(dir, 'host');
  const bin = join(host, 'shims');

  for (const name of ['shims', 'only-root', 'shared']) {
    mkdirSync(join(host, name), { recursive: true });
  }

  for (const [name, text] of Object.entries(shims(host))) {
    writeFileSync(join(bin, name), `#!/bin/bash\n${text}\n`, { mode: 0o755 });
  }

  /**
   * A script with the host's paths in place of the machine's, or an error
   * when one is left.
   *
   * @param {string} script - The script as rendered
   * @returns {string} The script to run
   */
  const here = script => {
    const text = script
      .replaceAll(
        /(?:\/tmp )?\/var\/tmp \/dev\/shm \/dev\/mqueue/g,
        join(host, 'shared')
      )
      .replaceAll(/(?<![\w.-])\/(?=run\/(?:user|vespiary-\w+)\/)/g, `${host}/`);
    const left = REAL_PATH.exec(text.replaceAll(dir, ''));

    if (left) {
      throw new Error(
        `the script would reach ${text.replaceAll(dir, '').slice(left.index, left.index + 60)}`
      );
    }

    return text;
  };

  return {
    onlyRoot(name, text) {
      const path = join(host, 'only-root', name);

      spawnSync('/usr/bin/chmod', ['-R', 'u+w', join(host, 'only-root')]);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, text);
      spawnSync('/usr/bin/chmod', ['-R', 'u-w', join(host, 'only-root')]);

      return path;
    },
    survivor(act) {
      writeFileSync(join(host, 'survivor'), act);
    },
    open() {
      spawnSync('/usr/bin/chmod', ['-R', 'u+rwX', dir]);
    },
    run(script, args) {
      rmSync(join(host, 'calls'), { force: true });
      rmSync(join(host, 'looked'), { force: true });

      const result = spawnSync('bash', ['-c', here(script), 'x', ...args], {
        env: { PATH: `${bin}:${AGENT_CLIS}:/usr/sbin:/usr/bin:/sbin:/bin` },
        cwd: '/',
        encoding: 'utf8',
        timeout: 60_000,
      });
      const calls = existsSync(join(host, 'calls'))
        ? readFileSync(join(host, 'calls'), 'utf8').trim().split('\n')
        : [];

      return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        calls,
      };
    },
  };
};
