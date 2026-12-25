import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { it } from 'node:test';

import { createFakeHost } from '#test/fake-git-host.mjs';
import { createTestServices } from '#test/services.mjs';

import { transient } from '../queue/retry.mjs';
import { requiredCheckReader } from '../required-reader.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */

const api = 'https://api.github.com';
const repo = `${api}/repos/acme/web`;
const sha = 'a'.repeat(40);

it('reads the required checks with a GitHub App that has no connection', async () => {
  await using t = await createTestServices();
  const { projects, git } = t.services;
  const project = await projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://github.com/acme/web.git',
  });
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await git.createAccount({
    label: 'app',
    host: 'github.com',
    hostType: 'github',
    method: 'github-app',
    appId: '1',
    secret: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    isDefault: true,
  });
  let status = 200;
  const host = createFakeHost({
    [`GET ${repo}/installation`]: { body: { id: 7 } },
    [`POST ${api}/app/installations/7/access_tokens`]: call => ({
      status: 201,
      // GitHub shows branch protection only to a token that asked for it.
      body: {
        token: call.body.permissions.administration
          ? 'ghs_checks'
          : 'ghs_git_only',
      },
    }),
    [`GET ${repo}/branches/main/protection/required_status_checks`]: call => ({
      status: call.headers.authorization === 'Bearer ghs_checks' ? status : 403,
      body: { checks: [{ context: 'test', app_id: null }] },
    }),
    [`GET ${repo}/commits/${sha}/check-runs`]: {
      body: {
        check_runs: [{ name: 'test', app: { id: 1 }, conclusion: 'success' }],
      },
    },
    [`GET ${repo}/commits/${sha}/status`]: { body: { statuses: [] } },
  });
  const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
  const ready = await requiredCheckReader(ctx, project, 'main', {
    fetch: host.fetch,
    now: t.clock.now,
  });
  const green = await ready(sha);
  assert.equal(green, true);

  status = 502;
  await assert.rejects(ready(sha), error => {
    assert.match(String(error), /GitHub request failed: HTTP 502/);
    return transient(error);
  });
});
