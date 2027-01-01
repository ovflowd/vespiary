import assert from 'node:assert/strict';
import { mkdir, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { othersOnTheWay } from '#core/owners.mjs';
import { runAs } from '#test/account.mjs';
import { socketPath } from '#test/socket.mjs';
import { SERVICE_UNITS } from '#updates/package-release.mjs';

import { createClient } from '../client.mjs';
import { buildProgram } from '../index.mjs';
import { guardRoot, rootPath } from '../root.mjs';
import { assertReachable, serviceAccount } from '../service-account.mjs';
import { renderAgentUnits, renderReviewUnits } from '../systemd.mjs';
import { tempDir } from './fixtures/cli.mjs';

/** @import { Command } from 'commander' */

const me = userInfo();
const linux = process.platform === 'linux' && me.uid !== 0;

/** Commands that run as root whoever owns the data directory. */
const ROOT_COMMANDS = new Set([
  'daemon',
  'exec-wrapper',
  'gate',
  'git-sign',
  'init',
  'install agents',
  'install completion',
  'install gpu',
  'install postgres',
  'install runners',
  'install runtime',
  'install service',
  'install system-updates',
  'install tools',
  'sign',
  'signer serve',
  'signer setup',
  'version',
]);

/**
 * Every command of the program that does something, by its full name.
 *
 * @param {Command} command - Where to look
 * @param {string[]} [names] - The names above it
 * @returns {[string, Command][]} The commands
 */
const leaves = (command, names = []) =>
  command.commands.flatMap(child => {
    const path = [...names, child.name()];

    return child.commands.length > 0
      ? leaves(child, path)
      : [/** @type {const} */ ([path.join(' '), child])];
  });

describe('the guard of commands run as root', { skip: !linux }, () => {
  const env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent' };
  /** @type {{ dir: string, cleanup: () => Promise<void> }} */
  let temp;
  /** @type {string} */
  let home;

  before(async () => {
    temp = await tempDir('vsp-guard-');
    home = temp.dir;
  });
  after(async () => {
    await temp.cleanup();
  });

  it("refuse another user's data directory, every one that is no installer", async t => {
    t.mock.method(/** @type {any} */ (process), 'getuid', () => 0);
    const io = /** @type {any} */ ({
      env: { ...env, VESPIARY_HOME: home },
      cwd: '/',
    });
    const program = buildProgram(io);
    const commands = leaves(program);

    assert.ok(commands.length > 200, String(commands.length));

    for (const [name, command] of commands) {
      if (name === 'signer setup') {
        command.setOptionValue('keyDir', '/nonexistent');
      }

      const call = guardRoot(command, { args: name.split(' '), io });

      if (ROOT_COMMANDS.has(name) || name.startsWith('updates ')) {
        await call;
        continue;
      }

      await assert.rejects(
        call,
        new RegExp(
          `belongs to ${me.username}: .* as ${me.username}: ${runAs(me)} env VESPIARY_HOME=${home} vespiary ${name}$`
        ),
        name
      );
    }
  });

  it('start programs from the folder of this Node.js and the system’s', async () => {
    const links = join(home, 'links');
    await mkdir(links);
    await symlink(process.execPath, join(links, 'node'));
    const path = await rootPath({ PATH: `${links}:${home}:/usr/bin` });
    const dirs = path.split(delimiter);
    const theirs = await othersOnTheWay(process.execPath);
    const node = dirs.indexOf(dirname(process.execPath));
    assert.equal(node, theirs ? dirs.length - 1 : 0, path);
    assert.ok(dirs.includes('/usr/bin'));
    assert.ok(!dirs.some(dir => dir.startsWith(home)), path);
  });

  it('takes a temporary folder of another user out of the environment', async t => {
    t.mock.method(/** @type {any} */ (process), 'getuid', () => 0);
    const io = /** @type {any} */ ({
      env: { ...env, TMPDIR: home, TMP: '/usr', TEMP: '/nonexistent' },
      cwd: '/',
    });
    const install = buildProgram(io).commands.find(
      child => child.name() === 'install'
    );
    const tools = install?.commands.find(child => child.name() === 'tools');
    assert.ok(tools);
    await guardRoot(tools, { args: ['install', 'tools'], io });
    assert.equal(io.env.TMPDIR, undefined);
    assert.equal(io.env.TMP, '/usr');
    assert.equal(io.env.NODE_DISABLE_COMPILE_CACHE, '1');
  });

  it('gives no account a data directory it cannot reach', async () => {
    const account = { name: 'nobody', uid: 65_534, home: '/', shell: '' };
    const above = join(home, 'closed');
    await mkdir(above, { mode: 0o700 });
    await assert.rejects(
      assertReachable(account, join(above, 'data'), env),
      /nobody cannot enter .*, so its daemon could not use .*closed\/data.* run chown -R --from=root nobody: \/var\/lib\/vespiary, then/
    );
    await assertReachable({ ...account, uid: 0 }, join(above, 'data'), env);
    await assertReachable(account, '/usr/none', env);
  });

  it('tells root nothing that would open or break the machine', async t => {
    t.mock.method(/** @type {any} */ (process), 'getuid', () => 0);
    const io = /** @type {any} */ ({
      env: { ...env, VESPIARY_HOME: '/tmp/vsp-no-such-home' },
      cwd: '/',
    });
    const status = buildProgram(io).commands.find(
      child => child.name() === 'status'
    );
    assert.ok(status);
    await assert.rejects(guardRoot(status, { args: ['status'], io }), error => {
      assert.match(String(error), /\/tmp can be changed by everybody/);
      assert.doesNotMatch(String(error), /chmod/);

      return true;
    });

    const client = createClient({ kind: 'socket', socket: join(home, 'none') });
    await assert.rejects(client.get('/status'), error => {
      assert.match(String(error), /start it with `systemctl start vespiary`/);
      assert.doesNotMatch(String(error), /vespiary daemon`/);

      return true;
    });
  });

  it('ends a request that root’s daemon never answers', async t => {
    const socket = socketPath(home, 'silent.sock');
    const server = createServer(() => {});
    await new Promise(resolve => {
      server.listen(socket, () => resolve(null));
    });
    t.after(() => server.closeAllConnections());
    t.after(() => server.close());
    const client = createClient({ kind: 'socket', socket, timeoutMs: 50 });
    await assert.rejects(client.get('/status'), /did not answer in time/);
  });

  it('keeps the account of the installed unit, and reports one that runs as root', async () => {
    const options = { scope: /** @type {const} */ ('system'), home, env };
    const kept = await serviceAccount({
      ...options,
      unit: { home, user: 'nobody' },
    });
    assert.equal(kept.name, 'nobody');
    const other = await serviceAccount({
      ...options,
      unit: { home: '/elsewhere', user: 'nobody' },
    });
    assert.equal(other.name, me.username);
    for (const user of ['root', undefined]) {
      await assert.rejects(
        serviceAccount({ ...options, unit: { home, user } }),
        new RegExp(
          `the installed .*vespiary\\.service runs the daemon as root.*--user ${me.username}`
        )
      );
    }
  });

  it('writes only units the update helper puts back on a rollback', () => {
    const options = {
      home,
      user: 'vespiary',
      group: 'vespiary',
      userHome: home,
      port: 7700,
    };
    const units = {
      ...renderAgentUnits(options),
      ...renderReviewUnits(options),
    };
    assert.deepEqual(
      ['vespiary.service', 'vespiary.socket', ...Object.keys(units)].toSorted(),
      SERVICE_UNITS.toSorted()
    );
  });
});
