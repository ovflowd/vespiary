import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { landingDecision } from '#git/queue/landing-decision.mjs';
import { readLane, saveLane } from '#git/queue/state.mjs';
import { proposeChannel } from '#messaging/channel-proposal.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { ageSessions } from '#test/sessions.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';

/** @import {Entry} from '#git/queue/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

/** @type {TestDaemon} */
let d;

/** The last caller's host, one per request so no rate limit is shared. */
let host = 0;

before(async () => {
  d = await startTestDaemon({
    modules: routeModules(),
  });
  await d.services.settings.update('dashboard', {
    origins: ['https://hive.example'],
  });

  for (const name of ['site', 'api']) {
    await d.services.projects.create({
      name,
      sourceKind: 'path',
      source: `/srv/${name}`,
    });
  }
});

after(() => d.stop());

/**
 * Adds a person with a passkey, and starts a session for it.
 *
 * @param {string} name - The person's name
 * @param {any} [person] - Their roles and permissions
 * @returns {Promise<{ id: string, credentialId: string, headers: Record<string, string> }>}
 * The person's id, the passkey and the session's headers
 */
const signIn = async (name, person = {}) => {
  const existing = await d.services.people.list();
  const created =
    existing.find(item => item.name === name) ??
    d.services.people.create({ name, ...person });
  const { id } = await created;
  const credentialId = `cred-${name}-${++host}`;
  const { headers: signed } = await testSession(d.services, {
    credentialId,
    personId: id,
    userLabel: `${name}'s laptop`,
  });

  return {
    id,
    credentialId,
    headers: {
      ...signed,
      origin: 'https://hive.example',
    },
  };
};

/**
 * Sends a request as a session.
 *
 * @param {Record<string, string>} headers - The session's headers
 * @param {string} method - The method
 * @param {string} url - The path
 * @param {unknown} [body] - A JSON body
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const send = async (headers, method, url, body) => {
  const response = await d.daemon.server.app.inject({
    method: /** @type {any} */ (method),
    url,
    remoteAddress: `198.51.100.${++host % 250}`,
    headers:
      body === undefined
        ? headers
        : { ...headers, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
  const text = response.body;

  return { status: response.statusCode, body: text ? JSON.parse(text) : null };
};

