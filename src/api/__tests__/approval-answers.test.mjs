import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { MINUTE_MS } from '#core/constants.mjs';
import { REASONS } from '#security/patterns.mjs';
import { packIndex } from '#services/catalog/bundle.mjs';
import {
  changeCatalog,
  payload,
  readCatalog,
  serverSchema,
} from '#services/catalog/index.mjs';
import { allowToken } from '#test/allow-token.mjs';
import { ownerSession, signIn, startTestDaemon } from '#test/daemon.mjs';
import { createProject, createTestServices } from '#test/services.mjs';
import { ageSessions, withStore } from '#test/sessions.mjs';
import { DRIVERS } from '#test/stores.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { Approval } from '#services/types.d.ts' */

/** @type {TestDaemon} */
let d;
let olive = '';
let project = '';
let jobId = '';
let writer = '';

/** API tokens by who holds them. @type {Record<string, string>} */
const tokens = {};

/**
 * @param {string} personId - Its person
 * @param {string} label - Its name
 * @param {('owner' | 'approve')[]} permissions - What it may do
 * @returns {Promise<string>} A person's token
 */
const personToken = async (personId, label, permissions) => {
  const { id, token } = await d.services.tokens.createFor({
    personId,
    label,
    permissions,
  });
  await withStore(d, store => allowToken(store, id));

  return token;
};

/**
 * @param {string} role - The role
 * @param {string} [scope] - What it is bound to
 * @returns {Promise<string>} A token of nobody
 */
const roleToken = async (role, scope) => {
  const { id, token } = await d.services.tokens.create({
    label: role,
    role: /** @type {any} */ (role),
    scope,
  });
  await withStore(d, store => allowToken(store, id));

  return token;
};

before(async () => {
  d = await startTestDaemon();
  const { people, queue } = d.services;
  const owner = await people.create({ name: 'Olive', roles: ['owner'] });
  olive = owner.id;
  const made = await createProject(d.services, 'web');
  project = made.id;
  const job = await queue.enqueue(
    { project, title: 'Ship it', prompt: 'p' },
    { by: 'test' }
  );
  jobId = job.id;
  const ann = await people.create({
    name: 'Ann',
    groups: [{ group: 'developer', projects: [project] }],
  });
  const walt = await people.create({
    name: 'Walt',
    groups: [{ group: 'write', projects: [project] }],
  });
  writer = walt.id;
  tokens.approver = await personToken(ann.id, 'ann', ['approve']);
  tokens.owner = await personToken(olive, 'olive', ['owner']);
  tokens.sibling = await personToken(olive, 'olive too', ['owner']);
  tokens.narrowed = await personToken(olive, 'narrow', ['approve']);
  tokens.orchestrator = await roleToken('orchestrator');
  tokens.agent = await roleToken('agent', `job:${jobId}`);
  tokens.node = await roleToken('node', 'node:away');
  tokens.admin = await roleToken('admin');
});

after(() => d.stop());

/**
 * @param {string} token - The caller's token
 * @param {string} path - Below `/api/v1`
 * @param {object} [body] - What it sends
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const post = async (token, path, body = {}) => {
  const response = await d.httpFetch(`/api/v1${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const data = await response.json();

  return { status: response.status, body: data };
};

/**
 * @param {string} kind - A kind without a row
 * @param {string} [job] - The job it is for, none for one of no project
 * @returns {Promise<Approval>} What Vespiary filed
 */
const fileOwn = (kind, job) =>
  d.services.approvals.create(
    { kind, summary: 'Install a package', requestedBy: 'vespiary', jobId: job },
    { system: true }
  );

