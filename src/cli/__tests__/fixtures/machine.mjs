import assert from 'node:assert/strict';
import {
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { shellQuote } from '#core/shell.mjs';
import { shortDirectory, tempDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

import { which } from '../../system.mjs';
import { fakeBin } from './cli.mjs';

export const ROOT = join(import.meta.dirname, '../../../..');

/** The node id of a machine that somebody set up before. */
export const NODE_ID = 'n_elsewhere';

/** All the machine has from its system: nothing else is on its PATH. */
const SYSTEM_TOOLS = [
  'cat',
  'cp',
  'env',
  'git',
  'grep',
  'gzip',
  'id',
  'ln',
  'mkdir',
  'mktemp',
  'mv',
  'readlink',
  'rm',
  'rmdir',
  'sh',
  'sleep',
  'tar',
  'touch',
];

/**
 * The machine's npm: installs the tarball as npm would, with this checkout's
 * dependencies instead of the registry's. When the system refuses it a file it
 * ends as npm does, with 255, which is ssh's own code too.
 *
 * @param {string} dir - The machine's folder
 * @returns {string} The script's source.
 */
const npm = dir => `
[ "$1" != --version ] || { echo 11.0.0; exit; }
echo "npm $*" >> ${dir}/ran
[ ! -e ${dir}/npm-fails ] || { echo 'npm error code EPERM' >&2; exit 255; }
[ ! -e ${dir}/npm-hangs ] || { while [ -e ${dir}/npm-hangs ]; do sleep 0.1; done; exit 1; }
for tarball; do :; done
to="$4/lib/node_modules/vespiary"
mkdir -p "$to" "$4/bin"
tar -xzf "$tarball" -C "$to" --strip-components=1
[ -e "$to/node_modules" ] || ln -s ${ROOT}/node_modules "$to/node_modules"
ln -sf "$to/bin/vespiary.mjs" "$4/bin/vespiary"`;

/**
 * The machine's service manager, which really starts the daemon.
 *
 * @param {string} dir - The machine's folder
 * @param {string} socket - Private daemon socket
 * @returns {string} The script's source.
 */
const systemctl = (dir, socket) => `
case "$*" in
  '--user show'*) [ ! -e ${dir}/no-user-manager ]; exit ;;
  show*) if [ -e ${dir}/system-service ]; then echo loaded; else echo not-found; fi; exit ;;
esac
echo "systemctl $*" >> ${dir}/ran
case "$*" in
  '--user start vespiary.service' | '--user restart vespiary.service') ;;
  *) exit 0 ;;
esac
[ ! -e ${dir}/broken-service ] || { echo 'Job for vespiary.service failed' >&2; exit 1; }
[ ! -e ${dir}/dead-service ] || exit 0
if [ -e ${dir}/pid ]; then
  read -r pid < ${dir}/pid
  kill "$pid" 2>/dev/null
  while kill -0 "$pid" 2>/dev/null; do sleep 0.1; done
fi
VESPIARY_SOCKET=${shellQuote(socket)} node "$HOME/.local/bin/vespiary" daemon </dev/null >> ${dir}/daemon.log 2>&1 &
echo $! > ${dir}/pid`;

/**
 * @param {string} dir - The machine's folder
 * @returns {string} The script's source.
 */
const loginctl = dir => `
case "$1" in
  show-user) if [ -e ${dir}/linger ]; then echo yes; else echo no; fi ;;
  enable-linger)
    [ ! -e ${dir}/linger-refused ] || { echo 'Access denied' >&2; exit 1; }
    [ -e ${dir}/linger-ignored ] || touch ${dir}/linger ;;
  disable-linger) rm ${dir}/linger ;;
esac
[ "$1" = show-user ] || echo "loginctl $*" >> ${dir}/ran`;

/**
 * What sshd does with a command: runs it in a shell as the user, with nothing
 * of the caller's environment.
 *
 * @param {string} dir - The machine's folder
 * @returns {string} The script's source.
 */
export const session = dir => `
cd ${dir}/home
exec env -i HOME=${dir}/home PATH=${dir}/bin TMPDIR=${dir}/tmp VESPIARY_LISTEN_PORT=0 sh -c "$command"`;

/**
 * An ssh that keeps what `ps` would show, then runs the command on the machine.
 * It takes the whole probe before anything can fail: a real one never ends so
 * fast that sending the probe fails first and hides why.
 *
 * @param {string} dir - The machine's folder
 * @returns {string} The script's source.
 */
const fakeSsh = dir => `
echo "ssh $*" >> ${dir}/ps
while [ "$1" != -- ]; do
  [ "$1" != -O ] || { echo closed >> ${dir}/ran; exit 0; }
  shift
done
command=$3
case "$command" in 'node '*) cat > ${dir}/probe; exec < ${dir}/probe ;; esac
[ ! -e ${dir}/unreachable ] || { echo "$2: Permission denied (publickey)." >&2; exit 255; }
case "$command" in *'npm install'*)
  [ ! -e ${dir}/drops ] || exit 255
  [ ! -e ${dir}/drops-later ] || { cat > /dev/null; exit 255; } ;;
esac
${session(dir)}`;

/**
 * @param {string} path - A file
 * @returns {Promise<string>} Its text, empty when there is none
 */
const readOr = async path => {
  try {
    const text = await readFile(path, 'utf8');
    return text;
  } catch {
    return '';
  }
};

/**
 * A new Linux machine with Node.js and npm, and a person's terminal whose
 * `ssh` reaches it.
 *
 * @param {{ ssh?: (dir: string) => Promise<string>, tarball?: string }} [options]
 * - Makes the terminal's ssh script from the machine's folder, and what its
 * `npm pack` gives, to save the seconds a real one takes
 * @returns {Promise<{ dir: string; home: string; data: string; bin: string; env: { HOME: string; PATH: string; npm_config_cache: string; npm_config_offline: string; }; installed: string; has: (name: string) => Promise<void>; repair: (name: string) => Promise<void>; record: (name: string) => Promise<string>; files: () => Promise<Record<string, string>>; setUp(config: string, folder?: string): Promise<void>; [Symbol.asyncDispose]: () => Promise<void>; }>} The machine's folders, environment and controls.
 */
export const newMachine = async ({ ssh, tarball } = {}) => {
  await using resources = new AsyncDisposableStack();
  const temp = await tempDirectory('vsp-machine-');
  const dir = resources.use(temp).path;
  const home = join(dir, 'home');
  const data = join(home, '.local/share/vespiary');
  await mkdir(home);
  await mkdir(join(dir, 'tmp'));
  // The full data path can exceed the Unix socket limit in a job.
  const parent = await shortDirectory(dir, resources);
  const socket = join(parent, 'node.sock');
  const bin = await fakeBin(dir, {
    npm: npm(dir),
    systemctl: systemctl(dir, socket),
    loginctl: loginctl(dir),
  });

  for (const tool of SYSTEM_TOOLS) {
    const path = await which(tool, process.env);
    await symlink(String(path), join(bin, tool));
  }

  await symlink(process.execPath, join(bin, 'node'));
  let script = fakeSsh(dir);
  if (ssh) {
    script = await ssh(dir);
  }
  const terminal = await fakeBin(join(dir, 'terminal'), {
    ssh: script,
    ...(tarball ? { npm: `cp ${tarball} "$4"` } : {}),
  });

  resources.defer(async () => {
    const text = await readOr(join(dir, 'pid'));
    const pid = Number(text);
    if (pid && running(pid)) {
      process.kill(pid);
      await waitUntil(() => !running(pid));
    }
  });
  const lifetime = resources.move();

  return {
    dir,
    home,
    data,
    bin,
    env: {
      HOME: join(dir, 'terminal'),
      PATH: `${terminal}:${process.env.PATH}`,
      npm_config_cache: join(dir, 'terminal/npm'),
      npm_config_offline: 'true',
    },
    installed: join(home, '.local/lib/node_modules/vespiary'),
    /**
     * @param {string} name - Something wrong with the machine
     * @returns {Promise<void>} Settles once the file is written.
     */
    has: name => writeFile(join(dir, name), ''),
    /**
     * @param {string} name - What was wrong
     * @returns {Promise<void>} Settles once the file is removed.
     */
    repair: name => rm(join(dir, name)),
    /**
     * @param {string} name - A record of the fakes
     * @returns {Promise<string>} The recorded text.
     */
    record: name => readOr(join(dir, name)),
    /**
     * Every file in its home, with its text.
     *
     * @returns {Promise<Record<string, string>>} The text of each file by path.
     */
    files: async () => {
      const entries = await readdir(home, {
        recursive: true,
        withFileTypes: true,
      });
      /** @type {Record<string, string>} */
      const files = {};
      for (const entry of entries.filter(item => !item.isDirectory())) {
        const path = join(entry.parentPath, entry.name);
        files[path] = 'link';
        if (entry.isFile()) {
          files[path] = await readFile(path, 'utf8');
        }
      }
      return files;
    },
    /**
     * Puts a Vespiary there that somebody set up before.
     *
     * @param {string} config - Its config.yaml
     * @param {string} [folder] - Where it keeps its data
     */
    async setUp(config, folder = data) {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'config.yaml'), config);
      await writeFile(join(folder, 'node-id'), `${NODE_ID}\n`);
    },
    [Symbol.asyncDispose]: () => lifetime.disposeAsync(),
  };
};

