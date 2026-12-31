import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { openStore } from '#store/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { ageSessions } from '#test/sessions.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';

/** @import { Role } from '../types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Approval } from '#services/types.d.ts' */

/** @type {TestDaemon} */
let d;

/** The last caller's host, one per request so no rate limit is shared. */
let host = 0;

const APPROVE = '/api/v1/approvals/bulk-approve';
const DECIDE = '/api/v1/approvals/bulk-decide';

before(async () => {
  d = await startTestDaemon({
    modules: routeModules(),
  });
  await d.services.settings.update('dashboard', {
    origins: ['https://hive.example'],
  });
});

after(() => d.stop());

/**
 * Sends a request with a caller's headers.
 *
 * @param {Record<string, string>} headers - A bearer token or a session
 * @param {string} url - The path
 * @param {unknown} body - A JSON body
 * @param {'POST' | 'GET' | 'PUT' | 'PATCH' | 'DELETE'} [method] - The verb
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const post = async (headers, url, body, method = 'POST') => {
  const response = await d.daemon.server.app.inject({
    method,
    url,
    remoteAddress: `198.51.100.${++host % 250}`,
    headers: { ...headers, 'content-type': 'application/json' },
    payload: JSON.stringify(body),
  });

  return {
    status: response.statusCode,
    body: response.body ? JSON.parse(response.body) : null,
  };
};

/**
 * @param {Role} role - A token's role
 * @returns {Promise<Record<string, string>>} Its headers
 */
const tokenOf = async role => {
  const created = await d.services.tokens.create({ label: role, role });
  return { authorization: `Bearer ${created.token}` };
};

/**
 * @param {Parameters<TestDaemon['services']['people']['create']>[0]['roles']} [roles]
 * - The person's roles
 * @returns {Promise<Record<string, string>>} The headers of a new person's
 * fresh passkey session, an owner's unless told otherwise
 */
const ownerSession = async (roles = ['owner']) => {
  const person = await d.services.people.create({
    name: `person-${++host}`,
    roles,
  });
  const credentialId = `cred-${host}`;
  const { headers: signed } = await testSession(d.services, {
    credentialId,
    personId: person.id,
    userLabel: 'A laptop',
  });

  return {
    ...signed,
    origin: 'https://hive.example',
  };
};

/** @returns {Promise<Approval>} A pending approval of an agent's command */
const plain = () =>
  d.services.approvals.create({
    kind: 'shell',
    summary: 'Run the release script',
    requestedBy: 'worker',
  });

/** @returns {Promise<Approval>} A pending decision with a default option */
const decision = () =>
  d.services.approvals.createDecision(
    {
      title: 'Proceed?',
      context: 'Choose a response.',
      options: [
        { label: 'Yes', consequence: 'Proceed' },
        { label: 'No', consequence: 'Stop' },
      ],
      default: 'Yes',
    },
    { by: 'worker' }
  );

/**
 * Every batch action there is, on approvals it could decide.
 *
 * @returns {Promise<{ name: string, path: string, body: object, id: string }[]>}
 * The requests and the approval each one names
 */
const everyAction = async () => {
  const [approve, deny, cancel, review, choose] = await Promise.all([
    plain(),
    plain(),
    plain(),
    plain(),
    decision(),
  ]);

  return [
    { name: 'approve', path: APPROVE, body: {}, id: approve.id },
    { name: 'deny', path: DECIDE, body: { action: 'deny' }, id: deny.id },
    { name: 'cancel', path: DECIDE, body: { action: 'cancel' }, id: cancel.id },
    {
      name: 'review',
      path: DECIDE,
      body: { action: 'review', reviewChoice: 'another' },
      id: review.id,
    },
    {
      name: 'choose',
      path: DECIDE,
      body: { action: 'choose', option: 'No' },
      id: choose.id,
    },
  ];
};

/**
 * Runs every batch action as one caller.
 *
 * @param {Record<string, string>} headers - The caller
 * @returns {Promise<Record<string, { status: number, state: string, body: any }>>}
 * Each action's status and answer, and the state its approval is left in
 */
