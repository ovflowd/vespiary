// Tries `vespiary nodes add --script` for real, before a release: a fresh
// Ubuntu 24.04 cloud image runs the script on its first boot in QEMU, joins a
// throwaway primary of this checkout, runs jobs, is updated and reboots. Unlike
// in a cloud, the machine gets Vespiary from this checkout and not from a GitHub
// release, with build provenance from the tests' own Sigstore, whose keys it is
// given, reaches the primary through a forward and not at an https address, and
// runs a fake Claude Code.
//
//   TMPDIR=/var/tmp node scripts/try-node-vm.mjs
//
// It needs an x86-64 Linux with KVM, qemu-system-x86_64, curl, ssh, 3 GB of
// memory and the network, but no root. The image (600 MB) stays in TMPDIR.
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { stringify } from 'yaml';

import { commandFailure, minimalEnv, runCommand } from '#core/process.mjs';
import { VERSION } from '#core/version.mjs';
import { claudeStream } from '#test/executor.mjs';
import { trialProvenance } from '#test/sigstore.mjs';
import { waitUntil } from '#test/wait.mjs';

/**
 * @typedef {object} Trial
 * @property {(args: string[]) => Promise<any>} vespiary - Runs the CLI on the
 * primary and returns its JSON
 * @property {(command: string, input?: string) => Promise<string>} ssh - Runs
 * a shell command on the machine and returns what it printed
 */

const ROOT = join(import.meta.dirname, '..');
const BIN = join(ROOT, 'bin/vespiary.mjs');
const IMAGES = 'https://cloud-images.ubuntu.com/releases/24.04/release';
const IMAGE = 'ubuntu-24.04-server-cloudimg-amd64.img';
const RELEASES = 'https://github.com/ovflowd/vespiary/releases/download';
const TARBALL = `vespiary-${VERSION}.tgz`;
/** This PC, as a QEMU guest with user networking sees it. */
const HOST = '10.0.2.2';
/** Where the machine reaches the primary: init refuses plain http elsewhere. */
const PRIMARY = 'http://127.0.0.1:17700';
const NODE = 'cloud-1';
const MINUTE = 60_000;

/**
 * Stands in for Claude Code: answers who ran it, and whether it could read
 * the node's token.
 */
const FAKE_CLAUDE = `#!/bin/sh
[ "$1" != --version ] || { echo '2.1.346 (Claude Code)'; exit; }
[ "$1" = -p ] || exit 0
cat >/dev/null
token=hidden
[ ! -r /var/lib/vespiary/node-token ] || token=readable
cat <<EOF
${claudeStream('$(id -un), token $token')}
EOF
`;

/** Ends what the trial started. */
const resources = new AsyncDisposableStack();

/**
 * Tells what works, or what takes a while.
 *
 * @param {string} text - The line
 * @returns {void}
 */
const say = text => {
  process.stdout.write(`${text}\n`);
};

/**
 * Runs a command to its end, which a first boot or a download reaches within
 * 15 minutes.
 *
 * @param {string} command - The command
 * @param {string[]} args - Its arguments
 * @param {{ input?: string, cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 * - Its standard input, folder and environment
 * @returns {Promise<string>} What it printed
 */
const run = async (command, args, { input = '', ...options } = {}) => {
  const result = await runCommand(command, args, {
    ...options,
    input,
    timeoutMs: 15 * MINUTE,
  });

  if (result.code !== 0) {
    throw new Error(`${command}: ${commandFailure(result)}`);
  }

  return result.stdout;
};

/**
 * Finds a TCP port nothing listens on.
 *
 * @returns {Promise<number>} The port
 */
const freePort = async () => {
  const server = createTcpServer();
  /** @type {PromiseWithResolvers<void>} */
  const listening = Promise.withResolvers();

  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const address = server.address();
  server.close();

  return typeof address === 'object' && address ? address.port : 0;
};

/**
 * The cloud image, checked, and downloaded only when it is not there yet.
 *
 * @returns {Promise<string>} Its path
 */
const cloudImage = async () => {
  const cwd = tmpdir();
  const sums = await run('curl', ['-fsSL', `${IMAGES}/SHA256SUMS`]);
  const input = sums.split('\n').find(line => line.endsWith(`*${IMAGE}`));

  try {
    await run('sha256sum', ['--check'], { cwd, input });
  } catch {
    say(`downloading ${IMAGE}`);
    await run('curl', ['-fsSL', '-o', IMAGE, `${IMAGES}/${IMAGE}`], { cwd });
    await run('sha256sum', ['--check'], { cwd, input });
  }

  return join(cwd, IMAGE);
};

