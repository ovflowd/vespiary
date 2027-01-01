import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';

import * as constants from '#cluster/constants.mjs';
import { shellQuote } from '#core/shell.mjs';
import { allowToken } from '#test/allow-token.mjs';
import { withStore } from '#test/sessions.mjs';
import {
  freePort,
  requiresSshd,
  sshKey,
  startSshMachine,
} from '#test/ssh-machine.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { FakeMachine } from './fixtures/machine.mjs' */
/** @import { CliResult } from './fixtures/cli.mjs' */

// The real one may be in use on the machine that runs the tests.
const PORT = await freePort();
mock.module('#cluster/constants.mjs', {
  namedExports: { ...constants, FORWARD_PORT: PORT },
});

const { createForwardsModule } = await import('#cluster/forwards.mjs');
const { createClusterModule } = await import('#cluster/index.mjs');
const { startTestDaemon } = await import('#test/daemon.mjs');
const { authorizedKey, isOnlyHere, letIn, shutOut } =
  await import('../node-forward.mjs');
const { waitOnline } = await import('../node-added.mjs');
const { cli } = await import('./fixtures/cli.mjs');
const { assertUntouched, newMachine, probeFinds, ROOT, session } =
  await import('./fixtures/machine.mjs');

const HOST = 'gpu-box.example';
const THERE = `http://127.0.0.1:${PORT}`;
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA== vespiary-forward';

/** `sh`, and `dash` where it is not the same. */
const SHELLS = ['sh', 'dash'].filter(
  shell => !spawnSync(shell, ['-c', ':'], { stdio: 'ignore' }).error
);
const skip = await requiresSshd();

/**
 * Runs a command as the user of a new machine.
 *
 * @param {string} home - Their home
 * @param {string} shell - Which `sh` they have
 * @returns {{ host: string; run: (command: string, input?: string | Uint8Array) => Promise<{ code: number | null; stdout: string; stderr: string; }>; undo: () => Promise<void>; close: () => Promise<void>; }} The machine's address and command runner.
 */
const as = (home, shell) => ({
  host: HOST,
  /**
   * @param {string} command @param {string | Uint8Array} [input]
   * @returns {Promise<{ code: number | null; stdout: string; stderr: string; }>} The exit code and output.
   */
  run: async (command, input) => {
    const result = spawnSync(
      'sh',
      ['-c', command.replace(/^sh /, `${shell} `)],
      { input, encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH } }
    );

    return {
      code: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  },
  undo: async () => {},
  close: async () => {},
});

describe('an address of the primary', () => {
  for (const [url, onlyHere] of /** @type {const} */ ([
    ['http://localhost:7700', true],
    ['https://127.0.0.1:7700', true],
    ['http://nas.lan:7700', true],
    ['https://nas.lan:7700', false],
  ])) {
    it(`${url} is ${onlyHere ? 'none' : 'one'} for other machines`, () => {
      assert.equal(isOnlyHere(url), onlyHere);
    });
  }
});

describe("the line for the primary's key", () => {
  it('allows one port and one script', () => {
    const line = authorizedKey(KEY, '/home/me/.local/share/vespiary');

    assert.equal(
      line,
      `restrict,port-forwarding,permitlisten="127.0.0.1:${PORT}",permitopen="127.0.0.1:1",command="sh /home/me/.local/share/vespiary/forward.sh" ${KEY}`
    );
  });

  for (const shell of SHELLS) {
    it(`goes in and out of authorized_keys and leaves the rest alone (${shell})`, async () => {
      await using temp = await tempDirectory('vsp-keys-');
      const home = temp.path;
      const data = join(home, "it's here");
      const machine = as(home, shell);
      const keys = join(home, 'keys');
      const file = join(home, '.ssh/authorized_keys');
      // Somebody keeps it elsewhere, and their editor left no last line break.
      await mkdir(join(home, '.ssh'));
      await symlink(keys, file);
      await writeFile(keys, '# mine\nssh-ed25519 AAAA me@laptop', {
        mode: 0o640,
      });

      await letIn(machine, data, { publicKey: KEY, primary: 'n_1' });
      await letIn(machine, data, {
        publicKey: KEY.replace('IA==', 'IB=='),
        primary: 'n_2',
      });
      const primary = await readFile(join(data, 'forward.primary'), 'utf8');
      assert.equal(primary, 'n_2\n');

      const both = await readFile(file, 'utf8');
      const line = authorizedKey(KEY.replace('IA==', 'IB=='), data);
      assert.equal(both, `# mine\nssh-ed25519 AAAA me@laptop\n${line}\n`);
      const mode = spawnSync('stat', ['-c', '%a', keys], { encoding: 'utf8' });
      assert.equal(mode.stdout, '640\n');
      const script = await readFile(join(data, 'forward.sh'), 'utf8');
      const own = await readFile(join(ROOT, 'src/cluster/forward.sh'), 'utf8');
      assert.equal(script, own);
      const syntax = spawnSync(shell, ['-n', join(data, 'forward.sh')]);
      assert.equal(syntax.status, 0);

      const out = await machine.run(shutOut(data));
      assert.equal(out.code, 0, out.stderr);
      const mine = await readFile(file, 'utf8');
      assert.equal(mine, '# mine\nssh-ed25519 AAAA me@laptop\n');
      const left = await readdir(home);
      assert.deepEqual(left.toSorted(), ['.ssh', 'keys']);
    });

    it(`leaves nothing on a machine that had no such file (${shell})`, async () => {
      await using temp = await tempDirectory('vsp-keys-');
      const machine = as(temp.path, shell);
      const data = join(temp.path, 'data');

      await letIn(machine, data, { publicKey: KEY, primary: 'n_1' });
      const folder = spawnSync('stat', ['-c', '%a', join(temp.path, '.ssh')], {
        encoding: 'utf8',
      });
      assert.equal(folder.stdout, '700\n');

      await machine.run(shutOut(data));
      const left = await readdir(temp.path);
      assert.deepEqual(left, []);
    });
  }
});

