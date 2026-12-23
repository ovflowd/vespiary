import assert from 'node:assert/strict';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';
import { createGrokAdapter } from '#providers/grok/index.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';
import { USUAL_FALLBACKS } from '#web/lib/orchestrator-fallbacks.mjs';

import { PROVIDER_MOVED } from '../constants.mjs';
import { queueMessage } from '../wake-events.mjs';
import {
  createFakeProvider,
  createHarness,
  DIALOG_PANE,
  DRAFT_PANE,
  READY_PANE,
} from './fixtures/fakes.mjs';
import { paneFixture } from './fixtures/pane-fixture.mjs';

/** @typedef {'claude' | 'grok' | 'codex' | 'ollama'} Id */

const MIN = 60_000;
const HOUR = 60 * MIN;

const CODEX_READY = '• Done\n\n›\n  ? for shortcuts\n';
const CODEX_DRAFT = '• Done\n\n› my careful draft\n  ? for shortcuts\n';

/** @type {Awaited<ReturnType<typeof createHarness>>} */
let h;
/** @type {Record<string, ReturnType<typeof createFakeProvider>>} */
let fakes;
/** @type {Set<string>} The accounts whose check fails. */
let broken;
/** @type {string[]} The accounts checked, in order. */
let checked;
/** @type {string} */
let claude;

/** What a CLI does when its vendor is down. */
const OUTAGE = `process.stderr.write('API Error: 500'); process.exitCode = 1;`;

/**
 * @param {Id} id - Provider
 * @param {import('#providers/types.d.ts').ProviderAdapter} real - Whose pane
 * patterns it has
 * @param {string} [headlessScript] - What a turn does, when not to answer
 */
const fake = (id, real, headlessScript) => {
  const provider = createFakeProvider({ headlessScript });
  provider.id = id;
  provider.label = real.label;
  provider.paneHints = real.paneHints;
  return provider;
};

/**
 * @param {Id} provider - Provider
 * @param {{ label?: string, weight?: number }} [options] - Which account
 */
const login = async (provider, { label = provider, weight = 1 } = {}) => {
  const { id } = await reviewedAccount(h.services, {
    provider,
    label,
    weight,
    authKind: 'api_key',
    secret: `key of ${label}`,
  });
  h.services.accounts.registerTester(provider, async account => {
    checked.push(account.label);
    return { ok: !broken.has(account.label), detail: 'checked' };
  });
  return id;
};

/** @param {string} id - Account that hits its limit for a day */
const limit = id =>
  h.services.accounts.setCooldown(id, {
    until: h.clock.now() + 24 * HOUR,
    error: 'usage limit',
  });

/** @param {string} id - Account whose limit was reset */
const recover = async id => {
  await h.services.accounts.setCooldown(id, {
    until: h.clock.now(),
    error: 'usage limit',
  });
  await h.services.accounts.setError(id, null);
};

/** @param {Record<string, unknown>} patch - Orchestrator settings */
const configure = patch => h.services.settings.update('orchestrator', patch);

/** One guard pass, and the headless turn it may start. */
const tick = async () => {
  await h.orchestrator.tick();
  await waitUntil(() => !h.orchestrator.headless.running, {
    what: 'the turn to end',
  });
};

/** What runs now, and what the owner is told. */
const running = async () => {
  const { session, failover, error, state } = await h.orchestrator.status();
  return {
    provider: session?.provider,
    accountId: session?.accountId,
    mode: session?.mode,
    from: failover?.from,
    reason: failover?.reason,
    error,
    state,
  };
};

/** The provider that runs now. */
const provider = async () => {
  const now = await running();
  return now.provider;
};

/** The alerts about moves. */
const moveAlerts = () =>
  h.recorded.filter(({ data }) => data?.kind === 'orchestrator.moved');

/** @returns {string[]} What the owner was told about moves */
const moves = () => moveAlerts().map(({ data }) => String(data.text));

/**
 * One guard pass a minute.
 * @param {number} ms - For how long
 * @param {() => Promise<void> | void} [before] - What happens before each
 */
const run = async (ms, before) => {
  for (let passed = 0; passed < ms; passed += MIN) {
    h.clock.advance(MIN);
    await before?.();
    await tick();
  }
};

const ask = () =>
  h.services.requests.post({
    text: 'Status?',
    source: 'mcp',
    fromLabel: 'worker',
  });

/** @param {string} end - The last event of its stream */
const installGrok = async end => {
  const command = join(h.paths.home, 'fake-grok.mjs');
  await writeFile(
    command,
    `#!${process.execPath}
const [flag] = process.argv.slice(2);
if (flag === '--version') console.log('grok 1.0.112');
else if (flag === '--help') console.log('--output-format streaming-json');
else {
console.log(JSON.stringify({ type: 'text', data: 'key ' + process.env.XAI_API_KEY }));
console.log(${JSON.stringify(end)});
}
`
  );
  await chmod(command, 0o700);
  await h.services.settings.update('providers', { grok: { command } });
  Object.assign(fakes, { grok: createGrokAdapter() });
};

beforeEach(async () => {
  broken = new Set();
  checked = [];
  fakes = {
    claude: fake('claude', createClaudeAdapter()),
    grok: fake('grok', createGrokAdapter()),
    codex: fake('codex', createCodexAdapter()),
  };
  h = await createHarness({ provider: fakes.claude, alternatives: fakes });
  await configure({
    enabled: true,
    model: 'opus',
    effort: 'high',
    fallbacks: USUAL_FALLBACKS,
  });
  claude = await login('claude');
  await h.orchestrator.start();
});

afterEach(() => h.close());