/**
 * Starts the throwaway primary, which finds no real agent CLI.
 *
 * @param {string} dir - The trial's folder
 * @returns {Promise<{ port: number, vespiary: Trial['vespiary'] }>} Its port
 * and its CLI
 */
const startPrimary = async dir => {
  const port = await freePort();
  const home = join(dir, 'primary');
  const env = { PATH: process.env.PATH, HOME: dir, VESPIARY_HOME: home };
  const config = join(dir, 'init.yaml');
  const claude = join(dir, 'claude');
  const settings = {
    orchestrator: { enabled: false },
    swarm: { provider: 'claude', review: { enabled: false } },
    providers: {
      claude: { command: claude },
      codex: { command: '/nonexistent' },
    },
  };
  /** @type {Trial['vespiary']} */
  const vespiary = async args => {
    const json = await run(process.execPath, [BIN, ...args, '--json'], { env });

    return JSON.parse(json);
  };

  await writeFile(claude, FAKE_CLAUDE, { mode: 0o755 });
  await writeFile(
    config,
    stringify({ listen: { host: '127.0.0.1', port }, seed: { settings } })
  );
  await vespiary(['init', '--non-interactive', '--config', config]);
  const daemon = spawn(process.execPath, [BIN, 'daemon'], { env });

  daemon.stdout.pipe(createWriteStream(join(dir, 'primary.log')));
  resources.defer(() => {
    daemon.kill();
  });
  await waitUntil(() => vespiary(['status']).catch(() => null), {
    what: 'the primary',
    timeoutMs: MINUTE,
    intervalMs: 500,
  });

  return { port, vespiary };
};

/**
 * Serves the machine's first-boot data, and this checkout as a release.
 *
 * @param {string} dir - The trial's folder
 * @param {{ script: string, primaryPort: number }} machine - The setup script
 * and the primary's port on this PC
 * @returns {Promise<string>} The address for the machine
 */
const serve = async (dir, { script, primaryPort }) => {
  await run('npm', ['pack', '--ignore-scripts', '--pack-destination', dir], {
    cwd: ROOT,
  });
  await run('ssh-keygen', ['-qt', 'ed25519', '-N', '', '-f', join(dir, 'key')]);
  const key = await readFile(join(dir, 'key.pub'), 'utf8');
  const tarball = await readFile(join(dir, TARBALL));
  const sums = await run('sha256sum', [TARBALL], { cwd: dir });
  const port = await freePort();
  const url = `http://${HOST}:${port}`;
  const proofs = await trialProvenance(tarball, url);
  // Runs before the setup script. It stands in for a primary's real address.
  const forward = `#!/bin/sh
cd /etc/systemd/system
cat >primary.socket <<EOF
[Socket]
ListenStream=${new URL(PRIMARY).host}
[Install]
WantedBy=sockets.target
EOF
cat >primary.service <<EOF
[Service]
ExecStart=/usr/lib/systemd/systemd-socket-proxyd ${HOST}:${primaryPort}
EOF
systemctl enable --now primary.socket
`;
  /** @type {Record<string, string | Buffer>} */
  const files = {
    '/meta-data': stringify({
      'instance-id': NODE,
      'public-keys': [key.trim()],
    }),
    '/vendor-data': forward,
    ...proofs.files,
    '/user-data': proofs.script(script).replace(`${RELEASES}/v$version`, url),
    '/SHA256SUMS': sums,
    [`/${TARBALL}`]: tarball,
  };
  const server = createServer((request, response) => {
    const body = files[request.url ?? ''];

    response.writeHead(body ? 200 : 404);
    response.end(body);
  });

  server.listen(port, '127.0.0.1');
  resources.defer(() => {
    server.close();
  });

  return url;
};

/**
 * Boots the machine from the image, which stays as it is.
 *
 * @param {string} dir - The trial's folder
 * @param {{ image: string, seed: string }} machine - The disk image, and the
 * address of its first-boot data
 * @returns {Promise<Trial['ssh']>} Its shell
 */
