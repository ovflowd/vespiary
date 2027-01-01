import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { METADATA_DENY, UNIT_METADATA_DENY } from '#core/constants.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';

import { cli, fakeBin, tempDir } from '../../__tests__/fixtures/cli.mjs';
import { installService } from '../../service.mjs';
import { cloudMetadataCheck } from '../cloud-metadata.mjs';

describe('cloud metadata on this machine', () => {
  /** @type {Awaited<ReturnType<typeof tempDir>>} */
  let temp;
  before(async () => {
    temp = await tempDir();
  });
  after(async () => {
    await temp.cleanup();
  });

  let count = 0;

  /**
   * A machine whose systemd reports these filters, with these nameservers.
   *
   * @param {string[]} filters - The filters of the daemon's unit, then of the
   * jobs'
   * @param {string[]} servers - What /etc/resolv.conf names
   * @returns {Promise<{ env: NodeJS.ProcessEnv, resolvConf: string }>} How
   * to ask it
   */
  const machine = async (filters, servers) => {
    const dir = join(temp.dir, `machine-${count++}`);
    const shown = [0, 1]
      .map(i =>
        filters[i]
          ? `LoadState=loaded\n${filters[i]}`
          : 'LoadState=not-found\nIPAddressDeny='
      )
      .join('\n\n');
    const bin = await fakeBin(dir, { systemctl: `echo '${shown}'` });
    const resolvConf = join(dir, 'resolv.conf');
    await writeFile(
      resolvConf,
      `# nameserver 169.254.169.254\n${servers.map(server => `nameserver ${server}\n`).join('')}search corp.test\n`
    );

    return { env: { PATH: `${bin}:${SYSTEM_PATH}` }, resolvConf };
  };
  const both = [UNIT_METADATA_DENY, UNIT_METADATA_DENY];

  /**
   * What a system unit needs, on a machine with these nameservers.
   * @returns
   * {Promise<{ scope: "system"; user: string; home: string; listen: { host: string; port: number; }; env: { PATH: string; HOME: string; }; resolvConf: string; }>}
   */
  const systemUnit = async (/** @type {string[]} */ servers) => {
    const { resolvConf } = await machine([], servers);

    return {
      scope: /** @type {const} */ ('system'),
      user: userInfo().username,
      home: join(temp.dir, 'home'),
      listen: { host: '127.0.0.1', port: 7700 },
      env: { PATH: SYSTEM_PATH, HOME: temp.dir },
      resolvConf,
    };
  };

  it('passes units with the line behind a local resolver, and skips a machine without them', async () => {
    const everything = 'IPAddressDeny=::/0 0.0.0.0/0';
    for (const filters of [
      both,
      [UNIT_METADATA_DENY, METADATA_DENY],
      [everything, everything],
      [UNIT_METADATA_DENY],
    ]) {
      const closed = await machine(filters, ['127.0.0.53']);
      const ok = await cloudMetadataCheck(closed);
      assert.equal(ok.status, 'ok', filters.join());
    }
    const bare = await machine([], ['169.254.169.254']);
    const skipped = await cloudMetadataCheck(bare);
    assert.equal(skipped.status, 'skip');
  });

  it('names what an older unit still reaches, and asks for a new install', async () => {
    const old = await machine(
      [
        UNIT_METADATA_DENY,
        'IPAddressDeny=169.254.0.0/16 fe80::/10 fd00:ec2::254/128 168.63.129.16/32',
      ],
      ['127.0.0.53']
    );
    const check = await cloudMetadataCheck(old);
    assert.equal(check.status, 'warn');
    assert.match(check.detail, /reach fd20:ce::254\/128, .*; as root/);
    assert.doesNotMatch(check.detail, /169\.254/);
    assert.match(check.detail, /install service --systemd-system/);
    const none = await machine(['IPAddressDeny='], ['127.0.0.53']);
    const open = await cloudMetadataCheck(none);
    assert.match(open.detail, /169\.254\.0\.0\/16/);
  });

  it('says when a drop-in lets a unit act as the machine', async () => {
    const allowed = await machine(
      [
        UNIT_METADATA_DENY,
        `${UNIT_METADATA_DENY}\nIPAddressAllow=169.254.169.254/32`,
      ],
      ['127.0.0.53']
    );
    const check = await cloudMetadataCheck(allowed);
    assert.equal(check.status, 'info');
    assert.match(check.detail, /IPAddressAllow=/);
  });

  it('fails where the units reach no nameserver, and warns where they reach only some', async () => {
    for (const server of ['168.63.129.16', '169.254.169.254', 'fd20:ce::254']) {
      const none = await machine(both, [server]);
      const failed = await cloudMetadataCheck(none);
      assert.equal(failed.status, 'fail', server);
      assert.ok(failed.detail.includes(server));
      assert.match(failed.detail, /bare-metal\.md#cloud-vms/);
      const some = await machine(both, [server, '10.0.0.2']);
      const warned = await cloudMetadataCheck(some);
      assert.equal(warned.status, 'warn', server);
    }
  });

  it("asks the review user's unit too, where there is one", async () => {
    const dir = join(temp.dir, 'review');
    const bin = await fakeBin(dir, {
      systemctl: `for unit in "$@"; do case "$unit" in
vespiary.service | vespiary-agent@*) printf 'LoadState=loaded\\n%s\\n\\n' '${UNIT_METADATA_DENY}' ;;
vespiary-review@*) printf 'LoadState=loaded\\nIPAddressDeny=\\n\\n' ;;
esac; done`,
    });
    const resolvConf = join(dir, 'resolv.conf');
    await writeFile(resolvConf, 'nameserver 127.0.0.53\n');
    const env = { PATH: `${bin}:${SYSTEM_PATH}` };
    const check = await cloudMetadataCheck({ env, resolvConf });
    assert.equal(check.status, 'warn');
    assert.match(check.detail, /169\.254\.0\.0\/16/);
  });

  it("takes a router's link-local nameserver, which the units do reach", async () => {
    const router = await machine(both, ['fe80::1%eth0']);
    const check = await cloudMetadataCheck(router);
    assert.equal(check.status, 'ok');
    const options = await systemUnit(['fe80::1%eth0']);
    const { hints } = await installService({ ...options, print: true });
    assert.ok(!hints.some(hint => hint.includes('fe80::1')));
  });

  it('installs no system unit whose daemon would find no host, and offers no command for it', async t => {
    t.mock.method(/** @type {any} */ (process), 'getuid', () => 1000);
    const options = await systemUnit(['168.63.129.16', '169.254.169.254']);
    await assert.rejects(installService(options), error => {
      const { code, message } = /** @type {any} */ (error);
      assert.equal(code, 'E_INVALID');
      assert.match(message, /only at 168\.63\.129\.16 and 169\.254\.169\.254/);
      assert.match(message, /127\.0\.0\.53/);
      assert.doesNotMatch(message, /sudo|tee|--print/);
      // An update shows the first 500 characters.
      assert.ok(message.length < 450, `${message.length}`);

      return true;
    });

    // A user unit has no filter, so nothing changes for it.
    const user = await installService({
      ...options,
      scope: 'user',
      print: true,
    });
    assert.doesNotMatch(user.unit, /IPAddressDeny/);
    assert.deepEqual(user.hints, []);
  });

  it('prints a whole unit on any machine, and says what is wrong beside it', async () => {
    const local = await systemUnit(['127.0.0.53']);
    const good = await installService({ ...local, print: true });
    assert.ok(good.unit.includes(`\n${UNIT_METADATA_DENY}\n`));
    for (const [servers, reason] of [
      [['169.254.169.254'], /would find no host/],
      [['169.254.169.254', '10.0.0.2'], /ask only the others/],
    ]) {
      const options = await systemUnit(/** @type {string[]} */ (servers));
      const printed = await installService({ ...options, print: true });
      assert.equal(printed.unit, good.unit);
      assert.match(printed.hints.join('\n'), /** @type {RegExp} */ (reason));
    }
  });

  it('keeps hints out of the printed unit, which often goes into a file', async () => {
    const bin = await fakeBin(join(temp.dir, 'print'), { getent: 'exit 2' });
    const shown = await cli(
      [
        'install',
        'service',
        '--systemd-system',
        '--print',
        '--user',
        userInfo().username,
      ],
      {
        env: {
          PATH: `${bin}:${SYSTEM_PATH}`,
          HOME: temp.dir,
          VESPIARY_HOME: join(temp.dir, 'home'),
        },
      }
    );
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(
      shown.stdout,
      /^\[Unit\]\n[\s\S]*\nWantedBy=multi-user\.target\n$/
    );
    assert.doesNotMatch(shown.stdout, /can read master\.key/);
    assert.match(shown.stderr, /can read master\.key/);
  });
});
