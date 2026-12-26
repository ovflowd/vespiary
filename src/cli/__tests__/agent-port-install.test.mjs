import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { renderAgentUnits } from '../systemd.mjs';

/**
 * @param {string | undefined} unit - Contents of the agent service unit
 * @returns {RegExpMatchArray | null}
 */
const rules = (unit = '') => unit.match(/^SocketBind.*$/gm);

it('the rendered and shipped agent units deny the daemon port at every address', async () => {
  const options = {
    home: '/var/lib/vespiary',
    user: 'vespiary',
    group: 'vespiary',
    userHome: '/var/lib/vespiary',
  };
  for (const [port, expected] of /** @type {const} */ ([
    [7700, ['SocketBindDeny=7700']],
    [8443, ['SocketBindDeny=8443']],
    [0, null],
  ])) {
    const units = renderAgentUnits({ ...options, port });
    const found = rules(units['vespiary-agent@.service']);
    assert.deepEqual(found, expected, String(port));
  }
  const shipped = await readFile(
    join(
      import.meta.dirname,
      '../../../deploy/systemd/vespiary-agent@.service'
    ),
    'utf8'
  );
  assert.deepEqual(rules(shipped), ['SocketBindDeny=7700']);
});
