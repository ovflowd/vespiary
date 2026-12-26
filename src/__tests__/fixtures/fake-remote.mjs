#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
// Stand-in for sftp, scp, ssh, ssh-keyscan and smbclient in tests: the first argument names the tool,
// the rest are its real arguments. A folder plays the server. Behaviour comes from the environment:
//   FAKE_REMOTE_DIR   the server's file system; remote paths resolve inside it
//   FAKE_HOST_KEY     "<type> <base64>" the server offers; ssh tools fail like OpenSSH unless the
//                     known_hosts file holds it under the HostKeyAlias
//   FAKE_PASSWORD     the password a password login or the Samba auth file must give
//   FAKE_REMOTE_LOG   file each call's tool, argv and environment names are appended to, as JSON lines
//   FAKE_REMOTE_FAIL  a tool name that fails with a plain error
//   FAKE_REMOTE_LOCKED a JSON list of server paths smbclient may not open, as a file another user
//                     owns or a Windows server holds open
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { tarHeader } from './tar.mjs';

/** @import { Stats } from 'node:fs' */

const [tool = '', ...args] = process.argv.slice(2);
const env = process.env;
const root = resolve(String(env.FAKE_REMOTE_DIR));

if (env.FAKE_REMOTE_LOG) {
  appendFileSync(
    env.FAKE_REMOTE_LOG,
    `${JSON.stringify({ tool, args, env: Object.keys(env).toSorted() })}\n`
  );
}

/**
 * Ends the process like the real tool would on an error.
 *
 * @param {string} message - stderr
 * @param {number} [code] - Exit code
 * @returns {never} Never returns
 */
const die = (message, code = 1) => {
  process.stderr.write(`${message}\n`);
  process.exit(code);
};

if (env.FAKE_REMOTE_FAIL === tool) {
  die(`${tool}: connection refused`, 255);
}

/**
 * A remote path inside the fake server.
 *
 * @param {string} path - The remote path
 * @returns {string} The local path
 */
const server = path => {
  const full = resolve(root, path.replace(/^\/+/u, ''));

  if (relative(root, full).startsWith('..')) {
    die(`permission denied: ${path}`);
  }

  return full;
};

/**
 * Uploads a file as sftp and scp do without `-p`: over an existing file in
 * place, which keeps its mode, owner and links; a new file gets the local
 * file's mode, less the umask.
 *
 * @param {string} from - The local file
 * @param {string} to - The server file
 * @returns {void}
 */
const upload = (from, to) => {
  const data = readFileSync(from);

  if (existsSync(to)) {
    writeFileSync(to, data);
  } else {
    writeFileSync(to, data, { mode: lstatSync(from).mode & 0o777 });
  }
};

/**
 * The value of each `-o Key=value` option. As in OpenSSH, the first value of
 * an option wins, and sftp turns `-b` into `-obatchmode yes` where it sees
 * it, so a later `BatchMode=no` is ignored.
 *
 * @returns {Record<string, string>} The options
 */
const sshOptions = () => {
  /** @type {Record<string, string>} */
  const options = {};

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-o') {
      const [key = '', ...value] = String(args[i + 1]).split('=');
      options[key] ??= value.join('=');
    } else if (tool === 'sftp' && args[i] === '-b') {
      options.BatchMode ??= 'yes';
    }
  }

  return options;
};

/**
 * Checks the pinned key and the login, as OpenSSH would.
 *
 * @returns {void}
 */
const sshLogin = () => {
  const options = sshOptions();
  const known = existsSync(options.UserKnownHostsFile ?? '')
    ? readFileSync(String(options.UserKnownHostsFile), 'utf8')
    : '';

  if (
    options.StrictHostKeyChecking !== 'yes' ||
    !known.includes(`${options.HostKeyAlias} ${env.FAKE_HOST_KEY}`)
  ) {
    die('Host key verification failed.', 255);
  }

  if (options.IdentityFile && options.IdentityFile !== 'none') {
    const key = readFileSync(options.IdentityFile, 'utf8');

    if (!key.includes('PRIVATE KEY')) {
      die('Permission denied (publickey).', 255);
    }

    return;
  }

  // BatchMode never prompts, so the askpass helper is never run.
  const askpass = options.BatchMode === 'yes' ? '' : env.SSH_ASKPASS;
  const given = askpass ? execFileSync(askpass, { encoding: 'utf8' }) : '';

  if (given.trim() !== env.FAKE_PASSWORD) {
    die('Permission denied (password).', 255);
  }
};

