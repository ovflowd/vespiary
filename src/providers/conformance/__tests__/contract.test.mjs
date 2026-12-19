import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';

import { matrix } from '#scripts/provider-matrix.mjs';
import { classifyFailure } from '#services/account-failure.mjs';

import { listProviders } from '../../registry.mjs';
import proof from '../proof.json' with { type: 'json' };
import { conform, roles } from '../suite.mjs';

for (const { id } of listProviders()) {
  for (const role of roles) {
    it(`${id} passes the ${role} contract`, async () => {
      const result = await conform(id, role);
      assert.equal(result.ok, true, result.reason ?? '');
      assert.equal(
        proof[/** @type {keyof typeof proof} */ (id)][role],
        result.ok
      );
    });
  }
}

it('publishes the tested provider matrix', async () => {
  const text = await readFile('docs/providers.md', 'utf8');
  const actual = text
    .split('<!-- contract -->')[1]
    .split('<!-- end contract -->')[0];
  assert.deepEqual(
    Object.keys(proof),
    listProviders().map(p => p.id)
  );
  assert.equal(
    actual.replaceAll(/\s|-+/g, ''),
    matrix(proof).replaceAll(/\s|-+/g, '')
  );
});

it('recognizes permission and model failures without relying on vendor prose', () => {
  assert.equal(classifyFailure('', { code: 'EACCES' }), 'permission');
  assert.equal(classifyFailure('', { code: 'model_not_found' }), 'model');
});
