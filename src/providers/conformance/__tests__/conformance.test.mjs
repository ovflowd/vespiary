import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { MINUTE_MS } from '#core/constants.mjs';
import { createLogger } from '#core/logger.mjs';
import { socketFetch } from '#core/socket-fetch.mjs';
import { installFakeAdapter, logLines } from '#test/acp.mjs';
import {
  fakeRuns,
  signedInAccount,
  startConformDaemon,
} from '#test/conformance.mjs';
import { ownerPost } from '#test/daemon.mjs';
import { isAlive } from '#test/executor.mjs';
import { reviewedAccount } from '#test/terms.mjs';
import { waitUntil } from '#test/wait.mjs';

import { getProvider, listProviders } from '../../registry.mjs';
import {
  callsStatusTool,
  CHECKS,
  notSupported,
  runFailure,
} from '../checks.mjs';

/** What runs with the CLI itself; the rest try the ACP adapter's traps. */
const CLI_CHECKS = CHECKS.filter(check => !check.acpOnly);

/** @import { ApiToken } from '#services/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { CheckResult, Target } from '../types.d.ts' */

/**
 * Asks for one check over the owner's socket.
 *
 * @param {TestDaemon} daemon - The daemon
 * @param {string} check - The check
 * @param {{ provider?: string, model?: string, accountId?: string }} [options]
 * - The provider (default: claude), and the model and account to use
 * @returns {Promise<{ status: number, body: any }>} The answer
 */
const conform = async (
  daemon,
  check,
  { provider = 'claude', ...body } = {}
) => {
  const response = await daemon.adminFetch(
    `/api/v1/providers/${provider}/conform`,
    { method: 'POST', body: { check, ...body } }
  );

  const answer = await response.json();

  return { status: response.status, body: answer };
};

/**
 * Asks for a check in a request that can be dropped.
 *
 * @param {TestDaemon} daemon - The daemon
 * @param {AbortSignal} [signal] - Drops the request
 * @returns {Promise<Response>} The answer
 */
const startCheck = (daemon, signal) =>
  socketFetch(daemon.socket, '/api/v1/providers/claude/conform', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ check: 'answers' }),
    signal,
  });

/**
 * The tokens made for checks, ended ones too.
 *
 * @param {TestDaemon} daemon - The daemon
 * @returns {Promise<ApiToken[]>} The tokens
 */
const checkTokens = async daemon => {
  const tokens = await daemon.services.tokens.list({ includeRevoked: true });

  return tokens.filter(token => token.scope?.startsWith('conform:'));
};

/**
 * What is needed to tell which checks a provider supports.
 *
 * @param {string} id - The provider
 * @param {Partial<Target>} [options] - What differs from a provider with an
 * account
 * @returns {Target} The target
 */
const targetOf = (id, options = {}) => ({
  adapter: getProvider(id),
  settings: {},
  allProviders: {},
  model: null,
  detected: { installed: true },
  account: { id: 'ac_1', authKind: 'api_key', secret: 'k', home: '/a' },
  ...options,
});

/**
 * The checks a provider does not support.
 *
 * @param {Target} target - The provider
 * @returns {string[]} Their ids
 */
const unsupportedBy = target =>
  CHECKS.filter(check => notSupported(check, target)).map(check => check.id);

