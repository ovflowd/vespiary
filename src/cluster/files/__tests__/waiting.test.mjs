import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { HOUR_MS } from '#core/constants.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { createLogger } from '#core/logger.mjs';
import { nodeFileTools } from '#mcp/tools/node-files.mjs';
import { uploadName } from '#services/web-chat-uploads.mjs';
import { StoreAway } from '#store/errors.mjs';
import { openStore } from '#store/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createClusterModule } from '../../index.mjs';
import { FILE_LIMITS, FILES_QUEUE_NS, QUEUE_MS } from '../constants.mjs';
import { supportsAnchoredWalk } from '../directory.mjs';
import { createNodeFiles } from '../primary.mjs';
import { asleep, deliverQueued, enqueueDrop, listQueued } from '../queue.mjs';
import {
  enableNodeFiles,
  waitForNodeTunnel,
  writeOutgoing,
} from './node-files-setup.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { FilesConfig } from '../types.d.ts' */

const silent = createLogger({ level: 'silent' });
const tools = Object.fromEntries(nodeFileTools.map(tool => [tool.name, tool]));
const BY = { actor: 'test', via: 'token' };

/**
 * Folders to share in a temp dir: an inbox and a read root.
 *
 * @param {string} dir - The temp dir
 * @param {FilesConfig['confirm']} confirm - What the person confirms
 * @returns {Promise<FilesConfig>} The node's `files` config
 */
const sharedFolders = async (dir, confirm) => {
  for (const name of ['Inbox', 'Docs']) {
    await mkdir(join(dir, name), { recursive: true });
  }

  await writeFile(join(dir, 'Docs', 'plan.md'), '# plan');

  return {
    roots: [
      { name: 'inbox', path: join(dir, 'Inbox'), mode: 'inbox' },
      { name: 'docs', path: join(dir, 'Docs'), mode: 'read' },
    ],
    deny: [],
    limits: { ...FILE_LIMITS },
    confirm,
  };
};

/**
 * Runs a tool as the orchestrator and returns its structured data, or the
 * error code.
 *
 * @param {TestDaemon} d - The daemon
 * @param {string} name - The tool
 * @param {Record<string, unknown>} args - Its input
 * @returns {Promise<any>} The data, or `{ code }` when it threw
 */
const run = async (d, name, args) => {
  const tool = tools[name];
  const call = /** @type {any} */ ({
    ctx: d.daemon.ctx,
    services: d.services,
    auth: { role: 'orchestrator', actor: 'orchestrator' },
    actor: { by: 'orchestrator' },
    log: silent,
  });

  try {
    const done = await tool.run(tool.input.parse(args), call);

    return { ...done.data, text: done.text };
  } catch (error) {
    return { code: /** @type {any} */ (error).code };
  }
};

/**
 * Reads a JSON answer from the daemon's API as an admin.
 *
 * @param {TestDaemon} d - The daemon
 * @param {string} path - Under /api/v1
 * @param {any} [init] - The request
 * @returns {Promise<{ status: number, body: any }>} The status and body
 */
const call = async (d, path, init) => {
  const response = await d.adminFetch(`/api/v1${path}`, init);
  const body = await response.json();

  return { status: response.status, body };
};