describe('dashboard rights', () => {
  it('tells the dashboard what the signed-in person may do', async () => {
    const owner = await signIn('Olga', { roles: ['owner'] });
    const member = await signIn('Max', { roles: ['member'] });
    const scoped = await signIn('Sam', {
      roles: ['member'],
      permissions: { actions: ['queue'], projects: ['site'] },
    });
    const anonymous = await send({}, 'GET', '/api/v1/auth/state');
    assert.equal(anonymous.body.user, null);
    const asOwner = await send(owner.headers, 'GET', '/api/v1/auth/state');
    assert.deepEqual(asOwner.body.user.rights, {
      admin: true,
      actions: ['ask', 'request', 'approve', 'queue'],
      projects: null,
      groups: [
        {
          group: 'owner',
          name: 'Owner',
          permissions: [
            'ask',
            'request',
            'approve',
            'queue',
            'steer',
            'operate',
            'manage',
            'own',
            'land',
          ],
          projects: null,
        },
      ],
    });
    assert.equal(asOwner.body.user.role, 'admin');
    const asMember = await send(member.headers, 'GET', '/api/v1/auth/state');
    assert.deepEqual(asMember.body.user.rights, {
      admin: false,
      actions: ['ask', 'request'],
      projects: null,
      groups: [
        {
          group: 'triage',
          name: 'Triage',
          permissions: ['ask', 'request'],
          projects: null,
        },
      ],
    });
    assert.equal(asMember.body.user.role, 'observer');
    const asScoped = await send(scoped.headers, 'GET', '/api/v1/auth/state');
    assert.deepEqual(asScoped.body.user.roles, ['member']);
    const profile = await send(
      scoped.headers,
      'GET',
      `/api/v1/auth/profile?person=${owner.id}`
    );
    assert.equal(profile.status, 200);
    assert.equal(profile.body.person.id, scoped.id);
    assert.equal(profile.body.passkeys.length, 1);
    assert.equal(profile.body.passkeys[0].id, scoped.credentialId);
    assert.equal(profile.body.sessions.length, 1);
    assert.equal(profile.body.sessions[0].person.id, scoped.id);
    const site = await d.services.projects.get('site');
    assert.deepEqual(asScoped.body.user.rights, {
      admin: false,
      actions: ['queue'],
      projects: [site.id, 'site'],
      groups: [
        {
          group: null,
          name: null,
          permissions: ['queue'],
          projects: [site.id, 'site'],
        },
      ],
    });
  });

  it('requires an owner passkey and audits unsigned hub trust', async () => {
    const owner = await signIn('Olga', { roles: ['owner'] });
    const member = await signIn('Max', { roles: ['member'] });
    const url = '/api/v1/mcp-servers';
    const body = {
      action: 'hub',
      hub: { name: 'manuals', url: 'offline', trustUnsigned: true },
    };
    const local = await d.adminFetch(url, { method: 'POST', body });
    assert.equal(local.status, 403);
    const denied = await send(member.headers, 'POST', url, body);
    assert.equal(denied.status, 403);
    const saved = await send(owner.headers, 'POST', url, body);
    assert.equal(saved.status, 200);
    const [audit] = await d.services.audit.list({ action: 'mcp-server.hub' });
    assert.equal(audit.target, 'manuals');
    assert.equal(audit.data.trustUnsigned, true);
  });

  it('shows chat identities to an owner only', async () => {
    const owner = await signIn('Olga');
    const member = await signIn('Max');
    const linked = await d.services.people.create({
      name: 'Lena',
      roles: ['member'],
      identities: { telegram: ['4915112345678'] },
    });
    const asOwner = await send(owner.headers, 'GET', '/api/v1/people');
    const lena = asOwner.body.people.find(
      (/** @type {any} */ item) => item.id === linked.id
    );
    assert.deepEqual(lena.identities, { telegram: ['4915112345678'] });
    const asMember = await send(member.headers, 'GET', '/api/v1/people');
    const seen = asMember.body.people.find(
      (/** @type {any} */ item) => item.id === linked.id
    );
    assert.equal(seen.identities, undefined);
    assert.deepEqual(seen.platforms, ['telegram']);
    assert.doesNotMatch(JSON.stringify(asMember.body), /4915112345678/);
    const one = await send(
      member.headers,
      'GET',
      `/api/v1/people/${linked.id}`
    );
    assert.equal(one.status, 200);
    assert.equal(one.body.identities, undefined);
    assert.deepEqual(one.body.platforms, ['telegram']);
    await d.services.people.remove(linked.id);
  });

  it('keeps a person who may steer the queue to their projects', async () => {
    const { headers } = await signIn('Sam');
    const job = { title: 'Fix it', prompt: 'p' };
    const mine = await send(headers, 'POST', '/api/v1/queue', {
      ...job,
      project: 'site',
    });
    assert.equal(mine.status, 201, JSON.stringify(mine.body));
    const theirs = await send(headers, 'POST', '/api/v1/queue', {
      ...job,
      project: 'api',
    });
    // A project out of Sam's is one Sam cannot see, as if it did not exist.
    assert.equal(theirs.status, 404);
    assert.match(theirs.body.error.message, /project api not found/);
    const other = await d.services.queue.enqueue(
      { ...job, project: 'api' },
      { by: 'cli' }
    );
    const cancelOther = await send(
      headers,
      'POST',
      `/api/v1/jobs/${other.id}/cancel`,
      {}
    );
    assert.equal(cancelOther.status, 404);
    const parked = await send(
      headers,
      'POST',
      `/api/v1/jobs/${mine.body.id}/park`
    );
    assert.equal(parked.status, 200, JSON.stringify(parked.body));
    const cancelled = await send(
      headers,
      'POST',
      `/api/v1/jobs/${mine.body.id}/cancel`,
      {}
    );
    assert.equal(cancelled.status, 200);
    const cleared = await send(headers, 'POST', '/api/v1/queue/clear', {});
    assert.equal(cleared.status, 403);
    assert.match(cleared.body.error.message, /Sam may not run machines/);
  });

  it("leaves a job's account, node, labels, GPU, parent and metadata to an owner", async () => {
    const sam = await signIn('Sam');
    const olga = await signIn('Olga');
    const job = { title: 'Pin it', prompt: 'p', project: 'site' };

    for (const extra of [
      { accountId: 'acc_someone_else' },
      { nodeAffinity: 'gpu-box' },
      { cpu: { cores: 2 } },
      { labels: ['gpu-box'] },
      { gpu: true },
      { parentId: 'job_parent' },
      { metadata: { rerunOf: 'job_x' } },
    ]) {
      const refused = await send(sam.headers, 'POST', '/api/v1/queue', {
        ...job,
        ...extra,
      });
      assert.equal(refused.status, 403, JSON.stringify(extra));
      assert.match(refused.body.error.message, /only an owner can set/);
    }

    const plain = await send(sam.headers, 'POST', '/api/v1/queue', {
      ...job,
      metadata: {},
      accountId: null,
      labels: [],
      gpu: false,
    });
    assert.equal(plain.status, 201, JSON.stringify(plain.body));
    const owners = await send(olga.headers, 'POST', '/api/v1/queue', {
      ...job,
      metadata: { note: 'mine' },
    });
    assert.equal(owners.status, 201, JSON.stringify(owners.body));
  });

  it("caps the priority of a person's request, and files it under nobody's MCP session", async () => {
    const max = await signIn('Max');
    const olga = await signIn('Olga');
    const asked = await send(max.headers, 'POST', '/api/v1/requests', {
      text: 'Can someone look at the build?',
      priority: 5,
      sessionId: 'mcp-session-of-someone',
    });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    assert.equal(asked.body.priority, 0);
    assert.equal(asked.body.sessionId, null);
    const owners = await send(olga.headers, 'POST', '/api/v1/requests', {
      text: 'Ship it',
      priority: 5,
    });
    assert.equal(owners.body.priority, 5);
  });

  it("takes effect at once when a person's roles change", async () => {
    const { headers, id } = await signIn('Rita', { roles: ['observer'] });
    const refused = await send(headers, 'POST', '/api/v1/requests', {
      text: 'Please look at the flaky test',
    });
    assert.equal(refused.status, 403);
    await d.services.people.update(id, { roles: ['member'] });
    const posted = await send(headers, 'POST', '/api/v1/requests', {
      text: 'Please look at the flaky test',
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    await d.services.people.update(id, { roles: ['owner'] });
    const trail = await send(headers, 'GET', '/api/v1/audit');
    assert.equal(trail.status, 200);
    await d.services.people.update(id, { roles: ['member'] });
  });
});

describe('lockout guards', () => {
  it('keeps held files and queued drops to owners', async () => {
    const owner = await signIn('Ophelia', { roles: ['owner'] });
    const member = await signIn('Mira', { roles: ['member'] });
    const scoped = await signIn('Sol', {
      roles: ['member'],
      permissions: { actions: ['queue', 'approve'], projects: ['site'] },
    });
    /** @type {[string, string, unknown?][]} */
    const routes = [
      ['GET', '/api/v1/files/held'],
      ['POST', '/api/v1/files/held/drop-aaaaaaaaaaaaaaaa/accept', {}],
      ['POST', '/api/v1/files/held/drop-aaaaaaaaaaaaaaaa/reject', {}],
      ['GET', '/api/v1/nodes/n_any/files/queue'],
      ['DELETE', '/api/v1/nodes/n_any/files/queue/aaaaaaaaaaaaaaaa'],
    ];
    for (const [method, url, body] of routes) {
      for (const who of [member, scoped]) {
        const answer = await send(who.headers, method, url, body);
        assert.equal(answer.status, 403, `${method} ${url}`);
      }
    }
    const held = await send(owner.headers, 'GET', '/api/v1/files/held');
    assert.equal(held.status, 200);
  });

  it('never takes the owner role from the last owner', async () => {
    const people = await d.services.people.list();
    for (const person of people.filter(item => item.roles.includes('owner'))) {
      if (person.name !== 'Olga') {
        await d.services.people.update(person.id, { roles: ['member'] });
      }
    }

    const olga = await signIn('Olga');
    const demoted = await send(
      olga.headers,
      'PATCH',
      `/api/v1/people/${olga.id}`,
      {
        roles: ['member'],
      }
    );
    assert.equal(demoted.status, 409);
    assert.match(demoted.body.error.message, /Olga is the last owner/);
    const removed = await send(
      olga.headers,
      'DELETE',
      `/api/v1/people/${olga.id}`
    );
    assert.equal(removed.status, 409);
    const fromCli = await d.adminFetch(`/api/v1/people/${olga.id}`, {
      method: 'DELETE',
    });
    assert.equal(fromCli.status, 409);
    await fromCli.body?.cancel();
  });

  it('never leaves no owner with a passkey from the dashboard', async () => {
    const olga = await signIn('Olga');
    const passkeys = await d.services.webSessions.listCredentials({
      personId: olga.id,
    });
    const nobody = await d.services.people.create({
      name: 'Nora',
      roles: ['owner'],
    });
    const demoted = await send(
      olga.headers,
      'PATCH',
      `/api/v1/people/${olga.id}`,
      {
        roles: ['approver'],
      }
    );
    assert.equal(demoted.status, 409);
    assert.match(demoted.body.error.message, /no owner with a passkey/);
    const max = await d.services.people.get('Max');

    for (const passkey of passkeys) {
      if (passkey.id === olga.credentialId) {
        continue;
      }

      await d.services.webSessions.removeCredential(passkey.id);
    }

    const moved = await send(
      olga.headers,
      'PATCH',
      `/api/v1/auth/passkeys/${encodeURIComponent(olga.credentialId)}`,
      { person: max.id }
    );
    assert.equal(moved.status, 409);
    const fromCli = await d.adminFetch(`/api/v1/people/${olga.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roles: ['approver'] }),
    });
    assert.equal(fromCli.status, 200);
    await fromCli.body?.cancel();
    const nowObserver = await send(olga.headers, 'GET', '/api/v1/audit');
    assert.equal(nowObserver.status, 403);
    await d.services.people.update(olga.id, { roles: ['owner'] });
    await d.services.people.remove(nobody.id);
  });
});

it('covers standing grants with one owner confirmation for ten minutes', async () => {
  const project = await d.services.projects.create({
    name: 'landing',
    sourceKind: 'git',
    source: 'https://example.org/org/repo.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: {
      mergeQueue: { enabled: true, approvalMode: 'standing' },
    },
  });
  const owner = await signIn('Queue owner', { roles: ['owner'] });
  const member = await signIn('Queue approver', { roles: ['approver'] });
  const path = '/api/v1/merge-queue';
  const body = { action: 'grant', id: project.id };
  const denied = await send(member.headers, 'POST', path, body);
  assert.equal(denied.status, 403);
  const grant = await send(owner.headers, 'POST', path, body);
  assert.equal(grant.status, 200, JSON.stringify(grant.body));
  const again = await send(owner.headers, 'POST', path, body);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  await ageSessions(d, 11 * MINUTE_MS);
  const late = await send(owner.headers, 'POST', path, body);
  assert.equal(late.body.error.code, 'E_CONFIRM', JSON.stringify(late.body));
  for (const outcome of ['landed', 'landed-descendant']) {
    const decision = {
      id: 'job',
      action: 'reconcile',
      candidate: 'a'.repeat(40),
      outcome,
    };
    const stale = await send(owner.headers, 'POST', path, decision);
    assert.equal(stale.status, 403);
    const nonOwner = await send(member.headers, 'POST', path, decision);
    assert.equal(nonOwner.status, 403);
  }
  // Taking a grant away never asks.
  const revoke = await send(owner.headers, 'POST', path, {
    ...body,
    action: 'revoke',
  });
  assert.equal(revoke.status, 200);
});

it('reserves standing approvals for owners and binds each edit to its current author', async () => {
  const path = '/api/v1/standing-approvals';
  const approver = await signIn('standing-approver', { roles: ['approver'] });
  const first = await signIn('standing-owner', { roles: ['owner'] });
  const second = await signIn('standing-editor', { roles: ['owner'] });
  const projects = await d.services.projects.list();
  const input = {
    kind: 'reviewer-failed',
    projectIds: [projects[0].id],
    maxRounds: 4,
    expiresAt: Date.now() + 3600000,
  };
  const denied = await send(approver.headers, 'POST', path, input);
  assert.equal(denied.status, 403);
  const created = await send(first.headers, 'POST', path, input);
  assert.equal(created.status, 200);
  assert.equal(created.body.ownerId, first.id);
  const ref = `${path}/${created.body.id}`;
  const edited = await send(second.headers, 'POST', ref, {
    ...input,
    maxRounds: 5,
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.ownerId, second.id);
  assert.equal(edited.body.maxRounds, 5);
  const revoked = await send(first.headers, 'DELETE', ref);
  assert.equal(revoked.status, 200);
  const listed = await send(first.headers, 'GET', path);
  assert.ok(
    listed.body.rules.find(
      (/** @type {any} */ rule) => rule.id === created.body.id
    )?.revokedAt
  );
});

it('approves batches on one confirmation and audits each approved default', async () => {
  const { approvals, audit } = d.services;
  const first = await approvals.create({
    kind: 'shell',
    summary: 'First',
    requestedBy: 'test-agent',
  });
  const second = await approvals.createDecision(
    {
      title: 'Second',
      context: 'Choose a response.',
      options: [
        { label: 'Yes', consequence: 'Proceed' },
        { label: 'No', consequence: 'Stop' },
      ],
      default: 'Yes',
    },
    { by: 'test-agent' }
  );
  const third = await approvals.createDecision(
    {
      title: 'Third',
      context: 'Choose a response.',
      options: [
        { label: 'Yes', consequence: 'Proceed' },
        { label: 'No', consequence: 'Stop' },
      ],
    },
    { by: 'test-agent' }
  );
  const owner = await signIn('bulk-owner', { roles: ['owner'] });
  const path = '/api/v1/approvals/bulk-approve';
  const response = await send(owner.headers, 'POST', path, {
    ids: [first.id, second.id, third.id],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.approved, [first.ref, second.ref]);
  assert.equal(response.body.skipped[0].id, third.id);
  const decided = await approvals.get(second.id);
  assert.equal(decided.detail.choice, 'Yes');
  const entries = await audit.list({ action: 'approval.approve' });
  assert.equal(
    entries.filter(entry => entry.data?.batch === response.body.batch).length,
    2
  );
  const again = await send(owner.headers, 'POST', path, { ids: [third.id] });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  await ageSessions(d, 11 * MINUTE_MS);
  const late = await send(owner.headers, 'POST', path, { ids: [third.id] });
  assert.equal(late.body.error.code, 'E_CONFIRM', JSON.stringify(late.body));
});

it('rejects once per ID and checks explicit options, roles and notes per decision', async () => {
  const { approvals } = d.services;
  const path = '/api/v1/approvals/bulk-decide';
  const owner = await signIn('bulk-owner', { roles: ['owner'] });
  const approver = await signIn('bulk-approver', { roles: ['approver'] });
  const plain = await approvals.create({
    kind: 'shell',
    summary: 'Reject me',
    requestedBy: 'worker',
  });
  const request = await d.services.requests.post({
    text: 'Schedule a release.',
    source: 'web',
    fromLabel: 'Worker',
  });
  const choice = await approvals.createDecision(
    {
      work_ref: request.id,
      title: 'Clarify',
      context: 'Choose a response.',
      options: [
        {
          label: 'Ask',
          consequence: 'Ask a question',
          action: { type: 'request_clarification' },
        },
        { label: 'No', consequence: 'Stop' },
      ],
    },
    { by: 'worker' }
  );
  const ids = [plain.id, plain.id, choice.id];
  const rejected = await send(approver.headers, 'POST', path, {
    ids,
    action: 'deny',
  });
  assert.equal(rejected.status, 200);
  assert.deepEqual(rejected.body.decided, [plain.ref]);
  assert.deepEqual(rejected.body.skipped, [
    { id: choice.id, reason: 'Choose one of the decision options' },
  ]);
  const denied = await approvals.get(plain.id);
  assert.equal(denied.state, 'denied');
  const body = { action: 'choose', option: 'Ask', ids: [choice.id] };
  const forbidden = await send(approver.headers, 'POST', path, body);
  assert.equal(forbidden.status, 403);
  const missing = await send(owner.headers, 'POST', path, body);
  assert.match(missing.body.skipped[0].reason, /note/);
  const answered = await send(owner.headers, 'POST', path, {
    ...body,
    note: 'What changed?',
  });
  assert.deepEqual(answered.body.decided, [choice.ref]);
  const saved = await approvals.get(choice.id);
  assert.equal(saved.detail.note, 'What changed?');
});

it('lets no dashboard session but an owner decide a question about Vespiary', async () => {
  const { approvals } = d.services;
  const owner = await signIn('gate-owner', { roles: ['owner'] });
  const approver = await signIn('gate-approver', { roles: ['approver'] });
  const question = await approvals.create({
    kind: 'gate.owner',
    summary: 'Vespiary administration: vespiary people ls',
    requestedBy: 'token:orchestrator',
  });
  const path = `/api/v1/approvals/${question.ref}`;

  for (const action of ['approve', 'deny']) {
    const refused = await send(
      approver.headers,
      'POST',
      `${path}/${action}`,
      {}
    );
    assert.equal(refused.status, 403);
  }

  const bulk = await send(
    approver.headers,
    'POST',
    '/api/v1/approvals/bulk-decide',
    { ids: [question.id], action: 'deny' }
  );
  assert.deepEqual(bulk.body.decided, []);
  const approved = await send(owner.headers, 'POST', `${path}/approve`, {});
  assert.equal(approved.status, 200);
});

it('applies a shared option only where it has the same effect', async () => {
  const { approvals } = d.services;
  const owner = await signIn('bulk-effects', { roles: ['owner'] });
  const decisions = [];
  for (const action of [
    undefined,
    { type: /** @type {const} */ ('request_clarification') },
  ]) {
    const request = await d.services.requests.post({
      text: 'Stop or go?',
      source: 'web',
      fromLabel: 'Worker',
    });
    const decision = await approvals.createDecision(
      {
        work_ref: request.id,
        title: 'Same label',
        context: 'Choose a response.',
        options: [
          { label: 'Stop', consequence: 'Stop', action },
          { label: 'Go', consequence: 'Proceed' },
        ],
      },
      { by: 'worker' }
    );
    decisions.push(decision);
  }
  const response = await send(
    owner.headers,
    'POST',
    '/api/v1/approvals/bulk-decide',
    {
      action: 'choose',
      option: 'Stop',
      note: 'Why?',
      ids: decisions.map(decision => decision.id),
    }
  );
  assert.deepEqual(response.body.decided, [decisions[0].ref]);
  assert.equal(response.body.skipped[0].id, decisions[1].id);
});

it('connects a proposed channel only once its owner saved the form', async () => {
  const { approvals, settings, tokens } = d.services;
  const owner = await signIn('channel-owner', { roles: ['owner'] });
  const admin = await tokens.create({ label: 'channel-admin', role: 'admin' });
  const by = 'token:orchestrator';
  const approval = await proposeChannel(
    d.services,
    { platform: 'telegram', label: 'Home', reason: 'Reach me on the phone.' },
    { by }
  );
  const path = `/api/v1/approvals/${approval.ref}/choose`;
  const choice = { option: 'Connect' };
  const overToken = await d.httpFetch(path, {
    method: 'POST',
    token: admin.token,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(choice),
  });
  assert.equal(overToken.status, 403);
  const overSocket = await d.adminFetch(path, { method: 'POST', body: choice });
  assert.equal(overSocket.status, 403);
  const bulk = await send(
    owner.headers,
    'POST',
    '/api/v1/approvals/bulk-decide',
    { action: 'choose', ids: [approval.id], ...choice }
  );
  assert.deepEqual(bulk.body.decided, []);
  assert.match(bulk.body.skipped[0].reason, /individual card/);
  const early = await send(owner.headers, 'POST', path, choice);
  assert.equal(early.status, 409);
  const open = await approvals.get(approval.id);
  assert.equal(open.state, 'pending');

  const challenge = await send(
    owner.headers,
    'POST',
    '/api/v1/integrations/terms/challenge',
    { kind: 'telegram' }
  );
  const { challengeId, termsVersion } = challenge.body;
  const created = await send(
    owner.headers,
    'POST',
    '/api/v1/messaging/channels',
    {
      challengeId,
      termsVersion,
      accepted: true,
      platform: 'telegram',
      label: 'Home',
      secrets: { botToken: '123:plain' },
    }
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const chosen = await send(owner.headers, 'POST', path, choice);
  assert.equal(chosen.status, 200);
  const answers = await approvals.decisionAnswers(by);
  assert.deepEqual(
    answers.map(answer => [answer.ref, answer.choice]),
    [[approval.ref, 'Connect']]
  );
  const [entry] = await d.services.audit.list({ action: 'decision.answer' });
  assert.doesNotMatch(JSON.stringify(entry), /123:plain/);
  await settings.update('messaging', { channels: [] });
});

it('keeps an owner-chosen account when someone else changes the provider', async () => {
  const { queue, projects, git, secrets } = d.services;
  assert.ok(git && secrets);
  const project = await projects.create({
    name: 'pinned-account',
    sourceKind: 'git',
    source: 'https://github.com/acme/pinned-account.git',
  });
  const account = await d.services.accounts.create({
    provider: 'codex',
    label: 'Pinned',
    authKind: 'api_key',
    secret: 'sk-pinned-account-secret',
  });
  const job = await queue.enqueue(
    {
      project: project.id,
      title: 'Pinned',
      prompt: 'Do it',
      provider: 'codex',
      accountId: account.id,
    },
    { by: 'owner' }
  );
  const member = await signIn('queue-member', {
    permissions: { actions: ['queue'], projects: ['pinned-account'] },
  });
  const refused = await send(
    member.headers,
    'PATCH',
    `/api/v1/jobs/${job.id}/model`,
    { provider: 'claude' }
  );
  assert.equal(refused.status, 403);
  const saved = await d.services.jobs.get(job.id);
  assert.equal(saved.accountId, account.id);
});

for (const method of ['POST', 'PATCH', 'decision']) {
  it(`protects account pins on provider changes via ${method}`, async () => {
    const { queue, jobs, approvals } = d.services;
    const origin = { by: 'token:orchestrator' };
    const input = {
      project: 'site',
      title: 'Switch providers',
      prompt: 'Write notes',
      provider: /** @type {const} */ ('codex'),
    };
    const pinned = await queue.enqueue(
      { ...input, accountId: 'primary', accountFailover: true },
      origin
    );
    const free = await queue.enqueue(input, origin);
    const target = { provider: /** @type {const} */ ('claude') };
    for (const job of [pinned, free]) {
      const beforeEdit = await jobs.get(job.id);
      const path = `/api/v1/jobs/${job.id}/model`;
      if (method === 'decision') {
        const choice = await approvals.createDecision(
          {
            title: 'Switch providers?',
            context: 'Choose a provider',
            work_ref: job.id,
            options: [
              {
                label: 'Switch',
                consequence: 'Use Claude',
                action: { type: 'set_model', job: job.id, target },
              },
              { label: 'Keep', consequence: 'Stay on Codex' },
            ],
          },
          origin
        );
        const answer = {
          approve: true,
          via: 'web',
          option: 'Switch',
          by: 'Approver',
          roles: ['approver'],
        };
        // Only owners answer decisions, so nobody else gets as far as the pin.
        await assert.rejects(approvals.decide(choice.ref, answer), {
          code: 'E_FORBIDDEN',
        });
        const pending = await approvals.get(choice.ref);
        assert.equal(pending.state, 'pending');
        const unchanged = await jobs.get(job.id);
        assert.deepEqual(unchanged, beforeEdit);
        await approvals.decide(choice.ref, {
          ...answer,
          by: 'Owner',
          roles: ['owner'],
        });
      } else {
        const member = await signIn('Model editor', {
          roles: ['member'],
          permissions: { actions: ['queue'] },
        });
        const response = await send(member.headers, method, path, target);
        assert.equal(
          response.status,
          job === pinned ? 403 : 200,
          JSON.stringify(response.body)
        );
        if (job === pinned) {
          const unchanged = await jobs.get(job.id);
          assert.deepEqual(unchanged, beforeEdit);
          const clear = await send(member.headers, method, path, {
            provider: 'codex',
            accountId: null,
          });
          assert.equal(clear.status, 403);
          const same = await send(member.headers, method, path, {
            provider: 'codex',
            model: 'another-model',
          });
          assert.equal(same.status, 200);
          assert.equal(same.body.accountId, 'primary');
          const owner = await signIn('Model owner', { roles: ['owner'] });
          const allowed = await send(owner.headers, method, path, target);
          assert.equal(allowed.status, 200);
        }
      }
      const updated = await jobs.get(job.id);
      assert.equal(updated.provider, 'claude');
      assert.equal(updated.accountId, null);
      assert.equal(updated.metadata.accountFailover, false);
    }
  });
}

it('binds automatic landing to one owner passkey and saved project rules', async () => {
  const { projects, tokens, audit } = d.services;
  const mergeQueue = {
    enabled: true,
    approvalMode: 'automatic',
    requiredChecks: ['test'],
  };
  const project = await projects.create({
    name: 'automatic',
    sourceKind: 'git',
    source: 'https://example.test/team/app.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue },
  });
  const path = '/api/v1/merge-queue';
  const owner = await signIn('Automatic owner', { roles: ['owner'] });
  const listed = await send(owner.headers, 'GET', path);
  const lane = listed.body.find(
    (/** @type {any} */ item) => item.project === project.id
  );
  assert.equal(lane.grant, undefined);
  const body = { action: 'grant', id: project.id, scope: lane.scope };
  const socket = await d.adminFetch(path, { method: 'POST', body });
  assert.equal(socket.status, 403);
  for (const role of /** @type {const} */ ([
    'admin',
    'orchestrator',
    'agent',
  ])) {
    const { token } = await tokens.create({ label: `fake-${role}`, role });
    const denied = await send(
      { authorization: `Bearer ${token}` },
      'POST',
      path,
      body
    );
    assert.equal(denied.status, 403);
  }
  const granted = await send(owner.headers, 'POST', path, body);
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  await ageSessions(d, 11 * MINUTE_MS);
  const replay = await send(owner.headers, 'POST', path, body);
  assert.equal(replay.body.error.code, 'E_CONFIRM');
  const lasting = `Let the merge queue of ${project.id} land without asking until somebody revokes it`;
  assert.equal(replay.body.error.message, lasting);
  const wider = await send(owner.headers, 'POST', path, {
    ...body,
    includeWaiting: true,
  });
  assert.equal(
    wider.body.error.message,
    `${lasting}, including the work that waits now`
  );
  const log = await audit.list({ action: 'merge.grant' });
  assert.ok(
    log.some(
      record =>
        record.target === project.id && record.actor === `person:${owner.id}`
    )
  );
  const active = await readLane(d.daemon.ctx, project);
  assert.ok(active.grant?.automatic);
  const changed = await projects.update(project.id, {
    providerOverrides: { mergeQueue: { ...mergeQueue, requiredChecks: [] } },
  });
  const inactive = await readLane(d.daemon.ctx, changed);
  assert.equal(inactive.grant, undefined);
  const second = await signIn('Second automatic owner', { roles: ['owner'] });
  const stale = await send(second.headers, 'POST', path, body);
  assert.equal(stale.status, 409);
  const restored = await projects.update(project.id, {
    providerOverrides: { mergeQueue },
  });
  const again = await readLane(d.daemon.ctx, restored);
  assert.equal(again.grant, undefined);
});

it('approves only the listed landing decisions with one fresh passkey', async () => {
  const { ctx } = d.daemon;
  const project = await d.services.projects.create({
    name: 'bulk-landing',
    sourceKind: 'git',
    source: 'https://example.test/team/bulk.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true } },
  });
  const original = await readLane(ctx, project);
  const lane = structuredClone(original);
  const ids = [];
  for (const letter of ['a', 'b', 'c']) {
    const job = await d.services.queue.enqueue(
      {
        project: project.id,
        title: `Review ${letter}`,
        prompt: 'Implement it',
      },
      { by: 'worker' }
    );
    const candidate = letter.repeat(40);
    const base = 'f'.repeat(40);
    const entry = /** @type {Entry} */ ({
      id: job.id,
      review: `review${letter}`,
      reviewedAt: ctx.clock.now(),
      state: 'needs decision',
      priority: 0,
      depends: [],
      head: candidate,
      candidate,
      base,
      checkedHead: candidate,
      checkedBase: base,
      people: [],
    });
    lane.entries.push(entry);
    await landingDecision(ctx, lane, entry);
    ids.push(entry.decisionRef);
  }
  await saveLane(ctx, original, lane);
  const other = await d.services.approvals.create({
    kind: 'shell',
    summary: 'Unrelated',
    requestedBy: 'worker',
  });
  const path = '/api/v1/approvals/bulk-decide';
  const [write, elsewhere] = await Promise.all([
    signIn('Landing batch writer', {
      groups: [{ group: 'write', projects: [project.id] }],
    }),
    signIn('Landing batch developer', {
      groups: [{ group: 'developer', projects: ['site'] }],
    }),
  ]);
  const refused = await send(write.headers, 'POST', path, {
    action: 'land',
    ids: [ids[0]],
  });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  const hidden = await send(elsewhere.headers, 'POST', path, {
    action: 'land',
    ids: [ids[0]],
  });
  assert.deepEqual(hidden.body.decided, [], JSON.stringify(hidden.body));
  const owner = await signIn('Landing batch owner', { roles: ['owner'] });
  const result = await send(owner.headers, 'POST', path, {
    action: 'land',
    ids: [ids[0], ids[1], other.id],
  });
  assert.deepEqual(
    result.body.decided,
    ids.slice(0, 2),
    JSON.stringify(result.body)
  );
  assert.equal(result.body.skipped.length, 1);
  await ageSessions(d, 11 * MINUTE_MS);
  const late = await send(owner.headers, 'POST', path, {
    action: 'land',
    ids: [ids[2]],
  });
  assert.equal(late.body.error.code, 'E_CONFIRM', JSON.stringify(late.body));
  const waiting = await d.services.approvals.get(String(ids[2]));
  assert.equal(waiting.state, 'pending');
});

it('refuses first fix model changes from a queue-only member', async () => {
  const member = await signIn('fix-member', {
    permissions: { actions: ['queue'], projects: ['site'] },
  });
  const project = await d.services.projects.get('site');
  const mergeQueue = { firstFixModel: 'claude:other' };
  const refused = await send(
    member.headers,
    'PATCH',
    `/api/v1/projects/${project.id}`,
    { providerOverrides: { mergeQueue } }
  );
  assert.equal(refused.status, 403);
  const instance = await send(
    member.headers,
    'PATCH',
    '/api/v1/settings/mergeQueue',
    mergeQueue
  );
  assert.equal(instance.status, 403);
});
