import assert from 'node:assert/strict';
import { it } from 'node:test';

import { mergeTools } from '#mcp/tools/merge-queue.mjs';
import { createUpgradedServices } from '#test/services.mjs';

import { contributors } from '../contributors.mjs';
import { lab } from '../queue/__tests__/queue-lab.mjs';
import { landingRight } from '../queue/approvals.mjs';
import { control } from '../queue/control.mjs';
import { readLane } from '../queue/state.mjs';

/** @import {TestServices} from '#test/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */

const continued =
  'This continues work you queued or wrote, so another person has to approve it.';

/** @param {TestServices} t - Services
 * @param {string} name - An owner with a passkey
 * @returns {Promise<string>} Their id */
const owner = async (t, name) => {
  const { id } = await t.services.people.create({ name, roles: ['owner'] });
  await t.services.webSessions.addCredential({
    id: `key-${id}`,
    userLabel: 'Laptop',
    personId: id,
    publicKey: Buffer.from('key'),
  });
  return id;
};

/** @param {TestServices} t - Services
 * @param {string} personId - Whose program it is
 * @returns {Promise<string>} The id of a token of theirs */
const tokenOf = async (t, personId) => {
  const { id } = await t.services.tokens.createFor({
    personId,
    label: 'n8n',
    permissions: ['owner'],
  });
  return id;
};

it('counts what a token queued for landing as the work of its person', async () => {
  await using t = await createUpgradedServices();
  const ada = await owner(t, 'Ada');
  const ben = await owner(t, 'Ben');
  const token = await tokenOf(t, ada);
  const repo = await lab(t, { approvalMode: 'per-entry', checks: [] });
  const { ctx, p } = repo;
  await repo.work('switch', '-qfC', 'mine', 'origin/main');
  await repo.commit('mine', { mine: 'mine\n' });
  const base = await repo.run('rev-parse', 'main');
  const item = await repo.submit(base);
  await t.store.run('UPDATE jobs SET created_by = ? WHERE id = ?', [
    'orchestrator',
    item.id,
  ]);
  await repo.review(item, 'APPROVED\n');
  // As the route calls it for a person's token: named as itself.
  await control(
    ctx,
    {
      action: 'add',
      id: item.id,
      behind: { actorPersonId: ada, tokenId: token },
    },
    'token:n8n',
    false
  );
  const lane = await readLane(ctx, p);
  const [entry] = lane.entries;
  assert.equal(entry.requester, 'token:n8n');
  assert.deepEqual(entry.people, [`person:${ada}`]);

  const mine = await landingRight(ctx, lane, entry, `person:${ada}`);
  assert.deepEqual(mine, { own: true, denied: continued });
  const theirs = await landingRight(ctx, lane, entry, `person:${ben}`);
  assert.deepEqual(theirs, {});

  // It stays theirs once the token is revoked.
  await t.services.tokens.revoke(token);
  const later = await contributors(
    ctx,
    lane,
    { id: item.id, requester: 'token:n8n' },
    token
  );
  assert.deepEqual(later, [`person:${ada}`]);
});

it('counts a job a token asked for as the work of its person, whatever name it carries', async () => {
  await using t = await createUpgradedServices();
  const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
  const ada = await owner(t, 'Ada');
  await owner(t, 'Ben');
  const token = await tokenOf(t, ada);
  const project = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.test/owner/demo.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true } },
  });
  // A follow-up job carries the token's name, and its id beside it.
  const job = await t.services.queue.enqueue(
    { project: project.id, title: 'Follow up', prompt: 'Go on.' },
    { by: 'token:n8n', tokenId: token }
  );
  const lane = { project: project.id, name: 'demo', entries: [] };
  const entry = { id: job.id, author: 'token:n8n', requester: 'merge-queue' };
  const people = await contributors(ctx, lane, entry);
  assert.deepEqual(people, [`person:${ada}`]);
  const right = await landingRight(ctx, lane, entry, `person:${ada}`);
  assert.deepEqual(right, { own: true, denied: continued });

  // The token of an agent or a machine is nobody's.
  const agent = await t.services.tokens.create({
    label: 'agent',
    role: 'agent',
  });
  const other = await t.services.queue.enqueue(
    { project: project.id, title: 'Agent work', prompt: 'Go on.' },
    { by: 'token:agent', tokenId: agent.id }
  );
  const nobody = await contributors(ctx, lane, { id: other.id });
  assert.deepEqual(nobody, []);
});

it('counts what a token queued over MCP as the work of its person', async () => {
  await using t = await createUpgradedServices();
  const ada = await owner(t, 'Ada');
  await owner(t, 'Ben');
  const token = await tokenOf(t, ada);
  const repo = await lab(t, { approvalMode: 'per-entry', checks: [] });
  const { ctx, p } = repo;
  await repo.work('switch', '-qfC', 'mine', 'origin/main');
  await repo.commit('mine', { mine: 'mine\n' });
  const base = await repo.run('rev-parse', 'main');
  const item = await repo.submit(base);
  await t.store.run('UPDATE jobs SET created_by = ? WHERE id = ?', [
    'orchestrator',
    item.id,
  ]);
  await repo.review(item, 'APPROVED\n');
  const add = mergeTools.find(tool => tool.name === 'merge_queue_add');
  assert.ok(add);
  // A program that is named as itself, as the MCP server hands it on.
  const auth = { role: 'admin', via: 'token', actor: 'token:n8n' };
  await add.run(
    /** @type {any} */ ({ action: 'add', id: item.id }),
    /** @type {any} */ ({
      ctx,
      services: t.services,
      auth: { ...auth, personId: ada, tokenId: token },
      actor: { by: 'token:n8n', tokenId: token },
    })
  );
  const lane = await readLane(ctx, p);
  const [entry] = lane.entries;
  assert.equal(entry.requester, 'token:n8n');
  assert.deepEqual(entry.people, [`person:${ada}`]);
  const mine = await landingRight(ctx, lane, entry, `person:${ada}`);
  assert.deepEqual(mine, { own: true, denied: continued });
});

it('counts a job the orchestrator made for what a token asked as the work of its person', async () => {
  await using t = await createUpgradedServices();
  const ctx = /** @type {ModuleContext} */ (/** @type {unknown} */ (t));
  const ada = await owner(t, 'Ada');
  await owner(t, 'Ben');
  const project = await t.services.projects.create({
    name: 'demo',
    sourceKind: 'git',
    source: 'https://example.test/owner/demo.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true } },
  });
  // The request came from a program of Ada's, so the job gets none of her
  // private notes, and still is her work.
  const job = await t.services.queue.enqueue(
    {
      project: project.id,
      title: 'Asked by a program',
      prompt: 'Go on.',
      // Nobody says for themselves whose work it is.
      metadata: { askedFor: 'per_forged' },
    },
    { by: 'token:orchestrator', askedFor: ada }
  );
  assert.ok(!job.requesterPersonId, 'no private notes');
  assert.equal(job.metadata.askedFor, ada);
  const lane = { project: project.id, name: 'demo', entries: [] };
  const people = await contributors(ctx, lane, { id: job.id });
  assert.deepEqual(people, [`person:${ada}`]);
  const plain = await t.services.queue.enqueue(
    {
      project: project.id,
      title: 'Forged',
      prompt: 'Go on.',
      metadata: { askedFor: ada },
    },
    { by: 'token:orchestrator' }
  );
  assert.equal(plain.metadata.askedFor, undefined);
});
