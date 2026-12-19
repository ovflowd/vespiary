import assert from 'node:assert/strict';
import { it } from 'node:test';

import { api } from '../api.mjs';

it('forwards each reviewed version on settings patches and replacements', async t => {
  t.mock.module('../../components/terms.mjs', {
    namedExports: {
      reviewTerms: async (/** @type {string} */ kind) => ({
        accepted: true,
        termsVersion: `${kind}-reviewed`,
      }),
    },
  });
  t.mock.method(
    globalThis,
    'fetch',
    async (/** @type {string} */ _url, /** @type {{body:string}} */ init) =>
      Response.json(JSON.parse(init.body))
  );
  const ollama = { model: 'example' };
  const review = { accepted: true, termsVersion: 'ollama-reviewed' };
  for (const write of [api.patch, api.put]) {
    const body = await write('/settings/providers', { ollama });
    assert.deepEqual(body, { ollama, ...review });
  }
  const providers = { ollama, mlx: { model: 'other' } };
  const body = await api.patch('/settings?force=true', { providers });
  assert.deepEqual(body, {
    providers,
    termsByKind: {
      ollama: review,
      mlx: { accepted: true, termsVersion: 'mlx-reviewed' },
    },
  });
});
