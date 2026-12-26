import { afterEach, beforeEach } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';
import { createGrokAdapter } from '#providers/grok/index.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';
import { USUAL_FALLBACKS } from '#web/lib/orchestrator-fallbacks.mjs';

import { createFakeProvider, createHarness } from './fixtures/fakes.mjs';

/** @import { VespiaryEvent } from '#core/types.d.ts' */
/** @import { OrchestratorState, Session, SessionMode } from '../types.d.ts' */
/** @import { SettingsEntry } from '#services/types.d.ts' */
/** @import { ProviderAdapter } from '#providers/types.d.ts' */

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
 * @param {ProviderAdapter} real - Whose pane
 * patterns it has
 * @param {string} [headlessScript] - What a turn does, when not to answer
 * @returns {ReturnType<typeof createFakeProvider>}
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
 * @returns {Promise<string>}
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

/**
 * @param {string} id - Account that hits its limit for a day
 * @returns {Promise<void>}
 */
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

/**
 * @param {Record<string, unknown>} patch - Orchestrator settings
 * @returns {Promise<SettingsEntry>}
 */
const configure = patch => h.services.settings.update('orchestrator', patch);

/** One guard pass, and the headless turn it may start. */
const tick = async () => {
  await h.orchestrator.tick();
  await waitUntil(() => !h.orchestrator.headless.running, {
    what: 'the turn to end',
  });
};

/**
 * What runs now, and what the owner is told.
 *
 * @returns {Promise<{provider: Session['provider'] | undefined, accountId:
 * string | null | undefined, mode: SessionMode | undefined, from: string |
 * undefined, reason: string | undefined, error: string | null, state:
 * OrchestratorState}>}
 */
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

/**
 * The provider that runs now.
 *
 * @returns {Promise<Session['provider'] | undefined>}
 */
const provider = async () => {
  const now = await running();
  return now.provider;
};

/**
 * The alerts about moves.
 *
 * @returns {VespiaryEvent[]}
 */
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

export {
  CODEX_DRAFT,
  CODEX_READY,
  HOUR,
  MIN,
  OUTAGE,
  ask,
  broken,
  checked,
  claude,
  configure,
  fake,
  fakes,
  h,
  limit,
  login,
  moveAlerts,
  moves,
  provider,
  recover,
  run,
  running,
  tick,
};
