import assert from 'node:assert/strict';
import { it } from 'node:test';

import { startTestDaemon } from '#test/daemon.mjs';

import { createApiServices } from '../api-services.mjs';
import { cli } from './fixtures/cli.mjs';

const echo = (/** @type {string} */ _path, /** @type {unknown} */ body) =>
  Promise.resolve(
    _path.endsWith('/challenge') ? { challengeId: 'fresh' } : body
  );

it('imports the reviewed versions even when they differ from the local catalogue', async () => {
  const account = {
    accepted: /** @type {const} */ (true),
    termsVersion: 'account-review',
  };
  const runtime = {
    accepted: /** @type {const} */ (true),
    termsVersion: 'model-review',
  };
  const reviews = new Map([
    ['codex', account],
    ['ollama', runtime],
  ]);
  const services = createApiServices(
    /** @type {any} */ ({ post: echo, patch: echo }),
    reviews
  );
  const spec = /** @type {const} */ ({
    provider: 'codex',
    label: 'test',
    authKind: 'cli_login',
  });
  const created = await services.accounts.create(spec);
  assert.deepEqual(created, { ...spec, ...account, challengeId: 'fresh' });
  const ollama = { model: 'example' };
  const changed = await services.settings.update('providers', { ollama });
  assert.deepEqual(changed, { ollama, ...runtime, challengeId: 'fresh' });
});

it('records each version shown by vespiary terms on a mixed config import', async t => {
  const d = await startTestDaemon();
  t.after(() => d.stop());
  const env = { VESPIARY_SOCKET: d.socket };
  const catalogue = await cli(['terms', '--json'], { env });
  assert.ok(catalogue.json().codex.challengeId);
  const result = await cli(
    ['config', 'import', '-', '--accept-terms', '--force', '--json'],
    {
      env,
      stdin: JSON.stringify({
        accounts: [
          { provider: 'codex', label: 'imported', authKind: 'cli_login' },
        ],
        settings: {
          providers: {
            ollama: { model: 'example' },
            mlx: { model: 'example' },
          },
        },
      }),
    }
  );
  assert.equal(result.code, 0, result.stderr);
  const receipts = await d.services.audit.list({ action: 'integration.terms' });
  assert.deepEqual(receipts.map(item => item.data.kind).toSorted(), [
    'codex',
    'mlx',
    'ollama',
  ]);
  for (const { data } of receipts) {
    assert.equal(data.version, catalogue.json()[String(data.kind)].version);
  }
});
