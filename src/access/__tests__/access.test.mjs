import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';

import { accessFor, can, recipientsFor } from '#access/index.mjs';
import { createProject, createTestServices } from '#test/services.mjs';

/** @import { PersonPermissions } from '#services/types.d.ts' */
/** @import { AccessEvent } from '#access/index.mjs' */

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

it('limits administrators to their grant scope', () => {
  const admin = {
    id: 'admin',
    roles: ['admin'],
    permissions: /** @type {PersonPermissions} */ ({
      actions: [],
      projects: ['app'],
      chats: ['dm'],
      channels: null,
    }),
  };
  assert.ok(can(admin, 'job.approve', { scope: 'project', id: 'app' }));
  assert.ok(!can(admin, 'job.approve', { scope: 'project', id: 'other' }));
  assert.ok(!can(admin, 'settings.edit', { scope: 'system' }));
});

it('lets owners and admins choose decision options but only owners authorize their actions', () => {
  for (const { roles, answer, authorize } of [
    { roles: ['owner'], answer: true, authorize: true },
    { roles: ['admin'], answer: true, authorize: false },
    { roles: ['approver'], answer: false, authorize: false },
    { roles: ['member'], answer: false, authorize: false },
  ]) {
    assert.equal(can({ roles }, 'decision.answer'), answer, roles.join());
    assert.equal(can({ roles }, 'decision.authorize'), authorize, roles.join());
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
