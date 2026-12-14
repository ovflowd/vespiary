#!/usr/bin/env node
// Container health check. It asks the daemon over its unix socket, so it works
// whatever `listen.host` is, and it needs neither curl nor a token: `/healthz`
// is public, and the socket is only reachable from inside the container. The
// socket path comes from the same bootstrap config the daemon reads, so `home:`
// or `socket:` there moves both.
import { loadBootstrapConfig } from '#config/bootstrap.mjs';
import { socketFetch } from '#core/socket-fetch.mjs';

/**
 * Under the Dockerfile's HEALTHCHECK --timeout, so a hung daemon fails the
 * check instead of timing it out.
 */
const TIMEOUT_MS = 4_000;

const { socket } = await loadBootstrapConfig();

try {
  const response = await socketFetch(socket, '/healthz', {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  await response.body?.cancel();
  process.exitCode = response.status === 200 ? 0 : 1;
} catch {
  process.exitCode = 1;
}
