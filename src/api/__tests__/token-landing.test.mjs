import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { boxesShownFor } from '#access/catalogue.mjs';
import { landingDecision } from '#git/queue/landing-decision.mjs';
import { policyFor } from '#git/queue/policy.mjs';
import { readLane, saveLane } from '#git/queue/state.mjs';
import { approver } from '#git/queue/tally.mjs';
import { openStore } from '#store/index.mjs';
import { allowToken } from '#test/allow-token.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { routeModules } from '#test/route-modules.mjs';
import { createTestSchema, DRIVERS, PG_URL } from '#test/stores.mjs';

import { testSession } from '../auth/__tests__/session-case.mjs';

/** @import { Entry } from '#git/queue/merge.mjs' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { TokenPermission } from '#services/types.d.ts' */
/** @typedef {(method: 'GET'|'POST', path: string, body?: unknown) => Promise<{ status: number, body: any }>} Caller */

const LAND = 'Land tested commit';
const BASE = 'c'.repeat(40);
const MINE = /You queued this work or asked for it/;

/** @type {TestDaemon} */
let d;
let project = '';
let dana = '';
let olga = '';
/** @type {Caller} */
let session;
/** @type {Parameters<typeof openStore>[0]} */
let database;
let commits = 0;

/** @param {Record<string,string>} headers - Who calls
 * @returns {Caller} Sends a request */
