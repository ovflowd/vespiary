import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { claudeLogin } from '#executor/__tests__/fixtures/logins.mjs';
import { accountHome } from '#providers/accounts.mjs';
import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { CLAUDE_STORED_LOGIN } from '#providers/stored-logins.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

import {
  createFakeProvider,
  createHarness,
  HEADLESS_SCRIPT,
} from './fixtures/fakes.mjs';

/** @import { AccountFailure } from '#services/types.d.ts' */
/** @import { TestContext } from 'node:test' */

const FILE = '.credentials.json';
const REFUSAL =
  'Failed to authenticate: OAuth session expired and could not be refreshed';

/**
 * A headless orchestrator on an account whose turns end as the test says.
 *
 * @param {TestContext} t - Cleans up after itself
 * @param {Partial<ReturnType<typeof createFakeProvider>>} [parser] - Another
 * way to read the turns
 * @returns {Promise<{turn: (next: string) => Promise<{lastError: string | null,
 * lastErrorClass: AccountFailure | null}>, refused: (text?: string) =>
 * string}>}
 */
const start = async (t, parser) => {
  const provider = createFakeProvider({ interactive: false });
  Object.assign(provider, parser);
  provider.loginFiles = [FILE];
  provider.storedLogin = CLAUDE_STORED_LOGIN;
  const build = provider.buildHeadlessTurn;
  let script = HEADLESS_SCRIPT;
  provider.buildHeadlessTurn = options => {
    const invocation = build?.(options);
    assert.ok(invocation);
    return { ...invocation, args: ['-e', script] };
  };
  const h = await createHarness({ provider });
  t.after(() => h.close());
  // Only the ticks of a test start a turn.
  h.orchestrator.headless.wakeDebounceMs = 60 * 60_000;
  await h.services.settings.update('orchestrator', { mode: 'headless' });
  const account = await reviewedAccount(h.services, {
    provider: 'claude',
    label: 'work',
    authKind: 'cli_login',
  });
  const own = join(accountHome(h.ctx.paths.home, account.id), FILE);
  await mkdir(dirname(own), { recursive: true });
  await writeFile(own, claudeLogin('first'));
  await h.orchestrator.start();

  /**
   * @param {string} next - What the CLI does in the next turn
   * @returns {Promise<{ lastError: string | null;
   * lastErrorClass: AccountFailure | null;
   * }>}
   */
  const turn = async next => {
    script = next;
    const count = provider.turns.length + 1;
    await h.services.requests.post({
      source: 'mcp',
      fromLabel: 'worker',
      text: `turn ${count}`,
    });
    await waitUntil(
      async () => {
        if (provider.turns.length < count) {
          await h.orchestrator.tick();
        }
        return (
          provider.turns.length === count && !h.orchestrator.headless.running
        );
      },
      { what: `turn ${count}` }
    );
    const { lastError, lastErrorClass } = await h.services.accounts.get(
      account.id
    );

    return { lastError, lastErrorClass };
  };

  /**
   * @param {string} [text] - What the login file holds when the CLI gives up
   * @returns {string}
   */
  const refused = text => `
    if (${Boolean(text)}) {
      fs.writeFileSync(${JSON.stringify(own)}, ${JSON.stringify(text ?? '')});
    }
    process.stderr.write(${JSON.stringify(REFUSAL)});
    process.exitCode = 1;`;

  return { turn, refused };
};

const TRUSTED = { lastError: null, lastErrorClass: null };

const { parseOutputLine } = createClaudeAdapter();

/**
 * @param {object} event - How Claude Code ends the turn
 * @returns {string}
 */
const ends = event => `
  console.log(${JSON.stringify(JSON.stringify(event))});
  process.exitCode = 1;`;

describe('a headless turn that is refused its login', () => {
  for (const [name, event] of /** @type {const} */ ([
    [
      'quotes another service',
      {
        type: 'result',
        is_error: true,
        result: 'The registry answered HTTP 401 Unauthorized',
      },
    ],
    [
      'gets a 403',
      {
        type: 'result',
        is_error: true,
        result: 'Failed to authenticate. API Error: 403 Request not allowed',
      },
    ],
  ])) {
    it(`does not sign the account out when it ${name}`, async t => {
      const { turn } = await start(t, { parseOutputLine });
      const account = await turn(ends(event));
      assert.equal(account.lastError, event.result);
      assert.equal(account.lastErrorClass, 'other');
    });
  }

  it('signs the account out when Claude Code ends on a refused login', async t => {
    const { turn } = await start(t, { parseOutputLine });
    const result = 'Login expired · Please run /login';
    const account = await turn(
      ends({ type: 'result', is_error: true, result })
    );
    assert.equal(account.lastErrorClass, 'auth');
  });

  it('blames the account when the login is still the same', async t => {
    const { turn, refused } = await start(t);
    const account = await turn(refused());
    assert.equal(account.lastErrorClass, 'auth');
  });

  it('leaves the account signed in when its login was renewed meanwhile', async t => {
    const { turn, refused } = await start(t);
    const renewed = await turn(refused(claudeLogin('second', { at: 5 })));
    assert.deepEqual(renewed, TRUSTED);
    const next = await turn(HEADLESS_SCRIPT);
    assert.deepEqual(next, TRUSTED);
    const later = await turn(refused(claudeLogin('third', { at: 10 })));
    assert.deepEqual(later, TRUSTED);
  });

  it('blames the account when the next turn is refused too, even if its CLI renewed the login', async t => {
    const { turn, refused } = await start(t);
    await turn(refused(claudeLogin('second', { at: 5 })));
    const account = await turn(refused(claudeLogin('third', { at: 10 })));
    assert.equal(account.lastErrorClass, 'auth');
  });
});
