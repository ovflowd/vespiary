// What `vespiary nodes add --ssh` asks a machine before it changes anything
// there. It runs on that machine, sent to its `node` on standard input, so it
// can import nothing but Node.js and has to start on older versions too.
import { execFileSync } from 'node:child_process';
import { accessSync, readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';

/** @import { NodeProbe, ProbeAnswer, ProbeQuestion } from './node-types.d.ts' */

/** How long the primary may take to answer the machine. */
const ANSWER_MS = 15_000;

/** What the setup script leaves to join a machine with. */
const JOIN_SCRIPT = '/usr/local/sbin/vespiary-join';

/**
 * Runs a program.
 *
 * @param {string} command - The program
 * @param {string[]} args - Its arguments
 * @returns {string | null} What it printed, or null when it failed or is
 * missing
 */
const output = (command, args) => {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
};

/**
 * Reads a file.
 *
 * @param {string} path - The file
 * @returns {string} Its text, empty when it cannot be read
 */
const read = path => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};

/**
 * Whether a path is there. Vespiary's own helper cannot be imported here.
 *
 * @param {string} path - The path
 * @returns {boolean} True when it can be reached
 */
const exists = path => {
  try {
    accessSync(path);

    return true;
  } catch {
    return false;
  }
};

/**
 * Where Vespiary keeps its data here: what the user's service says, else what
 * `init` would pick.
 *
 * @returns {string} The folder
 */
const dataFolder = () => {
  const { env } = process;
  const config = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const unit = read(join(config, 'systemd/user/vespiary.service'));
  const [, installed] =
    /^Environment="?VESPIARY_HOME=([^"\n]+)/m.exec(unit) ?? [];

  return (
    installed ??
    env.VESPIARY_HOME ??
    join(env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'vespiary')
  );
};

/**
 * A value under `cluster:` in config.yaml, in the form `init` writes it:
 * Node.js reads no YAML.
 *
 * @param {string} config - The file's text
 * @param {string} name - The setting
 * @returns {string | null} The value, or null when it is not there
 */
const clusterSetting = (config, name) => {
  const [, cluster = ''] =
    /^cluster:.*\n((?:[ \t#].*\n|\n)*)/m.exec(`${config}\n`) ?? [];
  const setting = new RegExp(
    `^\\s+${name}: *(["']?)(.+?)\\1\\s*(?: #.*)?$`,
    'm'
  );

  return setting.exec(cluster)?.[2] ?? null;
};

/**
 * What the machine has.
 *
 * @returns {NodeProbe} The facts the command decides on
 */
const look = () => {
  const { username } = userInfo();
  const home = dataFolder();
  const config = read(join(home, 'config.yaml'));
  const tokenFile = join(home, 'node-token');
  // A Vespiary that left its primary keeps the address.
  const isNode = clusterSetting(config, 'mode') === 'satellite';
  const primaryUrl = isNode ? clusterSetting(config, 'primaryUrl') : null;

  return {
    platform: process.platform,
    node: process.versions.node,
    npm: output('npm', ['--version']) !== null,
    git: output('git', ['--version']) !== null,
    user: username,
    userServices:
      output('systemctl', ['--user', 'show', '--property=Version']) !== null,
    prepared: exists(JOIN_SCRIPT),
    systemService:
      output('systemctl', [
        'show',
        '--property=LoadState',
        '--value',
        'vespiary.service',
      ]) === 'loaded',
    linger:
      output('loginctl', [
        'show-user',
        username,
        '--property=Linger',
        '--value',
      ]) === 'yes',
    home,
    installed: ['config.yaml', 'vespiary.db', 'master.key'].some(name =>
      exists(join(home, name))
    ),
    primaryUrl: primaryUrl?.replace(/\/+$/, '') ?? null,
    hasToken:
      clusterSetting(config, 'nodeToken') === `file:${tokenFile}` &&
      read(tokenFile) !== '',
    nodeId: read(join(home, 'node-id')).trim(),
    forwardPrimary: read(join(home, 'forward.primary')).trim(),
    hostKey: read('/etc/ssh/ssh_host_ed25519_key.pub')
      .trim()
      .split(' ')
      .slice(0, 2)
      .join(' '),
    codexBlocked:
      read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns').trim() ===
        '1' && !exists('/etc/apparmor.d/bwrap'),
  };
};

/**
 * The node id in an answer of `GET /cluster/info`.
 *
 * @param {string} text - The answer, which any server may have given
 * @returns {string | undefined} The id, if it has one
 */
const nodeIdIn = text => {
  try {
    return JSON.parse(text)?.nodeId;
  } catch {
    return undefined;
  }
};

/**
 * Asks the primary who it is, as `init --join` would from here.
 *
 * @param {ProbeQuestion} question - Its address, and a token or the file with
 * this node's own
 * @returns {Promise<ProbeAnswer>} The HTTP status and who answered, or why
 * nobody did
 */
const ask = async ({ url, token, tokenFile = '' }) => {
  try {
    const response = await fetch(`${url}/api/v1/cluster/info`, {
      headers: { authorization: `Bearer ${token ?? read(tokenFile).trim()}` },
      redirect: 'error',
      signal: AbortSignal.timeout(ANSWER_MS),
    });

    const text = await response.text();

    return { status: response.status, nodeId: nodeIdIn(text) };
  } catch (error) {
    const { cause, message } = /** @type {any} */ (error);

    return { error: cause?.code ?? cause?.message ?? message };
  }
};

/** @type {{ question: ProbeQuestion | null }} */
const { question } = /** @type {any} */ (globalThis);
/** @type {NodeProbe | ProbeAnswer} */
let answer;

if (question) {
  answer = await ask(question);
} else {
  answer = look();
}

process.stdout.write(`${JSON.stringify(answer)}\n`);
