import assert from 'node:assert/strict';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { commitAccess } from '../git-access/commit-token.mjs';
import { signingNeeds } from '../git-jail/signing.mjs';

it("sends the token of the lease with the executor's own commit", async () => {
  const item = {
    id: 'j_1',
    token: 'lease-1',
    state: {
      job: { agent: { mcpUrl: 'https://primary.example.com/mcp', token: 'a' } },
    },
  };
  const runtime = /** @type {any} */ ({});
  const access = await commitAccess(runtime, /** @type {any} */ (item), true);
  assert.deepEqual(access.env, {
    VESPIARY_URL: 'https://primary.example.com',
    VESPIARY_TOKEN: 'a',
    VESPIARY_LEASE: 'lease-1',
  });
  const none = await commitAccess(runtime, /** @type {any} */ (item), false);
  assert.deepEqual(none.env, {});
});

it('hands the token of the lease to the signing program of a commit in the jail', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-lease-'));
  const program = join(dir.path, 'sign');
  await writeFile(program, '#!/bin/sh\nexit\n');
  const args = ['-c', `gpg.ssh.program=${program}`, 'commit'];
  const held = {
    VESPIARY_URL: 'https://primary.example.com',
    VESPIARY_TOKEN: 'a',
  };
  const lent = await signingNeeds(
    args,
    { ...held, VESPIARY_LEASE: 'lease-1' },
    dir.path
  );
  assert.equal(lent.env.VESPIARY_LEASE, 'lease-1');
  assert.equal(lent.env.VESPIARY_TOKEN, 'a');
  const plain = await signingNeeds(args, held, dir.path);
  assert.equal('VESPIARY_LEASE' in plain.env, false);
  const local = await signingNeeds(
    args,
    { VESPIARY_LEASE: 'lease-1' },
    dir.path
  );
  assert.deepEqual(
    local.env,
    {},
    'a commit that signs on this node needs none'
  );
});
