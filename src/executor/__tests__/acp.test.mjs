import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ADAPTER_VERSION } from '#providers/acp/constants.mjs';
import { throughAcp } from '#providers/acp/invocation.mjs';
import { setAcpEnabled } from '#providers/acp/switch.mjs';
import { installFakeAdapter, logLines, writeAcpCli } from '#test/acp.mjs';
import {
  cleanupExecutors,
  createExecutorHarness,
  createSourceRepo,
  waitForState,
} from '#test/executor.mjs';
import { waitUntil } from '#test/wait.mjs';

import { acpAdapter } from '../acp.mjs';

/** @import { TestContext } from 'node:test' */

/**
 * Runs one job of a project whose check fails the first time, so that the
 * author's session is resumed, with the fake adapter installed.
 *
 * @param {TestContext} t - The test
 * @param {boolean} on - Whether the switch is on
 * @param {{ scenario?: Record<string, unknown>, installed?: boolean,
 * check?: string, during?: (h: any, id: string, log: string) =>
 * Promise<void> }} [change] - What the adapter does, whether it is there,
 * another check, and what happens while the job runs
 * @returns {Promise<{ job: any, adapter: any[], cli: string[],
 * output: any[], usage: any[] }>} The finished job and what ran
 */
const runJob = async (t, on, change = {}) => {
  const {
    scenario = {},
    installed = true,
    check = 'test -f "$0" || { touch "$0"; exit 1; }',
    during,
  } = change;
  const h = await createExecutorHarness();
  const source = await createSourceRepo();
  h.track(source);
  const executor = h.executor();
  cleanupExecutors(t, h, executor);
  const command = join(h.paths.home, 'claude-cli');
  const adapterLog = join(h.paths.home, 'acp.log');
  const cliLog = join(h.paths.home, 'cli.log');
  const ready = join(h.paths.home, 'ready');
  await writeAcpCli(command);
  if (installed) {
    await installFakeAdapter(h.paths.home);
  }
  await setAcpEnabled(h.services, on);
  await h.services.settings.update('providers', {
    claude: {
      command,
      env: {
        FAKE_AGENT_LINES_FILE: h.linesFile,
        FAKE_ACP: JSON.stringify(scenario),
        FAKE_ACP_LOG: adapterLog,
        FAKE_CLI_LOG: cliLog,
      },
    },
  });
  await h.services.projects.create(
    {
      name: 'demo',
      sourceKind: 'git',
      source: `file://${source}`,
      defaultBranch: 'main',
      pushBranches: true,
      providerOverrides: {
        mergeQueue: {
          enabled: false,
          checks: [['/bin/sh', '-c', check, ready]],
        },
      },
    },
    { confirmLoosening: async () => {} }
  );
  const queued = await h.services.queue.enqueue(
    { project: 'demo', provider: 'claude', title: 'Work', prompt: 'edit' },
    { by: 'test' }
  );
  await executor.start();
  await during?.(h, queued.id, adapterLog);
  const job = await waitForState(h.services, queued.id, [
    'succeeded',
    'failed',
    'parked',
    'cancelled',
  ]);
  const messages = await logLines(adapterLog);
  const cli = await logLines(cliLog);
  const output = await readFile(h.paths.job(queued.id).output, 'utf8');
  const usage = await h.services.usage.summary({ jobId: queued.id });

  return {
    job,
    usage,
    adapter: messages.map(line => JSON.parse(line)),
    cli,
    output: output
      .split('\n')
      .filter(line => line.startsWith('{'))
      .map(line => JSON.parse(line)),
  };
};