describe('a kind that Vespiary files and the table does not list', () => {
  for (const place of ['a project', 'no project']) {
    it(`is refused to every token, with ${place}`, async () => {
      const { ref } = await fileOwn(
        'packages.install',
        place === 'a project' ? jobId : undefined
      );

      for (const name of [
        'approver',
        'orchestrator',
        'agent',
        'node',
        'admin',
        'owner',
      ]) {
        const answer = await post(
          tokens[name] ?? '',
          `/approvals/${ref}/approve`
        );
        // Who does not see it is told that there is none.
        assert.ok([403, 404].includes(answer.status), name);
      }
      const open = await d.services.approvals.get(ref);
      assert.equal(open.state, 'pending');
    });
  }

  it('is refused to a chat and a token by the service alone', async () => {
    const { ref } = await fileOwn('packages.install', jobId);
    const { id } = await d.services.tokens.createFor({
      personId: olive,
      label: 'direct',
      permissions: ['owner'],
    });

    for (const [via, principal] of [
      ['telegram:team', olive],
      ['token', id],
    ]) {
      await assert.rejects(
        d.services.approvals.decide(ref, {
          approve: true,
          by: 'Olive',
          via: String(via),
          principal,
          roles: ['owner'],
        }),
        /needs your passkey/,
        via
      );
    }
  });

  it('takes the passkey of an owner, and says so', async () => {
    const { ref, serverFiled } = await fileOwn('packages.install', jobId);
    assert.equal(serverFiled, true);
    const session = await ownerSession(d, olive);
    await ageSessions(d, 11 * MINUTE_MS);
    const early = await session.post(`/approvals/${ref}/approve`, {});
    assert.equal(early.body.error.code, 'E_CONFIRM');

    await session.confirm();
    const answer = await session.post(`/approvals/${ref}/approve`, {});

    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(answer.body.answered, { how: 'passkey', person: olive });
  });
});

it('leaves a kind that a caller worded to whoever approves', async () => {
  const approval = await d.services.approvals.create({
    kind: 'git.push',
    summary: 'Push the branch',
    requestedBy: 'token:job',
    jobId,
  });
  assert.equal(approval.serverFiled, false);

  const answer = await post(
    tokens.approver ?? '',
    `/approvals/${approval.ref}/approve`
  );

  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.answered.how, 'token');
  const stored = await withStore(d, store =>
    store.get('SELECT answered FROM approvals WHERE ref = ?', [approval.ref])
  );
  assert.match(String(stored?.answered), /"token":"t_/);
});

/**
 * @param {string} name - Whose token asks for it
 * @returns {Promise<string>} A question about Vespiary itself
 */
const gate = async name => {
  const asked = await post(tokens[name] ?? '', '/approvals', {
    kind: 'gate',
    summary: 'Vespiary administration: vespiary people ls',
    detail: {
      scope: 'orchestrator',
      why: REASONS.administration,
      command: 'vespiary people ls',
    },
  });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  assert.equal(asked.body.kind, 'gate.owner');

  return asked.body.ref;
};

/**
 * @param {string} kind - A catalog kind
 * @returns {Promise<string>} A request that nobody's token filed
 */
const catalogRequest = async kind => {
  const { ref } = await d.services.approvals.create(
    {
      kind,
      summary: 'Allow it',
      detail: { server: { name: 'x' }, name: 'x', hub: 'h' },
      requestedBy: 'catalog',
    },
    { system: true }
  );

  return ref;
};

describe("an owner's token", () => {
  it('does not approve a question about changing Vespiary', async () => {
    const ref = await gate('orchestrator');

    const answer = await post(tokens.owner ?? '', `/approvals/${ref}/approve`);

    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    const open = await d.services.approvals.get(ref);
    assert.equal(open.state, 'pending');
  });

  it('approves a server and a skill', async () => {
    const server = await catalogRequest('mcp-server');
    const skill = await catalogRequest('unsigned-skill');
    const refs = [server, skill];

    for (const ref of refs) {
      const narrowed = await post(
        tokens.narrowed ?? '',
        `/approvals/${ref}/approve`
      );
      assert.equal(narrowed.status, 403, ref);
      const answer = await post(
        tokens.owner ?? '',
        `/approvals/${ref}/approve`
      );
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      assert.equal(answer.body.answered.how, 'token');
    }
  });

  it('does not approve what another token of its person asked', async () => {
    const ref = await catalogRequest('mcp-server');
    const own = await d.services.approvals.create(
      {
        kind: 'mcp-server',
        summary: 'Allow it',
        detail: { server: { name: 'mine' }, name: 'mine', hub: 'h' },
        requestedBy: 'token:olive too',
        requesterId: olive,
      },
      { system: true }
    );

    const same = await post(
      tokens.owner ?? '',
      `/approvals/${own.ref}/approve`
    );
    const other = await post(tokens.owner ?? '', `/approvals/${ref}/approve`);

    assert.equal(same.status, 403, JSON.stringify(same.body));
    assert.equal(other.status, 200, JSON.stringify(other.body));
  });

  it('approves no server in bulk with a review choice', async () => {
    const ref = await catalogRequest('mcp-server');
    const session = await ownerSession(d, olive);
    const body = { ids: [ref], action: 'review', reviewChoice: 'another' };

    const signedIn = await session.post('/approvals/bulk-decide', body);
    const token = await post(
      tokens.owner ?? '',
      '/approvals/bulk-decide',
      body
    );

    for (const answer of [signedIn, token]) {
      assert.deepEqual(answer.body.decided, [], JSON.stringify(answer.body));
      // The rule of the service, as for one approval.
      assert.match(answer.body.skipped[0].reason, /only to review loop/);
    }
    const open = await d.services.approvals.get(ref);
    assert.equal(open.state, 'pending');
  });

  it('asks a session without a fresh passkey to confirm', async () => {
    const ref = await catalogRequest('unsigned-skill');
    const session = await ownerSession(d, olive);
    await ageSessions(d, 11 * MINUTE_MS);

    const answer = await session.post(`/approvals/${ref}/approve`, {});

    assert.equal(answer.body.error.code, 'E_CONFIRM');
  });
});

