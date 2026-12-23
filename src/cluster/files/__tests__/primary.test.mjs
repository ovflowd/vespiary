import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';
import { VERSION } from '#core/version.mjs';
import { nodeFileTools } from '#mcp/tools/node-files.mjs';
import { approve, startTestDaemon } from '#test/daemon.mjs';
import { createTestServices } from '#test/services.mjs';
import { tempDirectory } from '#test/temp.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createClusterModule } from '../../index.mjs';
import { createRemoteQueueClient } from '../../remote-queue.mjs';
import { getTunnelHub } from '../../tunnel-hub.mjs';
import { FILE_LIMITS } from '../constants.mjs';
import { supportsAnchoredWalk } from '../directory.mjs';
import { createNodeFiles, fetchAccess } from '../primary.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { ToolCall } from '#mcp/types.d.ts' */
/** @import { FilesConfig } from '../types.d.ts' */

const silent = createLogger({ level: 'silent' });
const tools = Object.fromEntries(nodeFileTools.map(tool => [tool.name, tool]));

/**
 * The sha256 of a text.
 *
 * @param {string} text - The text
 * @returns {string} The hex digest
 */
const sha = text => createHash('sha256').update(text).digest('hex');

/**
 * Folders to share in a temp dir: an outbox, an inbox and a read root.
 *
 * @param {string} dir - The temp dir
 * @returns {Promise<FilesConfig>} The node's `files` config
 */
const sharedFolders = async dir => {
  for (const name of ['Outbox', 'Inbox', 'Docs']) {
    await mkdir(join(dir, name), { recursive: true });
  }

  await writeFile(join(dir, 'Outbox', 'hello.txt'), 'hello world');
  await writeFile(join(dir, 'Docs', 'plan.md'), '# plan');

  return {
    roots: [
      { name: 'outbox', path: join(dir, 'Outbox'), mode: 'outbox' },
      { name: 'inbox', path: join(dir, 'Inbox'), mode: 'inbox' },
      { name: 'docs', path: join(dir, 'Docs'), mode: 'read' },
    ],
    deny: [],
    limits: { ...FILE_LIMITS },
    confirm: { drops: false, fetches: false },
  };
};

/**
 * A tool call as the orchestrator.
 *
 * @param {TestDaemon} d - The daemon
 * @returns {ToolCall} The call
 */
const asOrchestrator = d => ({
  ctx: d.daemon.ctx,
  services: d.services,
  auth: /** @type {any} */ ({ role: 'orchestrator', actor: 'orchestrator' }),
  actor: { by: 'orchestrator' },
  log: silent,
});

/**
 * Runs a tool and returns its structured data, or the error code.
 *
 * @param {TestDaemon} d - The daemon
 * @param {string} name - The tool
 * @param {Record<string, unknown>} args - Its input
 * @returns {Promise<any>} The data, or `{ code }` when it threw
 */
const run = async (d, name, args) => {
  const tool = tools[name];

  try {
    const done = await tool.run(tool.input.parse(args), asOrchestrator(d));

    return { ...done.data, text: done.text };
  } catch (error) {
    return { code: /** @type {any} */ (error).code };
  }
};

/**
 * Runs a tool and checks fields of what it answered.
 *
 * @param {TestDaemon} d - The daemon
 * @param {string} name - The tool
 * @param {Record<string, unknown>} args - Its input
 * @param {Record<string, unknown>} expected - Fields the answer must have
 * @returns {Promise<void>}
 */
const expectRun = async (d, name, args, expected) => {
  const answer = await run(d, name, args);

  for (const [key, value] of Object.entries(expected)) {
    assert.equal(answer[key], value, `${name} ${key}`);
  }
};