describe('a job with the ACP adapter', () => {
  it('runs through it, its fix round in the same session', async t => {
    const { job, adapter, cli, output, usage } = await runJob(t, true);
    const methods = adapter.map(message => message.method);

    assert.equal(job.state, 'succeeded', job.error ?? '');
    assert.equal(methods.filter(m => m === 'session/prompt').length, 2);
    assert.equal(methods.filter(m => m === 'session/new').length, 1);
    const resumed = adapter.find(m => m.method === 'session/resume');
    assert.equal(resumed?.params.sessionId, 'sess-acp');
    assert.ok(!cli.some(line => line.startsWith('-p|')), cli.join('\n'));
    assert.ok(output.some(record => record.type === 'result'));
    assert.equal(job.metadata.sessionId, 'sess-acp');
    // The result's totals are the session's, as the CLI's are.
    assert.equal(usage[0]?.inputTokens, 1500);
    assert.deepEqual(job.metadata.acp, { version: ADAPTER_VERSION });
    const token = /vsp_[\w-]+/;
    assert.ok(!cli.some(line => token.test(line)), 'no token in an argument');
    assert.ok(!token.test(JSON.stringify(adapter)), 'nor with the adapter');
  });

  it('uses the CLI while the switch is off, installed or not', async t => {
    const { job, adapter, cli } = await runJob(t, false);

    assert.equal(job.state, 'succeeded', job.error ?? '');
    assert.deepEqual(adapter, []);
    assert.ok(cli.some(line => line.startsWith('-p|')));
    assert.ok(!('acp' in job.metadata));
  });

  it('keeps why the CLI ran instead, on a job that succeeds', async t => {
    const { job, cli } = await runJob(t, true, {
      scenario: { die: 'session/new' },
    });

    assert.equal(job.state, 'succeeded', job.error ?? '');
    assert.ok(cli.some(line => line.startsWith('-p|')));
    assert.deepEqual(job.metadata.acp, {
      version: ADAPTER_VERSION,
      fallback: 'the adapter stopped before it answered',
    });
  });

  it('keeps it on a job that fails too', async t => {
    const { job } = await runJob(t, true, {
      scenario: { die: 'session/new' },
      check: 'exit 1',
    });

    assert.notEqual(job.state, 'succeeded');
    assert.deepEqual(job.metadata.acp, {
      version: ADAPTER_VERSION,
      fallback: 'the adapter stopped before it answered',
    });
  });

  it('says when the switch is on and this node has no adapter', async t => {
    const { job, adapter } = await runJob(t, true, { installed: false });

    assert.equal(job.state, 'succeeded', job.error ?? '');
    assert.deepEqual(adapter, []);
    assert.deepEqual(job.metadata.acp, {
      fallback: 'this node has no pinned adapter (vespiary install acp claude)',
    });
  });

  it('names the adapter while the job runs, and after it is cancelled', async t => {
    /** @type {unknown} */
    let running;
    const { job } = await runJob(t, true, {
      scenario: { silent: 'session/prompt' },
      during: async (h, id, log) => {
        await waitUntil(async () => {
          const messages = await logLines(log);
          return messages.some(line => line.includes('session/prompt'));
        });
        await waitForState(h.services, id, ['running']);
        const found = await h.services.jobs.get(id);
        running = found.metadata.acp;
        await h.services.queue.cancel(id, { by: 'test' });
      },
    });

    assert.equal(job.state, 'cancelled', job.error ?? '');
    assert.deepEqual(running, { version: ADAPTER_VERSION });
    assert.deepEqual(job.metadata.acp, { version: ADAPTER_VERSION });
  });
});

/**
 * @param {TestContext} t - The test
 * @returns {Promise<(job?: Record<string, unknown>, change?: { version?:
 * string, extraArgs?: string[], on?: boolean }) =>
 * ReturnType<typeof acpAdapter>>} Asks for a job
 */
const ask = async t => {
  const home = await mkdtempDisposable(join(tmpdir(), 'acp-take-'));
  t.after(() => home.remove());
  await installFakeAdapter(home.path);

  return async (job, { version = '2.1.353', extraArgs = [], on } = {}) => {
    const runtime = {
      paths: { home: home.path },
      log: { info: () => {} },
      ctx: {
        services: { kv: { get: async () => ({ on: on ?? true }) } },
      },
    };
    const item = {
      id: 'job-1',
      state: {
        job: {
          provider: 'claude',
          kind: 'agent',
          createdBy: 'test',
          metadata: {},
          ...job,
        },
      },
    };
    const choice = await acpAdapter(
      /** @type {any} */ (runtime),
      /** @type {any} */ (item),
      { installed: true, version },
      /** @type {any} */ ({ providers: { claude: { extraArgs } } })
    );

    return choice;
  };
};

describe('which runs the adapter takes', () => {
  it('takes an author’s run, and takes a satellite’s switch from the job', async t => {
    const takes = await ask(t);
    const own = await takes();
    const off = await takes({}, { on: false });
    const satellite = await takes({ agent: {}, acp: true }, { on: false });
    const older = await takes({ agent: {} });

    assert.ok(own && 'entry' in own);
    assert.match(own.entry, /claude-agent-acp\/dist\/index\.js$/);
    assert.equal(off, null);
    assert.deepEqual(satellite, own);
    assert.equal(older, null, 'an older primary sends no switch');
  });

  it('leaves the rest to the CLI', async t => {
    const takes = await ask(t);
    /** @type {Parameters<Awaited<ReturnType<typeof ask>>>[]} */
    const others = [
      [{ kind: 'review' }],
      [{ provider: 'codex' }],
      [{ createdBy: 'merge-queue' }],
    ];
    for (const run of others) {
      const choice = await takes(...run);
      assert.equal(choice, null, JSON.stringify(run));
    }

    /** @type {[Parameters<Awaited<ReturnType<typeof ask>>>[1], RegExp][]} */
    const kept = [
      [{ version: '2.1.300' }, /2\.1\.300 is older than/],
      [{ version: '' }, /is older than/],
      [{ extraArgs: ['--max-turns', '3'] }, /extraArgs/],
    ];
    for (const [change, reason] of kept) {
      const choice = await takes({}, change);
      assert.ok(choice && 'fallback' in choice, JSON.stringify(change));
      assert.match(choice.fallback, reason);
    }
  });

  it('puts the bridge before the CLI’s own command', () => {
    const run = throughAcp('/a/index.js', {
      command: 'claude',
      args: ['-p'],
      env: {},
      stdin: 'prompt',
      files: [],
      parser: 'claude',
    });

    assert.equal(run.command, process.execPath);
    assert.deepEqual(run.args.slice(1), [
      'acp-run',
      '/a/index.js',
      'claude',
      '-p',
    ]);
    assert.equal(run.stdin, 'prompt');
  });
});