/**
 * Splits a command line on spaces, honouring double quotes with backslash
 * escapes (sftp), single quotes (POSIX shells), or double quotes where a
 * backslash is a path separator (smbclient).
 *
 * @param {string} line - The line
 * @param {boolean} [escapes] - Whether a backslash escapes (default true)
 * @returns {string[]} The words
 */
// A character-at-a-time tokenizer reads more plainly as one loop.
// oxlint-disable-next-line complexity
const words = (line, escapes = true) => {
  const out = [];
  let current = '';
  let quote = '';
  let started = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];

    if (quote === "'" && char === "'") {
      quote = '';
    } else if (quote === '"' && char === '"') {
      quote = '';
    } else if (escapes && quote === '"' && char === '\\') {
      current += line[++i] ?? '';
    } else if (quote) {
      current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (escapes && char === '\\') {
      current += line[++i] ?? '';
      started = true;
    } else if (char === ' ') {
      if (started || current) {
        out.push(current);
      }

      current = '';
      started = false;
    } else {
      current += char;
    }
  }

  if (started || current) {
    out.push(current);
  }

  return out;
};

/**
 * An entry's mode as `ls -l` prints it, such as `-rw-r-----`.
 *
 * @param {Stats} info - Its lstat
 * @returns {string} The mode string
 */
const modeString = info => {
  let type = '-';

  if (info.isDirectory()) {
    type = 'd';
  } else if (info.isSymbolicLink()) {
    type = 'l';
  }

  const bits = [...'rwxrwxrwx'].map((letter, index) =>
    info.mode & (0o400 >> index) ? letter : '-'
  );

  return `${type}${bits.join('')}`;
};

/**
 * One `ls -l` line for a local entry, named as given.
 *
 * @param {string} full - The local path
 * @param {string} name - The name to print
 * @param {boolean} sftp - sftp's format: `?` links, no link target
 * @returns {string} The line
 */
const longLine = (full, name, sftp) => {
  const info = lstatSync(full);
  const target =
    info.isSymbolicLink() && !sftp ? ` -> ${readlinkSync(full)}` : '';

  return `${modeString(info)}    ${sftp ? '?' : '1'} user group ${String(info.size).padStart(8)} Dec 17 12:00 ${name}${target}`;
};

/**
 * `ls -la` output for a folder: a shell's long format, or sftp's, which
 * shows `?` links, full paths and no link targets.
 *
 * @param {string} dir - The local folder
 * @param {string | null} [sftpPath] - The path sftp was asked for
 * @returns {string} The listing
 */
const longListing = (dir, sftpPath = null) => {
  const lines = ['drwxr-xr-x    2 user group     4096 Dec 17 12:00 .'];

  for (const name of readdirSync(dir).toSorted()) {
    lines.push(
      longLine(
        join(dir, name),
        sftpPath === null ? name : `${sftpPath}/${name}`,
        sftpPath !== null
      )
    );
  }

  return `${lines.join('\n')}\n`;
};

/**
 * Copies a folder as OpenSSH's `get -r` does: folders and regular files
 * only, a link or device never copied (sftp says "not a regular file").
 *
 * @param {string} from - The server folder
 * @param {string} to - The local folder
 * @returns {void}
 */
const sftpGet = (from, to) => {
  mkdirSync(to, { recursive: true });

  for (const name of readdirSync(from)) {
    const info = lstatSync(join(from, name));

    if (info.isDirectory()) {
      sftpGet(join(from, name), join(to, name));
    } else if (info.isFile()) {
      copyFileSync(join(from, name), join(to, name));
      chmodSync(join(to, name), info.mode & 0o777);
    }
  }
};

/**
 * Runs one sftp batch command; a leading `-` ignores its failure.
 *
 * @param {string} line - The command
 * @returns {void}
 */
const sftpCommand = line => {
  const lenient = line.startsWith('-');
  const [command, ...rest] = words(lenient ? line.slice(1) : line);
  const operands = rest.filter(word => !word.startsWith('-'));

  try {
    if (command === 'ls') {
      const path = operands[0] ?? '.';
      process.stdout.write(longListing(server(path), path));
    } else if (command === 'get') {
      sftpGet(server(operands[0] ?? '.'), String(operands[1]));
    } else if (command === 'chmod') {
      chmodSync(
        server(String(operands[1])),
        Number.parseInt(String(operands[0]), 8)
      );
    } else if (command === 'put') {
      upload(String(operands[0]), server(String(operands[1])));
    } else if (command === 'rename') {
      renameSync(server(String(operands[0])), server(String(operands[1])));
    } else if (command === 'rm') {
      rmSync(server(String(operands[0])));
    } else if (command === 'mkdir') {
      mkdirSync(server(String(operands[0])));
    } else {
      die(`Invalid command: ${command}`);
    }
  } catch (error) {
    if (!lenient) {
      die(`sftp: ${/** @type {Error} */ (error).message}`);
    }
  }
};

