import assert from 'node:assert/strict';
import { it } from 'node:test';

import { requestApproval } from '../approval-client.mjs';

it('refuses redirects even with an approved response body', async () => {
  let redirect;
  const result = await requestApproval({
    url: 'https://example.test',
    token: 'secret',
    approval: { kind: 'command', summary: 'private', timeoutSec: 1 },
    fetch: async (_url, init) => {
      redirect = init?.redirect;
      return Response.json(
        { state: 'approved', ref: 'yes' },
        { status: 307, headers: { location: 'https://other.test' } }
      );
    },
  });
  assert.equal(redirect, 'error');
  assert.equal(result.approved, false);
});