const tryAll = async headers => {
  const actions = await everyAction();
  /** @type {Record<string, { status: number, state: string, body: any }>} */
  const out = {};
  for (const { name, path, body, id } of actions) {
    const answer = await post(headers, path, { ...body, ids: [id] });
    const approval = await d.services.approvals.get(id);
    out[name] = { ...answer, state: approval.state };
  }
  return out;
};

/** @type {(ref: string) => readonly (readonly [string, object])[]} */
const ways = ref => [
  [`/api/v1/approvals/${ref}/approve`, { reviewChoice: 'land', confirm: ref }],
  [DECIDE, { ids: [ref], action: 'review', reviewChoice: 'land' }],
];

/** @type {(group: string, project: string) => Promise<{ headers: Record<string, string>, again: () => Promise<Record<string, string>> }>} */
const memberOf = async (group, project) => {
  const person = await d.services.people.create({
    name: `person-${++host}`,
    groups: [{ group, projects: [project] }],
  });
  /** @returns {Promise<Record<string, string>>} Headers of a new session */
  const again = async () => {
    const { headers: signed } = await testSession(d.services, {
      credentialId: `cred-${++host}`,
      personId: person.id,
      userLabel: 'A laptop',
    });

    return { ...signed, origin: 'https://hive.example' };
  };
  const headers = await again();

  return { headers, again };
};

describe('accepting the open findings of a review', () => {
  it('takes a project admin with a passkey confirmation, and no token, CLI or developer', async t => {
    const { approvals, projects, queue } = d.services;
    const project = await projects.create({
      name: 'accepting',
      sourceKind: 'git',
      source: 'https://github.com/example/accepting.git',
    });
    const job = await queue.enqueue(
      { project: project.id, title: 'work', prompt: 'edit' },
      { by: 'test' }
    );
    const admin = await memberOf('admin', project.id);
    const request = await approvals.create(
      {
        kind: 'approval',
        summary: 'Stuck',
        requestedBy: 'review-autopilot',
        jobId: job.id,
      },
      { system: true }
    );
    await sleep(5);
    const developer = await memberOf('developer', project.id);
    const token = await tokenOf('admin');

    const seen = await d.daemon.server.app.inject({
      url: `/api/v1/approvals/${request.ref}`,
      headers: developer.headers,
    });
    assert.equal(seen.json().may.approve, false);

    const [[one, single], [many, batch]] = ways(request.ref);
    const refused = await post(developer.headers, one, single);
    assert.equal(refused.status, 403);
    assert.match(refused.body.error.message, /^Only owners and admins/);
    const skipped = await post(developer.headers, many, batch);
    assert.deepEqual(skipped.body.decided, []);
    assert.match(skipped.body.skipped[0].reason, /^Only owners and admins/);

    await ageSessions(d, 11 * 60_000);
    for (const [path, body] of ways(request.ref)) {
      const stale = await post(admin.headers, path, body);
      assert.equal(stale.body.error.code, 'E_CONFIRM', path);
      const program = await post(token, path, body);
      assert.equal(program.status, 403, path);
      assert.equal(program.body.error.code, 'E_FORBIDDEN', path);
      await d.adminFetch(path, { method: 'POST', body });
    }
    const pending = await approvals.get(request.id);
    assert.equal(pending.state, 'pending');

    const decide = t.mock.method(approvals, 'decide', async () => ({
      ...request,
      selfDecision: false,
    }));
    const fresh = await admin.again();
    for (const [path, body] of ways(request.ref)) {
      const accepted = await post(fresh, path, body);
      assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    }
    assert.deepEqual(
      decide.mock.calls.map(
        ({ arguments: args }) => /** @type {any[]} */ (args)[1].passkeyConfirmed
      ),
      [true, true]
    );
  });
});

