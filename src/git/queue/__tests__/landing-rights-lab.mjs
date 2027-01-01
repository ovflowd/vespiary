import assert from 'node:assert/strict';

import { answerDecision } from '#api/routes/approval-batch.mjs';
import { MINUTE_MS } from '#core/constants.mjs';
import { appKey } from '#test/app-key.mjs';
import { createFakeHost } from '#test/fake-git-host.mjs';
import { addOwner } from '#test/services.mjs';

import { requiredCheckReader } from '../../required-reader.mjs';
import { control } from '../control.mjs';
import { processProject } from '../processor.mjs';
import { targetOf } from './merge-repo.mjs';
import { activateGrant, entriesOf, lab, submitAll } from './queue-lab.mjs';

/** @import { FakeRoute } from '#test/fake-git-host.mjs' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { Lab } from './queue-lab.mjs' */
/** @import { Entry } from '../merge.mjs' */

/** @typedef {Lab & {ids:Record<string,string>}} Queued */

export const ADA = 'person:ada';

export const WAITS = /^The standing approval waits for the required checks of /;

export const ASKS = /^The standing approval does not apply/;

/** Checked work under the standing approval of Ada, an owner who is not the
 * only one.
 * @param {TestServices} t - Services
 * @param {string[]} [names] - One entry each
 * @param {object} [policy] - Queue settings
 * @returns {Promise<Queued>} The queue */
export const queued = async (t, names = ['one'], policy = {}) => {
  const repo = await lab(t, policy);
  await addOwner(t, 'ada');
  const ids = await submitAll(repo, names);
  const { approvalMode } = /** @type {{approvalMode?:string}} */ (policy);
  if (approvalMode !== 'per-entry') {
    await activateGrant(repo, ADA);
  }
  return { ...repo, ids };
};

/** Run some leader passes and their workers, however far that gets.
 * @param {Lab} repo - Fixture
 * @param {number} [count] - Passes */
export const passes = async (repo, count = 8) => {
  for (let i = 0; i < count; i++) {
    await processProject(repo.ctx, repo.p);
    await repo.serve();
  }
};

/** @param {Queued} repo - Fixture
 * @param {string} [name] - Which entry
 * @returns {Promise<Entry>} Its entry */
export const entry = async (repo, name = 'one') => {
  const entries = await entriesOf(repo);
  const found = entries.get(repo.ids[name]);
  assert.ok(found);
  return found;
};

/** @param {Lab} repo - Fixture
 * @returns {Promise<string>} The commit the target holds */
export const main = ({ t, run }) => targetOf(t.paths.home, run);

/** @param {Lab} repo - Fixture
 * @returns {Promise<number>} Landing requests that wait for an answer */
export const open = async ({ t }) => {
  const pending = await t.services.approvals.pending();
  return pending.length;
};

/** @param {Queued} repo - Fixture
 * @param {string} actor - Who approves in the queue
 * @param {string} [name] - Which entry */
export const approve = async (repo, actor, name = 'one') => {
  const { id, base: expected, candidate } = await entry(repo, name);
  const input = /** @type {const} */ ({ action: 'approve', id });
  await control(repo.ctx, { ...input, expected, candidate }, actor, true);
};

/** Move the target from outside, and let the queue build the work again, which
 * it starts after a short delay.
 * @param {Queued} repo - Fixture */
export const moveTarget = async repo => {
  await repo.work('switch', '-qfC', 'other', 'target');
  await repo.commit('moved', { moved: 'moved\n' });
  await repo.publish('HEAD');
  await passes(repo, 2);
  repo.t.clock.advance(MINUTE_MS);
  await passes(repo);
};

/** @param {Lab} repo - Fixture
 * @returns {Promise<any[]>} The requests that wait for an answer */
export const openRequests = ({ t }) => t.services.approvals.pending();

/** Answer the one open request as a signed-in person does on the dashboard.
 * @param {Queued} repo - Fixture
 * @param {string} id - Person
 * @param {string} option - Their choice
 * @param {string} [name] - Entry it is about */
