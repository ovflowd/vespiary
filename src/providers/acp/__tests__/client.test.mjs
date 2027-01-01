import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';

import { createAcpClient } from '../client.mjs';

/**
 * A client over streams the test reads and writes.
 *
 * @param {number} [lineMax] - The longest line taken
 * @returns {{ client: ReturnType<typeof createAcpClient>,
 * say: (message: unknown) => void, raw: PassThrough, sent: () => any[],
 * heard: unknown[] }} The client and the agent's side of it
 */
const connect = lineMax => {
  const input = new PassThrough();
  const output = new PassThrough();
  let written = '';
  input.on('data', chunk => {
    written += chunk;
  });
  /** @type {unknown[]} */
  const heard = [];
  const client = createAcpClient({
    input,
    output,
    lineMax,
    onNotification: method => heard.push(method),
    onRequest: method => (method === 'known' ? { fine: true } : undefined),
  });

  return {
    client,
    say: message => output.write(`${JSON.stringify(message)}\n`),
    raw: output,
    sent: () =>
      written
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line)),
    heard,
  };
};

const jsonrpc = '2.0';

describe('the ACP client', () => {
  it('hears what was told before a response, also cut anywhere', async () => {
    const { client, raw, heard } = connect();
    const answer = client.request('initialize', {});
    const text = `${JSON.stringify({ jsonrpc, method: 'session/update' })}\n${JSON.stringify({ jsonrpc, id: 1, result: 'ok' })}\n`;

    for (const byte of Buffer.from(text)) {
      raw.write(Buffer.from([byte]));
    }

    const result = await answer;
    assert.equal(result, 'ok');
    assert.deepEqual(heard, ['session/update']);
  });

  it('answers the agent’s requests, and refuses unknown methods', async () => {
    const { say, sent } = connect();

    say({ jsonrpc, id: 7, method: 'known' });
    say({ jsonrpc, id: 'a', method: 'fs/read_text_file' });
    await turn();

    assert.deepEqual(sent(), [
      { jsonrpc, id: 7, result: { fine: true } },
      {
        jsonrpc,
        id: 'a',
        error: { code: -32601, message: 'Method not found' },
      },
    ]);
  });

  it('fails a request with the agent’s error', async () => {
    const { client, say } = connect();
    const answer = client.request('session/new', {});

    say({ jsonrpc, id: 1, error: { code: -32603, message: 'no login' } });

    await assert.rejects(answer, /the adapter said: no login/);
  });

  for (const [name, write, reason] of /** @type {const} */ ([
    ['a line that is not JSON', 'hello\n', /not a message/],
    ['JSON that is no message', '{"id":1}\n', /not a message/],
    ['a line that is too long', 'x'.repeat(200), /too long/],
  ])) {
    it(`ends the connection at ${name}`, async () => {
      const { client, raw, say, heard } = connect(100);
      const answer = client.request('initialize', {});

      raw.write(write);

      await assert.rejects(answer, reason);
      say({ jsonrpc, method: 'late' });
      await assert.rejects(client.request('session/new', {}), reason);
      assert.deepEqual(heard, []);
    });
  }

  it('fails what waits once the agent is gone', async () => {
    const { client, raw } = connect();
    const answer = client.request('initialize', {});

    raw.destroy();

    await assert.rejects(answer, /stopped before it answered/);
    const why = await client.closed;
    assert.match(why.message, /stopped/);
  });
});
