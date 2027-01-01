import assert from 'node:assert/strict';
import { it } from 'node:test';

import { REFERENCE_LOOKUPS } from '../../lib/constants.mjs';
import { resolveReference } from '../reference-chip.mjs';

it('looks up a few references at a time, and none given up while waiting', async t => {
  const answers = Promise.withResolvers();
  const fetched = t.mock.method(globalThis, 'fetch', async () => {
    await answers.promise;

    return Response.json({ item: null });
  });
  const abort = new AbortController();
  const kept = new AbortController();
  const many = Array.from({ length: 3 * REFERENCE_LOOKUPS }, (_, i) =>
    resolveReference(`@pe_${i}`, kept.signal)
  );
  const gone = resolveReference('@pe_gone', abort.signal);
  const last = resolveReference('@pe_last', kept.signal);
  abort.abort();
  assert.equal(fetched.mock.callCount(), REFERENCE_LOOKUPS);

  answers.resolve(undefined);
  await Promise.all([...many, last]);
  await assert.rejects(gone, { name: 'AbortError' });
  assert.equal(fetched.mock.callCount(), 3 * REFERENCE_LOOKUPS + 1);
});
