import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { SYSTEM_PATH } from '#test/constants.mjs';
import { ROOT, readText } from '#test/repo.mjs';
import { socketPath } from '#test/socket.mjs';

import { reviewUserCheck } from '../doctor/review-user.mjs';
import { hiddenFromReview } from '../review-user.mjs';
import { renderAgentUnits, renderReviewUnits } from '../systemd.mjs';
import { fakeBin, tempDir } from './fixtures/cli.mjs';

/** @import { Server } from 'node:net' */

const options = {
  home: '/var/lib/vespiary',
  user: 'vespiary',
  group: 'vespiary',
  userHome: '/var/lib/vespiary',
  port: 7700,
};
const SERVICE = 'vespiary-review@.service';
const SOCKET = 'vespiary-review.socket';

/**
 * @param {string} unit - A unit's text
 * @param {RegExp} directive - The lines wanted
 * @returns {string[]} Them, without the quotes systemd allows
 */
const lines = (unit, directive) =>
  unit
    .split('\n')
    .filter(line => directive.test(line))
    .map(line => line.replaceAll('"', ''));

describe('the units of the review user', () => {
  const review = renderReviewUnits(options);
  const agent = renderAgentUnits(options);
  const service = review[SERVICE] ?? '';

  it("run it in a group of its own, with the daemon's only for the way in", () => {
    assert.deepEqual(lines(service, /^(User|Group|SupplementaryGroups)=/), [
      'User=vespiary-review',
      'Group=vespiary-review',
      'SupplementaryGroups=vespiary',
    ]);
  });

  it('give it an empty data directory with only the program folders', () => {
    assert.deepEqual(
      lines(service, /^(TemporaryFileSystem|Bind\w*Paths|ReadWritePaths)=/),
      [
        'TemporaryFileSystem=/var/lib/vespiary:ro',
        'BindReadOnlyPaths=-/var/lib/vespiary/.local -/var/lib/vespiary/.opencode -/var/lib/vespiary/bin',
      ]
    );
  });

  it('hide and deny at least what the agent unit does', () => {
    const rules = /^(InaccessiblePaths|SocketBindDeny|IPAddressDeny)=/;
    assert.deepEqual(
      lines(service, rules),
      lines(agent['vespiary-agent@.service'] ?? '', rules)
    );
  });

  // A router's nameserver often has such an address, and the nameserver check
  // says nothing about one.
  it("leave it the IPv6 neighbours that jobs' units have", () => {
    assert.doesNotMatch(lines(service, /^IPAddressDeny=/).join(), /fe80::\/10/);
  });

  it("listen in the folder no job sees, for the daemon's user alone", () => {
    assert.deepEqual(
      lines(review[SOCKET] ?? '', /^(ListenStream|SocketUser|SocketMode)=/),
      [
        'ListenStream=/run/vespiary-agent/review.sock',
        'SocketUser=vespiary',
        'SocketMode=0600',
      ]
    );
  });

  it('leave the agent units without a word of it', () => {
    assert.doesNotMatch(Object.values(agent).join('\n'), /review/i);
  });

  it('are shipped for a manual install as they are rendered', async () => {
    const directive =
      /^(User|Group|SupplementaryGroups|Slice|UMask|KillMode|NoNewPrivileges|IPAddressDeny|SocketBindDeny|InaccessiblePaths|TemporaryFileSystem|BindReadOnlyPaths|ListenStream|SocketMode|Accept)=/;
    for (const name of [SERVICE, SOCKET]) {
      const shipped = await readText(join('deploy/systemd', name));
      const found = lines(shipped, directive).toSorted();
      assert.deepEqual(
        found,
        lines(review[name] ?? '', directive).toSorted(),
        `${ROOT}: ${name}`
      );
    }
  });
});

describe(
  'the programs the review unit can start',
  { skip: process.platform === 'win32' },
  () => {
    /** @type {{ dir: string, cleanup: () => Promise<void> }} */
    let temp;
    before(async () => {
      temp = await tempDir('vsp-shown-');
    });
    after(async () => {
      await temp.cleanup();
    });

    it('are those outside the data directory or in a folder it shows', async () => {
      const home = join(temp.dir, 'home');
      const shown = join(home, 'bin', 'node');
      const hidden = join(home, '.npm-global', 'vespiary.mjs');
      const link = join(home, 'bin', 'vespiary');
      await mkdir(join(home, 'bin'), { recursive: true });
      await mkdir(join(home, '.npm-global'));
      await writeFile(shown, 'x');
      await writeFile(hidden, 'x');
      await symlink(hidden, link);
      // A data directory that is itself a link.
      const other = join(temp.dir, 'other');
      await symlink(home, other);

      const found = await hiddenFromReview(home, [shown, '/usr/bin/node']);
      assert.equal(found, null);
      for (const [dir, path] of /** @type {const} */ ([
        [home, hidden],
        [home, link],
        [other, hidden],
      ])) {
        const lost = await hiddenFromReview(dir, [path]);
        assert.match(lost ?? '', /\.npm-global/, `${dir}: ${path}`);
      }
    });
  }
);