const boot = async (dir, { image, seed }) => {
  const port = await freePort();
  const options = `
    -enable-kvm -cpu host -smp 2 -m 3072
    -display none -serial file:${join(dir, 'console.log')}
    -snapshot -drive file=${image},format=qcow2,if=virtio,id=disk
    -netdev user,id=net,hostfwd=tcp:127.0.0.1:${port}-:22
    -device virtio-net-pci,netdev=net
    -smbios type=1,serial=ds=nocloud;s=${seed}/
    -monitor stdio -S`;
  const vm = spawn('qemu-system-x86_64', options.trim().split(/\s+/), {
    env: minimalEnv(process.env),
    stdio: ['pipe', 'ignore', 'inherit'],
  });

  resources.defer(() => {
    vm.kill();
  });
  // The image has room for little more than Ubuntu.
  vm.stdin.write('block_resize disk 12G\ncont\n');
  // Nothing of the user who runs this: no config, keys or agent.
  const login = `
    -F /dev/null -i ${join(dir, 'key')} -p ${port}
    -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes
    -o UserKnownHostsFile=/dev/null -o StrictHostKeyChecking=no
    -o LogLevel=ERROR -o ConnectTimeout=5
    ubuntu@127.0.0.1`;

  return (command, input) =>
    run('ssh', [...login.trim().split(/\s+/), command], { input });
};

/**
 * Waits until the primary has the machine as a node that is well.
 *
 * @param {Trial} trial - The primary and the machine
 * @param {string} when - What happened before
 * @returns {Promise<string>} The node's id
 */
const untilOnline = async ({ vespiary }, when) => {
  /** @type {any} */
  let node;

  await waitUntil(
    async () => {
      const { nodes } = await vespiary(['nodes', 'ls']);

      node = nodes.find((/** @type {any} */ row) => row.name === NODE);

      // Its build comes with its first heartbeat, after the tunnel is up.
      return (
        node?.health === 'online' &&
        node.tunnel?.connected &&
        node.sameBuild !== null
      );
    },
    { what: `the node ${when}`, timeoutMs: 5 * MINUTE, intervalMs: 1000 }
  );
  if (!node.sameBuild) {
    throw new Error('the node runs other code than this checkout');
  }
  say(`ok: the node is online ${when}`);

  return node.id;
};

/**
 * Waits until the setup script has ended, and checks that the node is there.
 *
 * @param {Trial} trial - The primary and the machine
 * @returns {Promise<string>} The node's id
 */
const firstBoot = async trial => {
  await waitUntil(
    async () => {
      try {
        await trial.ssh('true');

        return true;
      } catch {
        return false;
      }
    },
    { what: 'the machine', timeoutMs: 5 * MINUTE, intervalMs: 2000 }
  );
  const failure = await trial.ssh(
    'cloud-init status --wait >/dev/null || tail -n 40 /var/log/cloud-init-output.log'
  );
  if (failure) {
    throw new Error(failure);
  }

  return untilOnline(trial, 'after the first boot');
};

/**
 * Checks that the join code is over, and in nothing the machine keeps.
 *
 * @param {Trial} trial - The primary and the machine
 * @param {{ code: string, port: number }} join - The code and the primary's
 * port
 * @returns {Promise<void>}
 */
const checkCode = async ({ ssh }, { code, port }) => {
  // On standard input, or sudo would log the code itself.
  const found = await ssh(
    'sudo sh -c \'code=$(cat); grep -rlF -e "$code" /var/log /var/lib/vespiary /etc /usr/local; journalctl | grep -F -e "$code"; true\'',
    code
  );
  const refused = await fetch(`http://127.0.0.1:${port}/api/v1/cluster/info`, {
    headers: { authorization: `Bearer ${code}` },
  });

  if (found || refused.status !== 401) {
    throw new Error(`the code: HTTP ${refused.status}, found in: ${found}`);
  }
  say('ok: the code is in no log and no config, and opens nothing');
};

/**
 * Runs a job on the node.
 *
 * @param {Trial} trial - The primary and the machine
 * @param {string} id - The node
 * @returns {Promise<void>}
 */
const checkJob = async ({ vespiary }, id) => {
  const task = ['-p', 'demo', '--mode', 'ro', 'Say who you are.'];
  const queued = await vespiary(['queue', 'add', '--node', id, ...task]);
  let job = queued;

  await waitUntil(
    async () => {
      job = await vespiary(['jobs', 'show', queued.id]);

      return ['succeeded', 'failed', 'parked'].includes(job.state);
    },
    { what: 'a job', timeoutMs: 5 * MINUTE, intervalMs: 1000 }
  );
  if (job.resultSummary !== 'vespiary-agent, token hidden') {
    throw new Error(`a job ${job.state}: ${job.error ?? job.resultSummary}`);
  }
  say('ok: a job ran as vespiary-agent, which cannot read the node token');
};

