#!/usr/bin/env node
// The shared fake agent, but answering provider detection (`--version`,
// `auth status`, `login status`) at once. Detection runs with the job's
// environment, and a FAKE_AGENT_SLEEP_MS meant for the job would otherwise
// stall it. Where `quick-node` is on the PATH, it gives the same answers first.
const [first, second] = process.argv.slice(2);
if (first === '--version') {
  process.stdout.write('9.9.9 (fake)\n');
} else if ((first === 'auth' || first === 'login') && second === 'status') {
  process.stdout.write('{"loggedIn": true}\n');
} else {
  await import('./fake-agent.mjs');
}
