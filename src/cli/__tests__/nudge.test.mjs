import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { it } from 'node:test';

import { cli } from './fixtures/cli.mjs';

for (const [command, id, outcome] of /** @type {const} */ ([
  ['orchestrator', '', 'delivered'],
  ['orchestrator', '', 'uncertain'],
  ['orchestrator', '', 'still queued'],
  ['orchestrators', 'ops', 'waiting for headers'],
])) {
  it(
    `reports a queued nudge from ${command} (${outcome})`,
    { timeout: 5000 },
    async t => {
      const deadline = new AbortController();
      const waiting =
        outcome === 'still queued' || outcome === 'waiting for headers';
      const delivered = outcome === 'delivered';
      if (waiting) {
        /**
         * @param {number} ms - Receipt timeout
         * @returns {AbortSignal} The deadline controlled by the test.
         */
        const timeout = ms => {
          assert.equal(ms, 120_000);
          return deadline.signal;
        };
        t.mock.method(AbortSignal, 'timeout', timeout);
      }
      /** @type {(string | undefined)[]} */
      const paths = [];
      const server = createServer((request, response) => {
        paths.push(request.url);
        if (request.method === 'POST') {
          request.resume();
          response.setHeader('content-type', 'application/json');
          response.end(JSON.stringify({ ok: true, queued: true, receipt: 42 }));
          return;
        }
        if (waiting) {
          setTimeout(() => deadline.abort(), 20).unref();
        }
        if (outcome === 'waiting for headers') {
          return;
        }
        response.setHeader('content-type', 'text/event-stream');
        const event = delivered
          ? { type: 'orchestrator.nudged', data: { receipt: 42 } }
          : {
              type: 'alert',
              data: {
                details: { receipt: 42 },
                text: 'Orchestrator delivery is uncertain.',
              },
            };
        response.write(
          'data: {"type":"orchestrator.nudged","data":{"receipt":41}}\n\n'
        );
        if (!waiting) {
          response.end(`data: ${JSON.stringify(event)}\n\n`);
        }
      });
      t.after(() => {
        server.close();
        server.closeAllConnections();
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const args = [command, 'nudge', ...(id ? [id] : []), 'check the queue'];
      const result = await cli(id ? [...args, '--json'] : args, {
        env: {
          VESPIARY_URL: `http://127.0.0.1:${address.port}`,
          VESPIARY_TOKEN: 'test-token',
        },
      });
      assert.equal(result.code, delivered || waiting ? 0 : 1);
      assert.deepEqual(paths, [
        id ? `/api/v1/orchestrators/${id}/nudge` : '/api/v1/orchestrator/nudge',
        '/api/v1/events?since=42&types=orchestrator.nudged&types=alert',
      ]);
      if (delivered) {
        assert.match(result.stdout, /nudged\s*$/u);
      } else if (id) {
        assert.deepEqual(result.json(), {
          ok: true,
          queued: true,
          receipt: 42,
        });
      } else if (waiting) {
        assert.match(result.stdout, /Nudge still queued/u);
      } else {
        assert.match(result.stderr, /delivery is uncertain/u);
      }
    }
  );
}