export const choose = async (repo, id, option, name = 'one') => {
  const { t, ctx } = repo;
  const { decisionRef } = await entry(repo, name);
  const request = await t.services.approvals.get(String(decisionRef));
  const signedIn = `key-${id}-${t.clock.now()}`;
  await t.services.webSessions.addCredential({
    id: signedIn,
    userLabel: 'Laptop',
    personId: id,
    publicKey: Buffer.from('key'),
  });
  t.clock.advance(1);
  const roles = /** @type {['owner']} */ (['owner']);
  await answerDecision(
    /** @type {any} */ (ctx),
    {
      role: 'admin',
      actor: 'passkey:Laptop',
      via: 'web',
      authenticatedAt: t.clock.now(),
      confirmedUntil: t.clock.now() + 600000,
      credentialId: signedIn,
      confirmedWith: signedIn,
      personId: id,
      personRoles: roles,
      personPermissions: null,
    },
    request,
    { option }
  );
};

export const LAND = 'Land tested commit';

export const PARK = 'Keep parked';

/** Checked work whose standing approval has waited long enough to ask.
 * @param {TestServices} t - Services
 * @param {string[]} [names] - One entry each
 * @param {object} [policy] - Queue settings
 * @returns {Promise<Queued & {checks:{pass:boolean}}>} The queue, and its checks */
export const longWait = async (t, names = ['one'], policy = {}) => {
  const repo = await queued(t, names, policy);
  const checks = { pass: false };
  repo.hooks.required = async () => checks.pass;
  await passes(repo);
  t.clock.advance(31 * MINUTE_MS);
  await passes(repo, 3);
  return { ...repo, checks };
};

/** One for all tests of a file, because making it is slow.
 * @type {string|undefined} */
let appSecret;

/** A GitHub repository whose branch rule and check results a test sets, read by
 * the real reader. The queue's own remote stays a folder.
 * @param {Lab} repo - Fixture
 * @returns {Promise<{ answer: { total: number | undefined; status: number; message: string; rules: unknown[]; build?: boolean; checks: { context: string; app_id: null; }[]; conclusion: string | null | undefined; }; asked: () => string[]; }>}
 */
export const github = async repo => {
  const { projects, git } = repo.t.services;
  const project = await projects.create({
    name: 'web',
    sourceKind: 'git',
    source: 'https://github.com/acme/web.git',
  });
  appSecret ??= appKey();
  await git.createAccount({
    label: 'app',
    host: 'github.com',
    hostType: 'github',
    method: 'github-app',
    appId: '1',
    secret: appSecret,
    isDefault: true,
  });
  const answer = {
    /** @type {number|undefined} */
    total: undefined,
    status: 200,
    message: 'Branch not protected',
    /** @type {unknown[]} */
    rules: [],
    build: false,
    checks: [{ context: 'test', app_id: null }],
    /** @type {string|null|undefined} */
    conclusion: 'success',
  };
  const api = 'https://api.github.com';
  const base = `GET ${api}/repos/acme/web`;
  /** @type {Record<string,FakeRoute>} */
  const routes = {
    [`${base}/installation`]: () => ({ body: { id: 7 } }),
    [`POST ${api}/app/installations/7/access_tokens`]: () => ({
      status: 201,
      body: { token: 'ghs_checks' },
    }),
    [`${base}/branches/main/protection/required_status_checks`]: () => ({
      status: answer.status,
      body:
        answer.status === 200
          ? { checks: answer.checks }
          : { message: answer.message },
    }),
    [`${base}/rules/branches/main`]: () => ({ body: answer.rules }),
    [`${base}/commits/SHA/check-runs`]: () => ({
      body: {
        total_count: answer.total,
        check_runs:
          answer.conclusion === undefined
            ? []
            : [
                {
                  name: 'test',
                  app: { id: 1 },
                  conclusion: answer.conclusion,
                },
              ],
      },
    }),
    [`${base}/commits/SHA/status`]: () => ({
      body: {
        statuses: answer.build ? [{ context: 'build', state: 'success' }] : [],
      },
    }),
  };
  const host = createFakeHost(
    new Proxy(routes, {
      get: (all, key) => all[String(key).replace(/[a-f0-9]{40}/, 'SHA')],
    })
  );
  repo.ctx.requiredChecks = (ctx, _, branch) =>
    requiredCheckReader(ctx, project, branch, {
      fetch: host.fetch,
      now: repo.t.clock.now,
    });
  /** @returns {string[]} Commits whose check runs were read */
  const asked = () =>
    host.calls.flatMap(
      ({ url }) => /commits\/(\w+)\/check-runs/.exec(url)?.[1] ?? []
    );
  return { answer, asked };
};