it('lets a token of somebody who approves for the server upgrade it', async () => {
  const sam = await d.services.people.create({
    name: 'Sam',
    roles: ['approver'],
  });
  const token = await personToken(sam.id, 'sam', ['approve']);
  const { ref } = await d.services.approvals.create(
    {
      kind: 'updates.system',
      summary: 'Upgrade',
      detail: { node: 'local', packages: [] },
      requestedBy: 'olive',
      requesterId: olive,
    },
    { system: true }
  );

  const answer = await post(token, `/approvals/${ref}/approve`);

  assert.equal(answer.status, 200, JSON.stringify(answer.body));
});

it('leaves an action nobody knows to an owner with a passkey', async () => {
  const filed = await d.services.approvals.createDecision(
    {
      title: 'Choose',
      context: 'Something new.',
      work_ref: jobId,
      expires_in: 600,
      options: [
        { label: 'Do it', consequence: 'It happens.' },
        { label: 'Wait', consequence: 'Nothing happens.' },
      ],
    },
    { by: 'token:orchestrator' }
  );
  const [doIt, wait] = /** @type {any} */ (filed.detail).options;
  await withStore(d, store =>
    store.run('UPDATE approvals SET detail = ? WHERE id = ?', [
      JSON.stringify({
        ...filed.detail,
        options: [{ ...doIt, action: { type: 'delete_everything' } }, wait],
      }),
      filed.id,
    ])
  );
  const path = `/approvals/${filed.ref}/choose`;
  const body = { option: 'Do it' };
  const member = await signIn(d, writer);
  const steers = await d.httpFetch(`/api/v1${path}`, {
    method: 'POST',
    headers: { ...member.headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(steers.status, 403);
  const token = await post(tokens.owner ?? '', path, body);
  assert.equal(token.status, 403, JSON.stringify(token.body));

  const session = await ownerSession(d, olive);
  await ageSessions(d, 11 * MINUTE_MS);
  const early = await session.post(path, body);
  assert.equal(early.body.error.code, 'E_CONFIRM');
  await session.confirm();
  const answer = await session.post(path, body);

  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.answered.how, 'passkey');
});

it('gives a gate no yes that does not stand', async () => {
  const waiting = post(tokens.orchestrator ?? '', '/approvals?wait=30', {
    kind: 'gate',
    summary: 'Push by force',
    detail: { command: 'git push --force' },
  });
  /** @type {Approval | undefined} */
  let asked;
  while (!asked) {
    await sleep(20);
    const pending = await d.services.approvals.pending();
    asked = pending.find(item => item.summary === 'Push by force');
  }
  await withStore(d, store =>
    store.run(
      `UPDATE approvals SET state = 'approved', answered = '{"how":"mcp"}' WHERE id = ?`,
      [asked?.id ?? '']
    )
  );

  const answer = await waiting;

  assert.equal(answer.status, 403, JSON.stringify(answer.body));
});

/**
 * @param {Awaited<ReturnType<typeof createTestServices>>} t - Services
 * @param {string} kind - Its kind
 * @param {string | null} answered - The stored record
 * @returns {Promise<boolean>} Whether it still counts
 */
const stands = async (t, kind, answered) => {
  const { approvals } = t.services;
  const filed = await approvals.create(
    { kind, summary: kind, requestedBy: 'vespiary' },
    { system: true }
  );
  await t.store.run(
    "UPDATE approvals SET state = 'approved', answered = ? WHERE id = ?",
    [answered, filed.id]
  );
  const approval = await approvals.get(filed.id);

  return approvals.answerStands(approval).ok;
};

for (const driver of DRIVERS) {
  describe(`a recorded yes (${driver})`, () => {
    it('counts by the way it arrived', async () => {
      await using t = await createTestServices({ driver });

      const cases = await Promise.all([
        stands(t, 'runner.job', null),
        stands(t, 'gate.owner', null),
        stands(t, 'packages.install', null),
        stands(t, 'gate.owner', '{"how":"session"}'),
        stands(t, 'gate.owner', '{"how":"token"}'),
        stands(t, 'runner.job', '{"how":"mcp"}'),
        stands(t, 'unsigned-skill', '{"how":"token"}'),
      ]);

      assert.deepEqual(cases, [true, true, false, false, false, false, true]);
    });

    it('is not one before the answer', async () => {
      await using t = await createTestServices({ driver });
      const { approvals } = t.services;
      const pending = await approvals.create({
        kind: 'git.push',
        summary: 'x',
        requestedBy: 'job',
      });

      const answer = approvals.answerStands(pending);

      assert.equal(answer.ok, false);
    });
  });

  describe(`what a token saved in the catalog (${driver})`, () => {
    const metadata = {
      name: 'manual',
      publisher: 'Example',
      description: 'Docs',
      tags: ['docs'],
      version: 'v1',
    };
    const server = serverSchema.parse({
      ...metadata,
      global: true,
      projects: {},
      jobs: {},
      transport: 'stdio',
      command: 'manual',
      args: [],
      env: {},
      tools: [{ name: 'read', description: 'Read the manual' }],
    });
    const skill = {
      ...metadata,
      files: { 'SKILL.md': '# Manual' },
      checksum: '',
    };
    skill.checksum = hash('sha256', payload(skill));
    const hub = { name: 'mirror', url: 'offline', trustUnsigned: true };

    for (const what of ['server', 'skill']) {
      it(`cannot be approved by its own person's programs: a ${what}`, async () => {
        await using t = await createTestServices({ driver });
        const { approvals, people, tokens: made } = t.services;
        const ana = await people.create({ name: 'Ana', roles: ['owner'] });
        const rui = await people.create({ name: 'Rui', roles: ['owner'] });
        /**
         * @param {string} personId - Its person
         * @returns {Promise<{ id: string }>} A token that can do everything
         */
        const token = personId =>
          made.createFor({ personId, label: 'cli', permissions: ['owner'] });
        const first = await token(ana.id);
        const sibling = await token(ana.id);
        const other = await token(rui.id);
        let saved = 0;
        /**
         * @param {string} requester - The token that asks
         * @returns {Promise<string>} The approval it files
         */
        const file = async requester => {
          // A new name each time, so that each asks anew.
          const name = what === 'server' ? `server-${++saved}` : skill.name;

          if (what === 'server') {
            await changeCatalog(
              t.services,
              { action: 'save', server: { ...server, name } },
              undefined,
              requester
            );
          } else {
            await changeCatalog(t.services, { action: 'hub', hub });
            await changeCatalog(t.services, {
              action: 'import',
              name: hub.name,
              bundle: packIndex(JSON.stringify([skill])),
            });
            await changeCatalog(
              t.services,
              {
                action: 'install',
                name,
                checksum: skill.checksum,
                hub: hub.name,
              },
              undefined,
              requester
            );
          }
          const catalog = await readCatalog(t.services);
          const entry =
            what === 'server' ? catalog?.servers[name] : catalog?.skills[name];

          return String(entry?.approvalId);
        };
        /**
         * @param {string} ref - The approval
         * @param {string} principal - Who answers
         * @param {string} via - How
         * @returns {Promise<Approval>} The decision
         */
        const approve = (ref, principal, via) =>
          approvals.decide(ref, {
            approve: true,
            by: 'owner',
            principal,
            via,
            roles: ['owner'],
            freshPasskey: via === 'web',
          });
        const ref = await file(first.id);
        await assert.rejects(approve(ref, first.id, 'token'), /own approvals/);
        await assert.rejects(approve(ref, sibling.id, 'token'), /another of/);
        const inPerson = await approve(ref, ana.id, 'web');
        assert.equal(inPerson.state, 'approved');
        if (what === 'server') {
          const again = await file(first.id);
          const second = await approve(again, other.id, 'token');
          assert.equal(second.state, 'approved');
        }
      });
    }
  });
}
