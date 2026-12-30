import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { forbidden } from '#core/errors.mjs';
import { pathExists } from '#core/file-entry.mjs';
import { readJson } from '#core/fs.mjs';
import { createLogger } from '#core/logger.mjs';
import { VERSION } from '#core/version.mjs';
import { claudeLogin } from '#executor/__tests__/fixtures/logins.mjs';
import { selectAccount } from '#executor/account-lending.mjs';
import { AccountHoldError } from '#executor/errors.mjs';
import { stateFile } from '#executor/state.mjs';
import { accountHome } from '#providers/accounts.mjs';
import { registerLoginSessions } from '#providers/primary-logins.mjs';
import { accountReasons } from '#services/queue/availability.mjs';
import { isolatedExecutor } from '#test/agent-launcher.mjs';
import {
  createExecutorHarness,
  createSourceRepo,
  waitForState,
} from '#test/executor.mjs';
import { useFixtureUmask } from '#test/host.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { termsOffer } from '../lease-terms.mjs';
import { rulesState } from '../primary-rules.mjs';
import { createSatelliteAgent } from '../satellite.mjs';

/** @import { ExecutorRuntime, TrackedJob } from '#executor/types.d.ts' */
/** @import { LoginSessions } from '#providers/login-sessions.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { TestServices } from '#test/types.d.ts' */
/** @import { RemoteQueueClient } from '../types.d.ts' */

const PRIMARY = 'a'.repeat(22);
const OTHER = 'b'.repeat(22);
const ID = 'ac_0team';

const terms = {
  version: TERMS.codex.version,
  person: 'Olive Owner',
  at: 42,
};

/** What a primary says of an account it has. */
const known = { label: 'team', weight: 1, enabled: true, terms };

/**
 * A satellite whose primary answers what the test says.
 *
 * @param {TestServices} t - Its services
 * @param {ModuleContext} [base] - Its context, if it runs jobs
 * @returns {Promise<{ ctx: ModuleContext; warnings: string[]; beatRaw: (answer: unknown, asked?: unknown) => Promise<any>; beat: (byId: Record<string, unknown>, primary?: string) => Promise<any>; refused(): Promise<void>; }>} The satellite's context, warnings and heartbeat.
 */
const satellite = async (t, base) => {
  await t.services.nodes.register({
    id: t.nodeId,
    name: 'node',
    role: 'satellite',
    version: VERSION,
  });
  /** @type {string[]} */
  const warnings = [];
  const log = Object.assign(createLogger({ level: 'silent' }), {
    child: () => log,
    warn: (/** @type {any[]} */ ...[{ problem, err }, message]) => {
      warnings.push(`${message}: ${problem ?? err?.message ?? ''}`);
    },
  });
  const ctx = /** @type {ModuleContext} */ (
    /** @type {unknown} */ ({
      ...base,
      nodeId: t.nodeId,
      log,
      config: {
        ...base?.config,
        cluster: {
          ...base?.config.cluster,
          mode: 'satellite',
          nodeName: 'node',
          nameFromHost: false,
          labels: [],
          capacity: 2,
        },
        executor: { ...base?.config.executor, agentUser: null },
      },
      services: t.services,
      paths: t.paths,
      clock: t.clock,
    })
  );
  /** @type {unknown} */
  let accounts;
  /** @type {unknown} */
  let rules;
  /** @type {any[]} */
  const beats = [];
  let removed = false;
  const assertKnown = () => {
    if (removed) {
      throw forbidden('this node was removed');
    }
  };
  const client = /** @type {RemoteQueueClient} */ (
    /** @type {unknown} */ ({
      baseUrl: 'https://primary.test',
      join: async () => {
        assertKnown();

        return { primary: { instance: 'in_1' } };
      },
      nodeHeartbeat: async (/** @type {any} */ { stats }) => {
        assertKnown();
        beats.push(stats);

        return { draining: false, accounts, rules };
      },
    })
  );
  const agent = createSatelliteAgent(ctx, { client });

  /**
   * One heartbeat.
   *
   * @param {unknown} answer - What its answer says of the node's accounts
   * @param {unknown} [asked] - The primary's rules
   * @returns {Promise<any>} What the node reported with it
   */
  const beatRaw = async (answer, asked) => {
    accounts = answer;
    rules = asked;
    const reached = await agent.runOnce();
    assert.ok(reached, warnings.join('\n'));

    return beats.at(-1);
  };

  return {
    ctx,
    warnings,
    beatRaw,
    /**
     * One heartbeat.
     *
     * @param {Record<string, unknown>} byId - What the primary says
     * @param {string} [primary] - Which one
     * @returns {Promise<any>} The outcome of the heartbeat.
     */
    beat: (byId, primary = PRIMARY) => beatRaw({ primary, byId }),
    /** One round of a node its primary removed. */
    async refused() {
      removed = true;
      const reached = await agent.runOnce();
      removed = false;
      assert.equal(reached, false);
    },
  };
};

