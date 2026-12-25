import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { it } from 'node:test';

import Fastify from 'fastify';

import { MERMAID_ASSET } from '../routes/markdown-assets.mjs';
import { registerWebRoutes } from '../routes/web.mjs';

it('retries the Mermaid bundle read after it fails', async t => {
  const app = Fastify();
  t.after(() => app.close());
  await registerWebRoutes(app);
  await app.ready();

  const read = t.mock.method(
    fs,
    'readFile',
    async () => {
      throw new Error('temporary Mermaid read failure');
    },
    { times: 1 }
  );
  syncBuiltinESMExports();
  t.after(() => {
    read.mock.restore();
    syncBuiltinESMExports();
  });

  const failed = await app.inject(MERMAID_ASSET);
  assert.equal(failed.statusCode, 500);
  assert.match(failed.body, /temporary Mermaid read failure/);
  syncBuiltinESMExports();

  const retried = await app.inject(MERMAID_ASSET);
  assert.equal(retried.statusCode, 200);
  assert.match(String(retried.headers['content-type']), /^text\/javascript/);
});