describe('node files on the primary', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {AsyncDisposable & { path: string }} */
  let dir;
  /** @type {string} */
  let nodeId;

  before(async () => {
    dir = await tempDirectory('vsp-share-');
    const files = await sharedFolders(dir.path);

    d = await startTestDaemon({
      files,
      modules: [createClusterModule()],
    });
    nodeId = d.daemon.ctx.nodeId;
  });

  after(async () => {
    await d.stop();
    await dir[Symbol.asyncDispose]();
  });

  it('refuses a node without the files capability', async () => {
    const list = await d.adminFetch('/api/v1/nodes/files');

    const listed = await list.json();

    assert.deepEqual(listed, { nodes: [] });

    const ls = await d.adminFetch(
      `/api/v1/nodes/${nodeId}/files/ls?root=outbox`
    );

    assert.equal(ls.status, 403);
    const refused = await run(d, 'node_ls', { node: nodeId, root: 'outbox' });

    assert.deepEqual(refused, { code: 'E_FORBIDDEN' });
  });

  it('serves admins once files is on', async () => {
    const enable = await d.adminFetch(`/api/v1/nodes/${nodeId}/capabilities`, {
      method: 'PATCH',
      body: { enable: ['files'] },
    });

    assert.equal(enable.status, 200);

    const list = await d.adminFetch('/api/v1/nodes/files');
    const { nodes } = await list.json();

    assert.equal(nodes.length, 1);
    assert.deepEqual(
      nodes[0].manifest.roots.map((/** @type {any} */ r) => r.name),
      ['outbox', 'inbox', 'docs']
    );

    const roots = await d.adminFetch(`/api/v1/nodes/${nodeId}/files`);

    const rootsBody = await roots.json();

    assert.equal(rootsBody.policy.outboxFetch, 'auto');

    const ls = await d.adminFetch(
      `/api/v1/nodes/${nodeId}/files/ls?root=outbox`
    );

    const lsBody = await ls.json();
    if (!supportsAnchoredWalk()) {
      assert.equal(ls.status, 403);
      assert.equal(lsBody.error.code, 'E_FORBIDDEN');
      return;
    }

    assert.deepEqual(
      lsBody.entries.map((/** @type {any} */ e) => e.path),
      ['hello.txt']
    );

    const stat = await d.adminFetch(
      `/api/v1/nodes/${nodeId}/files/stat?root=outbox&path=hello.txt&hash=1`
    );

    const statBody = await stat.json();

    assert.equal(statBody.sha256, sha('hello world'));

    const content = await d.adminFetch(
      `/api/v1/nodes/${nodeId}/files/content?root=docs&path=plan.md`
    );

    assert.equal(content.status, 200);
    const text = await content.text();

    assert.equal(text, '# plan');
    assert.equal(content.headers.get('x-vespiary-sha256'), sha('# plan'));
    assert.match(
      String(content.headers.get('content-disposition')),
      /attachment; filename="plan.md"/
    );

    const put = await d.adminFetch(
      `/api/v1/nodes/${nodeId}/files/content?root=inbox&name=from-admin.txt`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: 'dropped by an admin',
      }
    );

    assert.equal(put.status, 200);
    const putBody = await put.json();
    const dropped = await readFile(
      join(dir.path, 'Inbox', 'from-admin.txt'),
      'utf8'
    );

    assert.equal(putBody.name, 'from-admin.txt');
    assert.equal(dropped, 'dropped by an admin');

    const json = await d.adminFetch(
      `/api/v1/nodes/${nodeId}/files/content?root=inbox&name=x.txt`,
      { method: 'PUT', body: { not: 'bytes' } }
    );

    assert.equal(json.status, 400);

    const audit = await d.services.audit.list({ limit: 50 });
    const actions = new Set(audit.map((/** @type {any} */ row) => row.action));

    assert.ok(actions.has('node.files.fetch'));
    assert.ok(actions.has('node.files.put'));
  });

  it('fetches from an outbox without asking', async () => {
    const fetched = await run(d, 'node_fetch', {
      node: nodeId,
      root: 'outbox',
      path: 'hello.txt',
    });

    if (!supportsAnchoredWalk()) {
      assert.deepEqual(fetched, { code: 'E_FORBIDDEN' });
      return;
    }
    assert.equal(fetched.status, 'fetched');
    assert.equal(fetched.sha256, sha('hello world'));
    assert.match(fetched.text, /untrusted/);
    const saved = await readFile(fetched.path, 'utf8');

    assert.equal(saved, 'hello world');
    assert.ok(fetched.path.startsWith(join(d.daemon.ctx.paths.files, 'nodes')));
  });

  it('asks a human before fetching from a read root, once per approval', async () => {
    const args = { node: nodeId, root: 'docs', path: 'plan.md' };
    const asked = await run(d, 'node_fetch', args);

    if (!supportsAnchoredWalk()) {
      assert.deepEqual(asked, { code: 'E_FORBIDDEN' });
      return;
    }
    assert.equal(asked.status, 'pending');

    const early = await run(d, 'node_fetch', {
      ...args,
      approval_ref: asked.ref,
    });

    assert.equal(early.status, 'pending');

    const other = await run(d, 'node_fetch', {
      ...args,
      path: 'missing.md',
      approval_ref: asked.ref,
    });

    assert.equal(other.code, 'E_NOT_FOUND');

    await approve(d, asked.ref);

    const fetched = await run(d, 'node_fetch', {
      ...args,
      approval_ref: asked.ref,
    });

    assert.equal(fetched.status, 'fetched');

    const again = await run(d, 'node_fetch', {
      ...args,
      approval_ref: asked.ref,
    });

    assert.equal(again.code, 'E_CONFLICT', 'an approval is spent once');

    const changed = await run(d, 'node_fetch', args);

    await writeFile(join(dir.path, 'Docs', 'plan.md'), '# changed');
    await approve(d, changed.ref);
    await expectRun(
      d,
      'node_fetch',
      { ...args, approval_ref: changed.ref },
      { code: 'E_FORBIDDEN' }
    );
  });

  it('always asks before a drop and lands it create-only', async () => {
    const outgoing = join(d.daemon.ctx.paths.files, 'outgoing');

    await mkdir(outgoing, { recursive: true });
    await writeFile(join(outgoing, 'report.txt'), 'the report');

    const args = { node: nodeId, root: 'inbox', source: 'outgoing/report.txt' };
    const asked = await run(d, 'node_put', args);

    if (!supportsAnchoredWalk()) {
      assert.deepEqual(asked, { code: 'E_FORBIDDEN' });
      return;
    }
    assert.equal(asked.status, 'pending');

    const pending = await d.services.approvals.get(asked.ref);

    assert.equal(pending.kind, 'node.files.put');
    assert.match(pending.summary, /report\.txt/);

    await approve(d, asked.ref);

    const renamed = await run(d, 'node_put', {
      ...args,
      name: 'other.txt',
      approval_ref: asked.ref,
    });

    assert.equal(renamed.code, 'E_FORBIDDEN', 'the approval names the file');

    const dropped = await run(d, 'node_put', {
      ...args,
      approval_ref: asked.ref,
    });

    assert.equal(dropped.status, 'dropped');
    assert.equal(dropped.name, 'report.txt');
    const report = await readFile(
      join(dir.path, 'Inbox', 'report.txt'),
      'utf8'
    );

    assert.equal(report, 'the report');
  });

  it('never sends what is outside files/', async () => {
    await expectRun(
      d,
      'node_put',
      {
        node: nodeId,
        root: 'inbox',
        source: '../master.key',
      },
      { code: 'E_FORBIDDEN' }
    );
    await expectRun(
      d,
      'node_put',
      {
        node: nodeId,
        root: 'inbox',
        source: d.daemon.ctx.paths.masterKey,
      },
      { code: 'E_FORBIDDEN' }
    );
  });

  it('lets an admin narrow the node, never widen it', async () => {
    const narrowed = await d.adminFetch(
      `/api/v1/nodes/${nodeId}/files/policy`,
      {
        method: 'PATCH',
        body: { outboxFetch: 'ask', writes: 'deny', disabledRoots: ['docs'] },
      }
    );

    assert.equal(narrowed.status, 200);

    const widen = await d.adminFetch(`/api/v1/nodes/${nodeId}/files/policy`, {
      method: 'PATCH',
      body: { writes: 'auto' },
    });

    assert.equal(widen.status, 400);
    await expectRun(
      d,
      'node_fetch',
      {
        node: nodeId,
        root: 'outbox',
        path: 'hello.txt',
      },
      supportsAnchoredWalk() ? { status: 'pending' } : { code: 'E_FORBIDDEN' }
    );
    await expectRun(
      d,
      'node_ls',
      { node: nodeId, root: 'docs' },
      { code: 'E_FORBIDDEN' }
    );
    await expectRun(
      d,
      'node_put',
      {
        node: nodeId,
        root: 'inbox',
        source: 'outgoing/report.txt',
      },
      { code: 'E_FORBIDDEN' }
    );

    const listed = await run(d, 'nodes_files_list', {});

    assert.match(
      listed.text,
      supportsAnchoredWalk()
        ? /outbox \(outbox\)/
        : /outbox .*unavailable: .*Linux/
    );
  });

  it('tells a member, reached from its own dashboard, from a satellite that is offline', async () => {
    for (const [id, role] of /** @type {const} */ ([
      ['n_filesmember', 'member'],
      ['n_filessat', 'satellite'],
    ])) {
      await d.services.nodes.register({
        id,
        name: id.slice(2),
        role,
        version: '0.3.0',
        capabilities: ['files'],
      });
    }
    const member = await d.adminFetch('/api/v1/nodes/filesmember/files');
    assert.equal(member.status, 503);
    const memberBody = await member.json();
    assert.match(memberBody.error.message, /filesmember is a member/);
    const satellite = await d.adminFetch('/api/v1/nodes/filessat/files');
    assert.equal(satellite.status, 503);
    const satelliteBody = await satellite.json();
    assert.match(satelliteBody.error.message, /filessat is not connected/);
  });

  it('keeps the approval kinds to Vespiary itself', async () => {
    await assert.rejects(
      d.services.approvals.create({
        kind: 'node.files.put',
        summary: 'my own words',
        requestedBy: 'orchestrator',
      }),
      /** @param {any} error */ error => error.code === 'E_INVALID'
    );
  });

  it('maps modes to fetch access', () => {
    const policy = {
      readFetch: /** @type {const} */ ('ask'),
      outboxFetch: /** @type {const} */ ('auto'),
      writes: /** @type {const} */ ('ask'),
      disabledRoots: ['off'],
      queueWhileAsleep: true,
    };

    assert.equal(fetchAccess(policy, { root: 'a', mode: 'outbox' }), 'auto');
    assert.equal(fetchAccess(policy, { root: 'a', mode: 'read' }), 'ask');
    assert.equal(fetchAccess(policy, { root: 'a', mode: 'inbox' }), 'deny');
    assert.equal(fetchAccess(policy, { root: 'off', mode: 'outbox' }), 'deny');
  });
});

