import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { it } from 'node:test';

import { cli } from './fixtures/cli.mjs';

it('sends repeatable --issue flags and the optional grouping in the queue request', async () => {
  const recorded = { payload: /** @type {any} */ (null) };
  await using http = createServer(async (request, response) => {
    assert.equal(request.url, '/api/v1/queue');
    assert.equal(request.method, 'POST');
    const parts = [];
    for await (const part of request) {
      parts.push(part);
    }
    recorded.payload = JSON.parse(Buffer.concat(parts).toString());
    response.writeHead(201, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ id: 'j_test', title: 'Link job' }));
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const result = await cli([
    'queue',
    'add',
    '-p',
    'demo',
    '--url',
    `http://127.0.0.1:${address.port}`,
    '--token',
    'fake-test-token',
    '--issue',
    'acme/demo#12',
    '--issue',
    'gitlab:team/project#9',
    '--board',
    'Engineering',
    '--milestone',
    'v3',
    'Link job',
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(recorded.payload?.links, {
    issues: ['acme/demo#12', 'gitlab:team/project#9'],
    board: 'Engineering',
    milestone: 'v3',
  });
});
