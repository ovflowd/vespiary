import { mkdtempDisposable, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { FORWARD_PORT } from '#cluster/constants.mjs';
import { isForwardUrl, strangerOn } from '#cluster/forward-port.mjs';
import { conflict, invalid, unavailable } from '#core/errors.mjs';
import {
  commandFailure,
  currentUserName,
  npmEnv,
  runCommand,
} from '#core/process.mjs';
import { scrubText } from '#core/scrub.mjs';
import { CLI_ENTRY, shellJoin, shellQuote } from '#core/shell.mjs';

import { INSTALL_TIMEOUT_MS, MIN_NODE_VERSION } from './constants.mjs';
import { nodeVersionOk } from './doctor/environment.mjs';

/** @import { VespiaryError } from '#core/errors.mjs' */
/** @import { CommandResult } from '#core/types.d.ts' */
/**
 * @import {
 *   Machine,
 *   NodeProbe,
 *   ProbeAnswer,
 *   ProbeQuestion,
 * } from './node-types.d.ts'
 */
/** @import { CommandContext } from './types.d.ts' */

/** ssh's own exit code when it could not connect, or lost the connection. */
const SSH_FAILED = 255;

/** How much of a failed command's output an error repeats. */
const DETAIL_CHARS = 2000;

/** How long taking a change back may hold up the error it is for. */
const UNDO_TIMEOUT_MS = 30_000;

const PROBE = join(import.meta.dirname, 'node-probe.mjs');

/** What the setup script leaves to join a machine with. */
const JOIN_SCRIPT = '/usr/local/sbin/vespiary-join';

/** For errors after the first change: what is there does no harm. */
export const AGAIN = 'Once that is fixed, run the same command again';

const LINGER_ON =
  'loginctl enable-linger && [ "$(loginctl show-user "$(id -un)" --property=Linger --value)" = yes ]';

/**
 * Makes a command run as the user of the daemon on a machine that the setup
 * script made, from a folder that user can open.
 */
const AS_DAEMON =
  'cd / && sudo -n runuser -u vespiary -- env HOME=/var/lib/vespiary VESPIARY_HOME=/var/lib/vespiary';

/**
 * Installs the tarball on standard input, without root. It reads all of it
 * also when it fails before that: else ssh fails to send the rest, and that
 * hides why. It does not end with npm's own code, which can be ssh's 255.
 */
const INSTALL = `dir=$(mktemp -d) &&
  cat > "$dir/vespiary.tgz" &&
  npm install --global --prefix "$HOME/.local" --no-fund --no-audit "$dir/vespiary.tgz"
code=$?
cat > /dev/null
[ -z "$dir" ] || { rm -f "$dir/vespiary.tgz"; rmdir "$dir"; }
[ $code -eq 0 ]`;

/**
 * Why a command failed, short and without credentials.
 *
 * @param {CommandResult} result - The failed command
 * @returns {string} The reason
 */
export const reasonOf = result =>
  scrubText(commandFailure(result), DETAIL_CHARS);

/**
 * Opens one SSH connection for every step, so a passphrase is asked for once.
 * It is the user's own `ssh`, with their config, keys and known hosts, but not
 * what that config adds to a session: jobs on a node run as the same user and
 * could use their agent or display, and a forward ends with this connection.
 *
 * @param {CommandContext} ctx - The command context
 * @param {string} host - The machine
 * @param {AbortSignal} signal - Aborts on Ctrl-C
 * @returns {Promise<Machine & AsyncDisposable>} The machine
 */
export const openMachine = async (ctx, host, signal) => {
  const dir = await mkdtempDisposable(join(tmpdir(), 'vespiary-ssh-'));
  const shared = [
    'ControlMaster=auto',
    'ControlPersist=60',
    `ControlPath=${join(dir.path, 'ssh')}`,
    'ForwardAgent=no',
    'ForwardX11=no',
    'ClearAllForwardings=yes',
    'RemoteCommand=none',
  ].flatMap(option => ['-o', option]);
  const options = { env: ctx.io.env, timeoutMs: INSTALL_TIMEOUT_MS };

  /**
   * The arguments that run a command there.
   *
   * @param {string} command - The command
   * @returns {string[]} The arguments of `ssh`
   */
  const session = command => ['-T', ...shared, '--', host, command];

  let opened = false;

  /** @type {Machine['run']} */
  const run = async (command, input = '') => {
    const result = await runCommand('ssh', session(command), {
      ...options,
      input,
      signal,
    });

    signal.throwIfAborted();

    const lost = result.code === SSH_FAILED;

    if ((lost && !opened) || result.errorCode === 'ENOENT') {
      throw unavailable(
        `cannot open ${host} over SSH as ${currentUserName()}: ${reasonOf(result)}. \`${shellJoin(['ssh', host])}\` has to work in this terminal first`
      );
    }

    if (lost || result.code === null) {
      const reason = reasonOf(result);
      const why = lost ? `the connection was lost (${reason})` : reason;

      throw unavailable(`a step on ${host} did not finish: ${why}. ${AGAIN}`);
    }

    opened = true;

    return result;
  };

  /** @type {Machine['undo']} */
  const undo = async command => {
    await runCommand('ssh', session(command), {
      ...options,
      timeoutMs: UNDO_TIMEOUT_MS,
    });
  };

  /** @type {Machine['close']} */
  const close = async () => {
    await runCommand('ssh', [...shared, '-O', 'exit', '--', host], options);
  };

  return {
    host,
    run,
    undo,
    close,
    /**
     * Ends the connection and removes its socket's folder.
     *
     * @returns {Promise<void>}
     */
    async [Symbol.asyncDispose]() {
      await close();
      await dir.remove();
    },
  };
};

/**
 * Runs the probe on the machine.
 *
 * @param {Machine} machine - The machine
 * @param {ProbeQuestion | null} [question] - A primary to ask from there;
 * without one it looks at the machine
 * @returns {Promise<any>} Its answer
 */
export const probe = async ({ host, run }, question = null) => {
  const script = await readFile(PROBE, 'utf8');
  const result = await run(
    'node --input-type=module -',
    `globalThis.question = ${JSON.stringify(question)};\n${script}`
  );

  if (result.code !== 0) {
    throw invalid(
      `${host} needs Node.js ${MIN_NODE_VERSION.join('.')} or later and npm, where \`${shellJoin(['ssh', host, 'node --version'])}\` finds them: ${reasonOf(result)}`
    );
  }

  // Shell startup files may print something first.
  return JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '');
};