const callerOf = headers => async (method, path, body) => {
  const response = await d.httpFetch(`/api/v1${path}`, {
    method,
    headers: {
      ...headers,
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

/** @param {string} tokenId - Allowed from here, in whichever database runs */
const allow = async tokenId => {
  const store = openStore(database);

  try {
    await allowToken(store, tokenId);
  } finally {
    await store.close();
  }
};

/** @param {readonly TokenPermission[]} permissions - Its list
 * @param {string} [personId] - Whose
 * @returns {Promise<{ id: string, api: Caller }>} A new token */
const token = async (permissions, personId = dana) => {
  const made = await d.services.tokens.createFor({
    personId,
    label: 'phone',
    permissions: [...permissions],
  });
  await allow(made.id);
  const api = callerOf({ authorization: `Bearer ${made.token}` });
  return { id: made.id, api };
};

/** @returns {Promise<{ id: string, api: Caller }>} One of Dana's that may land */
const lander = () => token(['approve', 'steer']);

/** @param {string} [by] - Who queued it, else another person than Dana
 * @returns {Promise<string>} A job */
const job = async (by = `person:${olga}`) => {
  const made = await d.services.queue.enqueue(
    { project, title: 'Reviewed work', prompt: 'p' },
    { by }
  );
  return made.id;
};

/** Checked work that waits for its landing decision.
 * @param {string} id - Its job
 * @returns {Promise<{ decision: string, candidate: string }>} What to answer */
const waiting = async id => {
  const { ctx } = d.daemon;
  const found = await d.services.projects.get(project);
  const stored = await readLane(ctx, found);
  const candidate = String(++commits).padStart(40, 'b');
  /** @type {Entry} */
  const entry = {
    id,
    head: candidate,
    candidate,
    checkedHead: candidate,
    checkedBase: BASE,
    base: BASE,
    reviewedAt: Date.now(),
    review: 'review',
    priority: 0,
    depends: [],
    state: 'needs decision',
    requester: 'cli',
    author: 'cli',
  };
  const lane = { ...stored, entries: [...stored.entries, entry] };
  await landingDecision(ctx, lane, entry);
  await saveLane(ctx, stored, lane);
  return { decision: String(entry.decisionRef), candidate };
};

/** The leader's next look at an entry.
 * @param {string} id - Its job
 * @returns {Promise<{ entry: Entry, who: string|undefined }>} It, and who
 * approves it as it stands */
const judged = async id => {
  const { ctx } = d.daemon;
  const found = await d.services.projects.get(project);
  const stored = await readLane(ctx, found);
  const lane = structuredClone(stored);
  const entry = lane.entries.find(item => item.id === id);
  assert.ok(entry);
  await landingDecision(ctx, lane, entry);
  await saveLane(ctx, stored, lane);
  const policy = await policyFor(ctx, found);
  const who = await approver(ctx, lane, entry, policy);
  return { entry, who };
};

/** @param {Caller} api - Who
 * @param {string} decision - Which request
 * @returns {Promise<{ status: number, body: any }>} Their yes */
const choose = (api, decision) =>
  api('POST', `/approvals/${decision}/choose`, { option: LAND });

/** @param {Caller} api - Who
 * @param {string} id - Work
 * @param {string} candidate - Which commit
 * @returns {Promise<{ status: number, body: any }>} Their yes in the queue */
const approve = (api, id, candidate) =>
  api('POST', '/merge-queue', {
    action: 'approve',
    id,
    expected: BASE,
    candidate,
  });

/** @param {Caller} api - Who
 * @param {string} id - Work to stop and put back in the queue
 * @param {'retry'|'resume'} [how] - As which */
const requeue = async (api, id, how = 'retry') => {
  for (const action of ['cancel', how]) {
    const answer = await api('POST', `/jobs/${id}/${action}`, {});
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  }
};

/** @param {Caller} api - Who
 * @param {string} id - Work both ways in must refuse
 * @param {RegExp} why - With what */
const refused = async (api, id, why) => {
  const { decision, candidate } = await waiting(id);
  const chosen = await choose(api, decision);
  const queued = await approve(api, id, candidate);
  for (const answer of [chosen, queued]) {
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.match(answer.body.error.message, why);
  }
  const { who } = await judged(id);
  assert.equal(who, undefined);
};

/** @param {string} driver - Which database
 * @param {AsyncDisposableStack} resources - What to clean up */
const start = async (driver, resources) => {
  let env;
  if (driver === 'postgres') {
    const schema = await createTestSchema(String(PG_URL));
    resources.use(schema);
    env = { VESPIARY_STORE_URL: schema.url };
  }
  d = await startTestDaemon({ modules: routeModules(), env });
  resources.defer(() => d.stop());
  database = env
    ? { driver: 'postgres', url: env.VESPIARY_STORE_URL }
    : { driver: 'sqlite', path: d.daemon.ctx.paths.db };
  const made = await d.services.projects.create({
    name: 'app',
    sourceKind: 'git',
    source: 'https://example.test/owner/app.git',
    defaultBranch: 'main',
    pushBranches: true,
    providerOverrides: { mergeQueue: { enabled: true } },
  });
  project = made.id;
  ({ id: olga } = await d.services.people.create({
    name: 'Olga',
    roles: ['owner'],
  }));
  ({ id: dana } = await d.services.people.create({
    name: 'Dana',
    groups: [{ group: 'developer', projects: [project] }],
  }));
  const signedIn = await testSession(d.services, {
    credentialId: 'dana-laptop',
    personId: dana,
    userLabel: 'Laptop',
  });
  const origins = [new URL(d.url).origin];
  await d.services.settings.update('dashboard', { origins });
  session = callerOf({ ...signedIn.headers, origin: origins[0] });
};

/** Each test starts with an empty queue. */
const emptyQueue = async () => {
  const found = await d.services.projects.get(project);
  const stored = await readLane(d.daemon.ctx, found);
  await saveLane(d.daemon.ctx, stored, { ...stored, entries: [] });
};

const approving = () => {
  it('answers the request as its person, who is told, until it is revoked', async () => {
    const mine = await lander();
    const id = await job();
    const { decision } = await waiting(id);
    const answered = await choose(mine.api, decision);
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    assert.equal(answered.body.answered.how, 'token');

    const counted = await judged(id);
    assert.equal(counted.who, `person:${dana}`);
    assert.equal(counted.entry.approved, `person:${dana}`);
    // An older member knows no passkey of this name, so does not count it.
    assert.deepEqual(
      counted.entry.approvals?.map(given => given.passkey),
      [`token:${mine.id}`]
    );
    const inbox = await session('GET', '/notifications?limit=500');
    assert.match(
      JSON.stringify(inbox.body),
      new RegExp(`Your token .phone. approved a landing.*${id}`)
    );

    await d.services.tokens.revoke(mine.id);
    const revoked = await judged(id);
    assert.equal(revoked.who, undefined);
  });

  it('approves the named candidate in the queue, and the audit log names it', async () => {
    const mine = await lander();
    const id = await job();
    const { candidate } = await waiting(id);
    const other = await approve(mine.api, id, 'd'.repeat(40));
    assert.equal(other.status, 409, JSON.stringify(other.body));

    const approved = await approve(mine.api, id, candidate);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const counted = await judged(id);
    assert.equal(counted.who, `person:${dana}`);
    const [record] = await d.services.audit.list({ action: 'merge.approve' });
    assert.equal(record.tokenId, mine.id);
    const inbox = await session('GET', '/notifications?limit=500');
    assert.match(
      JSON.stringify(inbox.body),
      new RegExp(`approved a landing.*${id}`)
    );

    const another = await lander();
    const again = await approve(another.api, id, candidate);
    assert.equal(again.status, 409, JSON.stringify(again.body));
    assert.match(again.body.error.message, /approved this already/);
  });

  it('keeps counting once the token has expired', async () => {
    const mine = await lander();
    const id = await job();
    const { decision } = await waiting(id);
    const answered = await choose(mine.api, decision);
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    const store = openStore(d.daemon.ctx.config.store);
    await store.run('UPDATE api_tokens SET expires_at = ? WHERE id = ?', [
      Date.now() - 1000,
      mine.id,
    ]);
    await store.close();
    const { who } = await judged(id);
    assert.equal(who, `person:${dana}`);
  });

  it('stops counting once an expired owner token outlives the role', async () => {
    const { id: erik } = await d.services.people.create({
      name: `Erik ${Date.now()}`,
      roles: ['owner'],
    });
    const mine = await token(['owner'], erik);
    const id = await job();
    const { decision } = await waiting(id);
    const answered = await choose(mine.api, decision);
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    const store = openStore(d.daemon.ctx.config.store);
    await store.run('UPDATE api_tokens SET expires_at = ? WHERE id = ?', [
      Date.now() - 1000,
      mine.id,
    ]);
    await store.close();
    // Still allowed to approve landings, no longer an owner.
    await d.services.people.update(erik, {
      groups: [{ group: 'developer', projects: [project] }],
    });
    const { who } = await judged(id);
    assert.equal(who, undefined);
    const other = await job();
    const plain = await token(['approve', 'steer'], erik);
    const { decision: asked } = await waiting(other);
    const still = await choose(plain.api, asked);
    assert.equal(still.status, 200, JSON.stringify(still.body));
  });

  it('stops counting once its person asks for the work', async () => {
    const mine = await lander();
    const id = await job();
    const { decision } = await waiting(id);
    const answered = await choose(mine.api, decision);
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    await requeue(session, id);
    const { who } = await judged(id);
    assert.equal(who, undefined);
  });

  it('covers what the orchestrator queued, also once its token is pruned', async () => {
    const agent = await d.services.tokens.create({
      label: 'orchestrator',
      role: 'orchestrator',
      scope: 'orchestrator',
    });
    const api = callerOf({ authorization: `Bearer ${agent.token}` });
    const ids = [];
    for (const title of ['First', 'Second']) {
      const made = await api('POST', '/queue', {
        project: 'app',
        title,
        prompt: 'p',
      });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      ids.push(made.body.id);
    }
    const [first, second] = ids;
    const mine = await lander();
    const held = await waiting(first);
    const answered = await choose(mine.api, held.decision);
    assert.equal(answered.status, 200, JSON.stringify(answered.body));

    await d.services.tokens.revokeScope('orchestrator');
    await d.services.tokens.prune();
    const counted = await judged(first);
    assert.equal(counted.who, `person:${dana}`);
    const later = await waiting(second);
    const next = await choose(mine.api, later.decision);
    assert.equal(next.status, 200, JSON.stringify(next.body));
  });
};

const never = () => {
  it('work its person queued or wrote', async () => {
    const mine = await lander();
    const id = await job(`person:${dana}`);
    await refused(mine.api, id, MINE);
  });

  it('work another token of its person queued', async () => {
    const script = await token(['queue']);
    const queued = await script.api('POST', '/queue', {
      project: 'app',
      title: 'Work',
      prompt: 'p',
    });
    assert.equal(queued.status, 201, JSON.stringify(queued.body));
    const mine = await lander();
    await refused(mine.api, queued.body.id, MINE);
  });

  it('work that follows what its person asked for', async () => {
    const first = await job(`person:${dana}`);
    const later = await job(`job:${first}`);
    const mine = await lander();
    await refused(mine.api, later, MINE);
  });

  it('work a token of its person ran again', async () => {
    const script = await token(['queue', 'approve', 'steer']);
    const id = await job();
    await requeue(script.api, id);
    const mine = await lander();
    await refused(mine.api, id, MINE);
  });

  it('work its person resumed on the dashboard', async () => {
    const id = await job();
    await requeue(session, id, 'resume');
    const mine = await lander();
    await refused(mine.api, id, MINE);
  });

  it('work queued or run again with the CLI on the server', async () => {
    const mine = await lander();
    const queued = await job('cli');
    await refused(mine.api, queued, /Nobody can tell who asked/);
    await emptyQueue();
    const rerun = await job();
    await d.services.queue.cancel(rerun, { by: 'vespiary' });
    await d.services.queue.retry(rerun, { by: 'cli' });
    await refused(mine.api, rerun, /Nobody can tell who asked/);
  });

  it('work nobody can tell who asked for', async () => {
    const mine = await lander();
    const lost = await job('job:j_gone');
    await refused(mine.api, lost, /Nobody can tell who asked/);
  });

  it('what its person turned down', async () => {
    const id = await job();
    const { decision } = await waiting(id);
    const no = await session('POST', `/approvals/${decision}/choose`, {
      option: 'Keep parked',
    });
    assert.equal(no.status, 200, JSON.stringify(no.body));
    const mine = await lander();
    const { entry } = await judged(id);
    const answer = await approve(mine.api, id, String(entry.candidate));
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.match(answer.body.error.message, /You turned this down/);
  });

  it('and says so in the list beforehand', async () => {
    const ownJob = await job(`person:${dana}`);
    const own = await waiting(ownJob);
    const otherJob = await job();
    const other = await waiting(otherJob);
    const mine = await lander();
    const listed = await mine.api('GET', '/approvals?state=pending');
    const denied = new Map(
      listed.body.approvals.map(
        (/** @type {{ref:string,landingDenied?:string}} */ row) => [
          row.ref,
          row.landingDenied,
        ]
      )
    );
    assert.match(String(denied.get(own.decision)), MINE);
    assert.equal(denied.get(other.decision), undefined);
  });
};

const gains = () => {
  it('a token without the list, the right or a person approves nothing', async () => {
    const steers = await token(['steer']);
    const signedIn = await d.services.tokens.createOAuth({
      label: 'client',
      clientId: 'client',
      ttl: 3_600_000,
      personId: dana,
      permissions: ['approve', 'steer'],
    });
    const role = await d.services.tokens.create({
      label: 'old',
      role: 'admin',
    });
    await allow(role.id);
    const client = callerOf({ authorization: `Bearer ${signedIn.token}` });
    const clientJob = await job();
    const waits = await waiting(clientJob);
    const mcp = await choose(client, waits.decision);
    assert.equal(mcp.status, 401, JSON.stringify(mcp.body));
    for (const api of [
      steers.api,
      callerOf({ authorization: `Bearer ${role.token}` }),
    ]) {
      const id = await job();
      const { decision, candidate } = await waiting(id);
      const chosen = await choose(api, decision);
      const queued = await approve(api, id, candidate);
      for (const answer of [chosen, queued]) {
        assert.equal(answer.status, 403, JSON.stringify(answer.body));
      }
      const { who } = await judged(id);
      assert.equal(who, undefined);
    }
  });

  it('what else takes a passkey still does', async () => {
    const owner = await d.services.people.get('Olga');
    const all = await token(['owner'], owner.id);
    const id = await job(`person:${dana}`);
    const { decision } = await waiting(id);
    for (const [path, body] of /** @type {const} */ ([
      ['/merge-queue', { action: 'grant', id: project }],
      ['/merge-queue', { action: 'withdraw-rejection', id }],
      ['/approvals/bulk-approve', { ids: [decision] }],
    ])) {
      const answer = await all.api('POST', path, body);
      assert.equal(answer.status, 403, `${path}: ${answer.status}`);
    }
    const together = await all.api('POST', '/approvals/bulk-decide', {
      ids: [decision],
      action: 'land',
    });
    assert.deepEqual(together.body.decided, [decision], 'many at once');
  });
};

/** @param {string[]} access - Its switches
 * @returns {Promise<{ id: string, api: Caller }>} A narrowed token of Dana's */
const narrowed = async access => {
  const made = await d.services.tokens.createFor({
    personId: dana,
    label: 'switches',
    access,
  });
  await allow(made.id);
  const api = callerOf({ authorization: `Bearer ${made.token}` });
  return { id: made.id, api };
};

const BOTH = ['approvals:write', 'jobs:write'];

const switched = () => {
  it('approves no landing without the Landings switch', async () => {
    const mine = await narrowed([...BOTH, 'queue:write']);

    const id = await job();

    await refused(mine.api, id, /A token approves a landing only if/);
  });

  it('approves one both ways with it, until the switch goes off', async () => {
    for (const way of /** @type {const} */ (['choose', 'queue'])) {
      const mine = await narrowed([...BOTH, 'landings:write']);
      const id = await job();
      const { decision, candidate } = await waiting(id);
      const answered = await (way === 'choose'
        ? choose(mine.api, decision)
        : approve(mine.api, id, candidate));

      assert.equal(answered.status, 200, JSON.stringify(answered.body));
      const counted = await judged(id);
      assert.equal(counted.who, `person:${dana}`, way);

      await d.services.tokens.edit({ id: mine.id, access: BOTH });
      const recounted = await judged(id);
      assert.equal(recounted.who, undefined, way);
      await emptyQueue();
    }
  });

  it('still lands what a token with a list may, saved unchanged', async () => {
    const mine = await lander();
    const person = await d.services.people.get(dana, { idOnly: true });

    await d.services.tokens.edit({
      id: mine.id,
      access: boxesShownFor(person, ['approve', 'steer']),
    });
    const id = await job();
    const held = await waiting(id);
    const answered = await choose(mine.api, held.decision);

    assert.equal(answered.status, 200, JSON.stringify(answered.body));
  });

  it('accepts no findings of a review without the switch', async () => {
    const mine = await narrowed(BOTH);
    const jobId = await job();
    const request = await d.services.approvals.create(
      {
        kind: 'approval',
        summary: 'Stuck',
        requestedBy: 'review-autopilot',
        jobId,
      },
      { system: true }
    );

    await assert.rejects(
      d.services.approvals.decide(request.ref, {
        approve: true,
        reviewChoice: 'land',
        by: 'token:switches',
        principal: mine.id,
        via: 'token',
        roles: [],
        lent: BOTH,
      }),
      /its Landings switch is off/
    );
  });
};

for (const driver of DRIVERS) {
  describe(`tokens and landings (${driver})`, () => {
    const resources = new AsyncDisposableStack();
    before(() => start(driver, resources));
    beforeEach(emptyQueue);
    after(() => resources.disposeAsync());

    describe('a token that approves a landing', approving);
    describe('what a token never approves', never);
    describe('what no token gains', gains);
    describe('a token with switches', switched);
  });
}