/**
 * An account of the primary, signed in on the node.
 *
 * @param {TestServices} t - The node's services
 * @param {{ id?: string, label?: string, provider?: 'claude' | 'codex', login?: string, primary?: string }} [options]
 * - Which one, its login file and the primary it came from
 * @returns {Promise<string>} The account's id.
 */
const signedIn = async (t, options = {}) => {
  const { id = ID, label = 'team', provider = 'codex' } = options;
  const { login = '{"login":1}', primary = PRIMARY } = options;
  await t.services.accounts.create(
    { provider, label, authKind: 'cli_login' },
    { id }
  );
  await t.services.kv.set('primary-accounts', id, {
    at: 1,
    primary,
    off: false,
    problem: null,
  });
  await t.services.kv.set('integration.terms', `${provider}:${id}`, {
    ...terms,
    version: TERMS[provider].version,
  });
  const home = accountHome(t.paths.home, id);
  const file = provider === 'codex' ? 'auth.json' : '.credentials.json';
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(join(home, file), login);

  return join(home, file);
};

/**
 * @param {TestServices} t - The node's services @param {string} [id]
 * @returns {Promise<{ row: boolean; noted: boolean; folder: boolean; }>} What is left of the account.
 */
const kept = async (t, id = ID) => {
  const rows = await t.services.accounts.list();
  const noted = await t.services.kv.keys('primary-accounts');
  const folder = await pathExists(accountHome(t.paths.home, id));

  return {
    row: rows.some(row => row.id === id),
    noted: noted.includes(id),
    folder,
  };
};

/**
 * The node's sign-ins, as far as these tests need them.
 *
 * @param {ModuleContext} ctx - The node
 * @param {Record<string, boolean>} running - Whether one runs, by account
 */
const registerSignIns = (ctx, running) => {
  const logins = { holds: (/** @type {string} */ id) => running[id] === true };
  registerLoginSessions(
    ctx,
    /** @type {LoginSessions} */ (/** @type {unknown} */ (logins))
  );
};

const ALL = { row: true, noted: true, folder: true };
const NOTHING = { row: false, noted: false, folder: false };

