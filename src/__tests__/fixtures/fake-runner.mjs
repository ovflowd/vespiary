#!/usr/bin/env node
// Stand-in for `claude self-hosted-runner` (runner or orchestrator) in tests.
// It serves GET /healthz on 127.0.0.1:<--health-port> like the vendor's, 0
// meaning a port the kernel picks, and records its argv and environment.
// Started with an IPC channel, it sends { port } once it listens. Behaviour
// comes from the environment:
//   FAKE_RUNNER_STATE  JSON file read on each request: { "active_sessions": n,
//                      "connected": bool, "last_error": string } (missing: 0
//                      sessions, connected)
//   FAKE_RUNNER_ARGV   file the argv and the names of SELF_HOSTED_RUNNER_*
//                      variables are written to
// SIGTERM closes the server and exits 0.
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

/** @import { AddressInfo } from 'node:net' */

const args = process.argv.slice(2);
const at = args.indexOf('--health-port');
let port = Number(args[at + 1]);

if (process.env.FAKE_RUNNER_ARGV) {
  writeFileSync(
    process.env.FAKE_RUNNER_ARGV,
    JSON.stringify({
      args,
      env: Object.keys(process.env).filter(name =>
        name.startsWith('SELF_HOSTED_RUNNER_')
      ),
    })
  );
}

/**
 * The state the test set, or the defaults.
 *
 * @returns {Record<string, unknown>} The state
 */
const state = () => {
  try {
    return JSON.parse(
      readFileSync(String(process.env.FAKE_RUNNER_STATE), 'utf8')
    );
  } catch {
    return {};
  }
};

const server = createServer((request, response) => {
  if (request.url !== '/healthz') {
    response.writeHead(404).end();

    return;
  }

  const current = state();

  response.writeHead(200, { 'content-type': 'application/json' }).end(
    JSON.stringify({
      status: 'ok',
      runner_id: `runner-${port}`,
      active_sessions: current.active_sessions ?? 0,
      connected: current.connected ?? true,
      last_error: current.last_error ?? null,
      last_poll_age_ms: 100,
    })
  );
});

server.listen(port, '127.0.0.1', () => {
  const address = /** @type {AddressInfo} */ (server.address());

  port = address.port;
  process.send?.({ port });
});
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});