/**
 * The fake sftp: runs the `-b` batch file.
 *
 * @returns {void}
 */
const sftp = () => {
  sshLogin();
  const batch = readFileSync(String(args[args.indexOf('-b') + 1]), 'utf8');

  for (const line of batch.split('\n').filter(Boolean)) {
    process.stdout.write(`sftp> ${line}\n`);
    sftpCommand(line);
  }
};

/**
 * A `host:'path'` operand's remote path, or null for a local one.
 *
 * @param {string} operand - The operand
 * @returns {string | null} The unquoted remote path
 */
const remotePath = operand => {
  const at = operand.indexOf(':');

  return at > 0 ? (words(operand.slice(at + 1))[0] ?? '') : null;
};

/**
 * The fake scp: copies between the server and local paths.
 *
 * @returns {void}
 */
const scp = () => {
  sshLogin();

  if (!args.includes('-O')) {
    die('scp: expected the legacy protocol');
  }

  const operands = args.slice(args.indexOf('--') + 1);
  const [from = '', to = ''] = operands;
  const source = remotePath(from);
  const target = remotePath(to);

  if (target !== null && !args.includes('-r')) {
    upload(from, server(target));

    return;
  }

  cpSync(
    source === null ? from : server(source),
    target === null ? to : server(target),
    {
      recursive: args.includes('-r'),
      verbatimSymlinks: true,
    }
  );
};

/**
 * Appends a folder's entries to a tar under `prefix` (`./path` as smbclient
 * and `tar -C dir .` name them).
 *
 * @param {Buffer[]} out - The archive's blocks
 * @param {string} dir - The local folder
 * @param {string} prefix - Its path in the archive
 * @returns {void}
 */
const tarFolder = (out, dir, prefix) => {
  for (const name of readdirSync(dir).toSorted()) {
    const full = join(dir, name);
    const path = `${prefix}/${name}`;
    const info = lstatSync(full);

    if (info.isDirectory()) {
      out.push(tarHeader({ name: `${path}/`, size: 0, type: '5' }));
      tarFolder(out, full, path);
    } else if (info.isSymbolicLink()) {
      out.push(
        tarHeader({ name: path, size: 0, type: '2', link: readlinkSync(full) })
      );
    } else {
      const data = readFileSync(full);
      out.push(
        tarHeader({
          name: path,
          size: data.length,
          type: '0',
          mode: info.mode & 0o777,
        })
      );
      out.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
    }
  }
};

/**
 * A shell's `ls -la` of a folder, or `ls -ld` of each path that exists.
 *
 * @param {boolean} itself - `-d`: each path itself, not a folder's entries
 * @param {string[]} operands - The paths
 * @returns {void}
 */
const shellList = (itself, operands) => {
  if (!itself) {
    process.stdout.write(longListing(server(operands[0] ?? '.')));

    return;
  }

  for (const path of operands) {
    if (existsSync(server(path)) || isLink(server(path))) {
      process.stdout.write(`${longLine(server(path), path, false)}\n`);
    }
  }
};

/**
 * Runs one remote shell command the scp transport sends.
 *
 * @param {string[]} argv - The command's words
 * @returns {void}
 */
const shellCommand = argv => {
  // `2>/dev/null || :` after `ls -ld` only hides a missing path's message.
  const end = argv.indexOf('2>/dev/null');
  const [command, ...rest] = (end === -1 ? argv : argv.slice(0, end)).filter(
    word => !word.startsWith('LC_ALL=')
  );
  const operands = rest.filter(word => !word.startsWith('-'));

  if (command === 'ls') {
    shellList(
      rest.some(word => /^-[a-z]*d/u.test(word)),
      operands
    );
  } else if (command === 'chmod') {
    chmodSync(
      server(String(operands[1])),
      Number.parseInt(String(operands[0]), 8)
    );
  } else if (command === 'tar') {
    /** @type {Buffer[]} */
    const out = [];
    tarFolder(out, server(String(argv[argv.indexOf('-C') + 1])), '.');
    out.push(Buffer.alloc(1024));
    process.stdout.write(Buffer.concat(out));
  } else if (command === 'mkdir') {
    for (const dir of operands) {
      mkdirSync(server(dir), { recursive: true });
    }
  } else if (command === 'mv') {
    renameSync(server(String(operands[0])), server(String(operands[1])));
  } else if (command === 'rm') {
    for (const path of operands) {
      rmSync(server(path), { force: true });
    }
  } else {
    die(`sh: ${command}: not found`, 127);
  }
};