describe('a provider outage', () => {
  it('moves to Grok once the prompt is empty, and back when Claude Code works and Grok is idle', async () => {
    const grok = await login('grok');
    await tick();
    await limit(claude);
    h.tmux.state.pane = DRAFT_PANE;
    await tick();
    const waiting = await running();
    assert.equal(waiting.provider, 'claude');
    assert.equal(
      waiting.error,
      'Account change is waiting: draft in prompt',
      'a draft exists only in the prompt'
    );

    h.tmux.state.pane = READY_PANE;
    await tick();
    const moved = await running();
    assert.deepEqual(moved, {
      provider: 'grok',
      accountId: grok,
      // Grok's prompt cannot be read, so a terminal could not be woken.
      mode: 'headless',
      from: 'claude',
      reason: 'account claude is usage limited',
      error: null,
      state: 'idle',
    });
    assert.equal(h.tmux.state.alive, false);
    const [turn] = fakes.grok.turns.slice(-1);
    assert.equal(turn?.model, null, 'the model and effort are Claude Code’s');
    assert.equal(turn?.effort, undefined);
    assert.match(
      String(turn?.initialPrompt),
      /because Vespiary moved it to another provider\./
    );
    const status = await h.orchestrator.status();
    assert.equal(status.modelChange, undefined, 'nothing waits for a restart');
    assert.equal(status.modeChange, undefined);

    await recover(claude);
    h.clock.advance(4 * MIN);
    await tick();
    const early = await provider();
    assert.equal(early, 'grok', 'it stays for five minutes');

    h.clock.advance(MIN);
    await queueMessage(h.orchestrator.runtime, { line: 'one more thing' });
    await tick();
    const back = await running();
    assert.equal(back.provider, 'claude');
    assert.equal(back.accountId, claude);
    assert.equal(back.from, undefined);
    assert.equal(fakes.claude.builds.at(-1)?.model, 'opus');
    assert.equal(fakes.claude.builds.at(-1)?.resume, true);
    assert.deepEqual(moves(), [
      'The orchestrator moved from Claude Code to Grok: account claude is usage limited. It works without the confirmation gate there.',
      'The orchestrator is back on Claude Code.',
    ]);
    await tick();
    await tick();
    assert.deepEqual(
      h.tmux.typed.filter(line => String(line).includes('one more thing')),
      ['one more thing'],
      'a message that waited reaches it once'
    );
  });

  it('starts on a fallback when the configured provider cannot run at all', async () => {
    const codex = await login('codex');
    await limit(claude);
    await tick();
    const now = await running();
    assert.equal(now.provider, 'codex');
    assert.equal(now.accountId, codex);
    assert.equal(now.mode, 'tmux', 'its prompt can be read');
  });

  it('waits for the reset the CLI names when it runs on its own login', async () => {
    await h.services.accounts.remove(claude);
    await login('grok');
    await tick();
    const reset = new Date(h.clock.now() + 3 * HOUR);
    const at = `${reset.getUTCHours()}:${String(reset.getUTCMinutes()).padStart(2, '0')}`;
    h.tmux.state.pane = `> go on\n  ⎿  You've hit your weekly limit · resets at ${at} (UTC)\n\n> \n`;
    await tick();
    await tick();
    const moved = await running();
    assert.equal(moved.provider, 'grok');
    assert.equal(moved.reason, 'it hit its usage limit');
    h.clock.advance(2 * HOUR);
    await tick();
    const early = await provider();
    assert.equal(early, 'grok');
    h.clock.advance(HOUR);
    await tick();
    const back = await provider();
    assert.equal(back, 'claude');
  });

  it('moves on when the fallback hits its limit too', async () => {
    const grok = await login('grok');
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    await limit(grok);
    await tick();
    const now = await running();
    assert.equal(now.accountId, codex);
    assert.equal(now.reason, 'account grok is usage limited');
  });

  it('uses the other accounts of the provider first', async () => {
    await login('grok');
    const second = await login('claude', { label: 'second' });
    await tick();
    await limit(claude);
    await tick();
    const now = await running();
    assert.equal(now.accountId, second);
    assert.equal(now.from, undefined);
  });

  it('keeps a conversation that works through a short error of another run', async () => {
    await login('grok');
    await tick();
    await h.services.accounts.setError(claude, 'rate limited: 429');
    await tick();
    const now = await provider();
    assert.equal(now, 'claude');
  });

  it('moves away from a sign-in screen', async () => {
    fakes.claude.paneHints = {
      ...fakes.claude.paneHints,
      login: [/^\s*Select login method:/m],
    };
    await login('grok');
    await tick();
    h.tmux.state.pane = paneFixture('claude-login-method');
    await tick();
    await tick();
    const now = await provider();
    assert.equal(now, 'grok');
  });

  it('stays while a draft may only read like the sign-in screen', async () => {
    await login('grok');
    await tick();
    h.tmux.state.pane =
      'Select login method:\n❯ 1. Claude account with subscription';
    await tick();
    await tick();
    const now = await running();
    assert.equal(now.provider, 'claude');
    assert.equal(now.error, null);
  });

  it('waits less and less eagerly for a CLI that keeps failing', async () => {
    await login('codex');
    const { clock, tmux } = h;
    /** Claude Code exits right after each start, until Codex takes over. */
    const fail = async () => {
      for (let pass = 0; pass < 9; pass++) {
        const id = await provider();
        if (id === 'codex') {
          return pass;
        }
        tmux.state.dead = true;
        await tick();
        clock.advance(30_000);
      }
      return assert.fail('no fallback took over');
    };
    await tick();
    tmux.state.dead = true;
    await tick();
    const retried = await provider();
    assert.notEqual(retried, 'codex', 'one failure is retried');
    await fail();
    const { reason } = await running();
    assert.equal(reason, 'it keeps failing');

    for (const wait of [5, 10, 20]) {
      tmux.state.pane = CODEX_READY;
      await tick();
      clock.advance((wait - 1) * MIN);
      await tick();
      const held = await provider();
      assert.equal(held, 'codex', `it is not tried before ${wait} minutes`);
      clock.advance(6 * MIN);
      await tick();
      await tick();
      const again = await provider();
      assert.equal(again, 'claude');
      await fail();
    }
  });

  it('keeps the session when no fallback can start', async () => {
    fakes.codex.buildInteractive = () => {
      throw new Error('missing CLI configuration');
    };
    fakes.codex.buildHeadlessTurn = undefined;
    await login('codex');
    await tick();
    await limit(claude);
    await tick();
    assert.equal(h.tmux.state.kills, 0);
    const now = await running();
    assert.equal(now.provider, 'claude');
  });

  it('runs a fallback in turns when its login works only for those', async () => {
    fakes.codex.buildInteractive = () => {
      throw new TypeError('an API key works only for codex exec');
    };
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    const now = await running();
    assert.equal(now.accountId, codex);
    assert.equal(now.mode, 'headless');
  });

  it('moves a headless orchestrator, and keeps a saved change for its return', async () => {
    const grok = await login('grok');
    await configure({ mode: 'headless' });
    await tick();
    await limit(claude);
    await configure({ model: 'sonnet' });
    await tick();
    const now = await running();
    assert.equal(now.accountId, grok);
    await recover(claude);
    h.clock.advance(6 * MIN);
    await tick();
    const back = await provider();
    assert.equal(back, 'claude');
    assert.equal(fakes.claude.turns.at(-1)?.model, 'sonnet');
  });

  it('stays after one failed turn, and moves after the second', async () => {
    fakes.claude = fake('claude', createClaudeAdapter(), OUTAGE);
    await login('grok');
    await configure({ mode: 'headless' });
    await ask();
    await tick();
    assert.equal(fakes.claude.turns.length, 1);
    await run(14 * MIN);
    const waiting = await running();
    assert.equal(waiting.provider, 'claude', 'one error passes by itself');
    assert.equal(fakes.claude.turns.length, 1, 'its account cools down');

    await run(10 * MIN);
    assert.equal(fakes.claude.turns.length, 2);
    const now = await running();
    assert.equal(now.provider, 'grok');
    assert.equal(now.reason, 'it keeps failing');
  });

  it('judges a session by its own account, not by one that is worse off', async () => {
    await login('grok');
    await tick();
    const second = await login('claude', { label: 'a second' });
    await limit(second);
    await h.services.accounts.setError(claude, 'rate limited: 429');
    await tick();
    const now = await running();
    assert.equal(now.accountId, claude);
    assert.equal(h.tmux.state.kills, 0);
  });

  it('swaps less and less often with a CLI that keeps failing in turns', async () => {
    fakes.claude = fake('claude', createClaudeAdapter(), OUTAGE);
    await login('grok');
    await configure({ mode: 'headless' });
    await run(8 * HOUR);
    const returns = moveAlerts().filter(
      ({ data }) => data.severity === 'success'
    );
    const waits = returns.map(({ at }, index) =>
      index ? at - returns[index - 1].at : 0
    );
    assert.deepEqual(
      waits.slice(1),
      waits.slice(1).toSorted((a, b) => a - b)
    );
    assert.ok(moves().length <= 12, `${moves().length} moves`);
  });

  it('swaps less and less often between two fallbacks that both fail', async () => {
    fakes.grok = fake('grok', createGrokAdapter(), OUTAGE);
    fakes.codex = fake('codex', createCodexAdapter(), OUTAGE);
    fakes.codex.buildInteractive = () => {
      throw new TypeError('an API key works only for codex exec');
    };
    await login('grok');
    await login('codex');
    await limit(claude);
    await run(8 * HOUR);
    const early = moveAlerts().filter(
      ({ at }) => at < h.clock.now() - 4 * HOUR
    );
    assert.ok(moves().length <= 20, `${moves().length} moves`);
    assert.ok(moves().length - early.length <= 4, `${early.length} early`);
  });

  it('comes back less and less often to a limit that names no reset', async () => {
    await login('grok');
    await run(12 * HOUR, async () => {
      const id = await provider();
      if (id === 'claude') {
        h.tmux.state.pane =
          "> go on\n  ⎿  You've hit your monthly limit\n\n> \n";
      }
    });
    assert.ok(moves().length <= 14, `${moves().length} moves`);
    const now = await provider();
    assert.equal(now, 'grok');
  });

  it('comes back at each reset of a limit it works up to', async () => {
    await login('grok');
    await tick();
    for (let round = 0; round < 8; round++) {
      await h.services.accounts.setCooldown(claude, {
        until: h.clock.now() + 30 * MIN,
        error: 'usage limit',
      });
      await tick();
      const away = await provider();
      assert.equal(away, 'grok');
      await run(31 * MIN);
      const back = await provider();
      assert.equal(back, 'claude', `round ${round}`);
      h.clock.advance(2 * HOUR);
      await tick();
    }
  });

  it('goes back although a request stays open', async () => {
    await login('grok');
    await ask();
    await tick();
    await limit(claude);
    await run(2 * HOUR);
    const away = await provider();
    assert.equal(away, 'grok');
    await recover(claude);
    await run(15 * MIN);
    const back = await provider();
    assert.equal(back, 'claude');
    assert.match(
      String(fakes.claude.builds.at(-1)?.initialPrompt),
      /Open requests \(1\)/,
      'it is told about the request'
    );
  });

  it('keeps giving work to a fallback through short errors of other runs', async () => {
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    h.tmux.state.pane = CODEX_READY;
    await ask();
    await run(30 * MIN, async () => {
      await h.services.accounts.setError(codex, 'rate limited: 429');
      await h.services.board.set(
        'Working',
        { by: 'token:orchestrator' },
        { section: 'main' }
      );
    });
    const now = await running();
    assert.equal(now.accountId, codex);
    assert.equal(h.tmux.sessions.length, 2, 'the same session all along');
    assert.ok(h.countOf('orchestrator.nudged') > 0, 'the request reached it');
  });

  it('ends a fallback at its limit when nothing else can run, and starts again with the first that can', async () => {
    const grok = await login('grok');
    await tick();
    await limit(claude);
    await tick();
    await ask();
    await h.services.accounts.setCooldown(grok, {
      until: h.clock.now() + 2 * HOUR,
      error: 'usage limit',
    });
    await run(HOUR);
    const ended = await running();
    assert.equal(ended.state, 'failed');
    assert.equal(
      ended.error,
      'account claude is usage limited until 2026-01-02 00:00 UTC'
    );
    assert.deepEqual(moves().slice(1), [
      'The orchestrator stopped on Grok: account grok is usage limited, and no other provider can run. It starts again once one can.',
    ]);
    await run(HOUR + 5 * MIN);
    const now = await running();
    assert.equal(now.accountId, grok);
    assert.equal(moves().length, 3);
  });

  it('names the first reset of all its providers that can run, not only of its own and the last one', async () => {
    const grok = await login('grok');
    const codex = await login('codex');
    // It resets first, but only pinned runs may use it.
    const spare = await login('grok', { label: 'spare', weight: 0 });
    await tick();
    const start = h.clock.now();
    /** @param {string} id @param {number} hours */
    const limitFor = (id, hours) =>
      h.services.accounts.setCooldown(id, {
        until: start + hours * HOUR,
        error: 'usage limit',
      });
    await limitFor(spare, 1);
    await limitFor(claude, 24);
    await tick();
    await limitFor(grok, 2);
    await tick();
    const last = await provider();
    assert.equal(last, 'codex');
    h.tmux.state.pane = CODEX_READY;
    await limitFor(codex, 24);
    await tick();
    await tick();
    const { usageLimited } = await h.orchestrator.status();
    assert.equal(usageLimited?.resetsAt, start + 2 * HOUR);
    h.clock.advance(2 * HOUR);
    await tick();
    const now = await running();
    assert.equal(now.accountId, grok);
  });

  it('names no reset of a provider whose CLI cannot start', async () => {
    const grok = await login('grok');
    const codex = await login('codex');
    await tick();
    const start = h.clock.now();
    await limit(claude);
    await tick();
    await h.services.accounts.setCooldown(grok, {
      until: start + HOUR,
      error: 'usage limit',
    });
    await tick();
    fakes.grok.buildHeadlessTurn = undefined;
    h.tmux.state.pane = CODEX_READY;
    await limit(codex);
    await tick();
    await tick();
    const { usageLimited } = await h.orchestrator.status();
    assert.equal(usageLimited?.resetsAt, start + 24 * HOUR);
  });

  it('starts nothing on a fallback without access, and says why', async () => {
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    await h.services.accounts.update(codex, { enabled: false });
    await assert.rejects(
      h.orchestrator.tmuxDriver.launch({ reason: 'a test', resume: true }),
      /the fallback cannot start: account codex is disabled/
    );
  });

  it('still reports a dialog that holds the move', async () => {
    await login('grok');
    await tick();
    h.tmux.state.pane = DIALOG_PANE;
    await limit(claude);
    await tick();
    h.clock.advance(HOUR);
    await tick();
    const status = await h.orchestrator.status();
    assert.equal(status.session?.provider, 'claude');
    assert.equal(status.dialog, true);
    assert.equal(
      status.error,
      'Account change is waiting: dialog or selection open'
    );
    assert.ok(
      h.recorded.some(({ data }) => data?.kind === 'orchestrator.dialog'),
      'the owner is asked to answer it'
    );
  });
});