describe('the approval batch routes: bulk-approve and bulk-decide', () => {
  for (const role of /** @type {const} */ ([
    'operator',
    'orchestrator',
    'observer',
    'agent',
    'runner',
    'node',
  ])) {
    it(`refuses every batch action to ${role} tokens`, async () => {
      const headers = await tokenOf(role);
      const results = await tryAll(headers);
      assert.deepEqual(Object.keys(results), [
        'approve',
        'deny',
        'cancel',
        'review',
        'choose',
      ]);
      for (const [name, { status, state, body }] of Object.entries(results)) {
        assert.equal(status, 403, name);
        assert.equal(body.error.code, 'E_FORBIDDEN', name);
        assert.equal(state, 'pending', name);
      }
    });
  }

  it('lets an admin token deny, withdraw and choose, and approve nothing', async () => {
    const headers = await tokenOf('admin');
    const { approve, deny, cancel, review, choose } = await tryAll(headers);
    assert.equal(approve.status, 403);
    assert.match(approve.body.error.message, /needs your passkey/);
    assert.equal(approve.state, 'pending');
    assert.deepEqual([deny.status, deny.state], [200, 'denied']);
    assert.deepEqual([cancel.status, cancel.state], [200, 'cancelled']);
    assert.deepEqual([choose.status, choose.state], [200, 'approved']);
    // A review choice says yes only to a review escalation.
    assert.equal(review.status, 200);
    assert.deepEqual(review.body.decided, []);
    assert.equal(review.state, 'pending');
  });

  it("lets an owner's fresh session take every batch action", async () => {
    const headers = await ownerSession();
    const { approve, deny, cancel, review, choose } = await tryAll(headers);
    assert.deepEqual([approve.status, approve.state], [200, 'approved']);
    assert.deepEqual([deny.status, deny.state], [200, 'denied']);
    assert.deepEqual([cancel.status, cancel.state], [200, 'cancelled']);
    assert.deepEqual([choose.status, choose.state], [200, 'approved']);
    assert.equal(review.status, 200);
    assert.deepEqual(review.body.decided, []);
    assert.equal(review.state, 'pending');
  });

  it('lets the session of a person who may approve deny, and nothing else', async () => {
    const headers = await ownerSession(['approver']);
    const { approve, deny, cancel, review, choose } = await tryAll(headers);
    assert.deepEqual([deny.status, deny.state], [200, 'denied']);
    for (const refused of [approve, cancel, choose]) {
      assert.equal(refused.status, 403);
      assert.equal(refused.body.error.code, 'E_FORBIDDEN');
      assert.equal(refused.state, 'pending');
    }
    assert.equal(review.status, 200);
    assert.deepEqual(review.body.decided, []);
    assert.equal(review.state, 'pending');
  });

  it('refuses every batch action to a session without the approve right, and to nobody', async () => {
    const member = await ownerSession(['member']);
    const results = await tryAll(member);
    for (const [name, { status, state }] of Object.entries(results)) {
      assert.equal(status, 403, name);
      assert.equal(state, 'pending', name);
    }
    const anonymous = await tryAll({});
    for (const [name, { status, state }] of Object.entries(anonymous)) {
      assert.equal(status, 401, name);
      assert.equal(state, 'pending', name);
    }
  });

  it('decides nothing for a lower role in a body of mixed kinds', async () => {
    const kinds = await Promise.all([plain(), decision(), plain()]);
    const ids = [kinds[0].id, kinds[1].ref, 'no-such-approval', kinds[2].ref];
    const headers = await tokenOf('operator');
    const bodies = [
      [APPROVE, { ids }],
      [DECIDE, { ids, action: 'deny' }],
      [DECIDE, { ids, action: 'cancel' }],
      [DECIDE, { ids, action: 'choose', option: 'Yes' }],
      [DECIDE, { ids, action: 'review', reviewChoice: 'land' }],
      [DECIDE, { ids, action: 'approve' }],
      [DECIDE, { ids: [] }],
      [DECIDE, { refs: ids, action: 'deny' }],
    ];
    for (const [path, body] of bodies) {
      const answer = await post(headers, String(path), body);
      assert.equal(answer.status, 403, JSON.stringify(body));
    }
    for (const { id } of kinds) {
      const approval = await d.services.approvals.get(id);
      assert.equal(approval.state, 'pending');
    }

    const admin = await tokenOf('admin');
    const mixed = await post(admin, DECIDE, { ids, action: 'deny' });
    assert.equal(mixed.status, 200);
    assert.deepEqual(mixed.body.decided, [kinds[0].ref, kinds[2].ref]);
    assert.deepEqual(
      mixed.body.skipped.map((/** @type {{id:string}} */ item) => item.id),
      [kinds[1].ref, 'no-such-approval']
    );
  });

  it('decides nothing with another verb, whoever asks', async () => {
    const approval = await plain();
    const callers = await Promise.all([
      tokenOf('operator'),
      tokenOf('admin'),
      ownerSession(),
    ]);
    for (const headers of callers) {
      for (const method of /** @type {const} */ (['PUT', 'PATCH', 'DELETE'])) {
        for (const path of [APPROVE, DECIDE]) {
          const body = { ids: [approval.id], action: 'deny' };
          const answer = await post(headers, path, body, method);
          assert.ok(
            [403, 404, 405].includes(answer.status),
            `${method} ${path}: ${answer.status}`
          );
        }
      }
    }
    const left = await d.services.approvals.get(approval.id);
    assert.equal(left.state, 'pending');
  });

  it('has no other batch path: the guessed ones are not routes', async () => {
    const headers = await tokenOf('admin');
    for (const path of ['/api/v1/approvals/bulk', '/api/v1/approvals/batch']) {
      const answer = await post(headers, path, { ids: ['x'], action: 'deny' });
      assert.equal(answer.status, 404, path);
    }
  });
});