/**
 * Whether a path is a link, dangling or not.
 *
 * @param {string} path - The local path
 * @returns {boolean} True for a link
 */
const isLink = path => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * The fake ssh: runs `a && b && c` command lines.
 *
 * @returns {void}
 */
const ssh = () => {
  sshLogin();
  const line = String(args.at(-1));

  for (const part of line.split(' && ')) {
    shellCommand(words(part));
  }
};

/**
 * The fake ssh-keyscan: the configured key, plus an RSA one.
 *
 * @returns {void}
 */
const keyscan = () => {
  const host = args.at(-1);
  process.stdout.write(
    `# ${host}:22 SSH-2.0-Fake\n${host} ${env.FAKE_HOST_KEY}\n${host} ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQC7\n`
  );
};

/**
 * Whether smbclient may not open a server file (FAKE_REMOTE_LOCKED).
 *
 * @param {string} full - The local path, links and all
 * @returns {boolean} True when it is locked
 */
const isLocked = full => {
  /** @type {string[]} */
  const locked = env.FAKE_REMOTE_LOCKED
    ? JSON.parse(env.FAKE_REMOTE_LOCKED)
    : [];

  try {
    return locked.includes(relative(realpathSync(root), realpathSync(full)));
  } catch {
    return false;
  }
};

/**
 * Where a share path leads once Samba followed its links, or null when that
 * is outside the share (`wide links = no`) or nowhere.
 *
 * @param {string} full - The local path
 * @returns {string | null} The real local path
 */
const insideShare = full => {
  try {
    const real = realpathSync(full);

    return relative(realpathSync(root), real).startsWith('..') ? null : real;
  } catch {
    return null;
  }
};

/**
 * A share path as smbclient prints it: from the share's top, `\` separated.
 *
 * @param {string} base - The folder `-D` chose
 * @param {string} path - The path under it, `\` or `/` separated
 * @returns {string} `\folder\path`
 */
const dosPath = (base, path) =>
  `\\${[base, path]
    .filter(part => part && part !== '.')
    .join('\\')
    .replaceAll('/', '\\')}`;

/**
 * Appends a share folder to a tar as smbclient does: Samba follows every
 * link inside the share and hides the others, and a file it may not open is
 * left out with an error on stdout.
 *
 * @param {Buffer[]} out - The archive's blocks
 * @param {string} dir - The local folder, links followed
 * @param {{ prefix: string, base: string, path: string }} at - Its name in
 * the archive, the folder `-D` chose and its path under it
 * @returns {void}
 */
const smbTar = (out, dir, at) => {
  for (const name of readdirSync(dir).toSorted()) {
    const real = insideShare(join(dir, name));
    const path = at.path ? `${at.path}/${name}` : name;
    const named = `${at.prefix}/${name}`;

    if (real === null) {
      continue;
    }

    if (statSync(real).isDirectory()) {
      out.push(tarHeader({ name: `${named}/`, size: 0, type: '5' }));
      smbTar(out, real, { ...at, prefix: named, path });
    } else if (isLocked(real)) {
      process.stdout.write(
        `NT_STATUS_ACCESS_DENIED opening remote file ${dosPath(at.base, path)}\n`
      );
    } else {
      const data = readFileSync(real);
      out.push(
        tarHeader({ name: named, size: data.length, type: '0', mode: 0o644 })
      );
      out.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
    }
  }
};

/**
 * smbclient's `readlink`: the target of a link the path itself is, the
 * folders above it followed as the server does.
 *
 * @param {string} base - The folder `-D` chose
 * @param {string} path - The `\` path asked
 * @param {string} full - Its local path
 * @returns {void}
 */
const smbReadlink = (base, path, full) => {
  const shown = dosPath(base, path);
  const info = lstatSync(full, { throwIfNoEntry: false });

  if (!info) {
    process.stdout.write(
      `NT_STATUS_OBJECT_NAME_NOT_FOUND readlink on file ${shown}\n`
    );
  } else if (isLocked(full)) {
    process.stdout.write(`NT_STATUS_ACCESS_DENIED readlink on file ${shown}\n`);
  } else if (info.isSymbolicLink()) {
    process.stdout.write(`${shown} -> ${readlinkSync(full)}\n`);
  } else {
    process.stdout.write(
      `NT_STATUS_NOT_A_REPARSE_POINT readlink on file ${shown}\n`
    );
  }
};

/**
 * smbclient's `allinfo`, as far as Vespiary reads it: the attributes of
 * what the path leads to, links followed.
 *
 * @param {string} base - The folder `-D` chose
 * @param {string} path - The `\` path asked
 * @param {string} full - Its local path
 * @returns {void}
 */
