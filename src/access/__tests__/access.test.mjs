import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';

import { accessFor, can, recipientsFor } from '#access/index.mjs';
import { limitTo } from '#services/person-tokens.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

/** @import { Principal } from '#access/groups.mjs' */
/** @import { AccessEvent } from '#access/index.mjs' */
/** @import { Resource } from '#access/types.d.ts' */
/** @import { Person } from '#services/types.d.ts' */

it('resolves feature, project, system and person grants against the current directory', async () => {
  await using test = await createTestServices();
  const { people, projects } = test.services;
  await createProject(test.services, 'app');
  const app = await projects.get('app');
  const owner = await people.create({ name: 'Owner', roles: ['owner'] });
  const approver = await people.create({
    name: 'Approver',
    roles: ['approver'],
    permissions: { actions: ['ask', 'approve'], projects: [app.id] },
  });
  const member = await people.create({
    name: 'Member',
    roles: ['member'],
    permissions: { actions: ['ask', 'request'], projects: [app.name] },
  });
  await people.create({
    name: 'Unassigned',
    roles: ['member'],
    permissions: { actions: ['ask', 'request'], projects: [] },
  });
  const viewer = await people.create({
    name: 'View only',
    roles: ['observer'],
    permissions: { actions: ['ask'], projects: [app.id] },
  });
  const select = accessFor(people);
  const scope = /** @type {const} */ ({
    scope: 'project',
    id: app.id,
    name: app.name,
  });
  const readers = await select.peopleWith('job.view', scope);
  assert.deepEqual(
    new Set(readers.map(person => person.id)),
    new Set([owner.id, approver.id, member.id, viewer.id])
  );
  const failures = await select.peopleWith('notifications.receive:job', scope);
  assert.deepEqual(
    new Set(failures.map(person => person.id)),
    new Set([owner.id, approver.id, member.id])
  );
  const reviews = await select.peopleWith('job.approve', scope);
  assert.deepEqual(
    new Set(reviews.map(person => person.id)),
    new Set([owner.id, approver.id])
  );
  const system = await select.peopleWith('notifications.receive:security', {
    scope: 'system',
  });
  assert.deepEqual(
    system.map(person => person.id),
    [owner.id]
  );
  /** @type {AccessEvent} */
  const mention = {
    permission: 'notifications.receive:mention',
    resource: { scope: 'person', id: member.id },
  };
  assert.deepEqual(
    recipientsFor(mention, readers).map(person => person.id),
    [member.id]
  );
  await people.update(approver.id, { roles: ['member'], permissions: null });
  await people.update(member.id, {
    permissions: { actions: ['ask'], projects: [] },
  });
  const after = await select.peopleWith('job.approve', scope);
  assert.deepEqual(
    after.map(person => person.id),
    [owner.id]
  );
  const current = await select.peopleWith('job.view', scope);
  assert.ok(!current.some(person => person.id === member.id));
});

it('gives a role it does not know nothing', () => {
  for (const permission of ['job.approve', 'job.view', 'settings.edit']) {
    assert.ok(!can({ roles: ['admin'] }, permission), permission);
  }
});

it('lets only owners choose decision options and authorize their actions', () => {
  for (const role of ['owner', 'approver', 'member', 'observer']) {
    for (const permission of ['decision.answer', 'decision.authorize']) {
      const allowed = can({ roles: [role] }, permission);
      assert.equal(allowed, role === 'owner', `${role} ${permission}`);
    }
  }
});

