import assert from 'node:assert/strict';
import { it } from 'node:test';

import { isPageRead, readForPage, whileWriting } from '#store/page-reads.mjs';
import { createTestServices } from '#test/services.mjs';

import { noteUse } from '../note-use.mjs';

it('saves the last use once for requests that come together, and again a minute later', async test => {
  await using t = await createTestServices();
  const { tokens, webSessions } = t.services;
  const { token } = await tokens.create({ label: 'reads', role: 'observer' });
  const { sessionId } = await webSessions.create({
    credentialId: null,
    ttlMs: 3_600_000,
  });
  const run = test.mock.method(t.store, 'run');

  for (let minute = 1; minute < 3; minute++) {
    t.clock.advance(60_001);
    const callers = await Promise.all(
      Array.from({ length: 20 }, () =>
        Promise.all([
          tokens.verify(token),
          webSessions.verify(sessionId, { ttlMs: 3_600_000 }),
        ])
      )
    );
    const saved = run.mock.calls.filter(({ arguments: [sql] }) =>
      /SET last_(?:used|seen)_at/.test(sql)
    );

    assert.ok(callers.flat().every(Boolean));
    assert.equal(saved.length, 2 * minute);
  }
});

it('leaves the page that notes a use beside the writes', async () => {
  const log = /** @type {any} */ ({ warn: assert.fail });

  /** @type {PromiseWithResolvers<void>} */
  const saved = Promise.withResolvers();

  const beside = await readForPage(async () => {
    await noteUse(log, 'page', () => whileWriting(() => saved.promise));

    return isPageRead();
  });
  saved.resolve();

  assert.equal(beside, true);
});
