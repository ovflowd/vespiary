import assert from 'node:assert/strict';
import { it } from 'node:test';

import { renderAgentUnits } from '../systemd.mjs';

/**
 * @param {string} home - The data directory
 * @param {string} userHome - The home of the daemon's user
 * @returns {string[]} The `ReadWritePaths=` lines of the agent unit
 */
const opened = (home, userHome) => {
  const user = 'vespiary';
  const options = { home, userHome, user, group: user, port: 0 };
  const unit = renderAgentUnits(options)['vespiary-agent@.service'] ?? '';

  return unit.match(/^ReadWritePaths=.*$/gm) ?? [];
};

it('opens what jobs write where the data directory is in a read-only folder', () => {
  const home = '/home/dev/.local/share/vespiary';
  assert.deepEqual(opened(home, '/home/dev'), [
    `ReadWritePaths=-${home}/jobs -${home}/worktrees -${home}/repos`,
  ]);
  for (const elsewhere of ['/var/lib/vespiary', '/home/dev/.localdata']) {
    assert.deepEqual(opened(elsewhere, '/home/dev'), [], elsewhere);
  }
});