describe('which fallbacks may run', () => {
  it('checks an account before it gets work, trying each one once', async t => {
    // With equal draws the heavier account comes first.
    t.mock.method(Math, 'random', () => 0.5);
    await login('grok', { label: 'first', weight: 5 });
    const second = await login('grok', { label: 'second' });
    broken.add('first');
    await tick();
    assert.deepEqual(checked, [], 'nothing is checked while Claude works');
    await limit(claude);
    await tick();
    await tick();
    const now = await running();
    assert.equal(now.accountId, second);
    assert.deepEqual(checked, ['first', 'second']);
  });

  it('checks a login again after a day, and never one that just failed', async () => {
    const grok = await login('grok');
    await h.services.accounts.test(grok);
    broken.add('grok');
    checked.length = 0;
    h.clock.advance(24 * HOUR);
    await tick();
    await limit(claude);
    for (let pass = 0; pass < 3; pass++) {
      await tick();
    }
    const now = await provider();
    assert.equal(now, 'claude');
    assert.deepEqual(checked, ['grok']);
  });

  it('follows a listed order, and stays put with an empty list', async () => {
    await login('grok');
    await login('codex');
    await tick();
    await configure({ fallbacks: [] });
    await limit(claude);
    await tick();
    const kept = await provider();
    assert.equal(kept, 'claude');
    await configure({ fallbacks: ['claude', 'codex', 'codex', 'grok'] });
    await tick();
    const moved = await provider();
    assert.equal(moved, 'codex');
  });

  it('stays on its provider until fallbacks are turned on', async () => {
    await login('grok');
    await configure({ fallbacks: null });
    await tick();
    await limit(claude);
    await tick();
    const kept = await provider();
    assert.equal(kept, 'claude');
    await configure({ fallbacks: USUAL_FALLBACKS });
    await tick();
    const moved = await provider();
    assert.equal(moved, 'grok');
  });

  for (const accountFailover of [false, true]) {
    it(`keeps a ${accountFailover ? 'preferred' : 'pinned'} account on its provider unless fallbacks are listed`, async () => {
      await login('grok');
      await configure({ account: claude, accountFailover, fallbacks: null });
      await tick();
      await limit(claude);
      await tick();
      const kept = await provider();
      assert.equal(kept, 'claude');
      await configure({ fallbacks: ['grok'] });
      await tick();
      const moved = await provider();
      assert.equal(moved, 'grok');
    });
  }

  it('keeps a local model on this node unless fallbacks are listed', async () => {
    fakes.ollama = fake('ollama', createClaudeAdapter(), OUTAGE);
    await login('grok');
    await configure({
      provider: 'ollama',
      model: 'qwen3',
      effort: null,
      mode: 'headless',
      fallbacks: null,
    });
    await ask();
    await run(HOUR);
    assert.ok(fakes.ollama.turns.length > 1);
    assert.equal(fakes.grok.turns.length, 0);
    assert.deepEqual(moves(), []);

    await configure({ fallbacks: ['grok'] });
    await tick();
    const now = await provider();
    assert.equal(now, 'grok');
  });

  it('gives no more work to a fallback that was taken off the list, and ends it', async () => {
    await login('codex');
    await tick();
    await limit(claude);
    await tick();
    h.tmux.state.pane = CODEX_DRAFT;
    h.clock.advance(MIN);
    await configure({ fallbacks: [] });
    const { tmuxDriver } = h.orchestrator;
    const sent = await tmuxDriver.typeLine('private');
    assert.notEqual(sent, 'sent');
    assert.deepEqual(h.tmux.typed, []);
    await tick();
    const kept = await running();
    assert.equal(kept.provider, 'codex', 'the draft is kept');

    h.tmux.state.pane = CODEX_READY;
    await tick();
    await tick();
    const ended = await running();
    assert.equal(ended.provider, undefined);
    assert.equal(ended.state, 'failed');
    assert.equal(
      ended.error,
      'account claude is usage limited until 2026-01-02 00:00 UTC'
    );
    assert.deepEqual(moves().slice(1), [
      'The orchestrator stopped on OpenAI Codex: it is no longer a fallback, and no other provider can run. It starts again once one can.',
    ]);

    await recover(claude);
    await tick();
    await tick();
    const back = await provider();
    assert.equal(back, 'claude');
    assert.equal(moves().at(-1), 'The orchestrator is back on Claude Code.');
    assert.equal(moves().length, 3);
  });

  it('starts a fallback again on a replaced credential before it gets more work', async () => {
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    h.tmux.state.pane = CODEX_READY;
    await tick();
    const started = h.tmux.sessions.length;
    await h.services.accounts.update(codex, { secret: 'another key' });
    const { tmuxDriver } = h.orchestrator;
    const sent = await tmuxDriver.typeLine('private');
    assert.notEqual(sent, 'sent');
    assert.deepEqual(h.tmux.typed, []);
    h.tmux.state.pane = CODEX_DRAFT;
    await tick();
    assert.equal(h.tmux.sessions.length, started, 'the draft is kept');

    h.tmux.state.pane = CODEX_READY;
    await tick();
    assert.equal(h.tmux.sessions.length, started + 1);
    const now = await running();
    assert.equal(now.accountId, codex);
    assert.equal(now.reason, 'account claude is usage limited');
    assert.deepEqual(checked, ['codex', 'codex'], 'the new key is checked');
    h.tmux.state.pane = CODEX_READY;
    const resent = await tmuxDriver.typeLine('hello');
    assert.equal(resent, 'sent');
  });
});