/**
 * Looks at the machine as the user its daemon runs as: whoever signs in, or
 * `vespiary` on a machine that the script of `nodes add --script` set up.
 *
 * @param {Machine} machine - The machine
 * @returns {Promise<{ facts: NodeProbe, daemon: Machine }>} What it has, and
 * the machine as that user
 */
export const lookAt = async machine => {
  /** @type {NodeProbe} */
  const facts = await probe(machine);

  if (!facts.prepared) {
    return { facts, daemon: machine };
  }

  const { host, run, undo } = machine;
  const root = await run('sudo -n true');

  if (root.code !== 0) {
    throw invalid(
      `the script of \`nodes add --script\` set ${host} up, so this needs root there, and sudo has to work for ${facts.user} without a password: ${reasonOf(root)}`
    );
  }

  /** @type {Machine} */
  const daemon = {
    ...machine,
    /**
     * Runs a command as the user of the daemon.
     *
     * @param {string} command - The command
     * @param {string | Uint8Array} [input] - What it reads
     * @returns {Promise<CommandResult>} How it ended
     */
    run: (command, input) => run(`${AS_DAEMON} ${command}`, input),
    /**
     * Takes something back as the user of the daemon.
     *
     * @param {string} command - The command
     * @returns {Promise<void>}
     */
    undo: command => undo(`${AS_DAEMON} ${command}`),
  };
  /** @type {NodeProbe} */
  const own = await probe(daemon);

  return { facts: own, daemon };
};

