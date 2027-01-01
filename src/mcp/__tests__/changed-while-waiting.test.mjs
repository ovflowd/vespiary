import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import {
  enableNodeFiles,
  writeOutgoing,
} from '#cluster/files/__tests__/node-files-setup.mjs';
import { FILE_LIMITS } from '#cluster/files/constants.mjs';
import { createClusterModule } from '#cluster/index.mjs';
import { createLogger } from '#core/logger.mjs';
import { issueTools } from '#mcp/tools/issues.mjs';
import { nodeFileTools } from '#mcp/tools/node-files.mjs';
import { approve, startTestDaemon } from '#test/daemon.mjs';
import { issueProvider } from '#test/issue-provider.mjs';
import { createTestServices } from '#test/services.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { Services } from '#services/types.d.ts' */
/** @import { StoreDriver } from '#store/types.d.ts' */
/** @import { ToolCall } from '../types.d.ts' */

const log = createLogger({ level: 'silent' });

/**
 * @param {Services} services - Where a tool waits for its approval
 * @returns {Promise<any>} The open approval
 */
const openApproval = async ({ approvals }) => {
  /** @type {any} */
  let open;
  await waitUntil(async () => {
    [open] = await approvals.pending();
    return Boolean(open);
  });

  return open;
};

/**
 * @param {readonly any[]} tools - The tools
 * @param {string} name - Which one
 * @param {Record<string, unknown>} args - Its input
 * @param {ToolCall} call - The caller
 * @returns {Promise<any>} Its answer
 */
const run = (tools, name, args, call) => {
  const tool = tools.find(item => item.name === name);

  return tool.run(tool.input.parse(args), call);
};

/**
 * A daemon that shares an inbox and a folder to read.
 *
 * @param {StoreDriver} driver - The store
 * @param {AsyncDisposableStack} resources - What the test releases
 * @returns {Promise<any>} The daemon, the inbox and an orchestrator's call
 */
const sharing = async (driver, resources) => {
  let env;
  if (driver === 'postgres') {
    const schema = await createTestSchema(String(PG_URL));
    resources.use(schema);
    env = { VESPIARY_STORE_URL: schema.url };
  }
  const dir = await tempDirectory('vsp-share-');
  resources.use(dir);
  const inbox = join(dir.path, 'Inbox');
  const docs = join(dir.path, 'Docs');
  await mkdir(inbox);
  await mkdir(docs);
  await writeFile(join(docs, 'plan.md'), '# plan');
  const d = await startTestDaemon({
    env,
    files: {
      roots: [
        { name: 'inbox', path: inbox, mode: 'inbox' },
        { name: 'docs', path: docs, mode: 'read' },
      ],
      deny: [],
      limits: { ...FILE_LIMITS },
      confirm: { drops: false, fetches: false },
    },
    modules: [createClusterModule()],
  });
  resources.defer(() => d.stop());
  const { ctx } = d.daemon;
  await enableNodeFiles(d, d, ctx.nodeId);
  await writeOutgoing(d, 'a.txt', 'made up');
  const { id: tokenId } = await d.services.tokens.create({
    label: 'orchestrator',
    role: 'orchestrator',
    scope: 'orchestrator',
  });
  const auth = {
    role: 'orchestrator',
    actor: 'token:orchestrator',
    via: 'token',
    tokenId,
    scope: 'orchestrator',
  };
  const call = /** @type {any} */ ({
    ctx,
    services: d.services,
    log,
    auth,
    actor: { by: auth.actor },
  });

  return { d, inbox, call };
};

const FETCH = { root: 'docs', path: 'plan.md' };
const PUT = { root: 'inbox', source: 'outgoing/a.txt' };

for (const driver of DRIVERS) {
  for (const [name, args, patch] of /** @type {const} */ ([
    ['node_fetch', FETCH, { readFetch: 'deny' }],
    ['node_put', PUT, { writes: 'deny' }],
    ['node_fetch', FETCH, null],
  ])) {
    const change = patch ? JSON.stringify(patch) : 'a revoked token';
    it(`refuses ${name} after ${change} during the approval (${driver})`, async () => {
      await using resources = new AsyncDisposableStack();
      const { d, inbox, call } = await sharing(driver, resources);
      const node = d.daemon.ctx.nodeId;
      const pending = run(
        nodeFileTools,
        name,
        { node, ...args, wait_sec: 60 },
        call
      );
      const refused = assert.rejects(pending, { code: 'E_FORBIDDEN' });
      const open = await openApproval(d.services);

      if (patch) {
        const changed = await d.adminFetch(
          `/api/v1/nodes/${node}/files/policy`,
          { method: 'PATCH', body: patch }
        );
        assert.equal(changed.status, 200);
      } else {
        await d.services.tokens.revoke(call.auth.tokenId);
      }

      await approve(d, open.ref);
      await refused;
      const dropped = await readdir(inbox);
      assert.deepEqual(dropped, []);
      const audit = await d.services.audit.list({ limit: 100 });
      assert.ok(
        !audit.some((/** @type {any} */ { action }) =>
          ['node.files.fetch', 'node.files.put'].includes(action)
        )
      );
    });
  }

  const writesOff = { providerOverrides: { issues: { writes: false } } };
  const elsewhere = { source: 'https://github.com/acme/other.git' };
  const comment = { body: 'Made up' };
  const closing = { patch: { state: 'closed' } };
  for (const [tool, args, what, patch, code] of /** @type {const} */ ([
    [
      'issue_comment',
      comment,
      'writes were turned off',
      writesOff,
      'E_FORBIDDEN',
    ],
    [
      'issue_comment',
      comment,
      'the repository was changed',
      elsewhere,
      'E_CONFLICT',
    ],
    [
      'issue_update',
      closing,
      'writes were turned off',
      writesOff,
      'E_FORBIDDEN',
    ],
  ])) {
    it(`does no ${tool} once ${what} during the approval (${driver})`, async () => {
      /** @type {any[]} */
      const writes = [];
      await using t = await createTestServices({
        driver,
        issueProvider: async project => issueProvider(project, writes),
      });
      const { services, clock } = t;
      const project = await services.projects.create({
        name: 'demo',
        sourceKind: 'git',
        source: 'https://github.com/acme/demo.git',
        providerOverrides: { issues: { writes: true, comments: 'draft' } },
      });
      const pending = run(
        issueTools,
        tool,
        { project: project.id, number: '12', ...args, wait_sec: 60 },
        /** @type {any} */ ({
          ctx: { clock },
          log,
          services,
          actor: { by: 'token:a' },
          auth: { actor: 'token:a', role: 'admin', via: 'token' },
        })
      );
      const refused = assert.rejects(pending, { code });
      const open = await openApproval(services);
      await services.projects.update(project.id, patch);
      await services.approvals.decide(open.ref, {
        approve: true,
        by: 'owner',
        via: 'socket',
        roles: ['owner'],
      });
      await refused;
      assert.deepEqual(writes, []);
    });
  }
}
