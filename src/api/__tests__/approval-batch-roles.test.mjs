import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { openStore } from '#store/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';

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
  const { cookie } = await testSession(d.services, {
    credentialId,
    personId: person.id,
    userLabel: 'A laptop',
  });

  return {
    cookie,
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
    assert.match(approve.body.error.message, /owner session or the local/);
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

for (const view of ['', '&view=full', '&view=summary']) {
  it(`defers review verification in the ${view.slice(6) || 'default'} approval list`, async t => {
    const { approvals } = d.services;
    const unrelated = await plain();
    const reviews = [];
    for (let i = 0; i < 3; i++) {
      const request = await approvals.create(
        {
          kind: 'approval',
          requestedBy: 'review-autopilot',
          summary: `Pending review ${i}`,
        },
        { system: true }
      );
      reviews.push(request);
    }
    const ids = new Set(reviews.map(review => review.id));
    const verify = t.mock.method(
      approvals,
      'reviewOffer',
      async (/** @type {Approval} */ review, live = true) => {
        if (!ids.has(review.id)) {
          return review;
        }
        return {
          ...review,
          detail: {
            choices: live ? ['land', 'cancel'] : ['cancel'],
            reviewBranchesPending: !live,
          },
        };
      }
    );
    const list = await d.adminFetch(`/api/v1/approvals?state=pending${view}`);
    assert.equal(list.status, 200);
    const listed = await list.json();
    for (const review of reviews) {
      const item = listed.approvals.find(
        (/** @type {Approval} */ row) => row.id === review.id
      );
      assert.deepEqual(item.detail.choices, ['cancel']);
      assert.equal(item.detail.reviewBranchesPending, true);
    }
    assert.ok(
      listed.approvals.some(
        (/** @type {Approval} */ item) => item.id === unrelated.id
      )
    );
    assert.ok(verify.mock.calls.every(call => call.arguments[1] === false));
    const detail = await d.adminFetch(`/api/v1/approvals/${reviews[0].ref}`);
    assert.equal(detail.status, 200);
    const opened = await detail.json();
    assert.deepEqual(opened.detail.choices, ['land', 'cancel']);
    assert.equal(opened.detail.reviewBranchesPending, false);
  });
}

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
