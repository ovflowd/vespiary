import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';

import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { createProject } from '#test/services.mjs';
import { reviewedAccount } from '#test/terms.mjs';

/** @type {Awaited<ReturnType<typeof startTestDaemon>>} */
let d;
before(async () => {
  d = await startTestDaemon();
});
after(() => d.stop());

/**
 * @param {string} label
 * @returns {ReturnType<typeof reviewedAccount>}
 */
const account = label =>
  reviewedAccount(d.services, {
    provider: 'claude',
    label,
    authKind: 'api_key',
    secret: `test-${label}`,
  });

/**
 * Shares by label, as the dashboard reads them.
 * @returns {Promise<Record<string, number>>}
 */
const shares = async () => {
  const response = await d.adminFetch('/api/v1/accounts');
  const { accounts } = await expectJson(response, 200);
  return Object.fromEntries(
    accounts.map((/** @type {any} */ item) => [item.label, item.share])
  );
};

it('lets only admins change a weight, and shows the shares it gives', async () => {
  const main = await account('main');
  const spare = await account('spare');
  const url = `/api/v1/accounts/${main.id}`;
  const { token } = await d.services.tokens.create({
    label: 'weights',
    role: 'operator',
  });
  const denied = await d.httpFetch(url, {
    method: 'PATCH',
    token,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ weight: 0 }),
  });
  await expectJson(denied, 403);
  for (const weight of [-1, 1001, 1.5, '2', null]) {
    const invalid = await d.adminFetch(url, {
      method: 'PATCH',
      body: { weight },
    });
    await expectJson(invalid, 400);
  }
  const heavier = await d.adminFetch(url, {
    method: 'PATCH',
    body: { weight: 3 },
  });
  await expectJson(heavier, 200);
  const divided = await shares();
  assert.deepEqual(divided, { main: 75, spare: 25 });
  const kept = await d.adminFetch(url, {
    method: 'PATCH',
    body: { weight: 0 },
  });
  const saved = await expectJson(kept, 200);
  assert.equal(saved.weight, 0);
  const reserved = await shares();
  assert.deepEqual(reserved, { main: 0, spare: 100 });

  const project = await createProject(d.services, 'web');
  const until = Date.now() + 60 * 60_000;
  await d.services.accounts.setCooldown(spare.id, {
    until,
    error: 'usage limit',
  });
  const job = await d.services.queue.enqueue(
    { project: project.name, title: 'job', prompt: 'x', provider: 'claude' },
    { by: 'user:admin' }
  );
  const response = await d.adminFetch(`/api/v1/jobs/${job.id}`);
  const detail = await expectJson(response, 200);
  assert.equal(detail.accountHold, 'account spare is usage limited');
  assert.equal(detail.accountHoldUntil, until);
});
