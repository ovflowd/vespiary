// Test stand-in for `vespiary daemon` started by vespiary.socket: the test
// passes a listening socket as descriptor 3 with LISTEN_FDS and LISTEN_PID.
// Prints where the daemon listens, what is left of the variables and what a
// process it starts sees on descriptor 3. Stops at the first line on stdin
// (the test may start another one on the same stdin after it) and says when
// it is gone.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

import { startTestDaemon } from '#test/daemon.mjs';

const { LISTEN_PID, LISTEN_FDS } = process.env;
const test = await startTestDaemon({
  env: LISTEN_PID && LISTEN_FDS ? { LISTEN_PID, LISTEN_FDS } : {},
});
const childFd3 = execFileSync(
  'sh',
  ['-c', 'readlink "/proc/$$/fd/3" || true'],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
).trim();

process.stdout.write(
  `${JSON.stringify({
    url: test.url,
    pid: process.pid,
    env: Object.keys(process.env).filter(name => name.startsWith('LISTEN_')),
    childFd3,
  })}\n`
);

const input = createInterface({ input: process.stdin });

await once(input, 'line');
input.close();
process.stdin.destroy();
await test.stop();
process.stdout.write(`${JSON.stringify({ stopped: process.pid })}\n`);
