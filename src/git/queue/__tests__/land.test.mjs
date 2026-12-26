import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { commitMessage } from '#executor/finalize.mjs';
import { doctorChecks } from '#git/doctor.mjs';
import { createTestServices } from '#test/services.mjs';

import { access } from '../land.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { Entry } from '../merge.mjs' */

it('uses valid messages and adds trailers even on fallback', async () => {
  await using t = await createTestServices();
  const messagePath = join(t.paths.home, 'message');
  const input = {
    messagePath,
    job: { id: 'j', title: 'Fallback', provider: 'codex' },
    model: 'model',
    trailers: { 'Assisted-by': '{provider}/{model}' },
  };
  const tail = '\n\nVespiary-Job: j\nAssisted-by: codex/model';
  for (const value of [
    null,
    '',
    '\nBody',
    'x'.repeat(101),
    'Subject\n\nBody',
  ]) {
    if (value !== null) {
      await writeFile(messagePath, value);
    }
    const message = await commitMessage(input);
    assert.equal(
      message,
      `${value?.startsWith('Subject') ? value : 'Fallback'}${tail}`
    );
  }
});

it('rejects unbound Land approvals even from internal callers', async () => {
  await using t = await createTestServices();
  await assert.rejects(
    t.services.approvals.create(
      { kind: 'land', summary: 'Land', requestedBy: 'owner' },
      { system: true }
    ),
    /disabled/
  );
});

it('rejects forged attribution, unsafe controls and aggregate overflow', async () => {
  await using t = await createTestServices();
  const messagePath = join(t.paths.home, 'message');
  const input = {
    messagePath,
    job: { id: 'j', title: 'Fallback', provider: 'codex' },
  };
  const fallback = await commitMessage({
    ...input,
    job: { ...input.job, title: 'Title\nApproved-by: me' },
  });
  assert.equal(fallback, 'Job changes\n\nVespiary-Job: j');
  for (const line of [
    'Co-authored-by: me',
    'reviewed-BY : me',
    'Invisible\u200b',
    'Invisible\u034f',
    'Invisible\ufeff',
    'Approved-by: me',
    ' Signed-off-by : forged',
    'VESPIARY-Job: other',
    'Assisted-by: me',
    'a\u0085',
    'x\u202e',
    'x\u001b',
  ]) {
    await writeFile(messagePath, `Subject\n\n${line}`);
    const message = await commitMessage(input);
    assert.equal(message, 'Fallback\n\nVespiary-Job: j');
  }
  await writeFile(messagePath, 'Subject\n\nCustom-Credit: forged');
  const custom = await commitMessage({
    ...input,
    trailers: { 'Custom-Credit': 'trusted' },
  });
  assert.equal(custom, 'Fallback\n\nVespiary-Job: j\nCustom-Credit: trusted');
  await writeFile(messagePath, `a\n${'é'.repeat(32765)}`);
  await assert.rejects(commitMessage(input), /oversized/);
  await writeFile(messagePath, 'Valid');
  await assert.rejects(
    commitMessage({
      ...input,
      model: 'x\nApproved-by: me',
      trailers: { 'Assisted-by': '{model}' },
    }),
    /multiline/
  );
  await assert.rejects(
    commitMessage({ ...input, trailers: { 'Approved-by': 'me' } }),
    /Reserved/
  );
});

it('rejects credentials on project creation and update', async () => {
  await using t = await createTestServices();
  const project = {
    name: 'demo',
    sourceKind: /** @type {const} */ ('git'),
    source: 'https://user:password@example.org/repo',
  };
  await assert.rejects(t.services.projects.create(project), {
    code: 'E_INVALID',
  });
  await t.services.projects.create({
    ...project,
    source: 'https://example.org/repo',
  });
  await assert.rejects(
    t.services.projects.update('demo', { source: project.source }),
    { code: 'E_INVALID' }
  );
});

it('cleans legacy project sources on read and warns without exposing them', async () => {
  await using t = await createTestServices();
  const source = 'https://host.invalid/repo';
  const project = await t.services.projects.create({
    name: 'legacy',
    sourceKind: 'git',
    source,
  });
  await t.store.run('UPDATE projects SET source = ? WHERE id = ?', [
    'https://test@example.org:dummy@secret@host.invalid/repo',
    project.id,
  ]);
  const stored = await t.services.projects.get(project.id);
  const projects = await t.services.projects.list();
  assert.equal(stored.source, source);
  assert.equal(projects[0].source, source);
  const checks = await doctorChecks(t.services, Date.now());
  assert.equal(
    checks.find(check => check.id === 'git-source-legacy')?.status,
    'warn'
  );
  assert.doesNotMatch(JSON.stringify(checks), /dummy|example.org/);
});

it('blocks self-approval of a pending Land request from a previous build', async () => {
  await using t = await createTestServices();
  const approval = await t.services.approvals.create({
    kind: 'legacy',
    summary: 'Land',
    requestedBy: 'owner',
  });
  await t.store.run("UPDATE approvals SET kind = 'land' WHERE id = ?", [
    approval.id,
  ]);
  await assert.rejects(
    t.services.approvals.decide(approval.id, {
      by: 'owner',
      roles: ['owner'],
      approve: true,
      via: 'slack',
    }),
    /unavailable/
  );
});

it('keeps reads of the merge queue out of the audit log', async () => {
  await using t = await createTestServices();
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({ ...t, log: console })
  );
  const { projects, git, audit } = t.services;
  const project = await projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://github.com/acme/web.git',
  });
  await git.createAccount({
    label: 'token',
    host: 'github.com',
    hostType: 'github',
    method: 'token',
    secret: 'fake',
    isDefault: true,
  });
  for (const [push, rows] of /** @type {const} */ ([
    [undefined, 0],
    [true, 1],
  ])) {
    const entry = /** @type {Entry} */ ({
      id: 'j_1',
      state: 'landing',
    });
    await using cleanup = new AsyncDisposableStack();
    const work = { ...entry, push };
    const { grant } = await access(ctx, project, cleanup, work);
    assert.equal(grant.transport?.kind, 'https');
    const grants = await audit.list({ action: 'git.grant' });
    assert.equal(grants.length, rows);
  }
});