describe('node files over the tunnel', () => {
  it('fetches from and drops on a satellite through its tunnel', async () => {
    await using dir = await tempDirectory('vsp-sat-');
    await using primary = await startTestDaemon({
      modules: [createClusterModule()],
    });
    const created = await primary.services.tokens.create({
      label: 'files-sat',
      role: 'node',
    });
    const shared = await sharedFolders(dir.path);
    await using satellite = await startTestDaemon({
      env: {
        VESPIARY_CLUSTER_MODE: 'satellite',
        VESPIARY_PRIMARY_URL: primary.url,
        VESPIARY_NODE_TOKEN: created.token,
        VESPIARY_NODE_NAME: 'laptop',
      },
      files: shared,
      modules: [
        createClusterModule({ satellite: { intervalMs: 50, retryMinMs: 50 } }),
      ],
    });
    const health = await satellite.adminFetch('/healthz');
    assert.equal(health.status, 200);
    const nodeId = satellite.daemon.ctx.nodeId;
    const hub = getTunnelHub(primary.daemon.ctx);

    await waitUntil(() => Boolean(hub?.connected(nodeId)), {
      what: 'the tunnel',
    });

    const files = createNodeFiles(primary.daemon.ctx);

    await assert.rejects(
      files.look('laptop', 'files.ls', { root: 'outbox' }),
      /** @param {any} error */ error => error.code === 'E_FORBIDDEN'
    );

    await primary.services.nodes.setCapabilities(
      nodeId,
      { enable: ['files'], disable: [] },
      { by: 'test' }
    );
    await waitUntil(
      async () => {
        const self = await satellite.services.nodes.get(nodeId);

        return self.capabilities.includes('files');
      },
      { what: 'the satellite to mirror files' }
    );

    const look = files.look('laptop', 'files.ls', { root: 'outbox' });
    if (!supportsAnchoredWalk()) {
      await assert.rejects(look, { code: 'E_FORBIDDEN' });
      return;
    }
    const listing = await look;

    assert.deepEqual(
      listing.entries.map((/** @type {any} */ e) => e.path),
      ['hello.txt']
    );

    const big = 'x'.repeat(2 * 1024 * 1024 + 17);

    await writeFile(join(dir.path, 'Outbox', 'big.bin'), big);

    const saved = await files.fetch('laptop', {
      root: 'outbox',
      path: 'big.bin',
    });

    assert.equal(saved.size, big.length);
    assert.equal(saved.sha256, sha(big));

    const staged = await files.stageBytes(Buffer.from(big));
    const landed = await files.put(nodeId, {
      root: 'inbox',
      name: 'big copy.bin',
      sha256: staged.sha256,
    });

    assert.equal(landed.name, 'big copy.bin');
    const inbox = await readdir(join(dir.path, 'Inbox'));
    const copy = await readFile(
      join(dir.path, 'Inbox', 'big copy.bin'),
      'utf8'
    );

    assert.deepEqual(inbox, ['big copy.bin']);
    assert.equal(sha(copy), sha(big));

    const audit = await readFile(
      join(satellite.daemon.ctx.paths.logs, 'files-audit.jsonl'),
      'utf8'
    );

    assert.match(audit, /"op":"put"/);
  });

  it('drops a file on the node a human approved, whatever another node calls itself', async () => {
    await using dir = await tempDirectory('vsp-name-');
    await using primary = await startTestDaemon({
      modules: [createClusterModule()],
    });
    /**
     * Joins the primary as a satellite that shares files.
     *
     * @param {string} nodeId - Sorts before a new daemon's id
     */
    const joiner = async nodeId => {
      const { token } = await primary.services.tokens.create({
        label: nodeId,
        role: 'node',
      });
      const client = createRemoteQueueClient({
        primaryUrl: primary.url,
        token,
      });

      return (/** @type {string} */ name) =>
        client.join({
          nodeId,
          name,
          version: VERSION,
          platform: 'linux',
          capabilities: ['files'],
        });
    };
    const rejoin = await joiner('n_00other');
    await rejoin('mini');
    const created = await primary.services.tokens.create({
      label: 'laptop',
      role: 'node',
    });
    const shared = await sharedFolders(dir.path);
    await using satellite = await startTestDaemon({
      env: {
        VESPIARY_CLUSTER_MODE: 'satellite',
        VESPIARY_PRIMARY_URL: primary.url,
        VESPIARY_NODE_TOKEN: created.token,
        VESPIARY_NODE_NAME: 'laptop',
      },
      files: shared,
      modules: [
        createClusterModule({ satellite: { intervalMs: 50, retryMinMs: 50 } }),
      ],
    });
    const { nodeId } = satellite.daemon.ctx;
    const hub = getTunnelHub(primary.daemon.ctx);
    await waitUntil(() => Boolean(hub?.connected(nodeId)), {
      what: 'the tunnel',
    });
    await primary.services.nodes.setCapabilities(
      nodeId,
      { enable: ['files'], disable: [] },
      { by: 'test' }
    );
    await waitUntil(
      async () => {
        const self = await satellite.services.nodes.get(nodeId);

        return self.capabilities.includes('files');
      },
      { what: 'the satellite to mirror files' }
    );

    for (const name of ['laptop', 'LAPTOP', nodeId]) {
      const { node } = await rejoin(name);
      assert.equal(node.name, 'mini', name);
    }
    const joins = await primary.services.audit.list({ action: 'cluster.join' });
    const newest = joins.find(row => row.target === 'n_00other');
    assert.deepEqual(
      { name: newest?.data.name, asked: newest?.data.askedName },
      { name: 'mini', asked: nodeId }
    );

    const outgoing = join(primary.daemon.ctx.paths.files, 'outgoing');
    await mkdir(outgoing, { recursive: true });
    await writeFile(join(outgoing, 'contract.txt'), 'the contract');
    const args = {
      node: 'laptop',
      root: 'inbox',
      source: 'outgoing/contract.txt',
    };
    const asked = await run(primary, 'node_put', args);
    const pending = await primary.services.approvals.get(asked.ref);

    assert.equal(pending.detail.node, nodeId);
    assert.ok(
      pending.summary.includes(`"laptop" (${nodeId})`),
      pending.summary
    );
    await approve(primary, asked.ref);

    if (supportsAnchoredWalk()) {
      const put = { ...args, approval_ref: asked.ref };
      await expectRun(primary, 'node_put', put, { status: 'dropped' });
      const landed = await readFile(
        join(dir.path, 'Inbox', 'contract.txt'),
        'utf8'
      );
      assert.equal(landed, 'the contract');
    }
  });

  it('asks for the id when stored nodes share a name', async () => {
    await using t = await createTestServices();
    for (const id of ['n_01aaaa', 'n_01bbbb']) {
      await t.services.nodes.register({
        id,
        name: id.slice(-4),
        role: 'satellite',
        version: '0.2.0',
        platform: 'darwin',
        capabilities: ['files'],
      });
    }
    // As a version left them that took any name.
    await t.store.run("UPDATE nodes SET name = 'laptop'");
    const files = createNodeFiles(
      /** @type {any} */ ({ services: t.services })
    );

    await assert.rejects(files.sharingNode('laptop'), {
      code: 'E_INVALID',
      message: /n_01aaaa or n_01bbbb/,
    });
    const exact = await files.sharingNode('n_01bbbb');
    assert.equal(exact.id, 'n_01bbbb');
  });
});