/**
 * Updates the node with Cluster update. It gets this checkout again: its
 * package is given an old version number, and the update helper the address
 * the machine was installed from.
 *
 * @param {Trial} trial - The primary and the machine
 * @param {{ id: string, seed: string }} node - The node, and that address
 * @returns {Promise<void>}
 */
const checkUpdate = async ({ vespiary, ssh }, { id, seed }) => {
  await ssh(`
    sudo sed -i 's|${RELEASES}/v[^/]*|${seed}|' /usr/local/libexec/vespiary/package-release.mjs
    sudo curl -fsS -o /usr/local/libexec/vespiary/release-provenance.mjs ${seed}/release-provenance.mjs
    sudo sed -i 's|"version": "${VERSION}"|"version": "0.0.1"|' /usr/local/lib/node_modules/vespiary/package.json
    sudo systemctl restart vespiary`);
  const cluster = ['updates', 'cluster'];
  /** @type {any} */
  let plan;

  await waitUntil(
    async () => {
      plan = await vespiary([...cluster, 'preview', '--node', id]);

      return plan.nodes[1].channel === 'systemd';
    },
    { what: 'the update channel', timeoutMs: 5 * MINUTE, intervalMs: 5000 }
  );
  await vespiary(['updates', 'apply', 'vespiary', '--node', id, '--yes']);
  await waitUntil(
    async () => {
      plan = await vespiary([...cluster, 'status']);

      return plan.status !== 'running';
    },
    { what: 'the update', timeoutMs: 15 * MINUTE, intervalMs: 5000 }
  );
  if (plan.status !== 'complete' || plan.nodes[1].from !== '0.0.1') {
    throw new Error(`the update: ${JSON.stringify(plan, null, 2)}`);
  }
  say('ok: Cluster update updated the node');
};

/**
 * Restarts the machine.
 *
 * @param {Trial} trial - The primary and the machine
 * @returns {Promise<void>}
 */
const reboot = async ({ ssh }) => {
  const bootId = 'cat /proc/sys/kernel/random/boot_id';
  const before = await ssh(bootId);

  // It cuts its own connection off.
  await ssh('sudo systemctl reboot').catch(() => null);
  await waitUntil(
    async () => {
      const now = await ssh(bootId).catch(() => before);

      return now !== before;
    },
    { what: 'the reboot', timeoutMs: 5 * MINUTE, intervalMs: 2000 }
  );
};

/**
 * Runs the trial.
 *
 * @param {string} dir - Its folder
 * @returns {Promise<void>}
 */
const main = async dir => {
  const image = await cloudImage();
  const { port, vespiary } = await startPrimary(dir);
  const how = ['--script', '--join-url', PRIMARY];
  const added = await vespiary(['nodes', 'add', NODE, ...how]);
  const seed = await serve(dir, { script: added.script, primaryPort: port });
  const ssh = await boot(dir, { image, seed });
  const trial = { vespiary, ssh };
  const id = await firstBoot(trial);

  await checkCode(trial, { code: added.token.token, port });
  await ssh(
    'sudo tee /usr/local/bin/claude >/dev/null && sudo chmod 0755 /usr/local/bin/claude',
    FAKE_CLAUDE
  );
  await ssh(
    'sudo -iu vespiary vespiary accounts add claude --accept-terms --api-key -',
    'not-a-key'
  );
  // Doctor, which an update runs, wants the CLI of the node's own setting.
  await ssh('sudo -iu vespiary vespiary config set swarm.provider claude');
  await ssh('sudo systemctl restart vespiary');
  // The jobs only read, and this folder is on both machines.
  await vespiary(['projects', 'add', 'demo', '--path', '/srv']);
  await checkJob(trial, id);
  await checkUpdate(trial, { id, seed });
  await reboot(trial);
  await untilOnline(trial, 'after a reboot');
  await checkJob(trial, id);
};

const dir = await mkdtemp(join(tmpdir(), 'vespiary-vm-'));

try {
  await main(dir);
  await resources.disposeAsync();
  await rm(dir, { recursive: true });
} catch (error) {
  await resources.disposeAsync();
  process.stderr.write(`${error}\nconsole.log and primary.log: ${dir}\n`);
  process.exitCode = 1;
}
