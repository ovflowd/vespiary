import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createProject } from '#test/services.mjs';

import { SESSION_COOKIE_INSECURE } from '../constants.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

describe('Dismissing approvals over REST', () => {
  /** @type {TestDaemon} */
  let d;
  before(async () => {
    d = await startTestDaemon();
  });
  after(() => d.stop());

  /** @param {string} summary - What is asked
   * @returns {ReturnType<TestDaemon['services']['approvals']['create']>} The request */
  const request = summary =>
    d.services.approvals.create({
      kind: 'gate',
      summary,
      requestedBy: 'token:agent',
    });

  it('closes one request and records who did', async () => {
    const { ref } = await request('one');
    const response = await d.adminFetch(`/api/v1/approvals/${ref}/dismiss`, {
      method: 'POST',
    });
    const gone = await expectJson(response, 200);
    assert.equal(gone.state, 'cancelled');
    assert.equal(gone.dismissed, true);
    assert.ok(gone.decidedBy);
    const entries = await d.services.audit.list({
      action: 'approval.dismiss',
    });
    assert.deepEqual(
      entries.map(entry => entry.target),
      [ref]
    );
  });

  it('closes a selection and says which it left', async () => {
    const first = await request('two');
    const second = await request('three');
    const response = await d.adminFetch('/api/v1/approvals/bulk-decide', {
      method: 'POST',
      body: JSON.stringify({
        action: 'dismiss',
        ids: [first.id, second.id, 'missing'],
      }),
    });
    const result = await expectJson(response, 200);
    assert.deepEqual(result.decided, [first.ref, second.ref]);
    assert.equal(result.skipped.length, 1);
  });

  it('takes none from an agent token', async () => {
    const { ref } = await request('four');
    const { token } = await d.services.tokens.create({
      label: 'worker',
      role: 'agent',
    });
    const response = await fetch(`${d.url}/api/v1/approvals/${ref}/dismiss`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 403);
    const kept = await d.services.approvals.get(ref);
    assert.equal(kept.state, 'pending');
  });
});

const ORIGIN = 'https://hive.example';

describe('Who is offered Dismiss', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {Map<string, { id: string, headers: Record<string, string> }>} */
  const people = new Map();

  /**
   * Adds somebody and signs them in.
   *
   * @param {string} name - Their name
   * @param {{ group: string, projects: string[] | null }[]} groups - Theirs
   * @returns {Promise<void>}
   */
  const signedIn = async (name, groups) => {
    const { id } = await d.services.people.create({ name, groups });
    await d.services.webSessions.addCredential({
      id: `cred-${name}`,
      userLabel: name,
      personId: id,
      publicKey: new Uint8Array([1]),
    });
    const { sessionId } = await d.services.webSessions.create({
      credentialId: `cred-${name}`,
      ttlMs: 3_600_000,
    });
    people.set(name, {
      id,
      headers: {
        cookie: `${SESSION_COOKIE_INSECURE}=${sessionId}`,
        origin: ORIGIN,
      },
    });
  };

  before(async () => {
    d = await startTestDaemon({ modules: routeModules() });
    await d.services.settings.update('dashboard', { origins: [ORIGIN] });
    await createProject(d.services, 'alpha');
    await createProject(d.services, 'bravo');
    for (const group of ['developer', 'write', 'triage', 'sre']) {
      await signedIn(group, [{ group, projects: ['alpha'] }]);
    }
    await signedIn('elsewhere', [
      { group: 'read', projects: null },
      { group: 'write', projects: ['bravo'] },
    ]);
  });
  after(() => d.stop());

  /**
   * @param {string} who - Who calls
   * @param {string} url - The path under /api/v1
   * @param {object} [payload] - The body of a POST
   * @param {Record<string, string>} [headers] - Instead of their session
   * @returns {Promise<{ status: number, body: any }>} The answer
   */
  const call = async (who, url, payload, headers) => {
    const response = await d.daemon.server.app.inject({
      method: payload ? 'POST' : 'GET',
      url: `/api/v1${url}`,
      headers: {
        ...(headers ?? people.get(who)?.headers),
        ...(payload && { 'content-type': 'application/json' }),
      },
      ...(payload && { payload }),
    });

    return { status: response.statusCode, body: response.json() };
  };

  /** @returns {Promise<string>} A job that has ended in alpha */
  const finished = async () => {
    const { id } = await d.services.queue.enqueue(
      { project: 'alpha', title: 'Work', prompt: 'p' },
      { by: 'cli' }
    );
    await d.services.queue.cancel(id, { by: 'cli' });

    return id;
  };

  /** @returns {Promise<string>} A decision about work in alpha */
  const decision = async () => {
    const job = await finished();
    const { ref } = await d.services.approvals.createDecision(
      {
        title: 'Next step',
        context: 'How to go on?',
        work_ref: job,
        options: [
          { label: 'Go on', consequence: 'Continue.' },
          { label: 'Stop', consequence: 'Leave it.' },
        ],
        default: 'Stop',
      },
      { by: 'token:orchestrator' }
    );

    return ref;
  };

  /** @param {string} [requesterId] - Who asked
   * @returns {Promise<string>} A request about work in alpha */
  const request = async requesterId => {
    const jobId = await finished();
    const { ref } = await d.services.approvals.create({
      kind: 'shell',
      summary: 'Run the release script',
      requestedBy: 'worker',
      requesterId,
      jobId,
    });

    return ref;
  };

  for (const [what, file, allowed] of /** @type {const} */ ([
    ['a decision', decision, ['developer', 'write']],
    ['a request', request, ['developer']],
  ])) {
    it(`says for ${what} what the route then does`, async () => {
      for (const who of people.keys()) {
        const ref = await file();
        const may = allowed.includes(/** @type {any} */ (who));

        const read = await call(who, `/approvals/${ref}`);
        assert.equal(read.body.may.dismiss, may, who);
        const list = await call(who, '/approvals?state=pending&view=summary');
        const row = list.body.approvals.find(
          (/** @type {any} */ item) => item.ref === ref
        );
        assert.equal(row.may.dismiss, may, who);

        const sent = await call(who, `/approvals/${ref}/dismiss`, {});
        assert.equal(sent.status, may ? 200 : 403, `${who} ${what}`);
      }
    });
  }

  it('lets who is offered it dismiss a selection', async () => {
    const ref = await decision();
    const { id } = await d.services.approvals.get(ref);

    const sent = await call('write', '/approvals/bulk-decide', {
      action: 'dismiss',
      ids: [id],
    });

    assert.deepEqual(sent.body.decided, [ref], JSON.stringify(sent.body));
  });

  it('offers a person’s token none of what that person asked', async () => {
    const developer = people.get('developer');
    assert.ok(developer);
    const ref = await request(developer.id);
    const made = await call('developer', '/tokens', {
      label: 'phone',
      permissions: ['approve'],
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const headers = { authorization: `Bearer ${made.body.token}` };

    const read = await call('', `/approvals/${ref}`, undefined, headers);
    assert.equal(read.body.may.dismiss, false);
    const sent = await call('', `/approvals/${ref}/dismiss`, {}, headers);
    assert.equal(sent.status, 403);

    const inPerson = await call('developer', `/approvals/${ref}`);
    assert.equal(inPerson.body.may.dismiss, true);
  });
});