describe('a replaced credential', () => {
  it('starts the configured provider again before it gets more work', async () => {
    await configure({ account: claude });
    await tick();
    await h.services.accounts.update(claude, { secret: 'another key' });
    const { tmuxDriver } = h.orchestrator;
    const sent = await tmuxDriver.typeLine('private');
    assert.notEqual(sent, 'sent');
    assert.deepEqual(h.tmux.typed, []);
    h.tmux.state.pane = DRAFT_PANE;
    await tick();
    assert.equal(h.tmux.sessions.length, 1, 'the draft is kept');
    h.tmux.state.pane = READY_PANE;
    await tick();
    assert.equal(h.tmux.sessions.length, 2);
    assert.equal(fakes.claude.builds.at(-1)?.resume, true);
    await tick();
    assert.equal(h.tmux.sessions.length, 2, 'once');
  });

  it('leaves a session from before the update alone', async () => {
    await tick();
    const { runtime } = h.orchestrator;
    const key = `started:${h.nodeId}:claude`;
    const { credential, ...old } = await runtime.kvGet(key);
    assert.ok(credential);
    await runtime.kvSet(key, old);
    await runtime.kvDelete(`pane:${h.nodeId}`);
    await h.orchestrator.stop();
    await h.orchestrator.start();
    await tick();
    assert.equal(h.tmux.sessions.length, 1);
    const allowed = await runtime.maySend('a test');
    assert.equal(allowed, true);
    const status = await h.orchestrator.status();
    assert.equal(JSON.stringify(status).includes(credential), false);
  });
});

