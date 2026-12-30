import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { describe, it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';
import { createOutputCollector } from '#executor/output-collector.mjs';
import { runHeadlessTurn } from '#orchestrator/headless.mjs';

import { getProvider, listProviders } from '../registry.mjs';
import {
  buildOptions,
  noSecretIn,
  orchestratorOptions,
  TOKEN,
} from './fixtures/build-options.mjs';
import { FAILURE, REPLY, SESSION_ID, STREAMS } from './fixtures/streams.mjs';

/** @import { ChildProcess } from 'node:child_process' */
/**
 * @import {
 *   Invocation,
 *   ProviderAdapter,
 *   UsageEntry,
 * } from '../types.d.ts'
 */

/**
 * The parts of a run that both readers have to agree on.
 *
 * @typedef {object} Outcome
 * @property {string} text - The reply
 * @property {string | null} sessionId - The session the CLI reported
 * @property {number[][]} tokens - Input and output tokens, a pair per model
 * @property {string | null} error - Why the run failed
 */

/**
 * A CLI that prints its output and exits with 0, so only the output can say
 * that the run failed.
 *
 * @param {string} output - What it prints
 * @returns {ChildProcess} The process, all in memory
 */
const printingChild = output => {
  const child = Object.assign(new EventEmitter(), {
    pid: 1,
    stdin: new PassThrough(),
    stdout: Readable.from([output]),
    stderr: new PassThrough(),
  });
  child.stdout.once('end', () => child.emit('close', 0, null));

  return /** @type {ChildProcess} */ (/** @type {unknown} */ (child));
};

/**
 * Puts what a reader made of a run in the shape both are compared in.
 *
 * @param {{ text: string, sessionId: string | null, usage: UsageEntry[], error: string | null }}
 * run - What the reader found in the output
 * @returns {Outcome} The parts to compare
 */
const outcome = ({ text, sessionId, usage, error }) => ({
  text,
  sessionId,
  tokens: usage.map(entry => [entry.inputTokens, entry.outputTokens]),
  error,
});

/**
 * Reads one of a provider's streams the way a job does and the way a headless
 * orchestrator turn does.
 *
 * Only a turn has `completed`. A job that prints an `error` event but exits
 * with 0 still counts as succeeded (`succeeded` in `src/executor/finish.mjs`).
 *
 * @param {ProviderAdapter} adapter - The provider
 * @param {'done' | 'failed'} kind - Which stream
 * @returns {Promise<{ job: Outcome, turn: Outcome, completed: boolean }>} What
 * each made of it, and whether the turn counts as completed
 */
const readStream = async ({ id, parseOutputLine }, kind) => {
  const streams = STREAMS[id];
  assert.ok(streams, `${id} has no streams in fixtures/streams.mjs`);
  const output = streams[kind]
    .map(event => `${JSON.stringify(event)}\n`)
    .join('');

  const collector = createOutputCollector(parseOutputLine);
  collector.push(Buffer.from(output));
  collector.flush();
  const job = collector.result();
  const error = job.lastError ?? (job.isError ? job.finalText : null);

  const turn = await runHeadlessTurn({
    invocation: { command: id, args: [], env: {}, stdin: 'ignore' },
    // With the adapter it would look for Codex's session logs in the home of
    // whoever runs the tests.
    parseLine: parseOutputLine,
    cwd: '/',
    prompt: '',
    timeoutMs: 20_000,
    spawn: () => printingChild(output),
  });

  return {
    job: outcome({ ...job, text: job.finalText, error }),
    turn: outcome(turn),
    completed: turn.completed,
  };
};

describe('provider registry', () => {
  it('lists every adapter in a stable order', () => {
    assert.deepEqual(
      listProviders().map(adapter => adapter.id),
      [
        'claude',
        'codex',
        'opencode',
        'grok',
        'copilot',
        'perplexity',
        'ollama',
        'mlx',
      ]
    );
  });

  it('rejects unknown providers', () => {
    assert.throws(() => getProvider('gemini'), { code: 'E_NOT_FOUND' });
  });

  it('keeps Perplexity opt-in and uses only its API key', () => {
    const adapter = getProvider('perplexity');
    assert.equal(defaultSettings().providers.perplexity.enabled, false);
    assert.equal(adapter.login, null);
    assert.deepEqual(adapter.loginFiles, []);
    assert.deepEqual(adapter.credentialEnvFor('api_key', 'test-key', null), {
      PERPLEXITY_API_KEY: 'test-key',
    });
    assert.deepEqual(adapter.credentialEnvFor('cli_login', null, '/v'), {});
  });

  it("advertises the gate hook only where a job's invocation carries the gate", () => {
    const gateCommand = ['/opt/vespiary-gate-hook', 'gate'];
    for (const adapter of listProviders()) {
      const settings =
        defaultSettings().providers[/** @type {'claude'} */ (adapter.id)];
      const run = adapter.buildExec(
        buildOptions({
          settings,
          gateCommand,
          detected: { installed: true, version: '2.5.1' },
        })
      );
      const wired = JSON.stringify(run).includes('vespiary-gate-hook');
      assert.equal(
        adapter.capabilities.hooks,
        wired,
        `${adapter.id}: hooks ${adapter.capabilities.hooks}`
      );
    }
  });

  it('builds a headless orchestrator turn from what the orchestrator passes, for every headless provider', () => {
    for (const adapter of listProviders()) {
      if (!adapter.capabilities.headless || !adapter.buildHeadlessTurn) {
        continue;
      }
      const run = adapter.buildHeadlessTurn(orchestratorOptions(adapter.id));
      assert.ok(run.command, adapter.id);
    }
  });
});

for (const adapter of listProviders()) {
  describe(`provider contract: ${adapter.id}`, () => {
    const turn = orchestratorOptions(adapter.id);
    // The builders of a job get its prompt as a file. The text is here to show
    // that they would not put it on the command line. And without extra
    // writable directories, only the mode tells the two jobs apart.
    const job = buildOptions({
      settings: turn.settings,
      account: turn.account,
      initialPrompt: turn.initialPrompt,
      writableRoots: [],
    });

    /** @returns {Invocation[]} A read-write job, a read-only one and a turn */
    const build = () => {
      assert.ok(adapter.buildHeadlessTurn);

      return [
        adapter.buildExec(job),
        adapter.buildExec({ ...job, mode: 'ro' }),
        adapter.buildHeadlessTurn({ ...turn, sessionId: SESSION_ID }),
      ];
    };

    it('keeps the prompt and the MCP token off the command line, and the token in private files', () => {
      for (const { args, files } of build()) {
        noSecretIn(args);
        assert.ok(!args.join(' ').includes(String(turn.initialPrompt)));
        for (const file of files) {
          if (file.content.includes(TOKEN)) {
            assert.equal(file.mode, 0o600, file.path);
          }
        }
      }
    });

    it('runs a read-only job differently and resumes the session of a turn', () => {
      const [readWrite, readOnly, resumed] = build();
      assert.notDeepEqual(readOnly, readWrite);
      assert.ok(resumed?.args.some(arg => arg.includes(SESSION_ID)));
    });

    it('reads a finished run the same in a job and in a headless turn', async () => {
      const read = await readStream(adapter, 'done');
      const expected = {
        text: REPLY,
        sessionId: SESSION_ID,
        tokens: [[7, 3]],
        error: null,
      };
      assert.deepEqual(read, {
        job: expected,
        turn: expected,
        completed: true,
      });
    });

    it('reads why a run failed in a job and in a headless turn', async () => {
      const read = await readStream(adapter, 'failed');
      assert.equal(read.job.error, FAILURE);
      assert.equal(read.turn.error, FAILURE);
      assert.equal(read.completed, false);
    });
  });
}