for (const missing of ['root job', 'work job', 'project']) {
  it(`keeps approval reads available with a missing review ${missing}`, async t => {
    const { approvals, projects, queue } = d.services;
    const { config } = d.daemon.ctx;
    const store = openStore({ driver: 'sqlite', url: config.store.url });
    t.after(() => store.close());
    const project = await projects.create({
      name: `missing-${missing.replaceAll(' ', '-')}`,
      sourceKind: 'git',
      source: 'https://example.org/repo',
    });
    const root = await queue.enqueue(
      { project: project.id, title: 'Review root', prompt: 'Edit' },
      { by: 'test' }
    );
    const work = await queue.enqueue(
      { project: project.id, title: 'Review work', prompt: 'Edit' },
      { by: 'test' }
    );
    const stale = await approvals.create(
      {
        kind: 'approval',
        requestedBy: 'review-autopilot',
        jobId: root.id,
        summary: 'Accept findings',
        detail: { workId: work.id, choices: ['land'] },
      },
      { system: true }
    );
    const unrelated = await approvals.create({
      requestedBy: 'test',
      summary: 'Unrelated approval',
      kind: 'gate',
      detail: { command: 'echo test' },
    });
    await store.run("UPDATE jobs SET state='succeeded' WHERE id IN (?, ?)", [
      root.id,
      work.id,
    ]);
    await store.run(
      "UPDATE jobs SET review_status='needs owner', review_data=? WHERE id=?",
      [
        JSON.stringify({ approvalId: stale.id, workId: work.id, history: [] }),
        root.id,
      ]
    );
    if (missing === 'project') {
      await projects.remove(project.id);
    } else {
      await store.run('DELETE FROM jobs WHERE id=?', [
        missing === 'root job' ? root.id : work.id,
      ]);
    }
    const list = await d.adminFetch('/api/v1/approvals?state=pending');
    assert.equal(list.status, 200);
    const listed = await list.json();
    assert.ok(
      listed.approvals.some(
        (/** @type {Approval} */ item) => item.id === unrelated.id
      )
    );
    const individual = await d.adminFetch(`/api/v1/approvals/${stale.ref}`);
    assert.equal(individual.status, 200);
    const single = await individual.json();
    for (const item of [
      single,
      listed.approvals.find(
        (/** @type {Approval} */ row) => row.id === stale.id
      ),
    ]) {
      assert.match(item.summary, /Review decision is unavailable/);
      assert.deepEqual(item.detail.choices, []);
    }
  });
}
