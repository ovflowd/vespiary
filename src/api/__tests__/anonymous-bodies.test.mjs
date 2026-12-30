import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { describe, it } from 'node:test';

import { PUBLIC_BODY_LIMIT } from '#api/constants.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/**
 * Announces a JSON body, sends none of it, and waits for the answer.
 *
 * @param {TestDaemon} d - The daemon
 * @param {{ method: string, path: string, size: number }} call - The request
 * @returns {Promise<number | 'waits'>} The status, or `waits` for a route that
 * wants the body first
 */
const announce = async (d, { method, path, size }) => {
  const sent = request(`${d.url}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'content-length': String(size),
    },
  });
  // Destroying an unanswered request reports a hang up.
  sent.on('error', () => {});
  sent.flushHeaders();

  try {
    const [response] = await once(sent, 'response', {
      signal: AbortSignal.timeout(1000),
    });
    response.resume();

    return response.statusCode;
  } catch (error) {
    if (/** @type {Error} */ (error).name !== 'AbortError') {
      throw error;
    }

    return 'waits';
  } finally {
    sent.destroy();
  }
};

describe('a caller with no login', () => {
  it('is answered by every route before a large body', async () => {
    await using d = await startTestDaemon({ modules: routeModules() });
    const waiting = [];

    const routes = d.daemon.server.routes.flatMap(({ method, url }) =>
      [method].flat().map(each => ({ method: each, url }))
    );

    for (const { method, url } of routes) {
      // No body is read for these.
      if (['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        continue;
      }

      const path = url.replaceAll(/:\w+|\*/g, 'x');
      const size = PUBLIC_BODY_LIMIT + 1;
      const status = await announce(d, { method, path, size });

      if (![401, 403, 413].includes(Number(status))) {
        waiting.push(`${method} ${url} ${status}`);
      }
    }

    assert.deepEqual(waiting, []);
  });

  it('may send logout next to nothing', async () => {
    await using d = await startTestDaemon({ modules: routeModules() });
    const path = '/api/v1/auth/logout';

    const status = await announce(d, { method: 'POST', path, size: 1025 });

    assert.equal(status, 413);
  });
});
