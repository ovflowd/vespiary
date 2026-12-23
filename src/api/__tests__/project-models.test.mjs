import assert from 'node:assert/strict';
import { it } from 'node:test';

import { expectJson, startTestDaemon } from '#test/daemon.mjs';

it('rejects a stale picker snapshot after another client saves a protected branch and model', async () => {
  await using d = await startTestDaemon();
  const project = await d.services.projects.create({
    name: 'demo',
    sourceKind: 'path',
    source: d.home,
    providerOverrides: { claude: 'opus' },
  });
  const path = `/api/v1/projects/${project.id}`;
  const read = await d.adminFetch(path);
  const original = await expectJson(read, 200);
  const overrides = {
    ...original.providerOverrides,
    protectedBranches: ['stable'],
    codex: { model: 'gpt-4.1' },
  };
  const second = await d.adminFetch(path, {
    method: 'PATCH',
    body: { providerOverrides: overrides },
  });
  const saved = await expectJson(second, 200);
  const stale = await d.adminFetch(path, {
    method: 'PATCH',
    body: {
      expectedVersion: original.version,
      providerOverrides: { ...original.providerOverrides, claude: 'sonnet' },
    },
  });
  await expectJson(stale, 409);
  const latest = await d.services.projects.get(project.id);
  assert.deepEqual(latest.providerOverrides, overrides);
  const retry = await d.adminFetch(path, {
    method: 'PATCH',
    body: {
      expectedVersion: saved.version,
      providerOverrides: { ...saved.providerOverrides, claude: 'sonnet' },
    },
  });
  const updated = await expectJson(retry, 200);
  assert.deepEqual(updated.providerOverrides, {
    ...overrides,
    claude: 'sonnet',
  });
});

it('lets only an admin save a provider’s default', async () => {
  await using d = await startTestDaemon();
  const { token } = await d.services.tokens.create({
    label: 'operator',
    role: 'operator',
  });
  const body = {
    claude: { preferredModels: ['claude-opus-5-5'], defaultEffort: 'high' },
  };
  const refused = await d.httpFetch('/api/v1/settings/providers', {
    method: 'PATCH',
    token,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  await expectJson(refused, 403);
  const before = await d.services.settings.get('providers');
  assert.equal(before.claude.defaultEffort, null);
  const saved = await d.adminFetch('/api/v1/settings/providers', {
    method: 'PATCH',
    body,
  });
  await expectJson(saved, 200);
  const after = await d.services.settings.get('providers');
  assert.equal(after.claude.defaultEffort, 'high');
  const cleared = await d.adminFetch('/api/v1/settings/providers', {
    method: 'PATCH',
    body: { claude: { preferredModels: [], defaultEffort: null } },
  });
  await expectJson(cleared, 200);
  const none = await d.services.settings.get('providers');
  assert.equal(none.claude.defaultEffort, null);
  assert.deepEqual(none.claude.preferredModels, []);
});

it('refuses a project default that would break every provider’s fallback', async () => {
  await using d = await startTestDaemon();
  const { projects, queue, settings } = d.services;
  const project = await projects.create({
    name: 'demo',
    sourceKind: 'path',
    source: d.home,
    providerOverrides: { claude: 'opus' },
  });
  await settings.update('swarm', {
    fallbacks: ['claude'],
    fallbackEfforts: { claude: 'high' },
  });
  const response = await d.adminFetch(`/api/v1/projects/${project.id}`, {
    method: 'PATCH',
    body: {
      providerOverrides: {
        claude: { model: 'claude-haiku-4-5', effort: null },
      },
    },
  });
  const rejected = await expectJson(response, 400);
  assert.match(
    rejected.error.message,
    /Unsupported fallback effort for claude/
  );
  const unchanged = await projects.get(project.id);
  assert.deepEqual(unchanged.providerOverrides, project.providerOverrides);
  await settings.update('providers', { ollama: { model: 'qwen:8b' } });
  for (const provider of /** @type {const} */ (['codex', 'claude', 'ollama'])) {
    const job = await queue.enqueue(
      { project: project.id, provider, title: provider, prompt: 'check' },
      { by: 'tester' }
    );
    assert.equal(job.provider, provider);
  }
});
