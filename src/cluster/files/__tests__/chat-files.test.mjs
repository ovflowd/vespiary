import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { nodeFileTools } from '#mcp/tools/node-files.mjs';
import { slowPolling } from '#messaging/__tests__/fixtures/polling.mjs';
import { createMessagingModule } from '#messaging/index.mjs';
import { signIn, startTestDaemon } from '#test/daemon.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createClusterModule } from '../../index.mjs';
import { supportsAnchoredWalk } from '../directory.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const put = nodeFileTools.find(tool => tool.name === 'node_put');

/**
 * Starts a daemon with the dashboard chat and a node that takes drops.
 *
 * @param {AsyncDisposableStack} stack - Stops it
 * @param {string} driver - The database
 * @returns {Promise<TestDaemon>} The daemon
 */
const start = async (stack, driver) => {
  let env = {};

  if (driver === 'postgres') {
    const schema = await createTestSchema(String(PG_URL));
    stack.use(schema);
    env = { VESPIARY_STORE_URL: schema.url };
  }

  const d = await startTestDaemon({
    modules: [
      createClusterModule(),
      createMessagingModule({ intervals: slowPolling }),
    ],
    env,
  });
  stack.defer(() => d.stop());
  await d.services.nodes.register({
    id: 'n_sleepy',
    name: 'sleepy',
    role: 'satellite',
    version: '0.3.0',
    capabilities: ['files'],
  });

  return d;
};

/**
 * Asks for a drop and tells whether it was refused.
 *
 * @param {TestDaemon} d - The daemon
 * @param {Record<string, unknown>} auth - The caller
 * @param {string} source - The file under `files/`
 * @returns {Promise<string>} The status or the error code
 */
const drop = async (d, auth, source) => {
  assert.ok(put);
  const call = {
    ctx: d.daemon.ctx,
    services: d.services,
    auth: /** @type {any} */ (auth),
    actor: { by: String(auth.actor) },
    log: createLogger({ level: 'silent' }),
  };

  try {
    const args = put.input.parse({ node: 'sleepy', root: 'inbox', source });
    const done = await put.run(args, call);

    return String(done.data?.status);
  } catch (error) {
    return String(/** @type {any} */ (error).code);
  }
};

/**
 * Uploads a file in the dashboard chat and sends it.
 *
 * @param {TestDaemon} d - The daemon
 * @param {string} personId - Who sends it
 * @returns {Promise<string>} The stored file's name
 */
const sendFile = async (d, personId) => {
  const { headers } = await signIn(d, personId);
  const uploaded = await d.httpFetch('/api/v1/messaging/web/uploads', {
    method: 'PUT',
    headers: {
      ...headers,
      'content-type': 'application/octet-stream',
      'x-file-name': 'payslip.txt',
    },
    body: 'private\n',
  });
  const { id } = await uploaded.json();
  const sent = await d.httpFetch('/api/v1/messaging/web/messages', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'keep this', uploads: [id] }),
  });
  assert.equal(sent.status, 201);
  const [name] = await readdir(join(d.daemon.ctx.paths.files, 'web'));

  return String(name);
};

/**
 * A caller with a full token of an owner.
 *
 * @param {string} personId - The owner
 * @returns {Record<string, unknown>} The auth
 */
const ownerToken = personId => ({
  role: 'admin',
  actor: 'token:owner',
  via: 'token',
  personId,
  personRoles: ['owner'],
});

for (const driver of DRIVERS) {
  describe(`files of private chats (${driver})`, () => {
    it('keeps a private file from everybody but its sender and the orchestrator', async () => {
      await using stack = new AsyncDisposableStack();
      const d = await start(stack, driver);
      const { people, audit } = d.services;
      const olga = await people.create({ name: 'Olga', roles: ['owner'] });
      const vera = await people.create({ name: 'Vera', roles: ['owner'] });
      const name = await sendFile(d, vera.id);
      const saved = async () => {
        const entries = await audit.list({ action: 'attachment.save' });

        return entries[0];
      };

      await waitUntil(async () => {
        const found = await saved();

        return Boolean(found);
      });
      const entry = await saved();
      assert.equal(entry?.target, null);
      const log = await audit.list();
      assert.doesNotMatch(JSON.stringify(log), new RegExp(name.split('.')[1]));

      const files = d.daemon.ctx.paths.files;
      await writeFile(join(files, 'platform.txt'), 'from a chat app');
      await mkdir(join(files, 'outgoing'), { recursive: true });
      await writeFile(join(files, 'outgoing', 'report.txt'), 'report');
      const source = `web/${name}`;

      if (!supportsAnchoredWalk()) {
        return;
      }

      const orchestrator = { role: 'orchestrator', actor: 'orchestrator' };
      for (const [auth, file, expected] of /** @type {const} */ ([
        [ownerToken(olga.id), source, 'E_FORBIDDEN'],
        [ownerToken(olga.id), 'platform.txt', 'E_FORBIDDEN'],
        [ownerToken(olga.id), 'outgoing/report.txt', 'pending'],
        [ownerToken(vera.id), source, 'pending'],
        [orchestrator, source, 'pending'],
        [orchestrator, 'platform.txt', 'pending'],
      ])) {
        const answer = await drop(d, auth, file);

        assert.equal(answer, expected, `${auth.actor} ${file}`);
      }
      const staged = await readdir(join(files, 'staging', 'puts'));
      assert.deepEqual(staged, [], 'no copy stays');
    });
  });
}