/**
 * Throws when the machine cannot become a node this way.
 *
 * @param {string} host - The machine
 * @param {NodeProbe} facts - What it has
 * @returns {void}
 */
export const checkMachine = (host, facts) => {
  if (facts.platform !== 'linux') {
    throw invalid(
      `${host} runs ${facts.platform}: this sets up Linux machines only. For another one, use the command of \`vespiary nodes add\` without --ssh`
    );
  }

  if (!nodeVersionOk(facts.node)) {
    throw invalid(
      `${host} has Node.js ${facts.node}: Vespiary needs ${MIN_NODE_VERSION.join('.')} or later there`
    );
  }

  if (!facts.npm) {
    throw invalid(`${host} has no npm, which installs Vespiary there`);
  }

  if (!facts.git) {
    throw invalid(`${host} has no git, which a node needs for its jobs`);
  }

  if (facts.systemService && !facts.prepared) {
    throw conflict(
      `Vespiary runs on ${host} as a system service, which this cannot change without root. Update it there`
    );
  }

  if (!facts.userServices && !facts.prepared) {
    throw invalid(
      `${facts.user} has no systemd user services on ${host}, which keep the node running`
    );
  }

  if (facts.installed && !facts.primaryUrl) {
    throw conflict(
      `${host} has a Vespiary of its own in ${facts.home}, which joining would end`
    );
  }
};

/**
 * The error for an address where something else than this primary answers.
 *
 * @param {string} host - The machine
 * @param {string} url - The address
 * @returns {VespiaryError} The error
 */
export const wrongAddress = (host, url) =>
  unavailable(
    `what answers ${host} at ${url} is not this primary. Give the right address with --join-url`
  );

/**
 * Who answers the machine at a primary's address, asked from there. A status
 * proves nothing, any server can give one: this primary is known by its node
 * id. The end of an SSH connection is asked only while it is that.
 *
 * @param {Machine} machine - The machine
 * @param {ProbeQuestion} question - The address and the token
 * @param {string[]} members - The nodes that are this primary
 * @returns {Promise<ProbeAnswer & { ours: boolean }>} The answer, and whether
 * this primary gave it and took the token
 */
export const askPrimary = async (machine, question, members) => {
  if (isForwardUrl(question.url)) {
    const { stdout } = await machine.run(
      'sh',
      'echo "uid $(id -u)"; cat /proc/net/tcp /proc/net/tcp6'
    );
    const own = Number(/^uid (\d+)$/m.exec(stdout)?.[1]);

    if (strangerOn(stdout, own) !== undefined) {
      const error = `another user there has port ${FORWARD_PORT}`;

      return { error, ours: false };
    }
  }

  /** @type {ProbeAnswer} */
  const answer = await probe(machine, question);
  const { status, nodeId = '' } = answer;

  return { ...answer, ours: status === 200 && members.includes(nodeId) };
};

/**
 * Whether this primary lets the machine in at an address, tried from there.
 *
 * @param {Machine} machine - The machine
 * @param {ProbeQuestion} primary - The address and the token
 * @param {string[]} members - The nodes that are this primary
 * @returns {Promise<boolean>} False when what answers refuses the token
 */
export const letsIn = async (machine, primary, members) => {
  const { status, error, ours } = await askPrimary(machine, primary, members);

  if (ours || status === 401) {
    return ours;
  }

  if (status === 200) {
    throw wrongAddress(machine.host, primary.url);
  }

  throw unavailable(
    `${machine.host} cannot open ${primary.url} (${error ?? `HTTP ${status}`}). Give an address that works from there with --join-url. For a new node you can also leave it out: the primary then connects to the machine over SSH`
  );
};

/**
 * This package as a tarball: the machine gets the code the primary runs, also
 * when that is no release.
 *
 * @param {CommandContext} ctx - The command context
 * @returns {Promise<Uint8Array>} The tarball
 */
