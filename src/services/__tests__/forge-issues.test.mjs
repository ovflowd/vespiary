import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { createTestServices } from '#test/services.mjs';

import { bindProvider } from '../issues/forge-items.mjs';
import { forgeProviders } from '../issues/forge.mjs';

it('revalidates with ETag using a server-side grant and drops stale data on denial', async () => {
  await using fixture = await createTestServices();
  const { services, clock, paths } = fixture;
  const secret = 'github_pat_issue_secret';
  const opaque = 'OpaqueSecondCredential38!';
  await services.secrets.create({ label: 'Other integration', value: opaque });
  await services.git.createAccount({
    label: 'GitHub token',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    isDefault: true,
    secret,
  });
  const project = await services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://github.com/acme/demo.git',
  });
  /** @type {Array<string|null>} */
  const seen = [];
  let denied = false;
  const factory = forgeProviders(
    { services, paths, clock, log: createLogger({ level: 'silent' }) },
    async (url, options) => {
      assert.equal(
        String(url),
        'https://api.github.com/repos/acme/demo/issues/12'
      );
      assert.equal(options?.redirect, 'error');
      const headers = new Headers(options?.headers);
      assert.equal(headers.get('authorization'), `Bearer ${secret}`);
      seen.push(headers.get('if-none-match'));
      if (denied) {
        return new Response(null, { status: 403 });
      }
      if (headers.get('if-none-match')) {
        return new Response(null, { status: 304 });
      }
      return Response.json(
        {
          title: 'Linked issue',
          state: 'open',
          body: `opaque ${secret} ${opaque}`,
        },
        { headers: { etag: '"issue-v1"' } }
      );
    }
  );

  const adapter = await factory(project);
  assert.ok(adapter);
  const initial = await adapter.read('issue', '12');
  const refreshed = await adapter.read('issue', '12');
  assert.equal(refreshed?.title, initial?.title);
  assert.doesNotMatch(JSON.stringify(initial), /github_pat_issue_secret/);
  assert.doesNotMatch(JSON.stringify(initial), /OpaqueSecondCredential38/);
  assert.doesNotMatch(JSON.stringify(refreshed), /OpaqueSecondCredential38/);
  denied = true;
  const blocked = await adapter.read('issue', '12');
  assert.equal(blocked, null);
  assert.deepEqual(seen, [null, '"issue-v1"', '"issue-v1"']);
});

it('excludes private and system GitLab notes in both response shapes', async () => {
  const adapter = bindProvider(
    {
      projectId: 'project',
      connectionId: 'gitlab',
      host: 'gitlab',
      domain: 'gitlab.com',
      path: 'acme/demo',
    },
    async path =>
      path.includes('/notes?')
        ? [
            { body: 'Legacy private', confidential: true },
            { body: 'Current private', internal: true },
            { body: 'System note', system: true },
            { body: 'Public note' },
          ]
        : { title: 'Public issue' },
    () => 0
  );
  const item = await adapter.read('issue', '12', true);
  assert.deepEqual(item?.comments, ['Public note']);
});
