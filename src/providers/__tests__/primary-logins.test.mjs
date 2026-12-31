import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { pathExists } from '#core/file-entry.mjs';
import { createTestServices } from '#test/services.mjs';
import { DRIVERS } from '#test/stores.mjs';
import { waitUntil } from '#test/wait.mjs';
import { TERMS } from '#web/lib/terms.mjs';

import { accountHome } from '../accounts.mjs';
import { LOGIN_OP_PARAMS } from '../login-protocol.mjs';
import { createLoginSessions } from '../login-sessions.mjs';
import { nodeLoginOps, registerLoginSessions } from '../primary-logins.mjs';

/** @import { LoginCall, StartCall } from '../primary-logins.mjs' */
/** @import { LoginTerminalOptions } from '../types.d.ts' */

const ACCOUNT = 'ac_0primary';
const PRIMARY = 'p'.repeat(22);
const FINAL = new Set(['done', 'failed', 'expired', 'cancelled']);

/**
 * A start as the primary sends it.
 *
 * @param {string} [n] - Tells sign-ins apart
 * @param {string} [owner] - Tells callers apart
 * @returns {StartCall} The call
 */
const startCall = (n = '1', owner = 'a') => ({
  action: 'start',
  primary: PRIMARY,
  session: `login_${n.repeat(22)}`,
  owner: owner.repeat(64),
  method: 'device',
  account: { id: ACCOUNT, provider: 'codex', label: 'team', weight: 3 },
  terms: { version: TERMS.codex.version, person: 'Olive Owner', at: 42 },
});