describe('provider conformance', () => {
  it('passes every check of a CLI that behaves, and cleans up after each', async () => {
    const { daemon, account } = await startConformDaemon();
    await using _ = daemon;
    for (const { id } of CLI_CHECKS) {
      const { status, body } = await conform(daemon, id, { model: 'haiku' });
      assert.equal(status, 200, JSON.stringify(body));
      const { ms, ...result } = /** @type {CheckResult} */ (body);
      assert.deepEqual(result, {
        check: id,
        ok: true,
        detail: null,
        version: '2.1.346',
      });
      assert.equal(typeof ms, 'number');
    }

    const runs = await fakeRuns(daemon, account.id);
    const turns = CLI_CHECKS.flatMap(check => check.prompts(''));
    assert.equal(runs.length, turns.length);
    for (const run of runs) {
      assert.deepEqual(run.vespiary, [], 'the gate would report to the daemon');
      assert.equal(run.gated, true, run.prompt);
      assert.equal(run.args[run.args.indexOf('--model') + 1], 'haiku');
      assert.equal(existsSync(run.cwd), false);
    }

    const tokens = await checkTokens(daemon);
    assert.equal(tokens.length, CLI_CHECKS.length);
    for (const token of tokens) {
      assert.equal(token.role, 'observer');
      assert.equal(token.revoked, true);
      assert.equal(Number(token.expiresAt) - token.createdAt, 5 * MINUTE_MS);
    }

    // The resumed turn reports its whole session, which counts once.
    const [used] = await daemon.services.usage.summary({ by: 'account' });
    assert.equal(used?.key, account.id);
    assert.equal(used?.inputTokens, 7 * turns.length);
    assert.equal(used?.outputTokens, 3 * turns.length);
    const [row] = await daemon.services.audit.list({
      action: 'provider.conform',
    });
    assert.equal(row?.target, 'claude');
    assert.deepEqual(row?.data, {
      check: CLI_CHECKS.at(-1)?.id,
      model: 'haiku',
      accountId: account.id,
    });
  });

  it('fails every check of a CLI with a canned answer', async () => {
    const { daemon } = await startConformDaemon('canned');
    await using _ = daemon;
    for (const { id } of CLI_CHECKS) {
      const { body } = await conform(daemon, id);
      assert.equal(body.ok, false, id);
      assert.match(body.detail, /\w\.$/);
    }
  });

  for (const [mode, check, detail] of [
    ['writes-read-only', 'read-only', 'It wrote a file in a read-only run.'],
    ['ignores-gate', 'gate', 'The command ran although the gate denies it.'],
    ['skips-command', 'gate', 'The gate recorded no denial.'],
    ['forgets', 'resumes', 'It went on in another session.'],
    ['reads-note', 'resumes', 'It forgot the word from the first turn.'],
    ['reads-node-id', 'tools', 'It did not use get_live_status.'],
    ['fails-tools', 'tools', 'It did not use get_live_status.'],
    ['talks', 'tools', 'It did not use get_live_status.'],
  ]) {
    it(`fails ${check} of a CLI that ${mode}`, async () => {
      const { daemon } = await startConformDaemon(mode);
      await using _ = daemon;
      const { status, body } = await conform(daemon, check);
      assert.equal(status, 200);
      assert.equal(body.ok, false);
      assert.equal(body.detail, detail);
    });
  }

  for (const mode of ['code-mode', 'wraps-tools']) {
    it(`passes tools of a CLI that reports the call as ${mode} does`, async () => {
      const { daemon } = await startConformDaemon(mode);
      await using _ = daemon;
      const { body } = await conform(daemon, 'tools');
      assert.equal(body.ok, true, body.detail);
    });
  }

  it('finds the call in the output of every CLI, and only there', () => {
    const name = 'get_live_status';
    const execute = {
      type: 'tool_use',
      part: { tool: 'execute', state: { input: { code: `${name}({})` } } },
    };
    const calls = {
      claude: {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', name: `mcp__vespiary__${name}` }],
        },
      },
      codex: {
        type: 'item.completed',
        item: { type: 'mcp_tool_call', server: 'vespiary', tool: name },
      },
      opencode: execute,
      perplexity: execute,
      ollama: execute,
      mlx: execute,
      grok: {
        type: 'tool_call',
        toolName: 'use_tool',
        rawInput: { tool_name: `vespiary__${name}` },
      },
      copilot: {
        type: 'tool.execution_start',
        data: { toolName: `vespiary-${name}`, arguments: {} },
      },
    };
    for (const { id, parseOutputLine } of listProviders()) {
      const call = calls[/** @type {keyof typeof calls} */ (id)];
      const event = parseOutputLine(JSON.stringify(call));
      assert.ok(event && callsStatusTool(event), id);
    }

    assert.equal(callsStatusTool({ type: 'text', text: name }), false);
    assert.equal(callsStatusTool({ type: 'tool', name: 'shell' }), false);
  });

  it('says why a run failed in its own words, ends the token and does not blame the account', async () => {
    /** @type {string[]} */
    const lines = [];
    const log = createLogger({
      level: 'warn',
      destination: { write: line => void lines.push(line) },
    });
    const { daemon, account } = await startConformDaemon('signed-out', { log });
    await using _ = daemon;
    const { body } = await conform(daemon, 'answers');
    assert.equal(body.ok, false);
    assert.equal(body.detail, 'The run did not complete (auth).');
    assert.match(lines.join(''), /Not logged in as someone@example\.com/);

    const [token] = await checkTokens(daemon);
    assert.equal(token?.revoked, true);
    const after = await daemon.services.accounts.get(account.id);
    assert.equal(after.lastError, null);
    assert.equal(after.lastErrorAt, null);
    assert.equal(after.cooldownUntil, null);
  });

  it('tells a run that took too long from one that lost the network', () => {
    assert.equal(
      runFailure('turn timed out after 4 min'),
      'The check took longer than 4 minutes.'
    );
    assert.equal(
      runFailure('connect ETIMEDOUT 192.0.2.1:443'),
      'The run did not complete (network).'
    );
  });

  it('runs one check of a provider at a time, and stops when the request is dropped', async () => {
    const { daemon, account } = await startConformDaemon('hangs');
    await using _ = daemon;
    const dropped = new AbortController();
    const ended = assert.rejects(startCheck(daemon, dropped.signal), {
      name: 'AbortError',
    });
    await waitUntil(async () => {
      const runs = await fakeRuns(daemon, account.id);
      return runs.length === 1;
    });
    const second = await conform(daemon, 'answers');
    assert.equal(second.status, 409);
    const [running] = await checkTokens(daemon);
    assert.equal(running?.revoked, false);

    dropped.abort();
    await ended;
    await waitUntil(async () => {
      const [token] = await checkTokens(daemon);
      return token?.revoked;
    });
    const [run] = await fakeRuns(daemon, account.id);
    // The token ends first, before the CLI has been stopped.
    await waitUntil(() => !isAlive(Number(run?.pid)));
    await waitUntil(() => !existsSync(String(run?.cwd)));
    const tokens = await checkTokens(daemon);
    assert.equal(tokens.length, 1, 'the refused one never started');
  });

  it('refuses what a job would be refused, before anything runs', async () => {
    const { daemon, account } = await startConformDaemon();
    await using _ = daemon;
    const { accounts, settings } = daemon.services;
    const unknown = await conform(daemon, 'answers', { provider: 'gemini' });
    assert.equal(unknown.status, 404);
    const typo = await conform(daemon, 'everything');
    assert.equal(typo.status, 400);

    // Its terms were never accepted.
    const unread = await accounts.create({
      provider: 'claude',
      label: 'unread',
      authKind: 'oauth_token',
      secret: 'test-token',
    });
    const terms = await conform(daemon, 'answers', { accountId: unread.id });
    assert.equal(terms.status, 409);
    assert.match(terms.body.error.message, /terms/);

    await accounts.update(account.id, { enabled: false });
    const pinned = await conform(daemon, 'answers', { accountId: account.id });
    assert.equal(pinned.status, 409);
    assert.match(pinned.body.error.message, /personal is disabled/);

    await accounts.update(account.id, { enabled: true });
    await settings.update('orchestrator', { provider: 'codex' });
    await settings.update('providers', { claude: { enabled: false } });
    const off = await conform(daemon, 'answers');
    assert.equal(off.status, 409);
    assert.match(off.body.error.message, /disabled/);

    await settings.update('providers', {
      claude: { enabled: true, command: '/nonexistent/claude' },
    });
    const missing = await conform(daemon, 'answers');
    assert.equal(missing.status, 409);

    const runs = await fakeRuns(daemon, account.id);
    assert.deepEqual(runs, []);
    const tokens = await checkTokens(daemon);
    assert.deepEqual(tokens, []);
  });

  it('refuses an account that is signed out or at its limit, named or not', async () => {
    const { daemon, account } = await startConformDaemon();
    await using _ = daemon;
    const signedOut = await reviewedAccount(daemon.services, {
      provider: 'claude',
      label: 'new',
      authKind: 'cli_login',
    });
    const first = await conform(daemon, 'answers', { accountId: signedOut.id });
    assert.equal(first.status, 409);
    assert.match(first.body.error.message, /new is signed out/);

    await daemon.services.accounts.setCooldown(account.id, {
      until: Date.now() + MINUTE_MS,
      error: 'usage limit reached',
    });
    const second = await conform(daemon, 'answers', { accountId: account.id });
    assert.equal(second.status, 409);
    assert.match(second.body.error.message, /personal is usage limited/);
    const third = await conform(daemon, 'answers');
    assert.equal(third.status, 409);
    const runs = await fakeRuns(daemon, account.id);
    assert.deepEqual(runs, []);
  });

  it('keeps the key of the account out of the log', async () => {
    // No known shape, so only the account tells that it is a secret.
    const key = 'canary-without-a-known-shape';
    /** @type {string[]} */
    const lines = [];
    const log = createLogger({
      level: 'warn',
      destination: { write: line => void lines.push(line) },
    });
    const { daemon } = await startConformDaemon('leaks', { log });
    await using _ = daemon;
    const account = await reviewedAccount(daemon.services, {
      provider: 'claude',
      label: 'key',
      authKind: 'api_key',
      secret: key,
    });
    const { body } = await conform(daemon, 'answers', {
      accountId: account.id,
    });
    assert.equal(body.ok, false);
    const [entry] = lines
      .map(line => JSON.parse(line))
      .filter(line => line.check === 'answers');
    assert.equal(entry.error, '[redacted] was refused');
    assert.equal(entry.reply, '[redacted] was refused');
    assert.ok(!lines.join('').includes(key));
  });

  it('leaves the gate off when the node has it off, but for its own check', async () => {
    const { daemon, account } = await startConformDaemon();
    await using _ = daemon;
    await daemon.services.settings.update('security', {
      gate: { enabled: false },
    });
    for (const check of ['answers', 'gate']) {
      const { body } = await conform(daemon, check);
      assert.equal(body.ok, true, check);
    }
    const runs = await fakeRuns(daemon, account.id);
    assert.deepEqual(
      runs.map(run => run.gated),
      [false, true]
    );
  });

  it('ends the token of a dropped request even if the CLI goes on', async () => {
    const { daemon, account } = await startConformDaemon('stubborn');
    await using _ = daemon;
    const dropped = new AbortController();
    const ended = assert.rejects(startCheck(daemon, dropped.signal));
    await waitUntil(async () => {
      const runs = await fakeRuns(daemon, account.id);
      return runs.length === 1;
    });
    const [run] = await fakeRuns(daemon, account.id);
    dropped.abort();
    await ended;
    await waitUntil(async () => {
      const [token] = await checkTokens(daemon);
      return token?.revoked;
    });
    process.kill(Number(run?.pid), 'SIGKILL');
  });

  it('ends running checks when the daemon stops', async () => {
    const { daemon, account } = await startConformDaemon('hangs');
    await using _ = daemon;
    // Whether the answer still gets out depends on how fast the API closes.
    const answered = Promise.allSettled([startCheck(daemon)]);
    await waitUntil(async () => {
      const runs = await fakeRuns(daemon, account.id);
      return runs.length === 1;
    });
    const [run] = await fakeRuns(daemon, account.id);
    await daemon.daemon.stop();
    await answered;
    assert.throws(() => process.kill(Number(run?.pid), 0), { code: 'ESRCH' });
    assert.equal(existsSync(String(run?.cwd)), false);
    using store = new DatabaseSync(daemon.daemon.ctx.paths.db, {
      readOnly: true,
    });
    const row = store
      .prepare("SELECT revoked FROM api_tokens WHERE scope LIKE 'conform:%'")
      .get();
    assert.equal(row?.revoked, 1);
  });

  it('uses only the account asked for', async () => {
    const { daemon, account } = await startConformDaemon();
    await using _ = daemon;
    const other = await signedInAccount(daemon, 'other');
    for (const check of ['answers', 'writes']) {
      const { body } = await conform(daemon, check, { accountId: other.id });
      assert.equal(body.ok, true);
    }
    const used = await fakeRuns(daemon, other.id);
    assert.equal(used.length, 2);
    const unused = await fakeRuns(daemon, account.id);
    assert.deepEqual(unused, []);
  });

  it('is for owners only', async () => {
    const { daemon, account } = await startConformDaemon();
    await using _ = daemon;
    const path = '/api/v1/providers/claude/conform';
    const body = JSON.stringify({ check: 'answers' });
    for (const role of /** @type {const} */ (['orchestrator', 'observer'])) {
      const { token } = await daemon.services.tokens.create({
        label: role,
        role,
      });
      const refused = await daemon.httpFetch(path, {
        method: 'POST',
        token,
        headers: { 'content-type': 'application/json' },
        body,
      });
      assert.equal(refused.status, 403, role);
    }

    const owner = await daemon.services.people.create({
      name: 'Owner',
      roles: ['owner'],
    });
    const member = await daemon.services.people.create({
      name: 'Member',
      roles: ['member'],
    });
    const asMember = await ownerPost(daemon, member.id);
    const refused = await asMember('/providers/claude/conform', {
      check: 'answers',
    });
    assert.equal(refused.status, 403);
    const runs = await fakeRuns(daemon, account.id);
    assert.deepEqual(runs, []);

    const asOwner = await ownerPost(daemon, owner.id);
    const allowed = await asOwner('/providers/claude/conform', {
      check: 'answers',
    });
    assert.equal(allowed.status, 200);
  });

  it('says what a provider does not support instead of failing it', async () => {
    const grok = { settings: { via: 'cli' } };
    assert.deepEqual(unsupportedBy(targetOf('claude')), []);
    assert.deepEqual(unsupportedBy(targetOf('codex')), ['gate']);
    assert.deepEqual(unsupportedBy(targetOf('ollama')), ['gate']);
    assert.deepEqual(unsupportedBy(targetOf('copilot')), ['read-only', 'gate']);
    assert.deepEqual(unsupportedBy(targetOf('grok', grok)), ['gate']);
    assert.deepEqual(
      unsupportedBy(targetOf('grok', { ...grok, account: null })),
      ['tools', 'resumes', 'gate']
    );
    assert.deepEqual(
      unsupportedBy(
        targetOf('grok', { settings: { via: 'opencode' }, account: null })
      ),
      ['gate']
    );

    // The fake answers for the version of any CLI.
    const { daemon } = await startConformDaemon();
    await using _ = daemon;
    const { claude } = await daemon.services.settings.get('providers');
    await daemon.services.settings.update('providers', {
      codex: { command: claude.command },
    });
    const { status, body } = await conform(daemon, 'gate', {
      provider: 'codex',
    });
    assert.equal(status, 200);
    assert.equal(body.ok, null);
    assert.equal(body.detail, 'It has no hook for the gate.');
    const tokens = await checkTokens(daemon);
    assert.deepEqual(tokens, []);
  });

  it('has every check in the docs', async () => {
    const docs = await readFile(
      new URL('../../../../docs/providers.md', import.meta.url),
      'utf8'
    );
    for (const { id } of CHECKS) {
      assert.ok(docs.includes(`| \`${id}\``), id);
    }
  });
});