const smbAllinfo = (base, path, full) => {
  const real = insideShare(full);

  if (real === null) {
    const status = existsSync(dirname(full))
      ? 'NT_STATUS_OBJECT_NAME_NOT_FOUND'
      : 'NT_STATUS_OBJECT_PATH_NOT_FOUND';
    process.stdout.write(
      `${status} getting alt name for ${dosPath(base, path)}\n`
    );

    return;
  }

  const folder = statSync(real).isDirectory();
  process.stdout.write(
    `altname: ${real.split('/').pop()}\ncreate_time:    Thu Dec 17 12:00:00 2026 UTC\nattributes: ${folder ? 'D (10)' : 'A (20)'}\n${folder ? '' : 'stream: [::$DATA], 1 bytes\n'}`
  );
};

/**
 * Runs one smbclient command read from stdin.
 *
 * @param {string} base - The folder `-D` chose, on the server
 * @param {string} line - The command
 * @returns {void}
 */
const smbCommand = (base, line) => {
  const [command, ...rest] = words(line, false);
  const operands = rest.filter(word => word !== '-f');
  /**
   * A share path inside the base folder.
   *
   * @param {string | undefined} path - `\` separated
   * @returns {string} The local path
   */
  const at = path => server(join(base, String(path).replaceAll('\\', '/')));

  try {
    if (command === 'ls') {
      const folder = dirname(at(operands[0]));

      for (const name of readdirSync(folder).toSorted()) {
        const real = insideShare(join(folder, name));

        if (real !== null) {
          const info = statSync(real);
          process.stdout.write(
            `  ${name.padEnd(36)} ${info.isDirectory() ? 'D' : 'A'} ${String(info.size).padStart(8)}  Thu Dec 17 12:00:00 2026\n`
          );
        }
      }
    } else if (command === 'readlink') {
      smbReadlink(base, String(operands[0]), at(operands[0]));
    } else if (command === 'allinfo') {
      smbAllinfo(base, String(operands[0]), at(operands[0]));
    } else if (command === 'pwd') {
      process.stdout.write(
        `Current directory is \\\\files.example\\docs${dosPath(base, '')}\\\n`
      );
    } else if (command === 'mkdir') {
      if (existsSync(at(operands[0]))) {
        process.stdout.write(
          'NT_STATUS_OBJECT_NAME_COLLISION making remote directory\n'
        );
      } else {
        mkdirSync(at(operands[0]));
      }
    } else if (command === 'put') {
      writeFileSync(at(operands[1]), readFileSync(String(operands[0])));
    } else if (command === 'del') {
      rmSync(at(operands[0]));
    } else if (command !== 'exit') {
      process.stdout.write(`${command}: command not found\n`);
    }
  } catch (error) {
    process.stdout.write(
      `NT_STATUS_OBJECT_NAME_NOT_FOUND ${/** @type {Error} */ (error).message}\n`
    );
  }
};

/**
 * The fake smbclient: tar mode, or commands from stdin.
 *
 * @returns {void}
 */
const smbclient = () => {
  const authFile = String(args[args.indexOf('-A') + 1]);
  const auth = readFileSync(authFile, 'utf8');

  if (!auth.includes(`password = ${env.FAKE_PASSWORD}\n`)) {
    die('session setup failed: NT_STATUS_LOGON_FAILURE');
  }

  if (!args.some(arg => /^--client-protection=(encrypt|sign)$/u.test(arg))) {
    die('expected --client-protection');
  }

  const d = args.indexOf('-D');
  const base = d === -1 ? '.' : String(args[d + 1]);
  const t = args.indexOf('-Tc');

  if (t !== -1) {
    /** @type {Buffer[]} */
    const out = [];
    // Like smbclient's clitar.c: entries are named from the share's top
    // (`./<-D folder>/name`), not from the folder `-D` moved to.
    smbTar(out, server(base), {
      prefix: base === '.' ? '.' : `./${base.replaceAll('\\', '/')}`,
      base,
      path: '',
    });
    out.push(Buffer.alloc(1024));
    writeFileSync(String(args[t + 1]), Buffer.concat(out));

    return;
  }

  const input = readFileSync(0, 'utf8');
  process.stdout.write('Try "help" to get a list of possible commands.\n');

  for (const line of input.split('\n').filter(Boolean)) {
    smbCommand(base, line);
  }
};

const TOOLS = { sftp, scp, ssh, keyscan, smbclient };
const run = TOOLS[/** @type {keyof typeof TOOLS} */ (tool)];

if (!run) {
  die(`unknown tool ${tool}`);
}

run();
