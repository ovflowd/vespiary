import { execFileSync, spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { userInfo } from 'node:os';
import { join } from 'node:path';

import { runCommand } from '#core/process.mjs';
import { childProcPid, namespaceIds, readProc } from '#test/proc.mjs';
import { tempDirectory } from '#test/temp.mjs';

/** @import { ChildProcess } from 'node:child_process' */
/** @import { AddressInfo, Socket } from 'node:net' */

const FORWARD_SH = join(import.meta.dirname, '../../cluster/forward.sh');

/** Where distributions keep it; it only starts by its full path. */
const SSHD = ['/usr/sbin/sshd', '/usr/bin/sshd'];

/**
 * Finds a TCP port nothing listens on, below those the system hands out: it
 * must not give this one to another program before `ssh` takes it.
 *
 * @returns {Promise<number>} The port
 */
export const freePort = async () => {
  const port = randomInt(20_000, 32_000);
  const server = createServer().listen(port, '127.0.0.1');

  try {
    await once(server, 'listening');
  } catch {
    return freePort();
  }

  server.close();

  return port;
};

/**
 * Makes an SSH key without a passphrase.
 *
 * @param {string} path - Where
 * @returns {Promise<string>} The public key
 */
export const sshKey = async path => {
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path]);
  const text = await readFile(`${path}.pub`, 'utf8');

  return text.split(' ').slice(0, 2).join(' ');
};

/**
 * Starts a real sshd as the current user, without root.
 *
 * @param {string} dir - The folder of its config
 * @returns {Promise<ChildProcess | null>} It, or null when none is installed
 */