/**
 * @param {number} pid - A process
 * @returns {boolean} Whether the process is alive.
 */
const running = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** @typedef {Awaited<ReturnType<typeof newMachine>>} FakeMachine */

/**
 * Another program on the machine, in place of one it has.
 *
 * @param {FakeMachine} machine - The machine
 * @param {string} name - The program
 * @param {string} script - What it does instead
 */
export const replace = async (machine, name, script) => {
  await rm(join(machine.bin, name));
  await fakeBin(machine.dir, { [name]: script });
};

/**
 * A machine about which the probe finds something else.
 *
 * @param {FakeMachine} machine - The machine
 * @param {string} edit - The sed script that changes the probe
 */
export const probeFinds = async (machine, edit) => {
  const sed = await which('sed', process.env);
  await replace(
    machine,
    'node',
    `case "$1" in
  --input-type*) ${sed} ${shellQuote(edit)} | ${process.execPath} "$@" ;;
  *) exec ${process.execPath} "$@" ;;
esac`
  );
};

/**
 * Compares the files in its home without `deepEqual`: were there a whole
 * package too many, its diff would take gigabytes.
 *
 * @param {FakeMachine} machine - The machine
 * @param {Record<string, string>} had - The files it had
 */
export const assertUntouched = async (machine, had) => {
  const files = await machine.files();
  const changed = [...Object.keys(had), ...Object.keys(files)].filter(
    path => files[path] !== had[path]
  );
  assert.equal(changed.length, 0, `changed: ${changed.slice(0, 5)}`);
};
