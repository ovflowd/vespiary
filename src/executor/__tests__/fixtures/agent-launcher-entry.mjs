// Test stand-in for `vespiary exec-wrapper --socket` as vespiary-agent@.service
// runs it: the connection is fd 0. With a second argument it first moves into
// a control group of its own below that one, as systemd does for each unit.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { serveAgentRequest } from '#executor/isolation.mjs';

const [home = '', groups] = process.argv.slice(2);
if (groups) {
  const group = join(groups, `vespiary-agent@${process.pid}.service`);
  mkdirSync(group);
  // 0 stands for the process that writes it.
  writeFileSync(join(group, 'cgroup.procs'), '0');
}
process.exitCode = await serveAgentRequest({ home });
