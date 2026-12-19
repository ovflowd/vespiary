import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';
import { createProject } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { createOrchestrator } from '../controller.mjs';
import { createHarness, DIALOG_PANE, settle } from './fixtures/fakes.mjs';

/** @type {Awaited<ReturnType<typeof createHarness>>} */
let h;
beforeEach(async () => {
  h = await createHarness();
  await h.orchestrator.start();
});
afterEach(async () => {
  await h.close();
});

const endTurn = () =>
  waitUntil(() => !h.orchestrator.headless.running, { what: 'provider close' });
const enterCount = () =>
  h.tmux.typed.filter(keys => Array.isArray(keys) && keys.includes('Enter'))
    .length;
const ownerMessage = async () => {
  const owner = await h.services.people.create({
    name: 'Alice',
    roles: ['owner'],
  });
  const request = await h.services.requests.post({
    source: 'chat',
    fromLabel: owner.name,
    personId: owner.id,
    text: 'Should we ship (y/n)?\nAllow this? --password hunter42',
  });
  await settle();
  return request;
};

describe('interactive wake delivery', () => {
  it('submits once on the Codex idle fixture and protects a real draft', async () => {
    await h.orchestrator.tick();
    h.provider.paneHints = createCodexAdapter().paneHints;
    const pane = readFileSync(
      new URL('fixtures/panes/codex-idle-composer.txt', import.meta.url),
      'utf8'
    );
    await h.services.requests.post({
      source: 'cli',
      fromLabel: 'admin',
      text: 'status?',
    });
    for (const draft of [
      'Ask Codex to do anything later',
      'Ask Codex to do anything\n  continuation of my draft',
      'my draft\x1b[2m suggested suffix\x1b[m',
    ]) {
      h.tmux.state.pane = pane.replace('Ask Codex to do anything', draft);
      await h.orchestrator.tick();
      assert.equal(enterCount(), 0);
    }
    h.tmux.state.pane = pane;
    await h.orchestrator.tick();
    await h.orchestrator.tick();
    assert.equal(enterCount(), 1);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
  });

  for (const style of ['2', '90', '38;5;244', '38;2;128;128;128']) {
    it(`recognizes a fully styled Claude suggestion (${style})`, async () => {
      await h.orchestrator.tick();
      h.provider.paneHints = createClaudeAdapter().paneHints;
      h.tmux.state.pane = `❯ \x1b[${style}mTry asking for a summary\x1b[m\n? for shortcuts`;
      h.tmux.sendLine = async text => {
        h.tmux.typed.push(text, ['Enter']);
        h.tmux.state.pane = `> ${text}\n${h.tmux.state.pane}`;
      };
      await h.orchestrator.nudge({ by: 'admin', text: 'hello' });
      assert.equal(enterCount(), 1);
    });
  }

  it('ignores dialog wording only in its own paste and submitted echo', async () => {
    await h.orchestrator.tick();
    h.provider.paneHints = createClaudeAdapter().paneHints;
    await ownerMessage();
    await waitUntil(() => enterCount() === 1, { what: 'owner paste' });
    assert.doesNotMatch(h.tmux.state.pane, /hunter42/);
    await h.orchestrator.nudge({
      by: 'admin',
      text: 'Do you want to proceed?',
    });
    await h.orchestrator.nudge({ by: 'admin', text: 'later' });
    assert.equal(enterCount(), 3);
  });

  it('stops retrying and alerts once if the composer ignores Enter', async () => {
    await h.orchestrator.tick();
    h.provider.paneHints = createClaudeAdapter().paneHints;
    h.tmux.sendKeys = async (...keys) => {
      h.tmux.typed.push(keys);
    };
    await ownerMessage();
    await waitUntil(() => enterCount() === 1, { what: 'first Enter' });
    for (let i = 0; i < 6; i++) {
      await h.orchestrator.tick();
    }
    assert.equal(enterCount(), 3);
    const alerts = h
      .eventsOf('alert')
      .filter(e => e.data.kind === 'orchestrator.message_failed');
    assert.equal(alerts.length, 1);
    assert.doesNotMatch(JSON.stringify(alerts), /Should we ship|hunter42/);
  });

  it('waits out a real dialog after paste and retries Enter only on the unchanged draft', async () => {
    await h.orchestrator.tick();
    h.provider.paneHints = createClaudeAdapter().paneHints;
    const paste = h.tmux.pasteText;
    h.tmux.pasteText = async text => {
      await paste(text);
      h.tmux.captures.push(DIALOG_PANE);
    };
    await ownerMessage();
    await waitUntil(() => Boolean(h.orchestrator.tmuxDriver.pendingPaste), {
      what: 'draft',
    });
    const draft = h.tmux.state.pane.replace('via chat', 'via\n  chat');
    h.tmux.state.pane = `${draft}user edit`;
    await h.orchestrator.tick();
    h.tmux.state.pane = `${draft}${DIALOG_PANE}`;
    await h.orchestrator.tick();
    assert.equal(enterCount(), 0);
    h.tmux.state.pane = draft;
    await h.orchestrator.tick();
    assert.equal(enterCount(), 1);
    assert.equal(h.tmux.typed.length, 2);
    assert.equal(h.orchestrator.tmuxDriver.pendingPaste, null);
    await h.orchestrator.tick();
    assert.equal(enterCount(), 1, 'recovery also confirms the request');
  });
});

