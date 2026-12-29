import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { it } from 'node:test';

import { cli } from './fixtures/cli.mjs';

for (const delivered of [true, false]) {
  it(`reports a queued nudge's ${delivered ? 'delivery' : 'failure'} to its sender`, async t => {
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
      response.end(`data: ${JSON.stringify(event)}\n\n`);
    });
    t.after(() => server.close());
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const result = await cli(['orchestrator', 'nudge', 'check the queue'], {
      env: {
        VESPIARY_URL: `http://127.0.0.1:${address.port}`,
        VESPIARY_TOKEN: 'test-token',
      },
    });
    assert.equal(result.code, delivered ? 0 : 1);
    assert.deepEqual(paths, [
      '/api/v1/orchestrator/nudge',
      '/api/v1/events?since=42&types=orchestrator.nudged&types=alert',
    ]);
    if (delivered) {
      assert.match(result.stdout, /nudged\s*$/u);
    } else {
      assert.match(result.stderr, /delivery is uncertain/u);
    }
  });
}