describe('a restart during an outage', () => {
  it('takes over the pane a daemon restart left, whichever provider it runs', async () => {
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    h.tmux.state.pane = CODEX_READY;
    await h.orchestrator.stop();
    await h.orchestrator.start();
    await tick();
    const adopted = await running();
    assert.equal(adopted.accountId, codex);
    assert.equal(adopted.from, 'claude');
    assert.equal(h.tmux.sessions.length, 2, 'nothing started again');
  });

  it('moves a pane whose provider went away while the daemon was down', async () => {
    await login('grok');
    await configure({ account: claude, fallbacks: ['grok'] });
    await tick();
    await h.orchestrator.stop();
    await h.services.accounts.update(claude, { enabled: false });
    h.tmux.state.pane = DRAFT_PANE;
    await h.orchestrator.start();
    await tick();
    const kept = await running();
    assert.equal(kept.provider, 'claude');
    assert.match(String(kept.error), /draft in prompt/);
    h.tmux.state.pane = READY_PANE;
    await tick();
    const now = await provider();
    assert.equal(now, 'grok');
  });

  it('leaves a fallback that lost its account while the daemon was down', async () => {
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    await h.orchestrator.stop();
    await recover(claude);
    await h.services.accounts.update(codex, { enabled: false });
    h.tmux.state.pane = CODEX_DRAFT;
    await h.orchestrator.start();
    await tick();
    const kept = await running();
    assert.equal(kept.accountId, codex);
    assert.match(String(kept.error), /draft in prompt/);
    h.tmux.state.pane = CODEX_READY;
    await tick();
    const now = await running();
    assert.equal(now.accountId, claude);
  });

  it('knows a pane by the provider it was started with, not by a saved change', async () => {
    await login('codex');
    await tick();
    await configure({ provider: 'codex' });
    await h.orchestrator.stop();
    await h.orchestrator.start();
    await tick();
    const now = await running();
    assert.equal(now.provider, 'claude');
    assert.equal(h.tmux.sessions.length, 1);
  });

  it('replaces a pane that ended while the daemon was down', async () => {
    await login('grok');
    await tick();
    await h.orchestrator.stop();
    await limit(claude);
    h.tmux.state.dead = true;
    await h.orchestrator.start();
    await tick();
    const now = await provider();
    assert.equal(now, 'grok');
    assert.equal(h.tmux.state.alive, false);
  });

  it('starts by hand on a fallback, and on the configured provider as soon as it can', async () => {
    const { orchestrator } = h;
    await login('grok');
    await tick();
    await orchestrator.stopSession({ by: 'admin' });
    await limit(claude);
    await orchestrator.startSession({ by: 'admin' });
    await waitUntil(() => !orchestrator.headless.running, { what: 'a turn' });
    const started = await running();
    assert.equal(started.provider, 'grok');
    assert.equal(started.reason, 'account claude is usage limited');

    await recover(claude);
    await orchestrator.restart({ by: 'admin' });
    const back = await running();
    assert.equal(back.provider, 'claude');
    assert.equal(back.from, undefined);
    assert.deepEqual(moves(), [
      'The orchestrator moved from Claude Code to Grok: account claude is usage limited. It works without the confirmation gate there.',
      'The orchestrator is back on Claude Code.',
    ]);
    assert.equal(moveAlerts().at(-1)?.data.severity, 'success');
  });

  it('refuses a start by hand with the reason when nothing can run', async () => {
    await limit(claude);
    await assert.rejects(
      h.orchestrator.startSession({ by: 'admin' }),
      /Claude Code cannot start: account claude is usage limited/
    );
  });

  it('asks for the terms review instead of starting elsewhere by hand', async () => {
    await login('grok');
    await h.services.accounts.remove(claude);
    await h.services.accounts.create({
      provider: 'claude',
      label: 'unreviewed',
      authKind: 'api_key',
      secret: 'test',
    });
    await assert.rejects(
      h.orchestrator.startSession({ by: 'admin' }),
      /Claude Code cannot start: terms review needed/
    );
  });

  it('keeps a conversation that works when a restart by hand meets a short error', async () => {
    const { orchestrator } = h;
    await login('grok');
    await tick();
    await h.services.accounts.setError(claude, 'rate limited: 429');
    await configure({ model: 'sonnet' });
    await assert.rejects(
      orchestrator.restart({ by: 'admin' }),
      /Claude Code cannot start: account claude is cooling down/
    );
    await tick();
    const kept = await running();
    assert.equal(kept.provider, 'claude');
    assert.equal(h.tmux.state.kills, 0);
    assert.deepEqual(moves(), []);

    h.clock.advance(15 * MIN);
    await orchestrator.restart({ by: 'admin' });
    assert.equal(fakes.claude.builds.at(-1)?.model, 'sonnet');
  });

  it('restarts a fallback by hand while its own provider cools down', async () => {
    const { orchestrator } = h;
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    await recover(claude);
    await h.services.accounts.setError(claude, 'rate limited: 429');
    await orchestrator.restart({ by: 'admin' });
    const now = await running();
    assert.equal(now.accountId, codex);
    assert.equal(h.tmux.sessions.length, 3);
    assert.equal(moves().length, 1, 'nothing moved');
  });

  it('says nothing about a fallback while it is stopped', async () => {
    const { orchestrator } = h;
    await login('grok');
    await tick();
    await limit(claude);
    await tick();
    await orchestrator.stopSession({ by: 'admin' });
    const status = await orchestrator.status();
    assert.equal(status.provider, 'claude');
    assert.equal(status.failover, undefined);
  });
});

describe('Grok Build itself', () => {
  it('takes over with its own key, and hands back', async () => {
    await installGrok(
      '{"type":"end","stopReason":"end_turn","sessionId":"g1"}'
    );
    const grok = await login('grok');
    await tick();
    await limit(claude);
    await tick();
    const now = await running();
    assert.equal(now.accountId, grok);
    assert.equal(now.state, 'idle');
    const { text } = await h.orchestrator.pane();
    assert.match(text, /key key of grok/);
    await recover(claude);
    h.clock.advance(6 * MIN);
    await tick();
    const back = await provider();
    assert.equal(back, 'claude');
  });

  it('gives way when it runs out of credits', async () => {
    await installGrok(
      '{"type":"error","message":"429: usage limit reached, try again in 2 hours"}'
    );
    const grok = await login('grok');
    const codex = await login('codex');
    await tick();
    await limit(claude);
    await tick();
    const { cooldownUntil } = await h.services.accounts.get(grok);
    assert.equal(cooldownUntil, h.clock.now() + 2 * HOUR);
    await tick();
    const now = await running();
    assert.equal(now.accountId, codex);
  });
});

/** What Claude Code answers until 3am. */
const NOTICE = "You've hit your weekly limit · resets 3am (UTC)";
const RESET = Date.UTC(2026, 0, 1, 3);
const REFUSED_PANE = `> go on\n  ⎿  ${NOTICE}\n\n> \n`;
const LIMIT_MENU = `> go on
  ⎿  ${NOTICE}

What do you want to do?

❯ 1. Stop and wait for limit to reset
  2. Upgrade your plan

Enter to confirm · Esc to cancel
`;

const LINE = 'one more thing';

/** @param {string} kind - Alert */
const alertsOf = kind =>
  h.recorded.filter(({ data }) => data?.kind === `orchestrator.${kind}`);

/** How often everyone was told of a pause, its end and a move. */
const news = () => ({
  paused: alertsOf('usage_limited').length,
  restored: alertsOf('usage_restored').length,
  moved: alertsOf('moved').length,
});

/** @param {Id} id - Whose headless turns got the line */
const turnsWithLine = id =>
  fakes[id].turns.filter(turn => String(turn.initialPrompt).includes(LINE));

/** How often the line was typed into a terminal. */
const typedLine = () =>
  h.tmux.typed.filter(entry => String(entry).includes(LINE)).length;

/** How often Claude Code was started. */
const starts = () => fakes.claude.builds.length + fakes.claude.turns.length;

const restartDaemon = async () => {
  await h.orchestrator.stop();
  await h.orchestrator.start();
};

/**
 * Makes the next headless turns of Claude Code fail, one for each error.
 * @param {string[]} errors - What it answers
 */
