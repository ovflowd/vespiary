import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { after, beforeEach, describe, it, mock } from 'node:test';

import { UNIT_METADATA_DENY } from '#core/constants.mjs';
import { shellQuote } from '#core/shell.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';
import { tempDirectory } from '#test/temp.mjs';

import * as constants from '../constants.mjs';

// An install as root, into a directory of its own.
const temp = await tempDirectory('agent-bounds-');
const uid = process.getuid?.() ?? 0;
const root = temp.path;
after(async () => {
  mock.restoreAll();
  await temp.remove();
});
const etc = join(root, 'etc');
const units = join(etc, 'systemd', 'system');
// The mocked accounts must own none of the fixture's folders.
const owner = await stat(root);
const [agentId, daemonGid] = [990, 980, 970, 960].filter(
  id => id !== owner.uid && id !== owner.gid
);
const slice = `user-${agentId}.slice.d`;
mock.module('../constants.mjs', {
  namedExports: { ...constants, ETC_DIR: etc, SYSTEM_UNIT_DIR: units },
});
mock.method(/** @type {any} */ (process), 'getuid', () => 0);

const { fakeBin } = await import('./fixtures/cli.mjs');
const { installService } = await import('../service.mjs');
const { unitPath } = await import('../systemd.mjs');
assert.equal(unitPath('system', {}), join(units, 'vespiary.service'));

/** What cron says to a user it lets in, and to one it does not. */
const OPEN = 'echo "no crontab for nobody" >&2; exit 1';
const CLOSED =
  'echo "You (nobody) are not allowed to use this program" >&2; exit 1';

/**
 * Installs the system units as root would.
 *
 * @param {Record<string, string>} [commands] - What stands in for commands
 * @param {{host: string, port: number}} [listen] - Daemon address
 * @param {string} [home] - The data directory
 * @returns {Promise<string[]>} The hints
 */
const install = async (
  { setpriv = OPEN, enters = '0', ...commands } = {},
  listen = { host: '127.0.0.1', port: 7700 },
  home = '/srv/vespiary'
) => {
  const bin = await fakeBin(root, {
    id: `case "$*" in
"-G -- vespiary-agent") echo ${agentId} ;;
"-G -- vespiary") echo ${daemonGid} ${process.getgroups?.().join(' ')} ;;
*) exit 1 ;;
esac`,
    getent: `case "$1 $2" in
"passwd vespiary-agent") echo "$2:x:${agentId}:${agentId}::/nonexistent:/bin/false" ;;
passwd*) echo "$2:x:${uid}:${daemonGid}::/srv/vespiary:/bin/sh" ;;
*) echo "$2:x:${daemonGid}:" ;;
esac`,
    systemctl: `case "$*" in
show*) echo loaded ;;
daemon-reload) ls "${units}" > "${root}/reloaded" ;;
"is-active user@${agentId}.service") test -e "${root}/active" ;;
esac`,
    crontab: 'echo "no crontab for vespiary-agent" >&2; exit 1',
    // Only the fixture's private folder denies access, regardless of the host.
    setpriv: `case "$*" in
*" test -x "${shellQuote(join(root, 'people'))}) exit ${enters} ;;
*" test -x "*) exit 0 ;;
esac
${setpriv}`,
    ...commands,
  });
  const { hints } = await installService({
    scope: 'system',
    user: 'vespiary',
    home,
    listen,
    env: { PATH: `${bin}:${SYSTEM_PATH}` },
    resolvConf: join(etc, 'resolv.conf'),
  });

  return hints;
};
/**
 * @param {string} name - A file of the test's /etc
 * @returns {Promise<string>}
 */
const read = name => readFile(join(etc, name), 'utf8');

