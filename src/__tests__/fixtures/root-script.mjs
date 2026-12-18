import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** @import { RootScriptOptions } from './types.d.ts' */

/**
 * A `stat` that does what a writer racing root would, by its options.
 *
 * @param {RootScriptOptions} options - What to swap or grow
 * @returns {string} The shim
 */
const statShim = ({ dir, swapDir, swapFile, growFile }) => {
  const before = swapDir
    ? `if [ ! -e ${dir}/swapped-dir ]; then\n  : >${dir}/swapped-dir\n  mv -T -- ${swapDir.dir} ${swapDir.dir}.entered\n  ln -s -- ${swapDir.to} ${swapDir.dir}\nfi\n`
    : '';
  const swap = swapFile
    ? `if [ "\${!#}" = "${swapFile.name}" ] && [ ! -e ${dir}/swapped-file ]; then\n  : >${dir}/swapped-file\n  rm -f -- "${swapFile.name}"\n  ${swapFile.to === 'fifo' ? `mkfifo -- "${swapFile.name}"` : `ln -s -- "${swapFile.to}" "${swapFile.name}"`}\nfi\n`
    : '';
  const grow = growFile
    ? `if [[ \${!#} == *"${growFile.name}" ]] && [ ! -e ${dir}/grown ]; then\n  : >${dir}/grown\n  head -c ${growFile.bytes} /dev/zero >>"\${!#}"\nfi\n`
    : '';

  return `#!/bin/bash\n${before}out=$(/usr/bin/stat "$@")\nrc=$?\nprintf '%s\\t%s\\n' "\${!#}" "$out" >>${dir}/stat.log\n${swap}${grow}[ -z "$out" ] || printf '%s\\n' "$out"\nexit $rc\n`;
};

/**
 * What `stat` answered about files whose name ends so, in the last run:
 * how a test sees, for one, the size of a copy root deleted on a refusal.
 *
 * @param {string} dir - The scratch directory of the run
 * @param {string} suffix - The end of the name
 * @returns {string[]} The answers, in order
 */
export const statAnswers = (dir, suffix) =>
  readFileSync(join(dir, 'stat.log'), 'utf8')
    .split('\n')
    .map(line => line.split('\t'))
    .filter(([name]) => name?.endsWith(suffix))
    .map(([, answer]) => answer ?? '');

/**
 * Runs one of the runner units' root scripts as this user. Shims stand in
 * for what needs root: `install` drops the owner and group, `id` answers
 * the writer's uid, `setpriv` runs its command as this user, `systemctl`
 * finds every unit inactive, and `stat` can race root as a writer would
 * and logs what it answered (`statAnswers`).
 * A script that hangs is killed after 20 seconds.
 *
 * @param {string} script - The script
 * @param {string[]} args - Its arguments
 * @param {RootScriptOptions} options - The shims' directory and behavior
 * @returns {{ status: number | null, stdout: string, stderr: string }} How
 * it ended
 */
export const runRootScript = (script, args, options) => {
  const shims = join(options.dir, 'shims');
  const uid = options.writer ?? '"$(/usr/bin/id -u)"';
  const files = {
    install: `#!/bin/bash\nargs=()\nwhile [ $# -gt 0 ]; do case $1 in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac; done\nexec /usr/bin/install "\${args[@]}"\n`,
    id: `#!/bin/bash\necho ${uid}\n`,
    setpriv:
      '#!/bin/bash\nwhile [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n',
    systemctl:
      '#!/bin/bash\n[ "$1" = show ] && [ "$2" = --property=ActiveState ] && echo inactive\nexit 0\n',
    stat: statShim(options),
  };

  mkdirSync(shims, { recursive: true });

  for (const marker of ['swapped-dir', 'swapped-file', 'grown', 'stat.log']) {
    rmSync(join(options.dir, marker), { force: true });
  }

  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(shims, name), text, { mode: 0o755 });
  }

  const result = spawnSync('bash', ['-c', script, 'x', ...args], {
    env: { PATH: `${shims}:${process.env.PATH}`, ...options.env },
    encoding: 'utf8',
    timeout: 20_000,
  });

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
};
