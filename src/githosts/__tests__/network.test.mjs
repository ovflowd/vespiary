import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { it, mock } from 'node:test';

let status = 200;
/** @type {Record<string, string>} */
let sent = {};
/** @type {((host: string, options: object, done: () => void) => void) | undefined} */
let resolver;

mock.module('node:dns/promises', {
  namedExports: { lookup: async () => [{ address: '8.8.8.8', family: 4 }] },
});
mock.module('node:https', {
  namedExports: {
    /**
     * Answer with an empty response of the current status.
     * @param {URL} _url - Requested endpoint
     * @param {{headers:Record<string,string>,lookup:typeof resolver}} options - Request options
     * @param {(response:object)=>void} answer - Response handler
     * @returns {EventEmitter<[never]> & { end: () => void; }}
     */
    request: (_url, { headers, lookup }, answer) =>
      Object.assign(new EventEmitter(), {
        end: () => {
          sent = headers;
          resolver = lookup;
          answer({
            statusCode: status,
            headers: {
              location: 'https://logs.example.org/file',
              etag: '"v1"',
            },
            destroy: () => {},
            async *[Symbol.asyncIterator]() {},
          });
        },
      }),
  },
});

const { guardedFetch } = await import('../network.mjs');

it('passes a not-modified answer through and refuses redirects', async () => {
  const fetch = guardedFetch([]);
  status = 304;
  const response = await fetch('https://git.example.test/issues');
  assert.equal(response.status, 304);
  assert.equal(response.body, null);
  assert.equal(response.headers.get('etag'), '"v1"');
  status = 302;
  const redirect = await fetch('https://git.example.test/logs', {
    redirect: 'manual',
  });
  assert.equal(redirect.status, 302);
  assert.equal(
    redirect.headers.get('location'),
    'https://logs.example.org/file'
  );
  await assert.rejects(() => fetch('https://git.example.test/issues'), {
    code: 'E_INVALID',
  });
});

it('names itself, because GitHub refuses requests without a user agent', async () => {
  const fetch = guardedFetch([]);
  status = 200;
  await fetch('https://git.example.test/issues', {
    headers: { accept: 'application/json' },
  });
  assert.deepEqual(sent, {
    accept: 'application/json',
    'user-agent': 'vespiary',
  });
  await fetch('https://git.example.test/issues', {
    headers: { 'User-Agent': 'vespiary-runners' },
  });
  assert.deepEqual(sent, { 'user-agent': 'vespiary-runners' });
});

it('names the address only after the connection has its handlers', async () => {
  const fetch = guardedFetch([]);
  await fetch('https://git.example.test/issues');
  for (const all of [true, false]) {
    let answered = false;
    /** @type {Promise<void>} */
    const done = new Promise(resolve => {
      resolver?.('git.example.test', { all }, () => {
        answered = true;
        resolve();
      });
    });
    assert.equal(answered, false);
    await done;
  }
});