describe('what waits for the person on a node', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {AsyncDisposable & { path: string }} */
  let dir;
  /** @type {string} */
  let nodeId;

  before(async () => {
    dir = await mkdtempDisposable(join(tmpdir(), 'vsp-held-'));
    const files = await sharedFolders(dir.path, { drops: true, fetches: true });

    d = await startTestDaemon({ files, modules: [createClusterModule()] });
    nodeId = d.daemon.ctx.nodeId;
    await d.services.nodes.setCapabilities(
      nodeId,
      { enable: ['files'], disable: [] },
      { by: 'test' }
    );
  });

  after(async () => {
    await d.stop();
    await dir[Symbol.asyncDispose]();
  });

  it('holds an admin drop until it is accepted on the node', async () => {
    const put = await call(
      d,
      `/nodes/${nodeId}/files/content?root=inbox&name=held.txt`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: 'wait for me',
      }
    );

    if (!supportsAnchoredWalk()) {
      assert.equal(put.status, 403);
      assert.equal(put.body.error.code, 'E_FORBIDDEN');
      const entries = await readdir(join(dir.path, 'Inbox'));
      assert.deepEqual(entries, []);
      return;
    }
    assert.equal(put.status, 200);
    assert.equal(put.body.held, true);
    const empty = await readdir(join(dir.path, 'Inbox'));

    assert.deepEqual(empty, []);

    const held = await call(d, '/files/held');

    assert.equal(held.body.node, nodeId);
    assert.equal(held.body.holds.length, 1);
    const [hold] = held.body.holds;
    const accepted = await call(d, `/files/held/${hold.id}/accept`, {
      method: 'POST',
      body: {},
    });

    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.hold.name, 'held.txt');
    const text = await readFile(join(dir.path, 'Inbox', 'held.txt'), 'utf8');

    assert.equal(text, 'wait for me');
    const missing = await call(d, `/files/held/${hold.id}/reject`, {
      method: 'POST',
      body: {},
    });

    assert.equal(missing.status, 404);

    const audit = await d.services.audit.list({ limit: 50 });
    const actions = audit.map((/** @type {any} */ row) => row.action);

    assert.ok(actions.includes('node.files.accept'));
  });

  it('tells the orchestrator its drop waits on the node', async () => {
    await writeOutgoing(d, 'report.txt', 'the report');

    const args = { node: nodeId, root: 'inbox', source: 'outgoing/report.txt' };
    const asked = await run(d, 'node_put', args);
    if (!supportsAnchoredWalk()) {
      assert.deepEqual(asked, { code: 'E_FORBIDDEN' });
      return;
    }

    await d.services.approvals.decide(asked.ref, {
      approve: true,
      by: 'owner',
      via: 'socket',
      roles: ['owner'],
    });

    const sent = await run(d, 'node_put', { ...args, approval_ref: asked.ref });

    assert.equal(sent.status, 'held');
    assert.match(sent.text, /until someone on/);

    const held = await call(d, '/files/held');
    const hold = held.body.holds.find(
      (/** @type {any} */ h) => h.path === 'report.txt'
    );
    const rejected = await call(d, `/files/held/${hold.id}/reject`, {
      method: 'POST',
      body: {},
    });

    assert.equal(rejected.body.hold.kind, 'drop');
  });

  it('signals a drop on the receiving node before any primary audit', async () => {
    const files = createNodeFiles(d.daemon.ctx);
    const stage = files.stageBytes(Buffer.from('notes'));
    if (!supportsAnchoredWalk()) {
      await assert.rejects(stage, { code: 'E_FORBIDDEN' });
      return;
    }
    const staged = await stage;
    const areas = /** @type {unknown[]} */ ([]);
    const stop = d.daemon.ctx.events.on('data.changed', ({ data }) => {
      areas.push(data.area);
    });
    await files.put(
      nodeId,
      { root: 'inbox', name: 'notes.txt', sha256: staged.sha256 },
      BY
    );
    stop();
    assert.deepEqual(areas, ['node']);
  });

  it('asks the person on the node before anyone approves a fetch', async () => {
    const args = { node: nodeId, root: 'docs', path: 'plan.md' };
    const areas = /** @type {unknown[]} */ ([]);
    const stop = d.daemon.ctx.events.on('data.changed', ({ data }) => {
      areas.push(data.area);
    });
    const first = await run(d, 'node_fetch', args);
    stop();
    if (!supportsAnchoredWalk()) {
      assert.deepEqual(first, { code: 'E_FORBIDDEN' });
      return;
    }

    assert.equal(first.code, 'E_CONFLICT');
    assert.deepEqual(areas, ['node']);
    const pending = await d.services.approvals.list({ state: 'pending' });

    assert.equal(pending.length, 0, 'nobody on the primary was asked yet');

    const held = await call(d, '/files/held');
    const hold = held.body.holds.find(
      (/** @type {any} */ h) => h.kind === 'fetch'
    );

    await call(d, `/files/held/${hold.id}/accept`, {
      method: 'POST',
      body: {},
    });
    const asked = await run(d, 'node_fetch', args);
    assert.equal(asked.status, 'pending');
  });
});

/**
 * A daemon with a satellite that is asleep and shares files.
 *
 * @param {Record<string, string>} [env] - The daemon's environment
 * @returns {Promise<TestDaemon>} The daemon
 */