it('keeps what belongs to no project from the newer built-in roles', async () => {
  await using test = await createTestServices();
  const { people, groups } = test.services;
  const crew = await groups.create({ name: 'Crew', permissions: ['approve'] });
  const system = /** @type {const} */ ({ scope: 'system' });
  const inGroup = (/** @type {string} */ group) =>
    people.create({ name: group, groups: [{ group, projects: null }] });
  const ada = await people.create({ name: 'Ada', roles: ['approver'] });
  const lou = await people.create({
    name: 'Lou',
    roles: ['member'],
    permissions: { actions: ['approve'], projects: null },
  });
  const cleo = await inGroup(crew.id);
  const owner = await inGroup('owner');
  const developer = await inGroup('developer');
  const admin = await inGroup('admin');

  for (const person of [ada, lou, cleo, owner]) {
    assert.ok(can(person, 'job.approve', system), person.name);
  }

  for (const person of [developer, admin]) {
    assert.ok(can(person, 'job.approve'), person.name);
    assert.ok(!can(person, 'job.approve', system), person.name);
  }

  const ask = (/** @type {string} */ kind) =>
    test.services.approvals.create(
      { kind, summary: 'Change the server', requestedBy: 'agent' },
      { system: true }
    );
  const decide = (/** @type {string} */ id, /** @type {Person} */ person) =>
    test.services.approvals.decide(id, {
      approve: true,
      by: person.name,
      principal: person.id,
      via: 'web',
      roles: person.roles,
      passkeyConfirmed: true,
    });

  for (const kind of ['updates.system', 'node.files.put']) {
    const { id } = await ask(kind);
    await assert.rejects(decide(id, developer), { code: 'E_FORBIDDEN' }, kind);
  }

  const { id } = await ask('node.files.put');
  const decided = await decide(id, ada);
  assert.equal(decided.state, 'approved');

  // A token an older list made is cut to what it names, as its person is.
  const held = limitTo(admin, ['ask', 'approve']);
  assert.deepEqual(held.groups[0]?.permissions, ['ask', 'approve', 'land']);
  assert.ok(!can(held, 'job.approve', system));
  assert.ok(can(limitTo(owner, ['approve']), 'job.approve', system));
});

/**
 * @param {Principal} person - Who
 * @param {string} kind - The kind of notice
 * @param {Resource} resource - What it is about
 * @returns {boolean} Whether they are told
 */
const isTold = (person, kind, resource) =>
  can(person, `notifications.receive:${kind}`, resource);

it('tells whoever operates or manages about alerts and machines there', async () => {
  await using test = await createTestServices();
  const app = await createProject(test.services, 'app');
  const other = await createProject(test.services, 'other');
  const { people } = test.services;
  const sre = await people.create({
    name: 'Sre',
    groups: [{ group: 'sre', projects: null }],
  });
  const local = await people.create({
    name: 'Local',
    groups: [{ group: 'sre', projects: ['app'] }],
  });
  const system = /** @type {const} */ ({ scope: 'system' });
  const inApp = /** @type {const} */ ({
    scope: 'project',
    id: app.id,
    name: app.name,
  });
  const inOther = /** @type {const} */ ({
    scope: 'project',
    id: other.id,
    name: other.name,
  });

  for (const kind of ['alert', 'node']) {
    assert.ok(isTold(sre, kind, system), kind);
    assert.ok(!isTold(local, kind, system), kind);
    assert.ok(isTold(local, kind, inApp), kind);
    assert.ok(!isTold(local, kind, inOther), kind);
  }

  for (const kind of ['security', 'account', 'terms', 'approval']) {
    assert.ok(!isTold(sre, kind, system), kind);
  }
});

it('keeps role comparisons in the access module', async () => {
  for (const file of [
    'services/notification-inbox.mjs',
    'services/notifications.mjs',
    'services/approvals.mjs',
    'services/approval-decision.mjs',
    'services/decision-input.mjs',
    'services/decision-result.mjs',
    'services/land-decision.mjs',
    'orchestrator/controller-events.mjs',
    'services/web-chat-history.mjs',
    'messaging/approval-notices.mjs',
    'messaging/chat-approvals.mjs',
    'messaging/notification-delivery.mjs',
    'messaging/notifier.mjs',
    'messaging/outbox.mjs',
    'api/routes/requests.mjs',
    'api/routes/approvals.mjs',
  ]) {
    const source = await readFile(
      new URL(`../../${file}`, import.meta.url),
      'utf8'
    );
    assert.doesNotMatch(
      source,
      /\.roles\s*\.(?:includes|some)\s*\(|\bpersonRole\s*[!=]==?\s*['"](?:owner|admin|approver|member|observer)['"]/,
      file
    );
  }
});