describe(
  'vespiary nodes add --ssh without an address of the primary',
  { skip },
  () => {
    /** @type {TestDaemon} */
    let primary;
    /** @type {Record<string, string>} */
    let way;
    /** @type {string} */
    let tarball;
    const resources = new AsyncDisposableStack();

    before(async () => {
      const temp = await tempDirectory('vsp-tarball-');
      const dir = resources.use(temp).path;
      const packed = execFileSync(
        'npm',
        ['pack', '--ignore-scripts', '--json', '--pack-destination', dir],
        {
          cwd: ROOT,
          encoding: 'utf8',
          env: { ...process.env, npm_config_cache: join(dir, 'cache') },
          stdio: ['ignore', 'pipe', 'ignore'],
        }
      );
      tarball = join(dir, Object.values(JSON.parse(packed))[0].filename);
      primary = await startTestDaemon({
        modules: [createClusterModule(), createForwardsModule()],
      });
      const { id, token } = await primary.services.tokens.create({
        label: 'me',
        role: 'admin',
      });
      // As once its person allowed it from this machine.
      await withStore(primary, store => allowToken(store, id));
      way = { VESPIARY_URL: primary.url, VESPIARY_TOKEN: token };
    });

    after(async () => {
      await primary.stop();
      await resources.disposeAsync();
    });

    /**
     * A machine that a person and the primary can open over SSH.
     *
     * @param {string} [more] - More of what the person's SSH config says
     * @returns {Promise<{ machine: { dir: string; home: string; data: string; bin: string; env: { HOME: string; PATH: string; npm_config_cache: string; npm_config_offline: string; }; installed: string; has: (name: string) => Promise<void>; repair: (name: string) => Promise<void>; record: (name: string) => Promise<string>; files: () => Promise<Record<string, string>>; setUp(config: string, folder?: string): Promise<void>; [Symbol.asyncDispose]: () => Promise<void>; }; server: { dir: string; home: string; installed: boolean; target: { host: string; port: number; user: string; hostKey: string; }; allow: (publicKey: string) => Promise<void>; useKeys: (files: string[]) => Promise<void>; move: (to: number) => Promise<void>; stop: () => Promise<void>; start: () => Promise<void>; freeze(): void; thaw(): void; [Symbol.asyncDispose]: () => Promise<void>; }; at: (port: number) => Promise<void>; hostKey: string; [Symbol.asyncDispose]: () => Promise<void>; }>} The machine and its controls.
     */
    const startMachine = async (more = '') => {
      await using stack = new AsyncDisposableStack();
      const server = await startSshMachine();
      stack.use(server);
      const { dir, target } = server;
      const publicKey = await sshKey(join(dir, 'user'));
      const machine = await newMachine({
        tarball,
        ssh: async folder => {
          // The person's own key opens the made-up machine, not this one.
          const shell = join(folder, 'session');
          await writeFile(
            shell,
            `#!/bin/sh\ncommand=$SSH_ORIGINAL_COMMAND${session(folder)}\n`
          );
          await chmod(shell, 0o700);
          await mkdir(join(folder, 'home/.ssh'), { mode: 0o700 });
          await writeFile(
            join(folder, 'home/.ssh/authorized_keys'),
            `command="${shell}" ${publicKey} me@laptop\n`
          );
          await writeFile(join(dir, 'known'), `x ${target.hostKey}\n`);

          return `echo "ssh $*" >> ${folder}/ps\nexec /usr/bin/ssh -F ${dir}/ssh_config "$@"`;
        },
      });
      stack.use(machine);
      /**
       * @param {number} port - Where the machine answers
       * @returns {Promise<void>} Settles once the port is forwarded.
       */
      const at = port =>
        writeFile(
          join(dir, 'ssh_config'),
          [
            `Host ${HOST}`,
            'HostName 127.0.0.1',
            'HostKeyAlias x',
            `Port ${port}`,
            `User ${userInfo().username}`,
            `IdentityFile ${dir}/user`,
            'IdentityAgent none',
            `UserKnownHostsFile ${dir}/known`,
            'GlobalKnownHostsFile /dev/null',
            more,
          ].join('\n')
        );
      await at(target.port);
      await server.useKeys([
        join(machine.home, '.ssh/authorized_keys'),
        join(machine.dir, 'service/.ssh/authorized_keys'),
      ]);
      const hostKey = `s#/etc/ssh/ssh_host_ed25519_key.pub#${dir}/host.pub#`;
      await probeFinds(machine, hostKey);
      const lifetime = stack.move();

      return {
        machine,
        server,
        at,
        hostKey,
        [Symbol.asyncDispose]: () => lifetime.disposeAsync(),
      };
    };

    /**
     * Runs the command in the person's terminal.
     *
     * @param {FakeMachine} machine - The machine its ssh reaches
     * @param {string[]} [args] - More arguments
     * @returns {Promise<CliResult>} The command's result.
     */
    const add = (machine, args = []) =>
      cli(['nodes', 'add', 'gpu-box', '--ssh', HOST, ...args], {
        env: { ...machine.env, ...way },
      });

    const satellites = async () => {
      const response = await primary.adminFetch('/api/v1/cluster/status');
      /** @type {any} */
      const { nodes } = await response.json();

      return nodes.filter(
        (/** @type {any} */ node) => node.role === 'satellite'
      );
    };

    const nothingLeft = async () => {
      const tokens = await primary.services.tokens.list();
      const codes = tokens.filter(token => token.role === 'node');
      assert.deepEqual(codes, []);
      const forwards = await primary.services.forwards.list();
      assert.deepEqual(forwards, []);
    };

    it('connects the primary to the machine, and follows it when it moves', async () => {
      await using started = await startMachine();
      const { machine, server } = started;
      const keys = join(machine.home, '.ssh/authorized_keys');
      const mine = await readFile(keys, 'utf8');

      const added = await add(machine);

      const log = await machine.record('daemon.log');
      assert.equal(added.code, 0, `${added.stderr}\n${log}`);
      assert.match(
        added.stdout,
        /cannot open this primary, so the primary connects/
      );
      const [node] = await satellites();
      assert.equal(node.name, 'gpu-box');
      assert.equal(node.health, 'online');
      assert.equal(node.forward.state, 'connected');
      const config = await readFile(join(machine.data, 'config.yaml'), 'utf8');
      assert.ok(config.includes(`primaryUrl: ${THERE}\n`), config);
      const both = await readFile(keys, 'utf8');
      assert.ok(both.startsWith(mine));
      assert.match(both, / vespiary-forward\n$/);
      const shown = await machine.record('ps');
      assert.doesNotMatch(
        `${shown}${added.stdout}${added.stderr}`,
        /vsp_|PRIVATE/
      );

      // It has another address by now, and somebody cleaned up its keys.
      await writeFile(keys, mine);
      const port = await freePort();
      await server.move(port);
      await started.at(port);
      const moved = await add(machine);

      assert.equal(moved.code, 0, moved.stderr);
      const [same, ...others] = await satellites();
      assert.deepEqual(others, []);
      assert.equal(same.id, node.id);
      assert.equal(same.forward.state, 'connected');
      assert.match(same.forward.target, new RegExp(`:${port}$`));
      const again = await readFile(keys, 'utf8');
      assert.equal(again, both, 'with the key it had');

      // Its token ended, and the connection with it.
      const [{ tokenId } = { tokenId: '' }] =
        await primary.services.forwards.list();
      await primary.services.tokens.revoke(tokenId);
      await waitUntil(
        async () => {
          const [now] = await satellites();
          return now.forward === undefined;
        },
        { what: 'the connection to end' }
      );
      const renewed = await add(machine);
      assert.equal(renewed.code, 0, renewed.stderr);
      const [third] = await satellites();
      assert.equal(third.id, node.id);
      assert.equal(third.forward.state, 'connected');

      // The primary has an address that it can open now.
      const direct = await add(machine, ['--join-url', primary.url]);

      assert.equal(direct.code, 0, direct.stderr);
      const [without] = await satellites();
      assert.equal(without.id, node.id);
      assert.equal(without.forward, undefined);
      const left = await readFile(keys, 'utf8');
      assert.equal(left, mine);
      await primary.services.nodes.remove(node.id, { by: 'test' });
      await nothingLeft();
    });

    it('stops, and changes nothing, when the way there is not open to the primary', async () => {
      for (const via of [
        'ProxyJump jump.example',
        'ProxyCommand coder ssh %h',
      ]) {
        await using started = await startMachine(`Match host other\n${via}`);
        const { machine, server } = started;
        const { files } = machine;
        const had = await files();
        // Only what ssh says of itself: a real jump would have to work.
        const ssh = join(machine.dir, 'terminal/bin/ssh');
        const script = await readFile(ssh, 'utf8');
        await writeFile(
          ssh,
          script.replace(
            'exec ',
            `[ "$1" != -G ] || { echo ${shellQuote(via.toLowerCase())}; exit; }\nexec `
          )
        );

        const stopped = await add(machine);

        assert.equal(stopped.code, 1, stopped.stdout);
        assert.match(
          stopped.stderr,
          /cannot open this primary.*(jump\.example|coder ssh).*--join-url/s
        );
        await assertUntouched(machine, had);
        await nothingLeft();
        assert.ok(server.installed);
      }
    });

    it('leaves the node of another primary alone while that cannot reach it', async () => {
      await using started = await startMachine();
      const { machine } = started;
      await machine.setUp(
        `cluster:\n  mode: satellite\n  primaryUrl: ${THERE}\n  nodeToken: file:${machine.data}/node-token\n`
      );
      await writeFile(join(machine.data, 'node-token'), 'vsp_t_1_theirs\n');
      await writeFile(join(machine.data, 'forward.primary'), 'n_theirs\n');
      const had = await machine.files();

      for (const args of [[], ['--join-url', primary.url]]) {
        const stopped = await add(machine, args);

        assert.equal(stopped.code, 1, stopped.stdout);
        assert.match(
          stopped.stderr,
          /is a node of another primary, which connects/
        );
        await assertUntouched(machine, had);
        await nothingLeft();
      }
    });

    it('takes everything back when the primary cannot get in, and says why', async () => {
      await using started = await startMachine();
      const { machine, server } = started;
      const had = await machine.files();
      // The machine lets in nobody but the person.
      await server.useKeys([join(machine.dir, 'mine')]);
      const mine = await readFile(
        join(machine.home, '.ssh/authorized_keys'),
        'utf8'
      );
      await writeFile(join(machine.dir, 'mine'), mine);
      mock.timers.enable({ apis: ['Date'], now: Date.now() });

      // The primary tries within seconds, and the command asks twice a second.
      const hurry = setInterval(() => mock.timers.tick(10_000), 2000);
      const stopped = await add(machine);
      clearInterval(hurry);
      mock.timers.reset();

      assert.equal(stopped.code, 1, stopped.stdout);
      assert.match(
        stopped.stderr,
        /cannot connect to gpu-box\.example over SSH either\. The machine refused Vespiary's key/
      );
      await assertUntouched(machine, had);
      await nothingLeft();
    });

    it('finishes a machine whose setup script could not reach the primary', async () => {
      await using started = await startMachine();
      const { machine } = started;
      const { dir } = machine;
      const service = join(dir, 'service');
      await mkdir(service);
      // What the script leaves: the package, a user for the daemon, and the
      // command that joins, for root.
      const vespiary = join(ROOT, 'bin/vespiary.mjs');
      const joins = join(dir, 'vespiary-join');
      await writeFile(
        joins,
        `#!/bin/sh
set -eu
url=$1
shift
export HOME=${service} VESPIARY_HOME=${service}
node ${vespiary} init --non-interactive --join "$url" --token - "$@"
: > ${dir}/system-service
if [ -e ${dir}/pid ]; then
  read -r pid < ${dir}/pid
  kill "$pid"
  while kill -0 "$pid" 2>/dev/null; do sleep 0.1; done
fi
VESPIARY_LISTEN_PORT=0 node ${vespiary} daemon </dev/null >> ${dir}/daemon.log 2>&1 &
echo $! > ${dir}/pid
`
      );
      await chmod(joins, 0o700);
      await writeFile(
        join(dir, 'bin/sudo'),
        `#!/bin/sh
echo "sudo $*" >> ${dir}/ran
[ ! -e ${dir}/no-sudo ] || { echo 'sudo: a password is required' >&2; exit 1; }
shift
case "$1" in
  runuser) shift 7; HOME=${service} VESPIARY_HOME=${service} exec "$@" ;;
  /usr/local/sbin/vespiary-join) shift; exec ${joins} "$@" ;;
  *) exec "$@" ;;
esac
`,
        { mode: 0o700 }
      );
      await symlink('/usr/bin/true', join(dir, 'bin/true'));
      await probeFinds(
        machine,
        `${started.hostKey}; s#/usr/local/sbin/vespiary-join#${joins}#`
      );
      const had = await machine.files();

      await machine.has('no-sudo');
      const refused = await add(machine);
      assert.equal(refused.code, 1);
      assert.match(
        refused.stderr,
        /sudo has to work for \w+ without a password.*a password is required/s
      );
      await machine.repair('no-sudo');

      const added = await add(machine, ['--capabilities', 'files']);

      const log = await machine.record('daemon.log');
      assert.equal(added.code, 0, `${added.stderr}\n${log}`);
      const [node] = await satellites();
      assert.equal(node.name, 'gpu-box');
      assert.deepEqual(node.capabilities, ['files']);
      assert.equal(node.forward.state, 'connected');
      await assertUntouched(machine, had);
      const ran = await machine.record('ran');
      assert.match(
        ran,
        new RegExp(
          `sudo -n /usr/local/sbin/vespiary-join ${THERE} --node-name gpu-box --capabilities files\n`
        )
      );
      assert.doesNotMatch(ran, /vsp_|npm install|enable-linger/);

      // Its line is gone: all there is to do is to put it back.
      const keys = join(service, '.ssh/authorized_keys');
      const line = await readFile(keys, 'utf8');
      await writeFile(keys, '');
      const nowhere = await freePort();
      await primary.services.forwards.update(node.id, {
        ...started.server.target,
        port: nowhere,
      });
      await waitUntil(
        async () => {
          const [now] = await satellites();
          return now.forward.state === 'down';
        },
        { what: 'the connection to break', timeoutMs: 20_000 }
      );
      const [cut] = await satellites();
      const mended = await add(machine);
      assert.equal(mended.code, 0, mended.stderr);
      assert.match(mended.stdout, /gpu-box is online/);
      const [back] = await satellites();
      assert.ok(back.lastSeenAt > cut.lastSeenAt, 'the node is back');
      const text = await readFile(keys, 'utf8');
      assert.equal(text, line);

      // The primary has an address now, which only a new join gives the node.
      const address = ['--join-url', primary.url];
      const kept = await add(machine, address);
      assert.equal(kept.code, 1, kept.stdout);
      assert.match(
        kept.stderr,
        new RegExp(`\\\`vespiary nodes rm ${node.id}\\\` first`)
      );
      await primary.services.nodes.remove(node.id, { by: 'test' });
      const moved = await add(machine, address);
      const again = await machine.record('daemon.log');
      assert.equal(moved.code, 0, `${moved.stderr}\n${again}`);
      const [direct, ...others] = await satellites();
      assert.deepEqual(others, []);
      assert.equal(direct.health, 'online');
      assert.equal(direct.forward, undefined);
      await primary.services.nodes.remove(direct.id, { by: 'test' });
      await nothingLeft();
    });

    it('says that the node is silent although the primary reaches the machine', async t => {
      const node = {
        id: 'n_box',
        name: 'gpu-box',
        lastSeenAt: 1000,
        startedAt: 1,
        sameBuild: true,
      };
      const client = /** @type {any} */ ({
        get: async () => ({ nodes: [node] }),
      });
      const box = { host: HOST, id: 'n_box', seenAt: 1000, prepared: true };
      const { signal } = new AbortController();
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const hurry = setInterval(() => t.mock.timers.tick(100_000), 50);
      t.after(() => clearInterval(hurry));

      await assert.rejects(waitOnline(client, box, signal), {
        message: /did not come online within 90 seconds\. .*journalctl/,
      });
      const seen = { ...box, seenAt: 999 };
      const found = await waitOnline(client, seen, signal);
      assert.equal(found, node);
    });
  }
);
