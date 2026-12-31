/**
 * No unit that runs a job may show it what opens or holds the database: the
 * keys, the backups, a restore that waits and the database's own files.
 */
import assert from 'node:assert/strict';
import { glob } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { renderAgentUnits } from '#cli/systemd.mjs';
import { MASTER_KEY_FILE_NAME, SQLITE_FILE_NAME } from '#config/constants.mjs';
import { BACKUP_KEY_FILE, RESTORE_PENDING_FILE } from '#core/constants.mjs';
import { BACKUPS_DIR } from '#store/backup-library.mjs';
import { ROOT, readText } from '#test/repo.mjs';

const HIDDEN = [
  MASTER_KEY_FILE_NAME,
  BACKUP_KEY_FILE,
  BACKUPS_DIR,
  RESTORE_PENDING_FILE,
  // The database, what SQLite keeps beside it, and the new one of a restore,
  // a move or an undo.
  ...['', '-wal', '-shm', '-journal', '.restoring', '.moving', '.undoing'].map(
    suffix => `${SQLITE_FILE_NAME}${suffix}`
  ),
];

const TEMPLATE = 'deploy/coder/vm-azure/cloud-init/cloud-config.yaml.tftpl';
const AGENT_UNIT = 'vespiary-agent@.service';

/**
 * @param {string} unit - A unit's text
 * @returns {Set<string>} What it shows nobody
 */
const inaccessible = unit =>
  new Set(
    unit
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('InaccessiblePaths='))
      .flatMap(line => line.slice(line.indexOf('=') + 1).split(' '))
  );

/**
 * @param {string} unit - A unit's text
 * @param {string} home - The daemon's data directory there
 * @returns {string[]} What of the hidden files its jobs could open
 */
const shown = (unit, home) => {
  const hidden = inaccessible(unit);

  return hidden.has(`-${home}`)
    ? []
    : HIDDEN.filter(name => !hidden.has(`-${home}/${name}`));
};

describe('the units that run jobs', () => {
  it('hide the keys, the backups, a waiting restore and the database', async () => {
    const template = await readText(TEMPLATE);
    const [, vm = ''] = template.split(`${AGENT_UNIT}\n`, 2);
    const rendered = renderAgentUnits({
      home: '/var/lib/vespiary',
      user: 'vespiary',
      group: 'vespiary',
      userHome: '/var/lib/vespiary',
      port: 7700,
      nodePath: '/usr/local/bin/node',
      entry: '/usr/local/lib/node_modules/vespiary/bin/vespiary.mjs',
    });
    const units = [
      ['vespiary install service', rendered[AGENT_UNIT], '/var/lib/vespiary'],
      ['the Coder template', vm.split('  - path:', 1)[0], '/home/vespiary'],
    ];

    // Every shipped unit of a job: each instance is one.
    for await (const path of glob('deploy/systemd/*@.service', { cwd: ROOT })) {
      if (!path.includes('memory')) {
        const text = await readText(path);
        units.push([path, text, '/var/lib/vespiary']);
      }
    }

    assert.ok(units.length > 5, 'the shipped units are found');

    for (const [name, unit, home] of units) {
      assert.deepEqual(shown(String(unit), String(home)), [], String(name));
    }
  });
});