for (const driver of DRIVERS) {
  describe(`accounts a node has from its primary (${driver})`, () => {
    /** @type {TestServices} */
    let t;
    /** @type {Awaited<ReturnType<typeof satellite>>} */
    let node;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      node = await satellite(t);
    });
    afterEach(() => t.cleanup());

    const row = () => t.services.accounts.get(ID);

    it("take the primary's label, weight, switch and terms", async t2 => {
      await signedIn(t);
      await t.services.kv.set('integration.terms', `codex:${ID}`, {
        ...terms,
        version: '2020-01-01',
      });
      await node.beat({
        [ID]: { ...known, label: 'renamed', weight: 0, enabled: false },
      });
      const off = await row();
      assert.partialDeepStrictEqual(off, {
        label: 'renamed',
        weight: 0,
        enabled: false,
      });
      const receipt = await t.services.kv.get(
        'integration.terms',
        `codex:${ID}`
      );
      assert.partialDeepStrictEqual(receipt, terms);

      const accepted = t2.mock.method(t.services.terms, 'record');
      await node.beat({ [ID]: known });
      const on = await row();
      assert.partialDeepStrictEqual(on, {
        label: 'team',
        weight: 1,
        enabled: true,
      });
      assert.equal(accepted.mock.callCount(), 0, 'it has these terms by now');
      const audit = await t.services.audit.list({});
      assert.deepEqual(
        audit.map(entry => [entry.action, entry.actor, entry.target]),
        [
          ['account.update', 'primary', ID],
          ['account.update', 'primary', ID],
        ],
        'and nothing for a heartbeat that changed nothing'
      );
    });

    it('never take terms this node does not know', async () => {
      await signedIn(t);
      await node.beat({
        [ID]: { ...known, terms: { ...terms, version: '2999-01-01' } },
      });
      const receipt = await t.services.kv.get(
        'integration.terms',
        `codex:${ID}`
      );
      assert.equal(receipt.version, TERMS.codex.version);
    });

    it('stay off when somebody switched them off on the node itself', async () => {
      await signedIn(t);
      await t.services.accounts.update(ID, { enabled: false });
      for (const enabled of [true, false, true]) {
        await node.beat({ [ID]: { ...known, enabled } });
        const { enabled: here } = await row();
        assert.equal(here, false);
      }
      const { logins } = await node.beat({ [ID]: known });
      assert.match(logins[0].problem, /accounts enable ac_0team/);
      const warned = node.warnings.filter(text => /enable/.test(text));
      assert.equal(warned.length, 2, 'each time the primary switched it on');

      // Switched on here while the primary has it off, it goes off again.
      await node.beat({ [ID]: { ...known, enabled: false } });
      await t.services.accounts.update(ID, { enabled: true });
      await node.beat({ [ID]: { ...known, enabled: false } });
      const off = await row();
      assert.equal(off.enabled, false);
      await node.beat({ [ID]: known });
      const on = await row();
      assert.equal(on.enabled, true, "that was the primary's switch");
      await t.services.accounts.update(ID, { enabled: false });
      await node.beat({ [ID]: known });
      const own = await row();
      assert.equal(own.enabled, false, 'and this one is not, any more');
    });

    it('are only switched off when the primary does not know them', async () => {
      const file = await signedIn(t);
      await node.beat({ [ID]: null });
      const off = await row();
      assert.equal(off.enabled, false);
      await node.beat({ [ID]: null });
      const left = await kept(t);
      assert.deepEqual(left, ALL);
      const login = await readFile(file, 'utf8');
      assert.equal(login, '{"login":1}');

      // A primary restored from a backup that has it again.
      await node.beat({ [ID]: known });
      const on = await row();
      assert.equal(on.enabled, true);
    });

    it('are only switched off by another primary, which has no say in the rest', async () => {
      await signedIn(t);
      const own = await t.services.accounts.create({
        provider: 'codex',
        label: 'mine',
        authKind: 'cli_login',
      });
      const all = {
        [ID]: 'deleted',
        [own.id]: 'deleted',
      };
      await node.beat(all, OTHER);
      await node.beat(all, OTHER);
      const off = await row();
      assert.equal(off.enabled, false);
      const left = await kept(t);
      assert.deepEqual(left, ALL);
      await node.beat({ [ID]: { ...known, label: 'theirs' } }, OTHER);
      const still = await row();
      assert.partialDeepStrictEqual(still, { label: 'team', enabled: false });
      const mine = await t.services.accounts.get(own.id);
      assert.partialDeepStrictEqual(mine, { label: 'mine', enabled: true });

      await node.beat({ [ID]: known, [own.id]: 'deleted' });
      const back = await row();
      assert.equal(back.enabled, true, 'its own primary has it');
      const same = await t.services.accounts.get(own.id);
      assert.equal(same.enabled, true, 'an account of the node is its own');
    });

    it('stay on when their login ends, so a pinned job waits for it', async () => {
      const file = await signedIn(t);
      const before = await node.beat({ [ID]: known });
      assert.deepEqual(before.logins, [
        { id: ID, signedIn: true, problem: null },
      ]);
      // The provider refused it after the CLI wrote it.
      t.clock.set(Date.now() + 1000);
      await t.services.accounts.setError(ID, 'Authentication failed');
      const refused = await node.beat({ [ID]: known });
      assert.equal(refused.logins[0].signedIn, false);
      const runtime = /** @type {ExecutorRuntime} */ (
        /** @type {unknown} */ ({
          ctx: node.ctx,
          paths: t.paths,
          timings: { accountCooldownMs: 1 },
        })
      );
      const item = /** @type {TrackedJob} */ (
        /** @type {unknown} */ ({
          state: { job: { provider: 'codex', accountId: ID, metadata: {} } },
        })
      );
      await assert.rejects(selectAccount(runtime, item), AccountHoldError);

      await rm(file);
      const gone = await node.beat({ [ID]: known });
      assert.equal(gone.logins[0].signedIn, false);
      const { enabled } = await row();
      assert.equal(enabled, true);
      await assert.rejects(selectAccount(runtime, item), AccountHoldError);
    });

    it("hold their provider's jobs, off the CLI's own login, while all are off", async () => {
      await signedIn(t);
      const free = await t.services.accounts.resolve('claude');
      assert.deepEqual(free, {}, 'a provider without accounts uses the CLI');
      await node.beat({ [ID]: { ...known, enabled: false } });
      const held = await t.services.accounts.resolve('codex');
      assert.match(String(held.reason), /every codex account .* switched off/);
      const { pendingTerms } = await termsOffer(
        { accounts: t.services.accounts },
        true
      );
      assert.ok(pendingTerms?.includes('codex'));
      /** @type {Map<string, string>} */
      const reasons = new Map();
      await accountReasons(t.services.accounts, reasons);
      assert.deepEqual(
        [...reasons],
        [['codex', 'has no enabled accounts']],
        'not that somebody has to sign in'
      );
    });

    it('go with their login once deleted, but not while anything uses it', async () => {
      const file = await signedIn(t);
      const state = stateFile(t.paths, 'j_1');
      await mkdir(dirname(state), { recursive: true });
      const signingIn = { [ID]: false };
      registerSignIns(node.ctx, signingIn);
      /** @param {object} job - What the executor keeps of a job */
      const during = async job => {
        await writeFile(state, JSON.stringify(job));
        await node.beat({ [ID]: 'deleted' });
        await node.beat({ [ID]: 'deleted' });
        const login = await readFile(file, 'utf8');
        assert.equal(login, '{"login":1}', JSON.stringify(job));
        const { enabled } = await row();
        assert.equal(enabled, false, 'no other job gets it');
      };
      const job = { provider: 'codex' };
      // It may have picked the account already, which is noted only later.
      await during({ job, phase: 'preparing', accountId: null });
      await during({ job, phase: 'launched', accountId: ID });
      // The first fix of a failed check can use another provider's account.
      const other = { provider: 'claude', firstFixModel: 'codex:other' };
      const launched = { phase: 'launched', accountId: 'ac_0other' };
      await during({ job: other, phase: 'preparing', accountId: null });
      await during({ job: other, ...launched, fixAccountId: ID });
      signingIn[ID] = true;
      await during({ job, phase: 'launched', accountId: 'ac_0other' });

      signingIn[ID] = false;
      await node.beat({ [ID]: 'deleted' });
      const left = await kept(t);
      assert.deepEqual(left, NOTHING);
      const audit = await t.services.audit.list({ action: 'account.delete' });
      assert.partialDeepStrictEqual(audit, [{ actor: 'primary', target: ID }]);
      const { logins: reported } = await node.beat({});
      assert.deepEqual(reported, []);
    });

    it('stay when the state of a job cannot be read', async () => {
      await signedIn(t);
      const state = stateFile(t.paths, 'j_1');
      await mkdir(dirname(state), { recursive: true });
      await writeFile(state, '{"job":');
      await node.beat({ [ID]: 'deleted' });
      const left = await kept(t);
      assert.deepEqual(left, ALL);
      const { logins } = await node.beat({ [ID]: 'deleted' });
      assert.match(logins[0].problem, /JSON/);
    });

    it('go when somebody removed them on the node itself', async () => {
      await signedIn(t);
      const other = 'ac_0other';
      await signedIn(t, { id: other, label: 'other' });
      await t.services.accounts.remove(ID);
      await node.beat({ [ID]: known, [other]: known });
      const left = await kept(t);
      assert.deepEqual(left, NOTHING, 'so it can be signed in again');
      const stays = await kept(t, other);
      assert.deepEqual(stays, ALL);
    });

    it('go when somebody removed them there, though the primary refuses the node', async () => {
      await signedIn(t);
      await node.beat({ [ID]: known });
      await t.services.accounts.remove(ID);
      await node.refused();
      const left = await kept(t);
      assert.deepEqual(left, NOTHING);
    });

    it('wait for what still uses them when somebody removed them there', async () => {
      const file = await signedIn(t);
      const state = stateFile(t.paths, 'j_1');
      await mkdir(dirname(state), { recursive: true });
      const signingIn = { [ID]: false };
      registerSignIns(node.ctx, signingIn);
      await t.services.accounts.remove(ID);
      const job = { provider: 'codex' };
      for (const [saved, signs] of /** @type {const} */ ([
        [{ job, phase: 'launched', accountId: ID }, false],
        // Nobody knows the provider of a removed account any more.
        [{ job, phase: 'preparing', accountId: null }, false],
        [{ job, phase: 'launched', accountId: 'ac_0other' }, true],
      ])) {
        await writeFile(state, JSON.stringify(saved));
        signingIn[ID] = signs;
        await node.beat({ [ID]: known });
        const login = await readFile(file, 'utf8');
        assert.equal(login, '{"login":1}', JSON.stringify(saved));
      }
      signingIn[ID] = false;
      await node.beat({ [ID]: known });
      const left = await kept(t);
      assert.deepEqual(left, NOTHING);
    });

    it('keep the login of a sign-in that ends while an old one is removed', async t2 => {
      await signedIn(t);
      await t.services.accounts.remove(ID);
      const { list } = t.services.accounts;
      let ends = true;
      t2.mock.method(
        t.services.accounts,
        'list',
        async (/** @type {Parameters<typeof list>} */ ...args) => {
          const rows = await list(...args);
          if (ends) {
            ends = false;
            await signedIn(t);
          }

          return rows;
        }
      );
      await node.beat({ [ID]: known });
      const left = await kept(t);
      assert.deepEqual(left, ALL);
    });

    it("say which account of the node has the primary's new label", async () => {
      await signedIn(t);
      await t.services.accounts.create({
        provider: 'codex',
        label: 'taken',
        authKind: 'cli_login',
      });
      const said = { ...known, label: 'taken', weight: 7, enabled: false };
      await node.beat({ [ID]: said });
      const clash = await row();
      assert.partialDeepStrictEqual(
        clash,
        { label: 'team', weight: 7, enabled: false },
        'everything else still holds'
      );
      const { logins } = await node.beat({ [ID]: said });
      assert.match(logins[0].problem, /accounts update codex\/taken --label/);
      assert.match(logins[0].problem, /accounts rm codex\/taken/);
      const warned = node.warnings.filter(text => /codex\/taken/.test(text));
      assert.equal(warned.length, 1, 'logged once, not every 15 seconds');

      await node.beat({ [ID]: known });
      const after = await node.beat({ [ID]: known });
      assert.equal(after.logins[0].problem, null);
    });

    it('leave the label of an account of another primary alone', async () => {
      await signedIn(t);
      const theirs = 'ac_0theirs';
      await signedIn(t, { id: theirs, label: 'taken', primary: OTHER });
      const said = { [ID]: { ...known, label: 'taken' } };
      await node.beat(said);
      const { label } = await t.services.accounts.get(theirs);
      assert.equal(label, 'taken');
      const { logins } = await node.beat(said);
      const { problem } = logins.find(
        (/** @type {any} */ login) => login.id === ID
      );
      assert.match(problem, /accounts rm codex\/taken/);
    });

    it('can swap labels among themselves, and with one that is going', async () => {
      const second = 'ac_0second';
      const third = 'ac_0third';
      await signedIn(t, { id: ID, label: 'one' });
      await signedIn(t, { id: second, label: 'two' });
      await signedIn(t, { id: third, label: 'three' });
      const said = {
        [ID]: { ...known, label: 'two' },
        [second]: { ...known, label: 'one' },
      };
      await node.beat({ ...said, [third]: { ...known, label: 'three' } });
      const state = stateFile(t.paths, 'j_1');
      await mkdir(dirname(state), { recursive: true });
      await writeFile(
        state,
        JSON.stringify({ job: {}, phase: 'launched', accountId: third })
      );
      /**
       * Labels by id.
       *
       * @returns {Promise<{ [k: string]: string; }>} The label of each account by id.
       */
      const labels = async () => {
        const rows = await t.services.accounts.list();

        return Object.fromEntries(rows.map(({ id, label }) => [id, label]));
      };
      const swapped = await labels();
      assert.deepEqual(swapped, {
        [ID]: 'two',
        [second]: 'one',
        [third]: 'three',
      });
      await node.beat({
        ...said,
        [ID]: { ...known, label: 'three' },
        [third]: 'deleted',
      });
      const freed = await labels();
      assert.equal(freed[ID], 'three');
      assert.equal(freed[third], third, 'its id, until it is gone');
      const audit = await t.services.audit.list({ action: 'account.update' });
      const renamed = audit.filter(
        ({ target, data }) =>
          target === third && /** @type {any} */ (data).label === third
      );
      assert.equal(renamed.length, 1);
    });

    it('are in place before the node may lease its first job', async t2 => {
      await signedIn(t);
      /** @type {boolean[]} */
      const leasing = [];
      const update = t.services.accounts.update.bind(t.services.accounts);
      t2.mock.method(
        t.services.accounts,
        'update',
        (/** @type {Parameters<typeof update>} */ ...args) => {
          leasing.push(rulesState(node.ctx).current);

          return update(...args);
        }
      );
      await node.beatRaw(
        { primary: PRIMARY, byId: { [ID]: { ...known, enabled: false } } },
        {
          security: { gate: { enabled: true, extraAsk: [], extraDeny: [] } },
          messaging: { approvals: { timeoutSec: 60 } },
          swarm: { jobTimeoutMin: 5 },
        }
      );
      assert.deepEqual(leasing, [false]);
      assert.equal(rulesState(node.ctx).current, true);
    });

    it('stay as they are when the answer has nothing of them, or makes no sense', async () => {
      await signedIn(t);
      const before = await row();
      for (const answer of [
        undefined,
        { primary: PRIMARY, byId: {} },
        { primary: PRIMARY, byId: { [ID]: { enabled: false } } },
        { byId: { [ID]: 'deleted' } },
        { primary: PRIMARY, byId: { [ID]: 'gone' } },
      ]) {
        await node.beatRaw(answer);
        const after = await row();
        assert.deepEqual(after, before, JSON.stringify(answer));
        const left = await kept(t);
        assert.deepEqual(left, ALL);
      }
    });

    it('follow although the node cannot read what is said of another', async () => {
      await signedIn(t);
      const newer = 'ac_0newer';
      await signedIn(t, { id: newer, label: 'newer' });
      const said = {
        [ID]: { ...known, enabled: false },
        [newer]: { ...known, label: 'newer', weight: 5000, enabled: false },
      };
      await node.beat(said);
      const off = await row();
      assert.equal(off.enabled, false);
      const same = await t.services.accounts.get(newer);
      assert.partialDeepStrictEqual(same, { weight: 1, enabled: true });
      const { logins } = await node.beat(said);
      const problems = Object.fromEntries(
        logins.map((/** @type {any} */ { id, problem }) => [id, problem])
      );
      assert.equal(problems[ID], null);
      assert.match(problems[newer], /cannot read .* update the node/);
    });

    it('follow although the login of another cannot be looked at', async t2 => {
      if (process.getuid?.() === 0) {
        t2.skip('root can look at it anyway');

        return;
      }
      await signedIn(t);
      const other = 'ac_0other';
      await signedIn(t, { id: other, label: 'other' });
      const folder = accountHome(t.paths.home, ID);
      await chmod(folder, 0o000);
      try {
        const { logins } = await node.beat({
          [ID]: known,
          [other]: { ...known, label: 'other', enabled: false },
        });
        assert.deepEqual(
          logins.map((/** @type {any} */ { id, signedIn: here }) => [id, here]),
          [
            [other, true],
            [ID, false],
          ]
        );
        assert.match(logins[1].problem, /EACCES/);
        const off = await t.services.accounts.get(other);
        assert.equal(off.enabled, false);

        await node.beat({ [ID]: 'deleted', [other]: 'deleted' });
        const gone = await kept(t, other);
        assert.deepEqual(gone, NOTHING);
        const { enabled } = await row();
        assert.equal(enabled, false, 'and this one waits, switched off');
      } finally {
        await chmod(folder, 0o700);
      }
    });

    it('stay when the jobs of the node cannot be looked at', async t2 => {
      if (process.getuid?.() === 0) {
        t2.skip('root can look at them anyway');

        return;
      }
      await signedIn(t);
      const states = dirname(stateFile(t.paths, 'j_1'));
      await mkdir(states, { recursive: true });
      await chmod(states, 0o000);
      try {
        await node.beat({ [ID]: 'deleted' });
      } finally {
        await chmod(states, 0o700);
      }
      const left = await kept(t);
      assert.deepEqual(left, ALL);
    });

    it('never cost the node its heartbeat', async t2 => {
      await signedIn(t);
      t2.mock.method(t.services.kv, 'get', async () => {
        throw new Error('no store');
      });
      const stats = await node.beatRaw(undefined);
      assert.equal(stats.logins, undefined);
    });

    it('stay switched off, and say so, when their folder cannot be removed', async t2 => {
      if (process.getuid?.() === 0) {
        t2.skip('root removes it anyway');

        return;
      }
      await signedIn(t);
      const folder = accountHome(t.paths.home, ID);
      await chmod(folder, 0o500);
      await node.beat({ [ID]: 'deleted' });
      const left = await kept(t);
      assert.deepEqual(left, ALL);
      const { logins } = await node.beat({ [ID]: 'deleted' });
      assert.match(logins[0].problem, /EACCES|EPERM/);
      await chmod(folder, 0o700);
      await node.beat({ [ID]: 'deleted' });
      const after = await kept(t);
      assert.deepEqual(after, NOTHING);
    });
  });
}