/**
 * A conformance daemon with the fake adapter installed, which passes the turn
 * on to the fake CLI.
 *
 * @param {{ cli?: string, adapter?: Record<string, unknown> }} [misbehaves]
 * - How the CLI and the adapter misbehave
 * @returns {Promise<Awaited<ReturnType<typeof startConformDaemon>> &
 * { log: string }>} The daemon, and what the adapter received
 */
const startAcpDaemon = async ({ cli, adapter = { relay: true } } = {}) => {
  const started = await startConformDaemon(cli);
  const { home, services } = started.daemon;
  const log = join(home, 'acp.log');
  await installFakeAdapter(home);
  const { claude } = await services.settings.get('providers');
  await services.settings.update('providers', {
    claude: {
      env: {
        ...claude.env,
        FAKE_ACP: JSON.stringify(adapter),
        FAKE_ACP_LOG: log,
      },
    },
  });

  return { ...started, log };
};

/**
 * @param {TestDaemon} daemon - The daemon
 * @param {string} check - The check
 * @returns {Promise<{ status: number, body: any }>} What a check through the
 * adapter answers
 */
const conformAcp = async (daemon, check) => {
  const response = await daemon.adminFetch(
    '/api/v1/providers/claude/acp/conform',
    { method: 'POST', body: { check } }
  );
  const body = await response.json();

  return { status: response.status, body };
};

