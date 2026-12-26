import assert from 'node:assert/strict';
import {
  appendFile,
  mkdir,
  mkdtempDisposable,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { readStatusLineWindows } from '#providers/claude/status-line.mjs';
import { waitUntil } from '#test/wait.mjs';

import {
  createFakeProvider,
  createHarness,
  settle,
} from '../fixtures/fakes.mjs';
import { MIN, postRequest, addAccount, idle } from './helpers.mjs';

/** @import { DetectResult } from '#providers/types.d.ts' */

/** @import { Harness } from './helpers.mjs' */

/**
 * @param {string} id
 * @param {number} input
 * @returns {string}
 */
const transcriptLine = (id, input) =>
  `${JSON.stringify({
    type: 'text',
    usage: {
      scope: 'partial',
      id,
      entries: [
        {
          model: 'fake-1',
          inputTokens: input,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsd: null,
        },
      ],
    },
  })}\n`;

describe('orchestrator controller (accounts, detection and diagnostics)', () => {
  /** @type {Harness} */
  let h;
  afterEach(async () => {
    await h.close();
  });

  /** @param {Parameters<typeof createFakeProvider>[0]} [providerOptions] @param {'tmux' | 'headless'} [mode] */
  const open = async (providerOptions = {}, mode = 'headless') => {
    h = await createHarness({
      provider: createFakeProvider({
        interactive: mode === 'tmux',
        ...providerOptions,
      }),
    });
    await h.services.settings.update('orchestrator', { mode });
    await h.orchestrator.start();
  };

  it('passes what detection found to the builder and refuses a provider that is not installed', async () => {
    await open({
      detected: { installed: true, version: '1.2.3', via: 'opencode' },
    });
    await h.orchestrator.tick();
    await idle(h);
    assert.deepEqual(h.provider.turns[0]?.detected, {
      installed: true,
      version: '1.2.3',
      via: 'opencode',
    });
    await h.close();

    await open({
      detected: {
        installed: false,
        errorCode: 'ENOENT',
        detail: 'spawn fake ENOENT',
      },
    });
    await h.orchestrator.tick();
    await idle(h);
    const status = await h.orchestrator.status();
    assert.match(status.error ?? '', /^Fake Claude isn't installed on .+/);
    assert.equal(h.provider.turns.length, 0);
  });

  it('detects the provider again on a manual restart, and says when its CLI is not executable', async () => {
    /** @type {{ detected: DetectResult }} */
    const options = {
      detected: {
        installed: false,
        errorCode: 'EACCES',
        detail: '/opt/fake/agent is not executable (EACCES)',
      },
    };
    h = await createHarness({
      provider: createFakeProvider(options),
    });
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.start();
    await h.orchestrator.tick();
    await idle(h);
    const failed = await h.orchestrator.status();
    assert.equal(
      failed.error,
      'Fake Claude cannot be run: /opt/fake/agent is not executable (EACCES)'
    );

    options.detected = { installed: true, version: '1.0.0' };
    await h.orchestrator.tick();
    await idle(h);
    assert.equal(h.provider.turns.length, 0, 'a tick reuses the detection');

    await h.orchestrator.restart({ by: 'user:admin' });
    await waitUntil(() => h.provider.turns.length === 1, {
      what: 'a turn after the restart',
    });
    await idle(h);
    const fixed = await h.orchestrator.status();
    assert.equal(fixed.error, null);
  });

  it('drops a session the CLI cannot resume without blaming the account', async () => {
    await open({
      headlessScript: `
        if (process.argv[1]) { process.stderr.write("No conversation found\\n"); process.exit(1); }
        process.stdin.resume();
        process.stdin.on("end", () => {
          process.stdout.write(JSON.stringify({ type: "session", sessionId: "sess-fresh" }) + "\\n");
        });
      `,
    });
    const account = await addAccount(h, 'a');
    await h.services.kv.set('orchestrator', `session:${h.nodeId}:claude`, {
      id: 'sess-gone',
      accountId: account.id,
    });
    await h.orchestrator.tick();
    await idle(h);
    assert.equal(h.provider.turns[0]?.sessionId, 'sess-gone');
    const saved = await h.services.kv.get(
      'orchestrator',
      `session:${h.nodeId}:claude`
    );
    assert.equal(saved, undefined, 'the next turn starts a fresh session');
    const after = await h.services.accounts.get(account.id);
    assert.equal(after.lastError, null);
  });

  it("records only a resumed turn's own spend when the provider reports session totals", async () => {
    await open({
      sessionUsage: true,
      headlessScript: `
        process.stdin.resume();
        process.stdin.on("end", () => {
          const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
          const inputTokens = process.argv[1] ? 25 : 10;
          out({ type: "session", sessionId: "sess-1" });
          out({ type: "usage", usage: { scope: "total", entries: [{ model: "fake-1", inputTokens, outputTokens: 0,
            cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: null }] } });
        });
      `,
    });
    await h.orchestrator.tick();
    await idle(h);
    await postRequest(h, 'one');
    await waitUntil(() => h.provider.turns.length === 2, {
      what: 'the resumed turn',
    });
    await idle(h);
    assert.equal(h.provider.turns[1]?.sessionId, 'sess-1');
    const usage = await h.services.usage.summary({ by: 'role' });
    assert.equal(usage[0]?.inputTokens, 25);
  });

  it('refuses a nudge while the orchestrator is stopped or disabled, without running a turn', async () => {
    await open();
    await h.orchestrator.tick();
    await idle(h);
    await h.orchestrator.stopSession({ by: 'user:admin' });
    await assert.rejects(
      h.orchestrator.nudge({ by: 'user:admin' }),
      /stopped by hand/
    );
    await h.orchestrator.startSession({ by: 'user:admin' });
    await idle(h);
    await h.services.settings.update('orchestrator', { enabled: false });
    await assert.rejects(
      h.orchestrator.nudge({ by: 'user:admin', text: 'hi' }),
      /disabled/
    );
    await postRequest(h, 'while disabled');
    await settle();
    const turns = h.provider.turns.length;
    await settle();
    assert.equal(h.provider.turns.length, turns, 'events start no turn either');
  });

  it('keeps the output and exit status of a session that exits at once', async () => {
    await open({}, 'tmux');
    await h.orchestrator.tick();
    Object.assign(h.tmux.state, {
      dead: true,
      exitStatus: 1,
      pane: 'Invalid API key · run /login\n--password hunter42\n\nPane is dead\n',
    });
    h.clock.advance(5000);
    await h.orchestrator.tick();
    const status = await h.orchestrator.status();
    assert.equal(status.state, 'failed');
    assert.equal(status.active, true);
    assert.equal(
      status.error,
      'the session exited right after it started with status 1: Invalid API key · run /login | --password [redacted]'
    );
    assert.equal(
      h.tmux.state.alive,
      false,
      'the kept pane is closed once read'
    );
    const pane = await h.orchestrator.pane();
    assert.match(pane.text, /Invalid API key/);
    assert.doesNotMatch(pane.text, /hunter42/);
  });

  it("reads the chat view of an ended session with that session's provider", async () => {
    await open({}, 'tmux');
    await h.orchestrator.tick();
    const rule = '─'.repeat(40);
    Object.assign(h.tmux.state, {
      dead: true,
      exitStatus: 1,
      pane: `⏺ Bye.\n\n${rule}\n❯ \n${rule}\n  ? for shortcuts\n`,
    });
    h.clock.advance(5000);
    await h.orchestrator.tick();
    assert.equal(h.tmux.state.alive, false);
    const chat = await h.orchestrator.pane({ view: 'chat' });
    assert.equal(chat.text, '⏺ Bye.');

    const { runtime } = h.orchestrator;
    const getProvider = runtime.getProvider;
    runtime.getProvider = () => {
      throw new Error('unknown provider');
    };
    try {
      const unknown = await h.orchestrator.pane({ view: 'chat' });
      assert.match(unknown.text, /\? for shortcuts/, 'kept unfiltered');
    } finally {
      runtime.getProvider = getProvider;
    }
  });

  it("records a tmux session's tokens from its transcripts, once per message and not from before it started", async () => {
    await using config = await mkdtempDisposable(
      join(tmpdir(), 'vsp-transcripts-')
    );
    const configDir = config.path;
    await open({ interactiveEnv: { CLAUDE_CONFIG_DIR: configDir } }, 'tmux');
    const dir = join(
      configDir,
      'projects',
      h.paths.orchestrator.replaceAll(/[^a-zA-Z0-9]/g, '-')
    );
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'old.jsonl'), transcriptLine('m_old', 1000));
    await h.orchestrator.tick();
    await appendFile(
      join(dir, 'old.jsonl'),
      transcriptLine('m_1', 10) + transcriptLine('m_1', 10)
    );
    await writeFile(
      join(dir, 'new.jsonl'),
      `${transcriptLine('m_2', 20)}{"partial`
    );
    h.clock.advance(10_000);
    await h.orchestrator.tick();
    await appendFile(
      join(dir, 'new.jsonl'),
      ` line"}\n${transcriptLine('m_2', 20)}${transcriptLine('m_3', 30)}`
    );
    h.clock.advance(10_000);
    await h.orchestrator.tick();
    const usage = await h.services.usage.summary({ by: 'role' });
    assert.equal(usage[0]?.key, 'orchestrator');
    assert.equal(usage[0]?.inputTokens, 60);
  });

  it("keeps the owner's status line when orchestrator.statusLine is off", async () => {
    await open({}, 'tmux');
    await h.orchestrator.tick();
    const file = h.provider.builds.at(-1)?.statusLine?.file;
    assert.ok(file, 'on by default');
    await writeFile(file, '{}');

    await h.services.settings.update('orchestrator', { statusLine: false });
    await h.orchestrator.restart({ by: 'user:admin' });
    assert.equal(h.provider.builds.at(-1)?.statusLine, null);
    await assert.rejects(
      stat(file),
      { code: 'ENOENT' },
      'the last status line file is gone'
    );
  });

  it("never records the last session's status line under the next session's account", async () => {
    await open({ readUsageWindows: readStatusLineWindows }, 'tmux');
    const first = await addAccount(h, 'a');
    await h.orchestrator.tick();
    const file = join(h.paths.orchestrator, '.vespiary', 'status-line.json');
    /**
     * @param {number} used
     * @returns {Promise<void>}
     */
    const statusLine = used =>
      writeFile(
        file,
        JSON.stringify({
          observedAt: h.clock.now(),
          windows: [
            {
              kind: 'session',
              usedPercent: used,
              resetsAt: null,
              windowMinutes: 300,
            },
          ],
        })
      );
    await statusLine(100);
    h.clock.advance(2 * MIN);
    await h.orchestrator.tick();
    const full = await h.services.usageWindows.get({
      provider: 'claude',
      accountId: first.id,
    });
    assert.equal(full?.windows[0]?.usedPercent, 100);

    await h.services.accounts.update(first.id, { enabled: false });
    const second = await addAccount(h, 'b');
    h.clock.advance(5 * MIN);
    h.tmux.state.alive = false;
    await h.orchestrator.tick();
    assert.equal(h.provider.builds.at(-1)?.account?.id, second.id);
    h.clock.advance(2 * MIN);
    await h.orchestrator.tick();
    const stale = await h.services.usageWindows.get({
      provider: 'claude',
      accountId: second.id,
    });
    assert.equal(stale, null);

    await statusLine(12);
    h.clock.advance(2 * MIN);
    await h.orchestrator.tick();
    const fresh = await h.services.usageWindows.get({
      provider: 'claude',
      accountId: second.id,
    });
    assert.equal(fresh?.windows[0]?.usedPercent, 12);
  });
});