const failTurns = (...errors) => {
  const build = fakes.claude.buildHeadlessTurn;
  assert.ok(build);
  fakes.claude.buildHeadlessTurn = options => {
    const invocation = build(options);
    const error = errors.shift();
    if (error) {
      invocation.args = [
        '-e',
        `process.stderr.write(${JSON.stringify(error)}); process.exit(1);`,
      ];
    }
    return invocation;
  };
};

/**
 * Starts on Claude Code, which refuses a queued message until 3am.
 * @param {string} mode - How it runs
 */
const hitLimit = async mode => {
  await configure({ mode });
  await tick();
  await queueMessage(h.orchestrator.runtime, { line: LINE });
  if (mode === 'tmux') {
    h.tmux.state.pane = REFUSED_PANE;
  } else {
    failTurns(NOTICE);
  }
  await tick();
};

for (const mode of ['tmux', 'headless']) {
  describe(`a usage limit in ${mode} mode`, () => {
    beforeEach(() => {
      // Only the manual clock may wake it.
      h.orchestrator.headless.wakeDebounceMs = HOUR;
    });

    it('goes to another account of the provider first, and says nothing', async () => {
      await login('grok');
      await login('claude', { label: 'pins only', weight: 0 });
      const second = await login('claude', { label: 'second', weight: 1 });
      await h.services.accounts.update(second, { enabled: false });
      await configure({ mode });
      await tick();
      await h.services.accounts.update(second, { enabled: true });
      await hitLimit(mode);
      await run(3 * MIN);
      const now = await running();
      assert.equal(now.accountId, second);
      assert.equal(now.from, undefined);
      assert.deepEqual(news(), { paused: 0, restored: 0, moved: 0 });
      const { usageLimited } = await h.orchestrator.status();
      assert.equal(usageLimited, null);
      const heard = mode === 'tmux' ? typedLine() : turnsWithLine('claude');
      assert.equal(
        mode === 'tmux' ? heard : turnsWithLine('claude').length - 1,
        1,
        'the message reaches the new account once'
      );
      assert.equal(fakes.grok.turns.length, 0);
    });

    it('waits for the reset with nowhere to go, and tries again once', async () => {
      await login('grok');
      await login('claude', { label: 'pins only', weight: 0 });
      await configure({ fallbacks: [] });
      await hitLimit(mode);
      const before = fakes.claude.turns.length;
      await run(RESET - h.clock.now() - MIN);
      assert.equal(fakes.claude.turns.length, before);
      assert.deepEqual(h.tmux.typed, []);
      assert.deepEqual(news(), { paused: 1, restored: 0, moved: 0 });

      await run(MIN);
      const status = await h.orchestrator.status();
      assert.equal(status.session?.accountId, claude);
      if (mode === 'tmux') {
        assert.match(String(h.tmux.typed[0]), /usage limit should have reset/);
        assert.equal(h.tmux.sessions.length, 1);
        h.tmux.state.pane = 'working\n* Thinking (esc to interrupt)\n';
        await run(2 * MIN);
        h.tmux.state.pane = READY_PANE;
      } else {
        assert.equal(fakes.claude.turns.length, before + 1);
      }
      await run(3 * MIN);
      assert.deepEqual(news(), { paused: 1, restored: 1, moved: 0 });
      assert.equal(
        mode === 'tmux' ? typedLine() : turnsWithLine('claude').length - 1,
        1,
        'the message waited'
      );
    });

    it('goes to another provider from the last account, and back after the reset', async () => {
      const grok = await login('grok');
      await login('claude', { label: 'pins only', weight: 0 });
      await hitLimit(mode);
      const sessions = h.tmux.sessions.length;
      const refused = fakes.claude.turns.length;
      await tick();
      await run(RESET - h.clock.now() - MIN);
      const moved = await running();
      assert.equal(moved.accountId, grok);
      assert.equal(moved.from, 'claude');
      assert.equal(turnsWithLine('grok').length, 1);
      assert.deepEqual(news(), { paused: 0, restored: 0, moved: 1 });
      assert.equal(h.tmux.sessions.length, sessions, 'nothing starts Claude');
      assert.equal(fakes.claude.turns.length, refused);

      await run(3 * MIN);
      const back = await running();
      assert.equal(back.accountId, claude);
      assert.equal(back.from, undefined);
      assert.deepEqual(news(), { paused: 0, restored: 0, moved: 2 });
      if (mode === 'tmux') {
        assert.equal(fakes.claude.builds.at(-1)?.resume, true);
      } else {
        assert.ok(fakes.claude.turns.at(-1)?.sessionId);
      }
    });

    it('does not take a new account for a limited one after a daemon restart', async () => {
      await configure({ fallbacks: [] });
      await hitLimit(mode);
      await tick();
      await h.orchestrator.stop();
      h.tmux.state.alive = false;
      const second = await login('claude', { label: 'second' });
      await login('grok');
      await configure({ fallbacks: ['grok'] });
      await h.orchestrator.start();
      await tick();
      const now = await running();
      assert.equal(now.accountId, second);
      assert.equal(now.from, undefined);
      assert.equal(fakes.grok.turns.length, 0);
      assert.deepEqual(news(), { paused: 1, restored: 1, moved: 0 });
    });

    it('keeps to the limit of a CLI login through daemon restarts', async () => {
      await h.services.accounts.remove(claude);
      await configure({ fallbacks: [] });
      await hitLimit(mode);
      await tick();
      await restartDaemon();
      await login('grok');
      await configure({ fallbacks: ['grok'] });
      await tick();
      const moved = await running();
      assert.equal(moved.provider, 'grok');
      assert.equal(moved.reason, 'it hit its usage limit');
      await restartDaemon();
      await run(RESET - h.clock.now() - MIN);
      const waiting = await provider();
      assert.equal(waiting, 'grok');
      await run(3 * MIN);
      const back = await provider();
      assert.equal(back, 'claude');
      assert.deepEqual(news(), { paused: 1, restored: 0, moved: 2 });
    });

    it('leaves the CLI login at its limit for an account added meanwhile', async () => {
      await h.services.accounts.remove(claude);
      await configure({ fallbacks: [] });
      await hitLimit(mode);
      await run(3 * MIN);
      const waiting = await running();
      assert.equal(waiting.accountId, null);
      await login('claude', { label: 'pins only', weight: 0 });
      await tick();
      await h.services.accounts.create({
        provider: 'claude',
        label: 'unreviewed',
        authKind: 'api_key',
        secret: 'test',
      });
      await tick();
      const kept = await running();
      assert.equal(kept.accountId, null);
      assert.equal(kept.provider, 'claude');
      const second = await login('claude', { label: 'second' });
      await run(2 * MIN);
      const now = await running();
      assert.equal(now.accountId, second);
      assert.deepEqual(news(), { paused: 1, restored: 1, moved: 0 });
    });

    it('prefers an added account to another provider when the CLI login is at its limit', async () => {
      await h.services.accounts.remove(claude);
      await hitLimit(mode);
      await run(3 * MIN);
      await login('grok');
      const second = await login('claude', { label: 'second' });
      await run(2 * MIN);
      const now = await running();
      assert.equal(now.accountId, second);
      assert.equal(fakes.grok.turns.length, 0);
      assert.deepEqual(news(), { paused: 1, restored: 1, moved: 0 });
    });

    it('comes back on an added account long before the CLI login resets', async () => {
      await login('grok');
      await h.services.accounts.remove(claude);
      await hitLimit(mode);
      await run(10 * MIN);
      const away = await provider();
      assert.equal(away, 'grok');
      const { reset } = h.orchestrator.runtime.route.holds.claude;
      assert.equal(reset, RESET);
      const second = await login('claude', { label: 'second' });
      await run(2 * MIN);
      const now = await running();
      assert.equal(now.accountId, second);
      assert.deepEqual(news(), { paused: 0, restored: 0, moved: 2 });
    });

    it('leaves the CLI login alone until its reset although the fallback runs out', async () => {
      await h.services.accounts.remove(claude);
      const grok = await login('grok');
      await hitLimit(mode);
      await run(5 * MIN);
      const before = starts();
      const again = h.clock.now() + 15 * MIN;
      await h.services.accounts.setCooldown(grok, {
        until: again,
        error: 'usage limit',
      });
      await run(10 * MIN);
      const ended = await h.orchestrator.status();
      assert.equal(ended.session, null);
      assert.equal(ended.state, 'failed');
      assert.equal(
        ended.error,
        'Claude Code is usage limited until 2026-01-01 03:00 UTC'
      );
      const { since, ...limited } = ended.usageLimited ?? {};
      assert.ok(since);
      assert.deepEqual(limited, {
        text: 'account grok is usage limited',
        resetsAt: again,
      });
      const shared = await h.services.kv.get('orchestrator', 'usageLimited');
      assert.equal(shared?.resetsAt, again, 'who writes hears of it');
      assert.deepEqual(moves().slice(1), [
        'The orchestrator stopped on Grok: account grok is usage limited, and no other provider can run. It starts again once one can.',
      ]);

      await restartDaemon();
      await run(10 * MIN);
      const resumed = await h.orchestrator.status();
      assert.equal(resumed.session?.accountId, grok);
      assert.equal(resumed.usageLimited, null);
      await h.services.accounts.setCooldown(grok, {
        until: RESET + HOUR,
        error: 'usage limit',
      });
      await run(RESET - h.clock.now() - MIN);
      assert.equal(starts(), before, 'nothing starts Claude Code');
      await run(3 * MIN);
      const back = await provider();
      assert.equal(back, 'claude');
      assert.deepEqual(news(), { paused: 0, restored: 0, moved: 5 });
    });

    it('leaves an account of a fallback that is now kept for pinned runs', async () => {
      const one = await login('codex', { label: 'one' });
      await configure({ mode });
      await limit(claude);
      await tick();
      const first = await running();
      assert.equal(first.accountId, one);
      h.tmux.state.pane = CODEX_READY;
      const two = await login('codex', { label: 'two' });
      await h.services.accounts.update(one, { weight: 0 });
      await tick();
      const now = await running();
      assert.equal(now.accountId, two);
      assert.equal(moves().length, 1, 'the provider did not change');

      h.tmux.state.pane = CODEX_READY;
      await h.services.accounts.update(two, { weight: 0 });
      await run(3 * MIN);
      const ended = await running();
      assert.equal(ended.provider, undefined);
      assert.match(
        String(moves().at(-1)),
        /stopped on OpenAI Codex: account two is kept for pinned runs/
      );
    });

    it('leaves its own account once that is kept for pinned runs and another provider is free', async () => {
      await configure({ mode });
      await tick();
      await h.services.accounts.update(claude, { weight: 0 });
      await run(3 * MIN);
      const kept = await running();
      assert.equal(kept.accountId, claude, 'nothing else can run');
      const grok = await login('grok');
      await queueMessage(h.orchestrator.runtime, { line: LINE });
      await tick();
      const now = await running();
      assert.equal(now.accountId, grok);
      assert.equal(now.reason, 'every claude account is kept for pinned runs');
      await run(2 * MIN);
      assert.equal(typedLine() + turnsWithLine('claude').length, 0);
      assert.equal(turnsWithLine('grok').length, 1);
      await h.services.accounts.update(claude, { weight: 1 });
      await run(6 * MIN);
      const back = await running();
      assert.equal(back.accountId, claude);
    });

    for (const policy of ['Automatic', 'another pin']) {
      it(`tells that a pause is over when ${policy} replaces the pinned account`, async () => {
        const second = await login('claude', { label: 'second' });
        await configure({
          account: claude,
          accountFailover: false,
          fallbacks: ['grok'],
        });
        await hitLimit(mode);
        await run(3 * MIN);
        assert.deepEqual(news(), { paused: 1, restored: 0, moved: 0 });
        await configure({ account: policy === 'Automatic' ? null : second });
        await run(3 * MIN);
        const now = await running();
        assert.equal(now.accountId, second);
        assert.deepEqual(news(), { paused: 1, restored: 1, moved: 0 });
        assert.deepEqual(h.orchestrator.runtime.route.holds, {});
      });
    }

    it('starts another provider although the last one left a pause', async () => {
      await h.services.accounts.remove(claude);
      await configure({ fallbacks: [] });
      await hitLimit(mode);
      await tick();
      await h.orchestrator.stop();
      h.tmux.state.alive = false;
      await login('grok');
      await configure({ provider: 'codex', fallbacks: ['grok'] });
      await h.orchestrator.start();
      await tick();
      const now = await running();
      assert.equal(now.provider, 'codex');
      assert.equal(now.from, undefined);
    });
  });
}

