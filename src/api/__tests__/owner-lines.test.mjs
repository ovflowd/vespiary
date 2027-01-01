import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { TOKEN_PERMISSIONS } from '#services/constants.mjs';
import { allowToken } from '#test/allow-token.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { withStore } from '#test/sessions.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;
/** @type {Record<string, string>} */
const tokens = {};

/**
 * @param {string} name - Of the token's person
 * @param {'PUT' | 'PATCH' | 'DELETE'} method - The method
 * @param {string} url - Below `/api/v1`
 * @param {Record<string, unknown>} [payload] - The body
 * @returns {Promise<number>} The status
 */
const send = async (name, method, url, payload) => {
  const answer = await d.daemon.server.app.inject({
    method,
    url: `/api/v1${url}`,
    headers: {
      authorization: `Bearer ${tokens[name]}`,
      ...(payload && { 'content-type': 'application/json' }),
    },
    ...(payload && { payload }),
  });

  return answer.statusCode;
};

describe('what stays with people and owners', () => {
  before(async () => {
    d = await startTestDaemon({ modules: routeModules() });
    const { people, tokens: made } = d.services;
    const olga = await people.create({ name: 'olga', roles: ['owner'] });
    const mara = await people.create({
      name: 'mara',
      groups: [{ group: 'admin', projects: null }],
    });
    const full = await made.createFor({
      personId: olga.id,
      label: 'olga',
      permissions: [...TOKEN_PERMISSIONS],
    });
    const managing = await made.createFor({
      personId: mara.id,
      label: 'mara',
      permissions: ['manage'],
    });
    await withStore(d, async store => {
      await allowToken(store, full.id);
      await allowToken(store, managing.id);
    });
    Object.assign(tokens, { olga: full.token, mara: managing.token });
  });

  after(async () => {
    await d.stop();
  });

  it('lets no token replace a Git account credential as a secret', async () => {
    const account = await d.services.git.createAccount({
      label: 'team',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: 'ghp_original_original_original_000000',
    });
    const id = String(account.secretRef).replace(/^secret:/, '');
    const other = await d.services.secrets.create(
      { kind: 'generic', label: 'x', value: 'plain' },
      'manual'
    );

    const taken = await send('olga', 'PUT', `/secrets/${id}`, {
      value: 'ghp_thief_thief_thief_thief_thief_111111',
    });
    const plain = await send('olga', 'PUT', `/secrets/${other.id}`, {
      value: 'another',
    });

    const removed = await send('olga', 'DELETE', `/secrets/${id}`);
    const gone = await send('olga', 'DELETE', `/secrets/${other.id}`);

    assert.deepEqual([taken, plain, removed, gone], [403, 200, 403, 204]);
  });

  it('keeps chat approval places and chat history to owners', async () => {
    const kinds = await send('mara', 'PATCH', '/settings/messaging', {
      approvals: { inDmKinds: ['tools'] },
    });
    const days = await send('mara', 'PATCH', '/settings/messaging', {
      web: { retentionDays: 1 },
    });
    const timeout = await send('mara', 'PATCH', '/settings/messaging', {
      approvals: { timeoutSec: 900 },
    });

    assert.deepEqual([kinds, days, timeout], [403, 403, 200]);
  });
});
