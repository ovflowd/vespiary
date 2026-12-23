import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, it, mock } from 'node:test';

import * as constants from '../constants.mjs';

// An install as root, into a directory of its own.
const root = await mkdtemp(join(tmpdir(), 'agent-port-'));
const etc = join(root, 'etc');
const units = join(etc, 'systemd', 'system');
mock.module('../constants.mjs', {
  namedExports: { ...constants, ETC_DIR: etc, SYSTEM_UNIT_DIR: units },
});
mock.method(/** @type {any} */ (process), 'getuid', () => 0);

const { fakeBin } = await import('./fixtures/cli.mjs');
const { installService } = await import('../service.mjs');

const skip = process.platform !== 'linux' && 'the agent unit needs Linux';

after(async () => {
  mock.restoreAll();
  await rm(root, { recursive: true, force: true });
});

it(
  "keeps jobs from the port in the daemon's listen setting",
  { skip },
  async () => {
    await mkdir(units, { recursive: true });
    await writeFile(join(etc, 'resolv.conf'), 'nameserver 127.0.0.53\n');
    const bin = await fakeBin(root, {
      getent:
        'case "$2" in vespiary-agent) echo "$2:x:990:990::/nonexistent:/bin/false" ;; *) echo "$2:x:980:980::/srv/vespiary:/bin/sh" ;; esac',
      systemctl:
        'case "$*" in show*) echo loaded ;; is-active*) exit 3 ;; esac',
      crontab: 'echo "no crontab" >&2; exit 1',
      setpriv: 'echo "no crontab for nobody" >&2; exit 1',
    });
    // systemd cannot hold a host name's address, but the rule needs only a port.
    for (const [host, port, expected] of /** @type {const} */ ([
      ['127.0.0.1', 8443, ['SocketBindDeny=8443']],
      ['box.lan', 7700, ['SocketBindDeny=7700']],
      ['127.0.0.1', 0, null],
    ])) {
      await installService({
        scope: 'system',
        user: 'vespiary',
        home: '/srv/vespiary',
        listen: { host, port },
        env: { PATH: `${bin}:/usr/bin:/bin` },
        resolvConf: join(etc, 'resolv.conf'),
      });
      // Docker for jobs runs on the slice, outside the unit of a job.
      for (const name of [
        'vespiary-agent@.service',
        'user-990.slice.d/vespiary.conf',
      ]) {
        const text = await readFile(join(units, name), 'utf8');
        const rules = text.match(/^SocketBind.*$/gm);
        assert.deepEqual(rules, expected, `${name} for ${host}:${port}`);
      }
    }
  }
);