describe('a usage limit and what follows it', () => {
  it('does not read the old notice of a resumed conversation as a new limit', async () => {
    await login('grok');
    await hitLimit('tmux');
    await run(RESET - h.clock.now());
    const back = await provider();
    assert.equal(back, 'claude');
    h.tmux.state.pane = REFUSED_PANE;
    await tick();
    const kept = await provider();
    assert.equal(kept, 'claude');
    const free = await h.services.accounts.get(claude);
    assert.equal(free.cooldownUntil, RESET);

    // Still there after the start, it is the answer to the new prompt.
    h.clock.advance(MIN);
    await tick();
    const again = await provider();
    assert.equal(again, 'grok');
    const { cooldownUntil } = await h.services.accounts.get(claude);
    assert.equal(cooldownUntil, h.clock.now() + HOUR);
    const { until, count } = h.orchestrator.runtime.route.holds.claude;
    assert.equal(count, 2);
    assert.equal(until, h.clock.now() + 10 * MIN);
    assert.deepEqual(news(), { paused: 0, restored: 0, moved: 3 });
  });

  it('waits longer after each limit of a CLI login, however far its resets are', async () => {
    await h.services.accounts.remove(claude);
    await login('grok');
    await tick();
    for (const count of [1, 2]) {
      h.tmux.state.pane = REFUSED_PANE.replace('3am', `Jan ${count * 4}, 3am`);
      h.clock.advance(MIN);
      await tick();
      const away = await provider();
      assert.equal(away, 'grok');
      const held = h.orchestrator.runtime.route.holds.claude;
      assert.equal(held.count, count);
      h.clock.set(held.reset);
      await tick();
      await tick();
      const back = await provider();
      assert.equal(back, 'claude');
    }
  });

  it('starts on an added account although the CLI login left a pause', async () => {
    await h.services.accounts.remove(claude);
    await configure({ fallbacks: [] });
    await hitLimit('tmux');
    await h.orchestrator.stop();
    h.tmux.state.alive = false;
    const second = await login('claude', { label: 'second' });
    await login('grok');
    await configure({ fallbacks: ['grok'] });
    await h.orchestrator.start();
    await tick();
    const now = await running();
    assert.equal(now.accountId, second);
    assert.deepEqual(news(), { paused: 1, restored: 1, moved: 0 });
  });

  it('leaves the limit menu alone once it moved away', async () => {
    await login('grok');
    await tick();
    h.tmux.state.pane = LIMIT_MENU;
    await tick();
    await run(RESET - h.clock.now() + 3 * MIN);
    const back = await provider();
    assert.equal(back, 'claude');
    assert.equal(h.tmux.sessions.length, 2);
    const reasons = h.recorded
      .filter(({ type }) => type === 'orchestrator.restarted')
      .map(({ data }) => data.reason);
    assert.deepEqual(new Set(reasons), new Set([PROVIDER_MOVED]));
  });

  for (const target of /** @type {const} */ (['claude', 'grok'])) {
    it(`tells of a pause a draft causes, and of its end on ${target}`, async () => {
      await tick();
      const next = await login(target, { label: 'next' });
      h.tmux.state.pane = REFUSED_PANE.replace('> \n', '> my draft\n');
      await tick();
      await run(3 * MIN);
      const kept = await running();
      assert.equal(kept.accountId, claude);
      assert.deepEqual(news(), { paused: 1, restored: 0, moved: 0 });
      h.tmux.state.pane = REFUSED_PANE;
      await tick();
      await tick();
      const now = await running();
      assert.equal(now.accountId, next);
      const same = target === 'claude';
      assert.deepEqual(news(), {
        paused: 1,
        restored: Number(same),
        moved: Number(!same),
      });
    });
  }

  it('notes that a message was answered before another account takes over', async () => {
    const { sendKeys, state } = h.tmux;
    await tick();
    const second = await login('claude', { label: 'second' });
    let answered = '';
    h.tmux.sendKeys = async (...keys) => {
      await sendKeys(...keys);
      answered = state.pane;
      state.pane = 'working\n✻ Thinking… (esc to interrupt)\n\n> \n';
    };
    await queueMessage(h.orchestrator.runtime, { line: LINE });
    await tick();
    assert.equal(typedLine(), 1);
    await h.services.accounts.update(claude, { weight: 0 });
    await tick();
    state.pane = answered;
    for (let pass = 0; pass < 4; pass++) {
      await tick();
    }
    const now = await running();
    assert.equal(now.accountId, second);
    assert.equal(typedLine(), 1, 'the new session does not get it again');
  });

  it('keeps a CLI login that works when an account is added that cannot run', async () => {
    await h.services.accounts.remove(claude);
    await login('grok');
    await tick();
    await login('claude', { label: 'pins only', weight: 0 });
    await queueMessage(h.orchestrator.runtime, { line: LINE });
    await run(3 * MIN);
    const now = await running();
    assert.deepEqual(now, {
      provider: 'claude',
      accountId: null,
      mode: 'tmux',
      from: undefined,
      reason: undefined,
      error: null,
      state: 'idle',
    });
    assert.equal(h.tmux.sessions.length, 1);
    assert.equal(typedLine(), 1);
  });

  it('goes on after the reset on the account it had before a daemon restart', async () => {
    await configure({ fallbacks: [] });
    await hitLimit('tmux');
    await tick();
    await restartDaemon();
    await tick();
    const adopted = await h.orchestrator.status();
    assert.equal(adopted.session?.accountId, claude);
    assert.ok(adopted.usageLimited);
    await h.services.accounts.update(claude, { weight: 0 });
    await run(RESET - h.clock.now());
    assert.match(String(h.tmux.typed[0]), /usage limit should have reset/);
    assert.equal(h.tmux.sessions.length, 1);
  });

  it('says why a restart cannot start again', async () => {
    await h.services.accounts.remove(claude);
    await tick();
    await login('claude', { label: 'pins only', weight: 0 });
    const reason = 'every claude account is kept for pinned runs';
    await assert.rejects(
      h.orchestrator.restart({ by: 'admin' }),
      new RegExp(`Claude Code cannot start: ${reason}`, 'u')
    );
    assert.equal(h.tmux.state.kills, 0, 'the terminal goes on');
    h.tmux.state.pane = LIMIT_MENU;
    await tick();
    await run(RESET - h.clock.now() + 3 * MIN);
    const now = await running();
    assert.equal(now.provider, undefined);
    assert.equal(now.state, 'failed');
    assert.equal(now.error, reason);
    const second = await login('claude', { label: 'second' });
    await tick();
    const started = await running();
    assert.equal(started.accountId, second);
  });

  it('tells only of the move when a start by hand ends the pause', async () => {
    const { orchestrator } = h;
    await configure({ fallbacks: [] });
    await hitLimit('tmux');
    await orchestrator.stopSession({ by: 'admin' });
    const grok = await login('grok');
    await configure({ fallbacks: ['grok'] });
    await orchestrator.startSession({ by: 'admin' });
    await tick();
    const now = await running();
    assert.equal(now.accountId, grok);
    assert.deepEqual(news(), { paused: 1, restored: 0, moved: 1 });
    const { usageLimited } = await orchestrator.status();
    assert.equal(usageLimited, null);
  });

  it('tries the other account of a fallback before the next provider', async () => {
    const grok = await login('grok');
    const one = await login('codex', { label: 'one' });
    const two = await login('codex', { label: 'two' });
    await limit(claude);
    await limit(grok);
    await tick();
    const first = await running();
    h.tmux.state.pane = CODEX_READY;
    await recover(grok);
    await limit(String(first.accountId));
    await tick();
    const second = await running();
    assert.deepEqual(
      [first.accountId, second.accountId].toSorted(),
      [one, two].toSorted()
    );
    assert.equal(moves().length, 1, 'the provider did not change');
  });

  it('does not take repeated limits for a failing CLI', async () => {
    const short = 'Usage limit reached. Try again in 5 minutes.';
    await h.services.accounts.remove(claude);
    h.orchestrator.headless.wakeDebounceMs = HOUR;
    failTurns(short, short);
    await configure({ mode: 'headless' });
    await tick();
    await run(5 * MIN);
    assert.equal(fakes.claude.turns.length, 2);
    await tick();
    h.clock.advance(5 * MIN);
    await login('grok');
    await tick();
    assert.equal(fakes.claude.turns.length, 3);
    const now = await provider();
    assert.equal(now, 'claude');
  });

  it('starts again on a replaced credential instead of moving away', async () => {
    await configure({ fallbacks: [] });
    await hitLimit('tmux');
    await login('grok');
    await configure({ fallbacks: ['grok'] });
    await h.services.accounts.update(claude, { secret: 'another key' });
    await tick();
    const now = await running();
    assert.equal(now.accountId, claude);
    assert.equal(h.tmux.sessions.length, 2);
    assert.deepEqual(news(), { paused: 1, restored: 1, moved: 0 });
  });
});
