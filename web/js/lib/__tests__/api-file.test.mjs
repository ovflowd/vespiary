import assert from 'node:assert/strict';
import { it } from 'node:test';

import { api } from '../api.mjs';

it('answers a file with its bytes and the name the server gives it', async t => {
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response('sealed', {
        headers: {
          'content-type': 'application/octet-stream',
          'content-disposition':
            'attachment; filename="vespiary-main-2026-12-31.vbak"',
        },
      })
  );

  const file = await api.get('/backups/one/file', { file: true });
  const text = await file.blob.text();

  assert.equal(file.name, 'vespiary-main-2026-12-31.vbak');
  assert.equal(text, 'sealed');
});