describe('an account deleted while a job of its runs', () => {
  useFixtureUmask();

  for (const isolated of [false, true]) {
    it(`keeps its login until the job ends, and gets none back (${isolated ? 'agent user' : 'own home'})`, async t => {
      const resources = new AsyncDisposableStack();
      t.after(() => resources.disposeAsync());
      const h = await createExecutorHarness({ isolated });
      resources.defer(() => h.cleanup());
      await h.services.settings.update('swarm', {
        memory: { pressureAvg10: 100 },
      });
      const source = await createSourceRepo();
      h.track(source);
      const node = await satellite(h, h.ctx);
      const now = h.clock.now();
      const file = await signedIn(h, {
        provider: 'claude',
        login: claudeLogin('first', { now }),
      });
      const said = {
        ...known,
        terms: { ...terms, version: TERMS.claude.version },
      };
      await node.beat({ [ID]: said });
      const pause = join(h.paths.home, 'pause');
      await writeFile(pause, '');
      const renewed = claudeLogin('second', { now, at: 5 });
      await h.agentEnv({
        FAKE_AGENT_PAUSE_FILE: pause,
        FAKE_AGENT_LOGIN: renewed,
      });
      await h.services.projects.create({
        name: 'demo',
        sourceKind: 'path',
        source,
      });
      let executor = h.executor();
      if (isolated) {
        executor = await isolatedExecutor(resources, h);
      }
      resources.defer(() => executor.stop());
      await executor.start();
      const job = await h.services.queue.enqueue(
        {
          project: 'demo',
          title: 'x',
          prompt: 'x',
          provider: 'claude',
          accountId: ID,
          maxAttempts: 1,
        },
        { by: 'test' }
      );
      await waitUntil(
        async () => {
          // The renewed login reaches the account while the job runs.
          const login = await readJson(file, null).catch(() => null);

          return (
            login?.claudeAiOauth.accessToken ===
            JSON.parse(renewed).claudeAiOauth.accessToken
          );
        },
        { what: "the job's CLI to renew the login" }
      );
      await node.beat({ [ID]: 'deleted' });
      await node.beat({ [ID]: 'deleted' });
      const during = await kept(h);
      assert.deepEqual(during, ALL);

      await rm(pause);
      const done = await waitForState(h.services, job.id, [
        'succeeded',
        'failed',
        'parked',
      ]);
      assert.equal(done.state, 'succeeded', done.error ?? '');
      await waitUntil(
        async () => {
          await node.beat({ [ID]: 'deleted' });
          const left = await kept(h);

          return !left.row && !left.noted && !left.folder;
        },
        { what: 'the login to go' }
      );
      await executor.poke();
      await node.beat({});
      const after = await kept(h);
      assert.deepEqual(after, NOTHING);
    });
  }
});
