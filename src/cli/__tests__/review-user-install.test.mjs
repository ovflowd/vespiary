import assert from 'node:assert/strict';
import {
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { after, beforeEach, describe, it, mock } from 'node:test';

import { SYSTEM_PATH } from '#test/constants.mjs';
import { tempDirectory } from '#test/temp.mjs';

import * as constants from '../constants.mjs';

// An install as root, into a directory of its own.
const temp = await tempDirectory('review-user-install-');
const uid = process.getuid?.() ?? 0;
const root = temp.path;
after(async () => {
  mock.restoreAll();
  await temp.remove();
});
const etc = join(root, 'etc');
const units = join(etc, 'systemd', 'system');
mock.module('../constants.mjs', {
  namedExports: { ...constants, ETC_DIR: etc, SYSTEM_UNIT_DIR: units },
});
mock.method(/** @type {any} */ (process), 'getuid', () => 0);

const { fakeBin } = await import('./fixtures/cli.mjs');
const { installService } = await import('../service.mjs');

const REVIEW_UNITS = ['vespiary-review.socket', 'vespiary-review@.service'];

/**
 * Installs the system units as root would. The daemon is user and group
 * `vespiary` (980), the agent user 990.
 *
 * @param {{ review?: string, group?: string, agent?: boolean, agentGroups?:
 * string, home?: string, path?: string[] }} [machine] - The `uid:gid` of the
 * review user and the gid of its group, where there are any, the groups of the
 * agent user, the data directory, and folders ahead of the PATH
 * @returns {Promise<{ hints: string, calls: string }>} The hints and what
 * systemctl was asked
 */
const install = async ({
  review,
  group,
  agent = true,
  agentGroups = '980',
  home = '/srv/vespiary',
  path = [],
} = {}) => {
  const [reviewUid, reviewGid] = review?.split(':') ?? [];
  const passwd = review
    ? `echo "$2:x:${reviewUid}:${reviewGid}::/nonexistent:/bin/false"`
    : 'exit 2';
  const ownGroup = group ? `echo "$2:x:${group}:"` : 'exit 2';
  const agentEntry = agent
    ? 'echo "$2:x:990:980::/nonexistent:/bin/false"'
    : 'exit 2';
  const bin = await fakeBin(root, {
    id: `echo '${agentGroups}'`,
    getent: `case "$1 $2" in
"passwd vespiary-review") ${passwd} ;;
"group vespiary-review") ${ownGroup} ;;
"passwd vespiary-agent") ${agentEntry} ;;
passwd*) echo "$2:x:${uid}:980::/srv/vespiary:/bin/sh" ;;
*) echo "$2:x:980:" ;;
esac`,
    systemctl: `echo "$*" >> "${root}/systemctl"
case "$*" in
show*) echo loaded ;;
"is-active user@990.service" | "is-active user@970.service") exit 3 ;;
esac`,
    crontab: 'echo "no crontab for them" >&2; exit 1',
    setpriv:
      'case "$*" in *" test -x "*) exit 0 ;; esac\necho "no crontab for nobody" >&2; exit 1',
  });
  const installed = await installService({
    scope: 'system',
    user: 'vespiary',
    home,
    listen: { host: '127.0.0.1', port: 7700 },
    env: { PATH: [...path, bin, SYSTEM_PATH].join(':') },
    resolvConf: join(etc, 'resolv.conf'),
  });
  const calls = await readFile(join(root, 'systemctl'), 'utf8');

  return { hints: installed.hints.join('\n'), calls };
};

/** @returns {Promise<string[]>} The review units that were written */
const written = async () => {
  const names = await readdir(units);

  return names.filter(name => name.startsWith('vespiary-review')).toSorted();
};

/**
 * @param {string} name - A file of the test's /etc
 * @returns {Promise<string>} Its text
 */
const read = name => readFile(join(etc, name), 'utf8');

describe('installing for the review user', () => {
  beforeEach(async () => {
    await rm(join(root, 'systemctl'), { force: true });
    await rm(etc, { recursive: true, force: true });
    await mkdir(units, { recursive: true });
    await writeFile(join(etc, 'resolv.conf'), 'nameserver 127.0.0.53\n');
  });

  it('changes nothing where nobody made the user', async () => {
    const { hints, calls } = await install();
    const names = await written();
    const denied = await read('cron.deny');
    assert.deepEqual(names, []);
    assert.equal(denied, 'vespiary-agent\n');
    assert.doesNotMatch(calls, /vespiary-review/);
    assert.doesNotMatch(hints, /vespiary-review/);
  });

  it('writes and enables its units, and bounds what it starts outside them', async () => {
    const done = await install({ review: '970:970', group: '970' });
    const names = await written();
    assert.deepEqual(names, REVIEW_UNITS);
    const service = await read('systemd/system/vespiary-review@.service');
    assert.match(service, /^User=vespiary-review$/m);
    assert.match(service, /^SupplementaryGroups=vespiary$/m);
    assert.match(done.calls, /^enable --now vespiary-review\.socket$/m);
    const denied = await read('cron.deny');
    assert.deepEqual(denied.trim().split('\n').toSorted(), [
      'vespiary-agent',
      'vespiary-review',
    ]);
    const slice = await read('systemd/system/user-970.slice.d/vespiary.conf');
    assert.match(slice, /^SocketBindDeny=7700$/m);
  });

  it('refuses a user that shares a group or a user with whom it is kept from', async () => {
    for (const machine of [
      { review: '970:980', group: '970' },
      { review: '970:980', group: '980' },
      { review: '970:970' },
      { review: '990:970', group: '970' },
      { review: `${uid}:970`, group: '970' },
      { review: '0:970', group: '970' },
    ]) {
      const { hints, calls } = await install(machine);
      const names = await written();
      const label = JSON.stringify(machine);
      assert.deepEqual(names, [], label);
      assert.match(hints, /The review launcher was not installed/, label);
      assert.doesNotMatch(calls, /vespiary-review/, label);
    }
  });

  it('refuses where the agent user is in the group of the review user', async () => {
    const { hints, calls } = await install({
      review: '970:970',
      group: '970',
      agentGroups: '980 970',
    });
    const names = await written();
    assert.deepEqual(names, []);
    assert.match(hints, /agent user is in the group vespiary-review/);
    assert.doesNotMatch(calls, /vespiary-review/);
  });

  // `.local` of the data directory is shown, anything beside it is not.
  it('refuses a Node.js that the unit would not show', async () => {
    const home = join(root, 'data');
    for (const [folder, shown] of /** @type {const} */ ([
      [join(home, '.nvm'), false],
      [join(home, '.local', 'bin'), true],
    ])) {
      await mkdir(folder, { recursive: true });
      // The link to the running Node.js that a unit is then given.
      await symlink(process.execPath, join(folder, 'node'));
      const done = await install({
        review: '970:970',
        group: '970',
        home,
        path: [folder],
      });
      const names = await written();
      assert.deepEqual(names, shown ? REVIEW_UNITS : [], folder);
      assert.equal(/could not start/.test(done.hints), !shown, done.hints);
    }
  });

  it('says that the units of an earlier install are still there', async () => {
    const machine = { review: '970:970', group: '970' };
    await install(machine);
    const done = await install({ ...machine, agentGroups: '980 970' });
    const names = await written();
    assert.deepEqual(names, REVIEW_UNITS);
    assert.match(done.hints, /systemctl disable --now vespiary-review\.socket/);
    assert.doesNotMatch(done.hints, /launcher was not installed/);
  });

  it('waits for the agent user', async () => {
    const done = await install({
      review: '970:970',
      group: '970',
      agent: false,
    });
    const names = await written();
    assert.deepEqual(names, []);
    assert.match(done.hints, /the agent user comes first/);
  });
});