const withSleepy = async (env = {}) => {
  const d = await startTestDaemon({ modules: [createClusterModule()], env });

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
 * Queues bytes for the sleepy node.
 *
 * @param {TestDaemon} d - The daemon
 * @param {string} text - The content, also the name
 * @param {any} [by] - Who asks
 * @returns {Promise<any>} The queued drop
 */
const queue = async (d, text, by = BY) => {
  const files = createNodeFiles(d.daemon.ctx);
  const staged = await files.stageBytes(Buffer.from(text));
  const queued = await files.put(
    'sleepy',
    { root: 'inbox', name: `${text}.txt`, sha256: staged.sha256 },
    by
  );

  return queued;
};

/**
 * A delivery that must not happen.
 *
 * @returns {Promise<never>} Never
 */
const neverSent = async () => {
  throw new Error('never sent');
};

/**
 * A write while the database is away.
 *
 * @returns {Promise<never>} Never
 */
const away = async () => {
  throw new StoreAway(new Error('connect ECONNREFUSED'));
};

/**
 * A context on a member, at a time.
 *
 * @param {number} at - The time
 * @returns {any} The context
 */
const member = at => ({
  nodeId: 'n_membera',
  config: { cluster: { mode: 'member' } },
  clock: { now: () => at },
});

describe('drops queued for a node that is asleep', () => {
  it("queues the orchestrator's drop for a node that is asleep", async () => {
    await using d = await withSleepy();
    const outgoing = join(d.daemon.ctx.paths.files, 'outgoing');

    await mkdir(outgoing, { recursive: true });
    await writeFile(join(outgoing, 'late.txt'), 'later');

    const args = { node: 'sleepy', root: 'inbox', source: 'outgoing/late.txt' };
    const asked = await run(d, 'node_put', args);
    if (!supportsAnchoredWalk()) {
      assert.deepEqual(asked, { code: 'E_FORBIDDEN' });
      return;
    }

    await d.services.approvals.decide(asked.ref, {
      approve: true,
      by: 'owner',
      via: 'socket',
      roles: ['owner'],
    });

    const sent = await run(d, 'node_put', { ...args, approval_ref: asked.ref });

    assert.equal(sent.status, 'queued');
    assert.match(sent.text, /sleepy is asleep/);
    const [entry] = await listQueued(d.daemon.ctx);

    assert.equal(entry.by.via, 'mcp');
    assert.equal(entry.member, d.daemon.ctx.nodeId);
  });

  it('sends a drop only from the member that queued it', async () => {
    await using d = await withSleepy();
    if (!supportsAnchoredWalk()) {
      await assert.rejects(queue(d, 'mine'), { code: 'E_FORBIDDEN' });
      return;
    }
    const queued = await queue(d, 'mine');
    /** @type {string[]} */
    const sent = [];
    const deliver = async (/** @type {any} */ entry) => {
      sent.push(entry.id);

      return { name: entry.name };
    };
    const other = /** @type {any} */ ({ ...d.daemon.ctx, nodeId: 'n_memberb' });

    await deliverQueued(other, deliver, () => true);
    assert.deepEqual(sent, [], 'its bytes are not on the other member');
    const late = { ...other, clock: { now: () => Date.now() + QUEUE_MS + 1 } };

    await deliverQueued(late, deliver, () => true);
    const kept = await listQueued(d.daemon.ctx);

    assert.equal(kept.length, 1, 'only its member expires it');

    await deliverQueued(d.daemon.ctx, deliver, () => true);
    assert.deepEqual(sent, [queued.id]);
  });

  for (const what of ['audit entry', 'removal', 'answer to the removal']) {
    it(`delivers and audits a drop once although the ${what} gets lost`, async t => {
      await using d = await withSleepy();
      if (!supportsAnchoredWalk()) {
        await assert.rejects(queue(d, 'once'), { code: 'E_FORBIDDEN' });
        return;
      }
      await queue(d, 'once');
      const { audit, kv } = d.services;
      let sent = 0;
      const deliver = async (/** @type {any} */ { name }) => {
        sent += 1;
        if (what === 'removal') {
          t.mock.method(kv, 'compareAndSet', away, { times: 1 });
        } else if (what === 'answer to the removal') {
          const { compareAndSet } = kv;
          const saved = async (
            /** @type {Parameters<typeof compareAndSet>} */ ...args
          ) => {
            await compareAndSet(...args);
            return away();
          };
          t.mock.method(kv, 'compareAndSet', saved, { times: 1 });
        } else {
          t.mock.method(audit, 'record', away, { times: 1 });
        }

        return { name };
      };

      await assert.rejects(deliverQueued(d.daemon.ctx, deliver, () => true));
      // Its node may be away again by now.
      await deliverQueued(d.daemon.ctx, deliver, () => false);
      await deliverQueued(d.daemon.ctx, deliver, () => true);

      assert.equal(sent, 1);
      const left = await listQueued(d.daemon.ctx);
      assert.deepEqual(left, []);
      const entries = await audit.list({ limit: 50 });
      const puts = entries.filter(
        (/** @type {any} */ { action }) => action === 'node.files.put'
      );
      assert.equal(puts.length, 1);
      assert.equal(puts[0].data.name, 'once.txt');
      assert.equal(puts[0].data.error, undefined);
    });
  }

  it('expires a drop of a member that left the cluster, and a queued file no drop names', async () => {
    await using d = await withSleepy();
    if (!supportsAnchoredWalk()) {
      await assert.rejects(queue(d, 'orphaned'), { code: 'E_FORBIDDEN' });
      return;
    }
    const queued = await queue(d, 'orphaned');
    const ctx = d.daemon.ctx;
    const gone = { ...queued, member: 'n_gone' };
    delete (/** @type {any} */ (gone).queued);
    const stored = await ctx.services.kv.get(FILES_QUEUE_NS, queued.id);

    await ctx.services.kv.compareAndSet(
      FILES_QUEUE_NS,
      queued.id,
      stored,
      gone
    );
    const stray = join(
      ctx.paths.files,
      'staging',
      'queued',
      'strayfile0000001'
    );

    await writeFile(stray, 'left by a crash');
    const later = /** @type {any} */ ({
      ...ctx,
      clock: { now: () => Date.now() + 2 * HOUR_MS },
    });
    await ctx.services.kv.set(
      'janitor',
      `empty_store:${ctx.nodeId}`,
      'waiting'
    );
    await deliverQueued(later, neverSent, () => true);
    const held = await pathExists(stray);
    assert.ok(held, 'a new database names no drops, so its files wait');
    await ctx.services.kv.delete('janitor', `empty_store:${ctx.nodeId}`);
    await deliverQueued(ctx, neverSent, () => true);
    const waiting = await listQueued(ctx);

    assert.equal(waiting.length, 1, 'not before it expires');
    const late = /** @type {any} */ ({
      ...ctx,
      clock: { now: () => Date.now() + QUEUE_MS + 1 },
    });

    await deliverQueued(late, neverSent, () => true);
    const left = await listQueued(ctx);

    assert.deepEqual(left, []);
    const files = await readdir(join(ctx.paths.files, 'staging', 'queued'));

    assert.deepEqual(files, []);
  });

  it('counts a satellite on another member as awake while it heartbeats', async () => {
    await using d = await withSleepy();
    const node = await d.services.nodes.get('n_sleepy');
    const now = Date.now();
    assert.equal(asleep(member(node.lastSeenAt + 1000), node), false);
    assert.equal(asleep(member(node.lastSeenAt + 120_000), node), true);
    assert.ok(now >= node.lastSeenAt);
  });

  it('drops a queued drop whose requester lost the right to drop', async () => {
    await using d = await withSleepy();
    const token = await d.services.tokens.create({
      label: 'dropper',
      role: 'admin',
    });
    const scoped = await d.services.tokens.create({
      label: 'orchestrator-x',
      role: 'orchestrator',
      scope: 'orchestrator:x',
    });
    const { people } = d.services;
    await people.create({ name: 'Otto', roles: ['owner'] });
    const olga = await people.create({ name: 'Olga', roles: ['owner'] });
    const hers = await d.services.tokens.createFor({
      personId: olga.id,
      label: 'script',
      permissions: ['owner'],
    });

    if (!supportsAnchoredWalk()) {
      await assert.rejects(queue(d, 'revoked'), { code: 'E_FORBIDDEN' });
      return;
    }
    await queue(d, 'demoted', {
      actor: 'token:script',
      via: 'token',
      tokenId: hers.id,
      personId: olga.id,
    });
    // As an older member of the cluster does it, which does not end her token.
    const store = openStore({ driver: 'sqlite', path: d.daemon.ctx.paths.db });
    await store.run(
      `UPDATE people SET roles = '["member"]', member_of = NULL WHERE id = ?`,
      [olga.id]
    );
    await store.close();
    await queue(d, 'revoked', {
      actor: 'token:dropper',
      via: 'token',
      tokenId: token.id,
    });
    await queue(d, 'rotated', {
      actor: 'token:orchestrator:x',
      via: 'mcp',
      tokenId: scoped.id,
      scope: 'orchestrator:x',
    });
    await d.services.tokens.revoke(token.id);
    await d.services.tokens.revokeScope('orchestrator:x');
    await d.services.tokens.create({
      label: 'orchestrator-x',
      role: 'orchestrator',
      scope: 'orchestrator:x',
    });
    /** @type {string[]} */
    const sent = [];

    await deliverQueued(
      d.daemon.ctx,
      async entry => {
        sent.push(entry.name);

        return { name: entry.name };
      },
      () => true
    );
    assert.deepEqual(
      sent,
      ['rotated.txt'],
      'a restarted orchestrator keeps its drops'
    );
    const left = await listQueued(d.daemon.ctx);

    assert.deepEqual(left, []);
    const audit = await d.services.audit.list({ limit: 20 });

    assert.ok(
      audit.some(
        (/** @type {any} */ row) =>
          row.action === 'node.files.put' &&
          row.tokenId === hers.id &&
          row.actorPersonId === olga.id &&
          /may no longer drop files/.test(row.data.error ?? '')
      )
    );
    assert.ok(
      audit.some(
        (/** @type {any} */ row) =>
          row.action === 'node.files.put' &&
          row.data.error?.endsWith('may no longer drop files: dropper')
      )
    );
  });

  for (const driver of DRIVERS) {
    it(`deletes the drops of a removed person while the node is away (${driver})`, async () => {
      await using stack = new AsyncDisposableStack();
      let env = {};
      if (driver === 'postgres') {
        const schema = await createTestSchema(String(PG_URL));
        stack.use(schema);
        env = { VESPIARY_STORE_URL: schema.url };
      }
      const d = await withSleepy(env);
      stack.defer(() => d.stop());
      const { people, tokens } = d.services;
      const ada = await people.create({ name: 'Ada', roles: ['owner'] });
      const bo = await people.create({ name: 'Bo', roles: ['owner'] });
      const his = await tokens.create({
        label: 'script',
        role: 'admin',
        ownerId: bo.id,
      });

      if (!supportsAnchoredWalk()) {
        await assert.rejects(queue(d, 'his'), { code: 'E_FORBIDDEN' });
        return;
      }
      const web = { actor: 'web', via: 'web' };
      await queue(d, 'his', { ...web, personId: bo.id });
      await queue(d, 'script', {
        actor: 'token:script',
        via: 'token',
        tokenId: his.id,
      });
      const hers = await queue(d, 'hers', { ...web, personId: ada.id });
      // Between the end of one orchestrator's token and the start of the next.
      const old = await tokens.create({
        label: 'orchestrator:x',
        role: 'orchestrator',
        scope: 'orchestrator:x',
      });
      const rotating = await queue(d, 'rotating', {
        actor: 'token:orchestrator:x',
        via: 'mcp',
        tokenId: old.id,
        scope: 'orchestrator:x',
      });
      const ci = await tokens.create({
        label: 'ci',
        role: 'admin',
        scope: 'ci',
      });
      await queue(d, 'ci', {
        actor: 'token:ci',
        via: 'token',
        tokenId: ci.id,
        scope: 'ci',
      });
      await tokens.revoke(old.id);
      await tokens.revoke(ci.id);
      const local = await queue(d, 'local', { actor: 'local', via: 'socket' });
      await people.remove(bo.id);

      await deliverQueued(d.daemon.ctx, neverSent, () => false);
      const dir = join(d.daemon.ctx.paths.files, 'staging', 'queued');
      const names = await readdir(dir);
      assert.deepEqual(
        names.toSorted(),
        [hers.id, rotating.id, local.id].toSorted()
      );
    });
  }

  it("never sends a removed person's chat file, nor keeps its copies", async () => {
    await using d = await withSleepy();
    const { ctx } = d.daemon;
    const { people, webChat, approvals } = d.services;
    await people.create({ name: 'Ada', roles: ['owner'] });
    const bo = await people.create({ name: 'Bo' });
    const web = join(ctx.paths.files, 'web');
    const staging = join(ctx.paths.files, 'staging');
    // One stored under a name that did not say whose it is, as before.
    const names = ['old.txt', uploadName(bo.id, 'new.txt')];
    await mkdir(web, { recursive: true });
    await webChat.addUpload({
      personId: bo.id,
      kind: 'file',
      path: join(web, names[0]),
      mime: 'text/plain',
      size: 7,
      original: 'diagnosis.txt',
    });
    const put = async (/** @type {string} */ name, ref = '') => {
      const answer = await run(d, 'node_put', {
        node: 'sleepy',
        root: 'inbox',
        source: `web/${name}`,
        ...(ref && { approval_ref: ref }),
      });

      return answer;
    };
    const approved = async (/** @type {string} */ name) => {
      const asked = await put(name);
      await approvals.decide(asked.ref, {
        approve: true,
        by: 'owner',
        via: 'socket',
        roles: ['owner'],
      });

      return asked.ref;
    };

    for (const name of names) {
      await writeFile(join(web, name), `private ${name}`);
      if (!supportsAnchoredWalk()) {
        const refused = await put(name);
        assert.equal(refused.code, 'E_FORBIDDEN');
        continue;
      }
      const ref = await approved(name);
      const staged = await readdir(join(staging, 'puts'));
      assert.deepEqual(staged, [], 'no copy waits for the approval');
      const sent = await put(name, ref);
      assert.equal(sent.status, 'queued');
    }
    if (!supportsAnchoredWalk()) {
      return;
    }
    const queued = await listQueued(ctx);
    assert.deepEqual(
      queued.map(entry => entry.name).toSorted(),
      ['new.txt', 'old.txt'],
      'the name elsewhere does not say whose it is'
    );
    const late = await approved(names[0]);
    await people.remove(bo.id);

    const refused = await put(names[0], late);
    assert.equal(refused.code, 'E_NOT_FOUND', 'its file is still there');
    await deliverQueued(ctx, neverSent, () => true);
    const waiting = await listQueued(ctx);
    assert.deepEqual(waiting, []);
    for (const folder of ['puts', 'queued']) {
      const left = await readdir(join(staging, folder));
      assert.deepEqual(left, []);
    }
    const audit = await d.services.audit.list({ limit: 50 });
    const errors = audit.map((/** @type {any} */ row) => row.data?.error);
    assert.equal(
      errors.filter(error => error === 'Whoever sent the file was removed')
        .length,
      2
    );
  });

  it('keeps no copy of a drop that was refused', async () => {
    await using d = await withSleepy();
    await createNodeFiles(d.daemon.ctx).setPolicy('sleepy', {
      queueWhileAsleep: false,
    });
    const refused = await call(
      d,
      '/nodes/sleepy/files/content?root=inbox&name=late.txt',
      {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: 'private',
      }
    );
    if (!supportsAnchoredWalk()) {
      assert.equal(refused.status, 403);
      return;
    }
    assert.equal(refused.body.error.code, 'E_UNAVAILABLE');
    const left = await readdir(
      join(d.daemon.ctx.paths.files, 'staging', 'puts')
    );
    assert.deepEqual(left, []);
  });

  it('refuses to cancel a drop that is being sent', async () => {
    await using d = await withSleepy();
    if (!supportsAnchoredWalk()) {
      await assert.rejects(queue(d, 'busy'), { code: 'E_FORBIDDEN' });
      return;
    }
    const queued = await queue(d, 'busy');
    const [entry] = await listQueued(d.daemon.ctx);

    await d.services.kv.set(FILES_QUEUE_NS, queued.id, {
      ...entry,
      sendingAt: Date.now(),
    });
    const cancel = await call(d, `/nodes/sleepy/files/queue/${queued.id}`, {
      method: 'DELETE',
    });

    assert.equal(cancel.status, 409);
    assert.match(cancel.body.error.message, /already being delivered/);
  });

  it('queues, lists, cancels and expires drops for a satellite that is away', async () => {
    await using d = await startTestDaemon({
      modules: [createClusterModule()],
    });
    await d.services.nodes.register({
      id: 'n_sleepy',
      name: 'sleepy',
      role: 'satellite',
      version: '0.3.0',
      capabilities: ['files'],
    });
    const files = createNodeFiles(d.daemon.ctx);
    const put = async (/** @type {string} */ text) => {
      const staged = await files.stageBytes(Buffer.from(text));
      const queued = await files.put(
        'sleepy',
        { root: 'inbox', name: `${text}.txt`, sha256: staged.sha256 },
        BY
      );

      return queued;
    };

    if (!supportsAnchoredWalk()) {
      await assert.rejects(put('one'), { code: 'E_FORBIDDEN' });
      return;
    }
    const first = await put('one');

    assert.equal(first.queued, true);
    assert.equal(first.size, 3);
    const listed = await call(d, '/nodes/sleepy/files/queue');

    assert.deepEqual(
      listed.body.drops.map((/** @type {any} */ drop) => drop.name),
      ['one.txt']
    );

    const cancelled = await call(d, `/nodes/sleepy/files/queue/${first.id}`, {
      method: 'DELETE',
    });

    assert.equal(cancelled.body.drop.name, 'one.txt');
    const unknown = await call(d, '/nodes/sleepy/files/queue/nope', {
      method: 'DELETE',
    });

    assert.equal(unknown.status, 404);

    await put('two');
    const late = {
      ...d.daemon.ctx,
      clock: { now: () => Date.now() + QUEUE_MS + 1 },
    };

    await deliverQueued(/** @type {any} */ (late), async () => {
      throw new Error('never sent');
    });
    const left = await listQueued(d.daemon.ctx);

    assert.deepEqual(left, []);
    const queuedDir = await readdir(
      join(d.daemon.ctx.paths.files, 'staging', 'queued')
    );

    assert.deepEqual(queuedDir, []);

    await files.setPolicy('sleepy', { queueWhileAsleep: false });
    await assert.rejects(
      put('three'),
      /**
       * @param {any} error
       * @returns {boolean}
       */ error => error.code === 'E_UNAVAILABLE'
    );

    const audit = await d.services.audit.list({ limit: 50 });
    const actions = new Set(audit.map((/** @type {any} */ row) => row.action));

    assert.ok(actions.has('node.files.unqueue'));
    assert.ok(actions.has('node.files.put'), 'an expired drop is audited');
  });

  it('sends a queued drop over the tunnel once the node is back', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-wake-'));
    await using primary = await startTestDaemon({
      modules: [createClusterModule()],
    });
    const created = await primary.services.tokens.create({
      label: 'files-wake',
      role: 'node',
    });
    const shared = await sharedFolders(dir.path, {
      drops: false,
      fetches: false,
    });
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
    const nodeId = satellite.daemon.ctx.nodeId;
    await waitForNodeTunnel(primary, nodeId);
    await enableNodeFiles(primary, satellite, nodeId);

    const files = createNodeFiles(primary.daemon.ctx);
    if (!supportsAnchoredWalk()) {
      await assert.rejects(files.stageBytes(Buffer.from('woke up')), {
        code: 'E_FORBIDDEN',
      });
      return;
    }
    const staged = await files.stageBytes(Buffer.from('woke up'));
    const node = await files.sharingNode('laptop');

    await enqueueDrop(primary.daemon.ctx, node, {
      root: 'inbox',
      name: 'morning.txt',
      sha256: staged.sha256,
      by: BY,
    });
    await deliverQueued(primary.daemon.ctx, entry => files.deliver(entry));

    // The background worker may already have claimed the drop.
    await waitUntil(
      async () => {
        const remaining = await listQueued(primary.daemon.ctx);
        return remaining.length === 0;
      },
      {
        what: 'the queued drop to finish',
      }
    );
    const text = await readFile(join(dir.path, 'Inbox', 'morning.txt'), 'utf8');

    assert.equal(text, 'woke up');
    const left = await listQueued(primary.daemon.ctx);

    assert.deepEqual(left, []);
  });
});