describe('durable headless delivery', () => {
  beforeEach(async () => {
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.tick();
    await endTurn();
  });

  it('drains two accepted messages and owner chat into tmux after leadership loss and controller replacement', async () => {
    h.leader.value = false;
    for (const text of ['one --password hunter42', 'two']) {
      const accepted = await h.orchestrator.nudge({ by: 'admin', text });
      assert.deepEqual(accepted, { ok: true });
    }
    await ownerMessage();
    await h.orchestrator.tick();
    assert.equal(h.countOf('orchestrator.nudged'), 0);
    await h.orchestrator.stop();
    await h.services.settings.update('orchestrator', { mode: 'tmux' });
    h.leader.value = true;
    const next = createOrchestrator({
      ctx: h.ctx,
      tmux: h.tmux,
      getProvider: () => h.provider,
      tickMs: 0,
      sleep: async () => {},
    });
    try {
      await next.start();
      for (let i = 0; i < 6; i++) {
        await next.tick();
      }
      assert.equal(enterCount(), 3);
      assert.equal(h.countOf('orchestrator.nudged'), 2);
      assert.match(String(h.tmux.typed[0]), /one/);
      assert.match(String(h.tmux.typed[2]), /two/);
      assert.match(h.tmux.state.pane, /Should we ship/);
      assert.doesNotMatch(h.tmux.state.pane, /hunter42/);
    } finally {
      await next.stop();
    }
  });

  it('retains the second message while the first is running and across restart', async () => {
    const { orchestrator } = h;
    const prepare = orchestrator.setup.prepare.bind(orchestrator.setup);
    const hold = Promise.withResolvers();
    /** @type {string[]} */
    const delivered = [];
    orchestrator.headless.spawn = (command, args, options) => {
      delivered.push(String(h.provider.turns.at(-1)?.initialPrompt));
      return spawn(command, args, options);
    };
    orchestrator.setup.prepare = async (...args) => {
      await hold.promise;
      return prepare(...args);
    };
    await orchestrator.nudge({ by: 'admin', text: 'first' });
    await waitUntil(() => orchestrator.headless.running, {
      what: 'first message',
    });
    await orchestrator.nudge({ by: 'admin', text: 'second' });
    h.leader.value = false;
    hold.resolve(undefined);
    await endTurn();
    await orchestrator.stop();
    h.leader.value = true;
    await orchestrator.start();
    await orchestrator.tick();
    await waitUntil(() => h.countOf('orchestrator.nudged') === 2, {
      what: 'both messages',
    });
    await endTurn();
    await orchestrator.tick();
    assert.equal(delivered.filter(line => line.endsWith('second')).length, 1);
    assert.equal(delivered.filter(line => line.endsWith('first')).length, 1);
  });

  it('refuses to acknowledge a failed queue write', async () => {
    const { kv } = h.services;
    const set = kv.set;
    kv.set = async (...args) => {
      if (args[0] === 'orchestrator.messages:main') {
        throw new Error('store unavailable');
      }
      await set(...args);
    };
    await assert.rejects(
      h.orchestrator.nudge({ by: 'admin', text: 'lost?' }),
      /store unavailable/
    );
    kv.set = set;
    const keys = await kv.keys('orchestrator');
    assert.ok(!keys.some(key => key.startsWith('wake_')));
    assert.equal(h.countOf('orchestrator.nudged'), 0);
  });

  it('retries a rejected provider turn without cutting long accepted input', async () => {
    const { orchestrator } = h;
    const message = `${'x'.repeat(2500)} end of message`;
    orchestrator.headless.spawn = (command, args, options) =>
      spawn(
        command,
        ['-e', 'process.stdin.resume(); process.exitCode = 1;'],
        options
      );
    await orchestrator.nudge({ by: 'admin', text: message });
    await orchestrator.tick();
    await endTurn();
    assert.equal(h.countOf('orchestrator.nudged'), 0);
    h.clock.advance(60_000);
    orchestrator.headless.spawn = undefined;
    await orchestrator.tick();
    await endTurn();
    assert.equal(h.countOf('orchestrator.nudged'), 1);
    assert.ok(String(h.provider.turns.at(-1)?.initialPrompt).endsWith(message));
  });

  it('bounds delivery attempts and alerts without exposing message content', async () => {
    const { orchestrator } = h;
    let attempts = 0;
    orchestrator.setup.prepare = async () => {
      attempts++;
      throw new Error('unavailable');
    };
    await orchestrator.nudge({ by: 'admin', text: 'private content' });
    for (let i = 0; i < 5; i++) {
      await orchestrator.tick();
      await endTurn();
      h.clock.advance(120_000);
    }
    const alerts = h
      .eventsOf('alert')
      .filter(e => e.data.kind === 'orchestrator.message_failed');
    assert.equal(attempts, 3);
    assert.equal(alerts.length, 1);
    assert.doesNotMatch(JSON.stringify(alerts), /private content/);
    assert.equal(h.countOf('orchestrator.nudged'), 0);
  });

  it('charges only confirmed job turns after preparation and spawn failures with backoff', async () => {
    const { orchestrator, services } = h;
    const prepare = orchestrator.setup.prepare.bind(orchestrator.setup);
    let attempts = 0;
    orchestrator.setup.prepare = async (...args) => {
      if (++attempts <= 2) {
        throw new Error('preparation failed');
      }
      return prepare(...args);
    };
    const project = await createProject(services);
    const job = await services.queue.enqueue(
      { project: project.name, title: 'work', prompt: 'work' },
      { by: 'orch' }
    );
    const leased = await services.queue.lease({ nodeId: 'n1' });
    await services.queue.complete(job.id, String(leased?.leaseToken), {});
    orchestrator.headless.spawn = () => {
      throw new Error('spawn failed');
    };
    for (let i = 1; i <= 3; i++) {
      await orchestrator.tick();
      await endTurn();
      await orchestrator.tick();
      assert.equal(attempts, i);
      assert.equal(orchestrator.runtime.guard.jobNudges[job.id], undefined);
      assert.equal(h.countOf('orchestrator.nudged'), 0);
      h.clock.advance(6 * 60_000);
    }
    orchestrator.headless.spawn = undefined;
    await orchestrator.tick();
    await endTurn();
    assert.equal(h.countOf('orchestrator.nudged'), 1);
    assert.equal(orchestrator.runtime.guard.jobNudges[job.id], 1);
    const saved = await orchestrator.runtime.kvGet('guard');
    assert.equal(saved.jobNudges[job.id], 1);
    await orchestrator.tick();
    for (let i = 0; i < 2; i++) {
      h.clock.advance(20 * 60_000);
      await orchestrator.tick();
      await endTurn();
    }
    assert.equal(orchestrator.runtime.guard.jobNudges[job.id], 2);
    assert.equal(h.countOf('orchestrator.nudged'), 2);
  });
});