for (const driver of DRIVERS) {
  describe(`a node signing its primary's accounts in (${driver})`, () => {
    /** @type {Awaited<ReturnType<typeof createTestServices>>} */
    let t;
    /** @type {(call: LoginCall) => Promise<any>} */
    let ask;
    /** @type {any} */
    let ctx;
    /** What the CLI does, and what the account test says. */
    /** @type {{ approved: boolean, start?: () => Promise<void> }} */
    let cli = { approved: false };
    /** @type {() => Promise<{ ok: boolean, detail: string }>} */
    let check;

    beforeEach(async () => {
      t = await createTestServices({ driver });
      cli = { approved: false };
      check = async () => ({ ok: true, detail: 'logged in' });
      t.services.accounts.registerTester('codex', () => check());
      ctx = {
        config: {},
        services: { ...t.services },
        paths: t.paths,
        clock: t.clock,
        log: { info() {}, warn() {}, debug() {} },
      };
      const logins = createLoginSessions({
        services: ctx.services,
        log: ctx.log,
        clock: t.clock,
        home: t.paths.home,
        providers: async () => ({ codex: { command: process.execPath } }),
        pollMs: 5,
        terminals: async (/** @type {LoginTerminalOptions} */ { cwd }) => {
          await cli.start?.();

          return {
            read: async () =>
              'https://auth.openai.com/codex/device\none-time code: ABCD-12345\n',
            writeLine: async () => {},
            async exit() {
              if (!cli.approved) {
                return null;
              }

              await writeFile(join(cwd, 'auth.json'), '{}');

              return { code: 0 };
            },
            stop: async () => {},
          };
        },
      });
      registerLoginSessions(ctx, logins);
      ask = nodeLoginOps(ctx)['account.login'];
    });
    afterEach(() => t.cleanup());

    /**
     * Waits for a sign-in to end.
     *
     * @param {StartCall} call - How it started
     * @returns {Promise<any>} How it ended
     */
    const ended = async ({ session }) => {
      /** @type {any} */
      let answer;
      await waitUntil(
        async () => {
          answer = await ask({ action: 'read', session });

          return FINAL.has(answer.state);
        },
        { what: 'the end of the sign-in' }
      );

      return answer;
    };

    /**
     * What is left of the account on the node.
     *
     * @returns {Promise<{ rows: string[]; noted: string[]; receipts: string[]; folder: boolean; }>} The rows, notes, receipts and folders left.
     */
    const kept = async () => {
      const rows = await t.services.accounts.list();
      const noted = await t.services.kv.keys('primary-accounts');
      const receipts = await t.services.kv.keys('integration.terms');
      const folder = await pathExists(accountHome(t.paths.home, ACCOUNT));

      return { rows: rows.map(row => row.id), noted, receipts, folder };
    };

    /**
     * The folder goes right after the state says how it ended.
     *
     * @returns {Promise<void>} Settles once the folder is gone.
     */
    const cleaned = () =>
      waitUntil(
        async () => {
          const { folder } = await kept();

          return !folder;
        },
        { what: 'the folder to go' }
      );

    const NOTHING = { rows: [], noted: [], receipts: [], folder: false };
    const ALL = {
      rows: [ACCOUNT],
      noted: [ACCOUNT],
      receipts: [`codex:${ACCOUNT}`],
      folder: true,
    };

    it('stores the account, its terms and its origin only once it is signed in', async () => {
      const call = startCall();
      const first = await ask(call);
      assert.deepEqual(
        Object.keys(first).toSorted(),
        ['detail', 'state', 'url', 'userCode'],
        'nothing else leaves the node'
      );
      const during = await kept();
      assert.deepEqual(during, { ...NOTHING, folder: true });
      cli.approved = true;
      const done = await ended(call);
      assert.equal(done.state, 'done', done.detail);
      const after = await kept();
      assert.deepEqual(after, ALL);
      const row = await t.services.accounts.get(ACCOUNT);
      assert.partialDeepStrictEqual(row, {
        label: 'team',
        weight: 3,
        enabled: true,
        authKind: 'cli_login',
        lastVerifiedAt: t.clock.now(),
      });
      const receipt = await t.services.kv.get(
        'integration.terms',
        `codex:${ACCOUNT}`
      );
      assert.partialDeepStrictEqual(receipt, { person: 'Olive Owner', at: 42 });
      const { account } = await t.services.accounts.resolve('codex', {
        pinned: ACCOUNT,
      });
      assert.equal(account?.id, ACCOUNT);
      const ready = await t.services.accounts.ready('codex', ACCOUNT, false);
      assert.equal(ready, true, 'its terms need no second review here');
    });

    it('keeps nothing when the test fails or the name was taken meanwhile', async () => {
      check = async () => ({ ok: false, detail: 'not logged in' });
      cli.approved = true;
      const refused = startCall('1');
      await ask(refused);
      const failed = await ended(refused);
      assert.equal(failed.state, 'failed');
      assert.match(failed.detail, /not logged in/);
      await cleaned();
      const left = await kept();
      assert.deepEqual(left, NOTHING);

      check = async () => {
        await t.services.accounts.create({
          provider: 'codex',
          label: 'team',
          authKind: 'cli_login',
        });

        return { ok: true, detail: 'logged in' };
      };
      const late = startCall('2');
      await ask(late);
      const clash = await ended(late);
      assert.equal(clash.state, 'failed');
      assert.match(clash.detail, /codex\/team already exists/);
      await cleaned();
      const { rows, ...rest } = await kept();
      assert.equal(rows.length, 1);
      assert.notEqual(rows[0], ACCOUNT);
      assert.deepEqual(rest, { noted: [], receipts: [], folder: false });
    });

    it('lets a cancel win until the account is being stored', async () => {
      const testing = Promise.withResolvers();
      const tested = Promise.withResolvers();
      check = async () => {
        testing.resolve(undefined);
        await tested.promise;
        // The CLI's status command makes its home again.
        await mkdir(accountHome(t.paths.home, ACCOUNT), { recursive: true });

        return { ok: true, detail: 'logged in' };
      };
      cli.approved = true;
      const early = startCall('1');
      await ask(early);
      await testing.promise;
      const cancelling = ask({ action: 'cancel', session: early.session });
      const cancelled = await ended(early);
      assert.equal(cancelled.state, 'cancelled', 'at once, for who reads it');
      await assert.rejects(ask(startCall('3')), error => {
        const { code, message, details } = /** @type {any} */ (error);
        assert.equal(code, 'E_CONFLICT');
        assert.match(message, /still being stopped/);
        assert.equal(details.running, false, 'nothing is left to cancel');

        return true;
      });
      const twice = ask({
        action: 'cancel',
        accountId: ACCOUNT,
        primary: PRIMARY,
      });
      tested.resolve(undefined);
      await cancelling;
      const same = await twice;
      assert.equal(same.state, 'cancelled', 'cancelling it again agrees');
      const left = await kept();
      assert.deepEqual(left, NOTHING);

      check = async () => ({ ok: true, detail: 'logged in' });
      const storing = Promise.withResolvers();
      const stored = Promise.withResolvers();
      const { kv } = t.services;
      ctx.services.kv = {
        ...kv,
        transaction: async (/** @type {() => Promise<void>} */ work) => {
          storing.resolve(undefined);
          await stored.promise;
          await kv.transaction(work);
        },
      };
      const late = startCall('2');
      await ask(late);
      await storing.promise;
      const cancel = ask({ action: 'cancel', session: late.session });
      stored.resolve(undefined);
      const answer = await cancel;
      assert.equal(answer.state, 'done', 'it is signed in, and says so');
      const after = await kept();
      assert.deepEqual(after, ALL);
    });

    it('starts over for the same caller, and for no other', async () => {
      await ask(startCall('1'));
      await assert.rejects(ask(startCall('2', 'b')), error => {
        const { code, details } = /** @type {any} */ (error);
        assert.equal(code, 'E_CONFLICT');
        assert.deepEqual(details, { running: true });

        return true;
      });
      const next = startCall('3');
      await ask(next);
      const old = await ended(startCall('1'));
      assert.equal(old.state, 'cancelled');
      cli.approved = true;
      const done = await ended(next);
      assert.equal(done.state, 'done', done.detail);
    });

    it('leaves no folder when the CLI fails to start or is cancelled then', async () => {
      cli.start = async () => {
        throw new Error('no terminal');
      };
      await assert.rejects(ask(startCall('1')), /no terminal/);
      const failed = await kept();
      assert.deepEqual(failed, NOTHING);

      const starting = Promise.withResolvers();
      const started = Promise.withResolvers();
      cli.start = async () => {
        starting.resolve(undefined);
        await started.promise;
      };
      const start = ask(startCall('2'));
      await starting.promise;
      await ask({ action: 'cancel', accountId: ACCOUNT, primary: PRIMARY });
      started.resolve(undefined);
      const answer = await start;
      assert.equal(answer.state, 'cancelled');
      const left = await kept();
      assert.deepEqual(left, NOTHING);
    });
  });
}

it('takes only a CLI login under a plain account id over the tunnel', async () => {
  const schema = LOGIN_OP_PARAMS['account.login'];
  const good = startCall();
  assert.ok(schema.safeParse(good).success);
  for (const [what, bad] of Object.entries({
    path: { account: { ...good.account, id: '../../etc' } },
    local: { account: { ...good.account, provider: 'ollama' } },
    secret: { account: { ...good.account, secret: 'sk' } },
    kind: { account: { ...good.account, authKind: 'api_key' } },
    command: { command: '/bin/sh' },
    session: { session: 'x' },
    primary: { primary: undefined },
  })) {
    assert.equal(schema.safeParse({ ...good, ...bad }).success, false, what);
  }
  const { session } = good;
  for (const cancel of [
    {},
    { session, accountId: ACCOUNT, primary: PRIMARY },
    { accountId: ACCOUNT },
  ]) {
    const parsed = schema.safeParse({ action: 'cancel', ...cancel });
    assert.equal(parsed.success, false);
  }
});
