/** @import { ExecutorHarness } from '#test/types.d.ts' */
/** @import { Executor } from '../types.d.ts' */
/** @import { Account, Job } from '#services/models.d.ts' */

import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { accountHome } from '#providers/accounts.mjs';
import { loginKey, parseLogin } from '#providers/login-files.mjs';
import { getProvider } from '#providers/registry.mjs';
import {
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  waitForState,
} from '#test/executor.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

import { keepLoginsCurrent } from '../account-lending.mjs';
import { ACCOUNT_DIR } from '../constants.mjs';
import { claudeLogin } from './fixtures/logins.mjs';

/** @import { TestContext } from 'node:test' */
/** @import { ExecutorRuntime } from '../types.d.ts' */

const FILE = '.credentials.json';
const CLEARED = '{"claudeAiOauth":{"accessToken":"","refreshToken":""}}';

/**
 * A default install (no agent user) with one job, whose CLI runs in the
 * account's own home and is refused its login.
 *
 * @param {TestContext} t - Cleans up after itself
 * @returns {Promise<{ h: ExecutorHarness; executor: Executor; account: Account; own: string; login: (name: string, at?: number) => string; job: Job; refusals: { error: string; signedOut: boolean; }[]; refuse: (env: Record<string, string>) => Promise<void>; laterRuns: Record<string, string>[]; }>}
 */
const refusedJob = async t => {
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor();
  cleanupExecutors(t, h, executor);
  const { accounts, projects, queue } = h.services;
  const account = await reviewedAccount(h.services, {
    provider: 'claude',
    label: 'work',
    authKind: 'cli_login',
  });
  const own = join(accountHome(h.paths.home, account.id), FILE);
  await mkdir(dirname(own), { recursive: true, mode: 0o700 });
  /**
   * @param {string} name @param {number} [at]
   * @returns {string}
   */
  const login = (name, at) => claudeLogin(name, { at, now: h.clock.now() });
  await writeFile(own, login('first'));

  const lines = join(h.paths.home, 'stream.jsonl');
  const result =
    'Failed to authenticate: OAuth session expired and could not be refreshed';
  const refusal = { type: 'result', is_error: true, result };
  await writeFile(lines, `${JSON.stringify(refusal)}\n`);
  /**
   * @param {Record<string, string>} env - What else its CLI does
   * @returns {Promise<void>}
   */
  const refuse = env =>
    h.agentEnv({ FAKE_AGENT_LINES_FILE: lines, FAKE_AGENT_EXIT: '1', ...env });
  /** @type {Record<string, string>[]} */
  const laterRuns = [];
  /** @type {{ error: string, signedOut: boolean }[]} */
  const refusals = [];
  const fail = queue.fail.bind(queue);
  t.mock.method(
    queue,
    'fail',
    async (/** @type {Parameters<typeof fail>} */ ...args) => {
      const { reason } = await accounts.resolve('claude', {});
      refusals.push({ error: args[2].error, signedOut: Boolean(reason) });
      const env = laterRuns.shift();
      if (env) {
        await refuse(env);
      }
      return fail(...args);
    }
  );
  await projects.create({ name: 'demo', sourceKind: 'path', source });
  const job = await queue.enqueue(
    {
      project: 'demo',
      title: 'Direct',
      prompt: 'x',
      provider: 'claude',
      maxAttempts: 1,
    },
    { by: 'test' }
  );

  return { h, executor, account, own, login, job, refusals, refuse, laterRuns };
};

/**
 * The tick of an executor on which only a review of the account runs, whose CLI
 * renewed its copy of the login.
 *
 * @param {Awaited<ReturnType<typeof refusedJob>>} setup - The account
 * @param {string} renewed - What the review's copy holds
 * @returns {Promise<() => Promise<void>>}
 */
const tickWithReview = async ({ h, account, own }, renewed) => {
  const text = await readFile(own, 'utf8');
  const copy = join(h.paths.job('review').dir, ACCOUNT_DIR, FILE);
  await mkdir(dirname(copy), { recursive: true });
  await writeFile(copy, renewed);
  const given = parseLogin(text, getProvider('claude').storedLogin);
  const review = {
    id: 'review',
    pid: { pid: 1 },
    state: {
      job: { provider: 'claude' },
      phase: 'launched',
      lentLogin: { accountId: account.id, files: { [FILE]: loginKey(given) } },
    },
  };
  const runtime = /** @type {ExecutorRuntime} */ (
    /** @type {unknown} */ ({
      ctx: h.ctx,
      paths: h.paths,
      log: h.ctx.log,
      tracked: new Map([['review', review]]),
    })
  );

  return () => keepLoginsCurrent(runtime);
};

describe("a job in the account's own home that is refused its login", () => {
  it('runs again when a review renewed the login first, and the account stays signed in', async t => {
    const setup = await refusedJob(t);
    const { h, own, job, refusals } = setup;
    const pause = join(h.paths.home, 'pause');
    await writeFile(pause, '');
    await setup.refuse({
      FAKE_AGENT_LOGIN: CLEARED,
      FAKE_AGENT_PAUSE_FILE: pause,
    });
    setup.laterRuns.push({
      FAKE_AGENT_LOGIN: '',
      FAKE_AGENT_LINES_FILE: h.linesFile,
      FAKE_AGENT_EXIT: '0',
    });
    const renewed = setup.login('second', 5);
    const tick = await tickWithReview(setup, renewed);
    await setup.executor.start();
    await waitUntil(
      async () => {
        const text = await readFile(own, 'utf8');
        return text === CLEARED;
      },
      { what: "the job's CLI to clear the account's login" }
    );
    await tick();
    await rm(pause);
    const done = await waitForState(h.services, job.id, [
      'succeeded',
      'parked',
    ]);
    assert.equal(done.state, 'succeeded');
    assert.equal(done.attempts, 0);
    assert.equal(refusals.length, 1);
    assert.match(refusals[0].error, /^the account's login was renewed while/);
    assert.equal(refusals[0].signedOut, false);
    const text = await readFile(own, 'utf8');
    assert.deepEqual(JSON.parse(text), JSON.parse(renewed));
  });

  it('signs the account out when the login its own CLI renewed is refused again', async t => {
    const setup = await refusedJob(t);
    const { h, job, refusals } = setup;
    await setup.refuse({ FAKE_AGENT_LOGIN: setup.login('second', 5) });
    setup.laterRuns.push({ FAKE_AGENT_LOGIN: setup.login('third', 10) });
    await setup.executor.start();
    await waitUntil(() => refusals.length > 1, { what: 'the second refusal' });
    const [first, second] = refusals;
    assert.match(first.error, /^the account's login was renewed while/);
    assert.equal(first.signedOut, false);
    assert.match(second.error, /^the account is signed out: /);
    const account = await h.services.accounts.get(setup.account.id);
    assert.equal(account.lastErrorClass, 'auth');
    const waiting = await h.services.jobs.get(job.id);
    assert.equal(waiting.attempts, 0);
  });
});
