import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';

import { createLogger, redactDeep } from '../logger.mjs';

describe('logger', () => {
  it('redacts credentials from log lines', () => {
    /** @type {string[]} */
    const lines = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    });
    const log = createLogger({ level: 'info', destination });
    log.info(
      {
        token: 'abc',
        req: { headers: { authorization: 'Bearer abc' } },
        nested: { apiKey: 'k' },
      },
      'hello'
    );
    const entry = JSON.parse(lines[0] ?? '{}');
    assert.equal(entry.token, '[redacted]');
    assert.equal(entry.req.headers.authorization, '[redacted]');
    assert.equal(entry.nested.apiKey, '[redacted]');
    assert.equal(entry.msg, 'hello');
  });

  it('redactDeep masks sensitive keys at any depth and keeps the rest', () => {
    const input = {
      label: 'x',
      secrets: { botToken: 't' },
      list: [{ password: 'p', name: 'n' }],
      apiKey: null,
    };
    assert.deepEqual(redactDeep(input), {
      label: 'x',
      secrets: '[redacted]',
      list: [{ password: '[redacted]', name: 'n' }],
      apiKey: null,
    });
    assert.equal(input.list[0]?.password, 'p');
  });
});