export const packSelf = async ({ io }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vespiary-pack-'));
  const result = await runCommand(
    'npm',
    ['pack', '--ignore-scripts', '--pack-destination', dir.path],
    {
      cwd: dirname(dirname(CLI_ENTRY)),
      env: npmEnv(io.env),
      timeoutMs: INSTALL_TIMEOUT_MS,
    }
  );
  const [file] = await readdir(dir.path);

  if (result.code !== 0 || !file) {
    throw unavailable(`npm could not pack this CLI: ${reasonOf(result)}`);
  }

  const tarball = await readFile(join(dir.path, file));

  return tarball;
};

/**
 * Installs Vespiary for the user of the SSH session. Their services have to
 * run without a session, or the node would stop with this connection: that is
 * settled first, and undone when the install fails or is interrupted.
 *
 * @param {Machine} machine - The machine
 * @param {NodeProbe} facts - What it has
 * @param {Uint8Array} tarball - The package
 * @returns {Promise<void>}
 */
export const install = async ({ host, run, undo }, facts, tarball) => {
  try {
    if (!facts.linger) {
      const lingering = await run('sh', LINGER_ON);

      if (lingering.code !== 0) {
        throw unavailable(
          `the node would stop when ${facts.user} logs out of ${host}: ${reasonOf(lingering)}. Have an admin of that machine run: loginctl enable-linger ${facts.user}`
        );
      }
    }

    const installed = await run(`sh -c ${shellQuote(INSTALL)}`, tarball);

    if (installed.code !== 0) {
      throw unavailable(
        `could not install Vespiary on ${host}: ${reasonOf(installed)}`
      );
    }
  } catch (error) {
    if (!facts.linger) {
      await undo('loginctl disable-linger');
    }

    throw error;
  }
};

/**
 * Joins the machine and starts its service. The command goes in on standard
 * input, so the code in it is in no process list.
 *
 * @param {Machine} machine - The machine
 * @param {NodeProbe} facts - What it had before
 * @param {string} command - The `vespiary init --join` command
 * @returns {Promise<string>} The node's id
 */
export const joinNode = async ({ host, run }, facts, command) => {
  const joined = await run(
    'sh',
    [
      'PATH="$HOME/.local/bin:$PATH"',
      `${command} --non-interactive --json --service systemd-user --home ${shellQuote(facts.home)}`,
    ].join('\n')
  );

  if (joined.code !== 0) {
    throw unavailable(`${host} could not join: ${reasonOf(joined)}. ${AGAIN}`);
  }

  const report = JSON.parse(joined.stdout.slice(joined.stdout.indexOf('{')));
  const { systemctl } = report.service;

  if (!systemctl.ok) {
    throw unavailable(
      `Vespiary did not start on ${host}: ${scrubText(systemctl.detail, DETAIL_CHARS)}. ${AGAIN}`
    );
  }

  // Its unit is often the same as before, and then `init` starts nothing.
  if (facts.installed) {
    const restarted = await run('systemctl --user restart vespiary.service');

    if (restarted.code !== 0) {
      throw unavailable(
        `Vespiary did not restart on ${host}: ${reasonOf(restarted)}. ${AGAIN}`
      );
    }
  }

  return report.nodeId;
};

/**
 * Joins a machine that the script of `nodes add --script` set up, with what
 * that left there for it, and starts its service. The code goes in on standard
 * input.
 *
 * @param {Machine} machine - The machine, as the user who signs in
 * @param {Machine} daemon - The machine, as the user of its daemon
 * @param {{ url: string, code: string, options: string[] }} join - The
 * primary's address, the join code and more options for `init`
 * @returns {Promise<string>} The node's id
 */
export const finishSetup = async (machine, daemon, { url, code, options }) => {
  const { host } = machine;
  const command = shellJoin(['sudo', '-n', JOIN_SCRIPT, url, ...options]);
  const joined = await machine.run(command, `${code}\n`);

  if (joined.code !== 0) {
    throw unavailable(`${host} could not join: ${reasonOf(joined)}. ${AGAIN}`);
  }

  /** @type {NodeProbe} */
  const { nodeId } = await probe(daemon);

  return nodeId;
};