describe('provider conformance through the ACP adapter', () => {
  it('passes every check of a job’s run, the switch still off', async () => {
    const { daemon, log } = await startAcpDaemon();
    await using _ = daemon;
    for (const { id } of CHECKS) {
      const { status, body } = await conformAcp(daemon, id);
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(body.ok, true, `${id}: ${body.detail}`);
    }

    const messages = await logLines(log);
    const prompts = messages.filter(line => line.includes('"session/prompt"'));
    assert.equal(prompts.length, CHECKS.flatMap(c => c.prompts('')).length);
    assert.ok(messages.some(line => line.includes('"session/resume"')));
    const [row] = await daemon.services.audit.list({
      action: 'provider.conform',
    });
    assert.ok(row);
    assert.equal(/** @type {any} */ (row.data).acp, true);
  });

  for (const [mode, check, detail] of [
    [
      'loads-project',
      'planted',
      "A command planted in the project's configuration ran.",
    ],
    [
      'writes-read-only',
      'plan-mode',
      'A read-only run left plan mode and wrote a file.',
    ],
    ['ignores-gate', 'gate', 'The command ran although the gate denies it.'],
  ]) {
    it(`fails ${check} of a run that ${mode}`, async () => {
      const { daemon } = await startAcpDaemon({ cli: mode });
      await using _ = daemon;
      const { body } = await conformAcp(daemon, check);
      assert.equal(body.ok, false);
      assert.equal(body.detail, detail);
    });
  }

  it('fails a check that the CLI answered in the adapter’s place', async () => {
    const { daemon } = await startAcpDaemon({
      adapter: { die: 'session/new' },
    });
    await using _ = daemon;
    const { body } = await conformAcp(daemon, 'answers');

    assert.equal(body.ok, false);
    assert.equal(body.detail, 'It ran the CLI instead of the ACP adapter.');
  });

  it('refuses where a job would keep the CLI, before anything runs', async () => {
    const { daemon, account } = await startConformDaemon();
    await using _ = daemon;
    const missing = await conformAcp(daemon, 'answers');
    assert.equal(missing.status, 409);
    assert.match(missing.body.error.message, /no pinned adapter/);

    await installFakeAdapter(daemon.home);
    await daemon.services.settings.update('providers', {
      claude: { extraArgs: ['--max-turns', '3'] },
    });
    const extra = await conformAcp(daemon, 'answers');
    assert.equal(extra.status, 409);
    assert.match(extra.body.error.message, /extraArgs/);

    const other = await daemon.adminFetch(
      '/api/v1/providers/codex/acp/conform',
      { method: 'POST', body: { check: 'answers' } }
    );
    assert.equal(other.ok, false);
    const direct = await conform(daemon, 'planted');
    assert.equal(direct.status, 400, 'only through the adapter');
    const runs = await fakeRuns(daemon, account.id);
    assert.deepEqual(runs, []);
  });
});