describe('doctor on the review user', { skip: !process.getuid }, () => {
  /** @type {{ dir: string, cleanup: () => Promise<void> }} */
  let temp;
  /** @type {Server} */
  let server;
  /** @type {string} */
  let agentSocket;
  /** @type {any} */
  let answer;
  /** @type {boolean | null} */
  let refused;
  /** @type {number} */
  let daemonGid;

  before(async () => {
    temp = await tempDir('vsp-review-');
    const info = await stat(temp.dir);
    daemonGid = info.gid;
    const socket = socketPath(temp.dir, 'review.sock');
    agentSocket = join(socket, '..', 'launch.sock');
    server = createServer(connection => {
      connection.once('data', data => {
        const { op } = JSON.parse(String(data));
        const port = { pid: 1, startTime: null, uid: ids.uid, refused };
        connection.end(`${JSON.stringify(op === 'port' ? port : answer)}\n`);
      });
    });
    server.listen(socket);
    await once(server, 'listening');
  });
  after(async () => {
    server.close();
    await temp.cleanup();
  });

  // Above the ids of the accounts and groups of any test machine.
  const ids = { uid: 61_001, gid: 61_002 };
  /** @returns {object} What a unit as shipped says of its user */
  const sound = () => ({
    gid: ids.gid,
    groups: [ids.gid, daemonGid],
    shown: ['.local', 'bin'],
    writable: [],
  });

  /**
   * @param {{ made?: boolean, account?: string, agentUser?: string | null,
   * socket?: string, platform?: NodeJS.Platform, agentGroups?: string,
   * port?: number }} [machine] - What differs from a machine that is set up
   * @returns {ReturnType<typeof reviewUserCheck>} The check
   */
  const check = async ({
    made = true,
    account = `${ids.uid}:${ids.gid}`,
    agentUser = 'vespiary-agent',
    socket = agentSocket,
    platform = 'linux',
    agentGroups = `${daemonGid}`,
    port = 7700,
  } = {}) => {
    const bin = await fakeBin(temp.dir, {
      // A real `id` that cannot tell fails.
      id: agentGroups ? `echo '${agentGroups}'` : 'exit 1',
      getent: `case "$1 $2" in
"passwd vespiary-review") ${made ? `echo "$2:x:${account}::/nonexistent:/bin/false"` : 'exit 2'} ;;
"group vespiary-review") echo "$2:x:${ids.gid}:" ;;
*) echo "$2:x:61003:${daemonGid}::/nonexistent:/bin/false" ;;
esac`,
    });
    const config = /** @type {any} */ ({
      home: temp.dir,
      listen: { host: '127.0.0.1', port },
      executor: { agentUser, agentSocket: socket },
    });

    return reviewUserCheck({
      config,
      env: { PATH: `${bin}:${SYSTEM_PATH}` },
      platform,
    });
  };

  /** @param {object} [identity] - What differs from a sound unit */
  const reply = (identity = {}) => {
    refused = true;
    answer = {
      pid: 1,
      startTime: null,
      uid: ids.uid,
      identity: { ...sound(), ...identity },
    };
  };

  it('says nothing where nobody made the user', async () => {
    const absent = await check({ made: false });
    const elsewhere = await check({ platform: 'darwin' });
    assert.equal(absent, null);
    assert.equal(elsewhere, null);
  });

  it('accepts a sound unit, and claims no isolation for it', async () => {
    reply();
    const found = await check();
    assert.equal(found?.status, 'ok', found?.detail);
    assert.match(found?.detail ?? '', /No review runs as it yet/);
    assert.match(found?.detail ?? '', /can still influence a review/);
  });

  it('names what a unit leaves open', async () => {
    for (const [identity, said] of /** @type {const} */ ([
      [{ groups: [ids.gid, daemonGid, 61_009] }, /groups it must not have/],
      [{ gid: daemonGid }, /groups it must not have/],
      [{ shown: ['.local', 'repos'] }, /does not hide the data directory/],
      [{ shown: null }, /does not hide the data directory/],
      [{ writable: ['/var/lib/vespiary'] }, /can write \/var\/lib\/vespiary/],
    ])) {
      reply(identity);
      const found = await check();
      assert.equal(found?.status, 'warn', String(said));
      assert.match(found?.detail ?? '', said);
      assert.match(found?.detail ?? '', /can still influence a review/);
    }
  });

  it('warns where the unit is not kept from the port of the daemon', async () => {
    for (const [said, detail] of /** @type {const} */ ([
      [false, /can listen on the daemon's port/],
      [null, /did not say whether it is kept/],
    ])) {
      reply();
      refused = said;
      const found = await check();
      assert.equal(found?.status, 'warn', String(said));
      assert.match(found?.detail ?? '', detail);
    }

    // No rule can name a random port, so there is nothing to try.
    const random = await check({ port: 0 });
    assert.equal(random?.status, 'ok', random?.detail);
  });

  it('refuses a launcher that runs as somebody else or is not there', async () => {
    reply();
    answer.uid = 61_004;
    const other = await check();
    assert.match(other?.detail ?? '', /does not run as vespiary-review/);
    const away = await check({ socket: join(temp.dir, 'none', 'launch.sock') });
    assert.equal(away?.status, 'warn');
    assert.match(away?.detail ?? '', /agent launcher at/);
  });

  it('refuses an account that separates nothing, before asking it', async () => {
    reply();
    const shared = await check({ account: `${ids.uid}:${daemonGid}` });
    assert.match(shared?.detail ?? '', /needs a group of its own/);
    const alone = await check({ agentUser: null });
    assert.match(alone?.detail ?? '', /needs the agent user/);
    const member = await check({ agentGroups: `${daemonGid} ${ids.gid}` });
    assert.equal(member?.status, 'warn');
    assert.match(member?.detail ?? '', /agent user is in the group/);
    const unknown = await check({ agentGroups: '' });
    assert.match(unknown?.detail ?? '', /groups of the agent user cannot/);
  });
});