describe('what the agent user starts outside its unit', () => {
  beforeEach(async () => {
    await rm(join(root, 'active'), { force: true });
    await rm(join(root, 'reloaded'), { force: true });
    await rm(etc, { recursive: true, force: true });
    await mkdir(units, { recursive: true });
    await writeFile(join(etc, 'resolv.conf'), 'nameserver 127.0.0.53\n');
  });

  it("has the metadata addresses and the daemon's port closed on its slice before systemd reads the units", async () => {
    await install();
    const text = await read(`systemd/system/${slice}/vespiary.conf`);
    assert.equal(text, `[Slice]\n${UNIT_METADATA_DENY}\nSocketBindDeny=7700\n`);
    const reloaded = await readFile(join(root, 'reloaded'), 'utf8');
    assert.ok(reloaded.split('\n').includes(slice));
  });

  it('is named when it already runs, since the line holds only from its next start', async () => {
    const again = new RegExp(`systemctl restart user@${agentId}\\.service`);
    const quiet = await install();
    assert.doesNotMatch(quiet.join('\n'), again);

    await rm(join(units, slice), { recursive: true });
    await writeFile(join(root, 'active'), '');
    const running = await install();
    assert.match(running.join('\n'), again);
    // The port needs no restart, unless something already has it.
    assert.match(
      running.join('\n'),
      /Elsewhere only a container that already publishes port 7700 needs that/
    );
    const unchanged = await install();
    assert.doesNotMatch(unchanged.join('\n'), again);

    // An older release's list was shorter.
    await writeFile(
      join(units, slice, 'vespiary.conf'),
      '[Slice]\nIPAddressDeny=169.254.0.0/16\n'
    );
    const changed = await install();
    assert.match(changed.join('\n'), again);
  });

  it('is kept from cron where that is open to every user, and from nothing else', async () => {
    await install();
    const listed = await read('cron.deny');
    assert.equal(listed, 'vespiary-agent\n');
    const { mode } = await stat(join(etc, 'cron.deny'));
    assert.equal(mode & 0o777, 0o644);
    // Without a list only root may use `at`.
    const files = await readdir(etc);
    assert.ok(!files.includes('at.deny'));
  });

  it("leaves cron alone where it is root's or missing: a list would open it to others", async () => {
    for (const setpriv of [CLOSED, 'echo "crontab: not found" >&2; exit 127']) {
      await install({ setpriv });
      const files = await readdir(etc);
      assert.ok(!files.includes('cron.deny'), setpriv);
    }
  });

  it('goes on a line of its own in lists that exist, once', async () => {
    await writeFile(join(etc, 'cron.deny'), 'guest');
    await writeFile(join(etc, 'at.deny'), 'guest\n');
    await install({ setpriv: CLOSED });
    await install({ setpriv: CLOSED });
    for (const name of ['cron.deny', 'at.deny']) {
      const listed = await read(name);
      assert.equal(listed, 'guest\nvespiary-agent\n', name);
    }
  });

  it('has a crontab from before named, since cron goes on with it', async () => {
    const without = await install();
    assert.ok(!without.some(hint => hint.includes('crontab')));
    const hints = await install({ crontab: 'echo "* * * * * true"' });
    assert.ok(
      hints.some(hint => hint.includes('crontab -r -u vespiary-agent'))
    );
  });

  it("hands over what was root's, and not what jobs made", async () => {
    await install();
    const file = join(units, 'vespiary.service');
    const unit = await read('systemd/system/vespiary.service');
    await writeFile(file, unit.replace(/^User=.*$/m, 'User=root'));
    const hints = await install();
    const hint = hints.find(text => text.includes('ran as root until now'));
    // A plain chown -R would also take the files of the agent user, by which
    // Vespiary knows what a job left.
    assert.match(
      hint ?? '',
      /'vespiary-agent@\*', chown -R --from=root vespiary: \/srv\/vespiary, then start vespiary\.socket and vespiary\.service, and vespiary-agent\.socket if you have it$/
    );
  });

  it('does not stop the install when a list cannot be written', async () => {
    await mkdir(join(etc, 'cron.deny'));
    const hints = await install();
    assert.ok(hints.some(hint => hint.includes('from cron and at')));
    const unit = await read('systemd/system/vespiary.service');
    assert.match(unit, /^\[Unit\]/);
  });

  it('gets the command that lets it in, and no units, where a folder keeps it out', async () => {
    const closed = join(root, 'people');
    const home = join(closed, '.local', 'share', 'vespiary');
    await mkdir(home, { recursive: true });
    // Its group writes it: the daemon's group is to pass through only.
    await chmod(closed, 0o770);
    const listen = { host: '127.0.0.1', port: 7700 };

    await assert.rejects(
      install({ enters: '1' }, listen, home),
      error =>
        error instanceof Error &&
        error.message.includes('vespiary-agent cannot pass through') &&
        /chgrp vespiary .*people.* && chmod g=x .*people/.test(error.message)
    );
    const files = await readdir(units);
    assert.deepEqual(files, []);
    // An access list can let the agent user in where the mode does not.
    await install({}, listen, home);
    const unit = await read('systemd/system/vespiary-agent@.service');
    assert.match(unit, /^User=vespiary-agent$/m);
  });

  it('gets nothing from an install that is refused for its nameserver', async () => {
    await writeFile(join(etc, 'resolv.conf'), 'nameserver 169.254.169.254\n');
    await assert.rejects(install(), /169\.254\.169\.254/);
    const files = await readdir(units);
    assert.deepEqual(files, []);
  });

  it(
    "keeps jobs from the port in the daemon's listen setting",
    { skip: process.platform !== 'linux' && 'the agent unit needs Linux' },
    async () => {
      // systemd cannot hold a host name's address, but the rule needs only a port.
      for (const [host, port, expected] of /** @type {const} */ ([
        ['127.0.0.1', 8443, ['SocketBindDeny=8443']],
        ['box.lan', 7700, ['SocketBindDeny=7700']],
        ['127.0.0.1', 0, null],
      ])) {
        await install({}, { host, port });
        // Docker for jobs runs on the slice, outside the unit of a job.
        for (const name of [
          'vespiary-agent@.service',
          `${slice}/vespiary.conf`,
        ]) {
          const text = await read(join('systemd/system', name));
          const rules = text.match(/^SocketBind.*$/gm);
          assert.deepEqual(rules, expected, `${name} for ${host}:${port}`);
        }
      }
    }
  );
});
