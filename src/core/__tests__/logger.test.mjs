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

  it('scrubs tokens from errors, messages and bindings', () => {
    /** @type {string[]} */
    const lines = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    });
    const bot = `123456789:${'a'.repeat(35)}`;
    const slack = 'xoxb-1111-made-up';
    const failed = new Error(
      `request to https://api.telegram.org/bot${bot}/sendMessage failed`
    );
    const log = createLogger({ level: 'info', destination }).child({
      endpoint: `https://api.telegram.org/bot${bot}/getMe`,
    });
    log.warn(
      { err: Object.assign(new Error('send failed'), { error: failed }) },
      'chat reply failed'
    );
    log.warn({ error: failed.message }, `"Bearer ${slack}" is invalid`);
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.ok(!line.includes(bot), line);
      assert.ok(!line.includes(slack), line);
      assert.ok(line.endsWith('\n'));
    }
    const entry = JSON.parse(lines[0] ?? '{}');
    assert.equal(entry.msg, 'chat reply failed');
    assert.match(entry.err.stack, /send failed/);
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