const startSshd = async dir => {
  for (const path of SSHD) {
    const child = spawn(path, ['-D', '-e', '-f', join(dir, 'sshd_config')], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    /**
     * The first thing it says.
     *
     * @returns {Promise<string>} The first line of the output.
     */
    const said = async () => {
      const [text] = await once(child.stderr, 'data');

      return String(text);
    };
    /**
     * Nothing, when it cannot be run at all.
     *
     * @returns {Promise<string>} An empty string if it cannot run.
     */
    const failed = async () => {
      await once(child, 'error');

      return '';
    };
    const started = await Promise.race([said(), failed()]);
    if (started.includes('Server listening')) {
      child.stderr.resume();

      return child;
    }
    if (started) {
      throw new Error(started);
    }
  }

  return null;
};

/**
 * The processes under a process. One that ends meanwhile has none any more.
 *
 * @param {number | undefined} pid - That process, as `/proc` numbers it
 * @returns {number[]} Their numbers there
 */
const descendants = pid =>
  readProc(`${pid}/task/${pid}/children`)
    .split(' ')
    .filter(Boolean)
    .flatMap(child => [Number(child), ...descendants(Number(child))]);

/**
 * The processes under a child of this one, as signals take them: `/proc` can
 * be of an outer PID namespace.
 *
 * @param {number} pid - The child
 * @returns {number[]} Their numbers in this namespace
 */
const sessionsOf = pid => {
  const level = namespaceIds(readProc('self/status'), 'NSpid').length - 1;

  return descendants(childProcPid(pid)).flatMap(
    child => namespaceIds(readProc(`${child}/status`), 'NSpid')[level] ?? []
  );
};

/**
 * A machine the primary can open over SSH: a real sshd on loopback that runs
 * as the current user, behind a line that can freeze without closing.
 * @returns {Promise<{ dir: string; home: string; installed: boolean; target: { host: string; port: number; user: string; hostKey: string; }; allow: (publicKey: string) => Promise<void>; useKeys: (files: string[]) => Promise<void>; move: (to: number) => Promise<void>; stop: () => Promise<void>; start: () => Promise<void>; freeze(): void; thaw(): void; [Symbol.asyncDispose]: () => Promise<void>; }>} The machine's folders and SSH target.
 */
export const startSshMachine = async () => {
  await using resources = new AsyncDisposableStack();
  const temp = await tempDirectory('vsp-ssh-');
  const dir = resources.use(temp).path;
  const home = join(dir, 'home');
  await mkdir(home);
  await copyFile(FORWARD_SH, join(home, 'forward.sh'));
  const port = await freePort();
  const hostKey = await sshKey(join(dir, 'host'));
  const keys = join(dir, 'authorized_keys');
  await writeFile(keys, '');
  /**
   * @param {string[]} files - Where it looks for keys
   * @returns {Promise<void>} Settles once the server runs with the files.
   */
  const configure = files =>
    writeFile(
      join(dir, 'sshd_config'),
      [
        'ListenAddress 127.0.0.1',
        `Port ${port}`,
        `HostKey ${dir}/host`,
        `AuthorizedKeysFile ${files.join(' ')}`,
        'PidFile none',
        'StrictModes no',
        'UsePAM no',
      ].join('\n')
    );
  await configure([keys]);
  let sshd = await startSshd(dir);

  /** Ends sshd with every session, as a reboot does. */
  const stop = async () => {
    const child = sshd;
    sshd = null;
    if (child?.pid) {
      const exited = once(child, 'exit');
      const sessions = sessionsOf(child.pid);
      child.kill();
      await exited;
      for (const pid of sessions) {
        try {
          process.kill(pid);
        } catch {
          // It ended with its connection.
        }
      }
    }
  };
  resources.defer(stop);

  let frozen = false;
  /** @type {Set<Socket>} */
  const sockets = new Set();
  /** @type {WeakSet<Socket>} Whose end the other side never hears of. */
  const lost = new WeakSet();
  const line = createServer(near => {
    const far = connect(port, '127.0.0.1');
    for (const [socket, other] of [
      [near, far],
      [far, near],
    ]) {
      sockets.add(socket);
      socket.on('data', data => {
        other.write(data);
      });
      socket.on('error', () => {});
      socket.on('close', () => {
        sockets.delete(socket);
        if (!lost.has(socket)) {
          other.destroy();
        }
      });
      if (frozen) {
        socket.pause();
      }
    }
  });
  line.listen(0, '127.0.0.1');
  await once(line, 'listening');
  resources.defer(() => {
    line.close();
    for (const socket of sockets) {
      socket.destroy();
    }
  });
  const { port: linePort } = /** @type {AddressInfo} */ (line.address());
  const lifetime = resources.move();

  return {
    dir,
    home,
    /** False where no sshd is installed. */
    installed: sshd !== null,
    /** What the primary connects to. */
    target: {
      host: '127.0.0.1',
      port: linePort,
      user: userInfo().username,
      hostKey,
    },
    /** @param {string} publicKey - A key of the primary, the only one let in */
    allow: async publicKey => {
      // Not before a test has replaced the port that the line names.
      const { authorizedKey } = await import('#cli/node-forward.mjs');
      await writeFile(keys, `${authorizedKey(publicKey, home)}\n`);
    },
    /** @param {string[]} files - Where it looks for keys from now on */
    useKeys: async files => {
      await configure(files);
      await stop();
      sshd = await startSshd(dir);
    },
    /** @param {number} to - The port of its new address */
    move: async to => {
      line.close();
      for (const socket of sockets) {
        socket.destroy();
      }
      line.listen(to, '127.0.0.1');
      await once(line, 'listening');
    },
    stop,
    start: async () => {
      sshd = await startSshd(dir);
    },
    freeze() {
      frozen = true;
      for (const socket of sockets) {
        lost.add(socket);
        socket.pause();
      }
    },
    thaw() {
      frozen = false;
      for (const socket of sockets) {
        socket.resume();
      }
    },
    [Symbol.asyncDispose]: () => lifetime.disposeAsync(),
  };
};

/**
 * Whether sshd runs commands for this user: not as root without its folder, or
 * for a user without a login shell.
 *
 * @returns {Promise<false | string>} The test's skip option
 */
export const requiresSshd = async () => {
  try {
    await using machine = await startSshMachine();
    if (!machine.installed) {
      return 'requires sshd';
    }
    const { dir, target } = machine;
    const publicKey = await sshKey(join(dir, 'key'));
    await machine.allow(publicKey);
    const options = [
      'BatchMode=yes',
      'IdentityAgent=none',
      `IdentityFile=${dir}/key`,
      'StrictHostKeyChecking=no',
      'UserKnownHostsFile=/dev/null',
      `Port=${target.port}`,
    ].flatMap(option => ['-o', option]);
    const result = await runCommand(
      'ssh',
      ['-F', '/dev/null', '-T', ...options, '--', target.host],
      { input: '' }
    );

    return result.stdout.includes('ready')
      ? false
      : `sshd runs nothing for this user: ${result.stderr}`;
  } catch (error) {
    return `requires OpenSSH: ${/** @type {Error} */ (error).message}`;
  }
};
