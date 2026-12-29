import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { describe, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';
import { createProject } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { queuedMessages } from '../wake-events.mjs';
import {
  MIN,
  alerts,
  claude,
  decide,
  enters,
  finishTurn,
  request,
  useDeliveryHarness,
} from './delivery-fixture.mjs';
import { advanceThenTick, holdEnter } from './delivery-helpers.mjs';
import { createFakeProvider, createHarness } from './fixtures/fakes.mjs';
import { paneFixture as fixture } from './fixtures/pane-fixture.mjs';

/** @import { OrchestratorRuntime } from '../runtime.mjs' */
/** @import { Harness } from './delivery-fixture.mjs' */

describe('durable headless delivery', () => {
  /** @type {Harness} */
  let h;
  useDeliveryHarness(harness => {
    h = harness;
  }, true);

  it('passes a long multiline admin message intact to a headless turn', async () => {
    const text = `${'check this line\n'.repeat(140)}end of message`;
    const { headless, runtime } = h.orchestrator;
    headless.wakeDebounceMs = MIN;
    await h.orchestrator.nudge({ by: 'admin', text });
    await h.orchestrator.tick();
    await finishTurn(h);
    assert.ok(h.provider.turns.at(-1)?.initialPrompt?.includes(text));
    const remaining = await queuedMessages(runtime);
    assert.deepEqual(remaining, []);
    assert.deepEqual(h.tmux.typed, []);
  });

  for (const [name, output] of [
    [
      'Claude failure without result text',
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['failed'],
      },
    ],
    ['empty output', null],
    [
      'initialization alone',
      { type: 'system', subtype: 'init', session_id: 'started' },
    ],
  ]) {
    for (const work of ['message', 'approval']) {
      it(`keeps the ${work} after ${name} with exit zero`, async () => {
        const { headless, runtime } = h.orchestrator;
        headless.wakeDebounceMs = MIN;
        h.provider.parseOutputLine = createClaudeAdapter().parseOutputLine;
        const script = `process.stdin.resume(); process.stdin.on('end', () => {
          process.stdout.write(${JSON.stringify(output ? JSON.stringify(output) : '')});
        });`;
        headless.spawn = (command, args, options) =>
          spawn(command, ['-e', script], options);
        if (work === 'message') {
          await h.orchestrator.nudge({ by: 'admin', text: 'keep me' });
        } else {
          decide(h, 'A777');
        }
        await h.orchestrator.tick();
        await finishTurn(h);
        assert.equal(h.provider.turns.length, 2);
        assert.equal(headless.lastTurn?.exitCode, 0);
        const queued = await queuedMessages(runtime);
        assert.equal(queued.length, Number(work === 'message'));
        assert.equal(runtime.decidedApprovals.has('A777'), work === 'approval');
        assert.equal(h.countOf('orchestrator.nudged'), 0);
        assert.ok(runtime.lastError);
        if (work === 'approval') {
          for (let tick = 0; tick < 5; tick++) {
            h.clock.advance(10_000);
            await h.orchestrator.tick();
            await finishTurn(h);
          }
          assert.equal(h.provider.turns.length, 2);
          assert.equal(runtime.guard.deliveredAt['approval:A777'], undefined);
          assert.ok(runtime.decidedApprovals.has('A777'));
          h.clock.advance(10_000);
          await h.orchestrator.tick();
          await finishTurn(h);
          assert.equal(h.provider.turns.length, 3);
        }
      });
    }
  }

  for (const limited of [true, false]) {
    it(`retains a queued message on a tmux refusal ${limited ? 'before typing' : 'after Enter'}`, async () => {
      h.orchestrator.headless.wakeDebounceMs = MIN;
      await h.orchestrator.nudge({ by: 'admin', text: 'keep me' });
      await h.services.settings.update('orchestrator', { mode: 'tmux' });
      await h.orchestrator.restart({ by: 'admin' });
      h.provider.paneHints = createClaudeAdapter().paneHints;
      const refusal = fixture('claude-limit-newest').replace('Dec 19', 'Jan 3');
      h.tmux.state.pane = limited ? refusal : claude;
      h.tmux.sendKeys = async (...keys) => {
        h.tmux.typed.push(keys);
        h.tmux.state.pane = refusal.replace(
          /^> .*/mu,
          `> ${String(h.tmux.typed[0])}`
        );
      };
      await h.orchestrator.tick();
      const messages = await queuedMessages(h.orchestrator.runtime);
      assert.equal(messages.length, 1);
      assert.equal(h.countOf('orchestrator.nudged'), 0);
      assert.equal(h.tmux.typed.length, limited ? 0 : 2);
      await h.orchestrator.tick();
      assert.equal(h.tmux.typed.length, limited ? 0 : 2);
      assert.ok(h.orchestrator.runtime.guard.usageLimit);
    });
  }

  /**
   * @param {string} work - Delivery awaiting a provider response
   * @returns {Promise<OrchestratorRuntime>}
   */
  const switchToClaude = async work => {
    const { runtime } = h.orchestrator;
    h.orchestrator.headless.wakeDebounceMs = MIN;
    if (work === 'message') {
      await h.orchestrator.nudge({ by: 'admin', text: 'keep me' });
    }
    await h.services.settings.update('orchestrator', { mode: 'tmux' });
    await h.orchestrator.restart({ by: 'admin' });
    if (work === 'approval') {
      decide(h, 'A777');
    }
    h.provider.paneHints = createClaudeAdapter().paneHints;
    h.tmux.state.pane = claude;
    return runtime;
  };

  for (const work of ['message', 'approval']) {
    for (const echoes of [1, 2]) {
      it(`keeps the ${work} when a tmux refusal follows ${echoes} history echoes`, async () => {
        const runtime = await switchToClaude(work);
        const send = h.tmux.sendKeys;
        h.tmux.sendKeys = async (...keys) => {
          await send(...keys);
          const history = h.tmux.state.pane.replace('⏺ Done\n\n', '');
          h.tmux.captures.push(...Array(echoes).fill(history));
          h.tmux.state.pane = fixture('claude-limit-newest')
            .replace('Dec 19', 'Jan 3')
            .replace(/^> .*/mu, `> ${String(h.tmux.typed[0])}`);
        };
        await h.orchestrator.tick();
        await h.orchestrator.tick();
        assert.equal(enters(h), 1);
        assert.ok(runtime.guard.usageLimit);
        const messages = await queuedMessages(runtime);
        assert.equal(messages.length, Number(work === 'message'));
        assert.equal(runtime.decidedApprovals.has('A777'), work === 'approval');
        assert.equal(h.countOf('orchestrator.nudged'), 0);
      });
    }
    it(`waits for a reply across guard ticks before acknowledging the ${work} once`, async () => {
      const runtime = await switchToClaude(work);
      const send = h.tmux.sendKeys;
      let answered = '';
      h.tmux.sendKeys = async (...keys) => {
        await send(...keys);
        answered = h.tmux.state.pane;
        h.tmux.state.pane = answered.replace('⏺ Done\n\n', '');
      };
      for (let tick = 0; tick < 10; tick++) {
        await h.orchestrator.tick();
        h.clock.advance(10_000);
        assert.equal(enters(h), 1);
        assert.equal(h.countOf('orchestrator.nudged'), 0);
        const queued = await queuedMessages(runtime);
        assert.equal(queued.length, Number(work === 'message'));
        assert.equal(runtime.decidedApprovals.has('A777'), work === 'approval');
      }
      h.tmux.state.pane = answered;
      await h.orchestrator.tick();
      await h.orchestrator.tick();
      const remaining = await queuedMessages(runtime);
      assert.deepEqual(remaining, []);
      assert.equal(runtime.decidedApprovals.size, 0);
      assert.equal(enters(h), 1);
      assert.equal(h.countOf('orchestrator.nudged'), 1);
    });
  }

  for (const capture of ['idle', 'unreadable', 'busy']) {
    it(`holds a scrolled-out Claude receipt through visible work (${capture})`, async () => {
      const busy = capture === 'busy';
      const runtime = await switchToClaude('approval');
      const send = h.tmux.sendKeys;
      let answered = '';
      h.tmux.sendKeys = async (...keys) => {
        await send(...keys);
        answered = h.tmux.state.pane;
        h.tmux.state.pane = answered.replace('⏺ Done\n\n', '');
      };
      await h.orchestrator.tick();
      assert.equal(enters(h), 1);
      h.tmux.state.pane = busy ? fixture('claude-working-spinner') : claude;
      const read = h.tmux.capture;
      if (capture === 'unreadable') {
        h.tmux.capture = async () => {
          throw new Error('tmux capture failed');
        };
      }
      h.clock.advance(130_000);
      if (capture === 'unreadable') {
        await assert.rejects(h.orchestrator.tick(), /tmux capture failed/u);
      } else {
        await h.orchestrator.tick();
      }
      assert.equal(alerts(h, 'orchestrator.delivery_uncertain'), busy ? 0 : 1);
      h.tmux.capture = read;
      h.tmux.state.pane = answered;
      await h.orchestrator.tick();
      await h.orchestrator.tick();
      assert.equal(runtime.decidedApprovals.has('A777'), !busy);
      assert.equal(enters(h), 1);
    });
  }

  /** @type {[typeof createClaudeAdapter, string, string, string][]} */
  const failures = [
    [
      createClaudeAdapter,
      claude,
      '⏺ Done',
      '⏺ API Error: 503 Service Unavailable',
    ],
    [
      createCodexAdapter,
      fixture('codex-idle-composer'),
      '• Done',
      '■ stream disconnected before completion: connection reset',
    ],
  ];
  for (const [adapter, idle, reply, error] of failures) {
    for (const [work, partial] of [
      ['message', 'none'],
      ['approval', 'none'],
      ['message', 'same capture'],
      ['approval', 'same capture'],
      ['message', 'busy capture'],
      ['approval', 'busy capture'],
      ['message', 'idle redraw'],
      ['approval', 'idle redraw'],
    ]) {
      it(`keeps the ${work} pending after a ${adapter().id} provider error (partial reply: ${partial})`, async () => {
        const runtime = await switchToClaude(work);
        h.provider.paneHints = adapter().paneHints;
        h.tmux.state.pane = idle;
        const send = h.tmux.sendKeys;
        h.tmux.sendKeys = async (...keys) => {
          await send(...keys);
          const progress = reply.replace('Done', 'I will check this');
          const snapshot = h.tmux.state.pane;
          if (partial === 'busy capture') {
            const busy = snapshot.replace(
              reply,
              `${progress}\n\nesc to interrupt`
            );
            h.tmux.captures.push(busy, busy);
          } else if (partial === 'idle redraw') {
            h.tmux.captures.push(snapshot.replace(reply, progress));
          }
          h.tmux.state.pane = snapshot.replace(
            reply,
            partial === 'none' ? error : `${progress}\n\n${error}`
          );
        };
        await h.orchestrator.tick();
        assert.equal(h.countOf('orchestrator.nudged'), 0);
        await h.orchestrator.tick();
        const queued = await queuedMessages(runtime);
        assert.equal(queued.length, Number(work === 'message'));
        assert.equal(runtime.decidedApprovals.has('A777'), work === 'approval');
        assert.equal(h.countOf('orchestrator.nudged'), 0);
        assert.equal(enters(h), 1);
      });
    }
  }

  it('lets a later approval through when the first is in history without a reply', async () => {
    const runtime = await switchToClaude('approval');
    const send = h.tmux.sendKeys;
    h.tmux.sendKeys = async (...keys) => {
      await send(...keys);
      h.tmux.state.pane = h.tmux.state.pane.replace('⏺ Done\n\n', '');
    };
    await h.orchestrator.tick();
    h.tmux.sendKeys = send;
    decide(h, 'A888');
    await advanceThenTick(h, 36, 10_000);
    assert.equal(enters(h), 2);
    assert.deepEqual([...runtime.decidedApprovals.keys()], ['A777']);
    assert.equal(alerts(h, 'orchestrator.delivery_uncertain'), 1);
  });

  for (const echo of ['trimmed lines', 'unrecognizable history']) {
    it(`delivers later work after a mode switch with ${echo}`, async () => {
      const { runtime } = h.orchestrator;
      h.orchestrator.headless.wakeDebounceMs = MIN;
      const owner = await h.services.people.create({
        name: 'Owner',
        roles: ['owner'],
      });
      const text = 'First line  \nNext line';
      await h.services.requests.post({
        text,
        source: 'chat',
        fromLabel: owner.name,
        personId: owner.id,
      });
      await waitUntil(
        async () => {
          const messages = await queuedMessages(runtime);
          return messages.length > 0;
        },
        { what: 'the queued owner message' }
      );
      const queued = await queuedMessages(runtime);
      assert.ok(queued[0]?.line.endsWith(text));
      await h.services.settings.update('orchestrator', { mode: 'tmux' });
      await h.orchestrator.restart({ by: 'admin' });
      h.provider.paneHints = createClaudeAdapter().paneHints;
      h.tmux.state.pane = claude;
      const send = h.tmux.sendKeys;
      h.tmux.sendKeys = async (...keys) => {
        await send(...keys);
        h.tmux.state.pane = h.tmux.state.pane.replace(
          'First line  \nNext line',
          echo === 'trimmed lines' ? 'First line\nNext line' : '[text clipped]'
        );
      };
      await h.orchestrator.tick();
      h.tmux.sendKeys = send;
      decide(h, 'A888');
      await advanceThenTick(h, 36, 10_000);
      assert.equal(enters(h), 2);
      assert.ok(!runtime.decidedApprovals.has('A888'));
      const typed = h.tmux.typed[0];
      assert.ok(typeof typed === 'object' && 'paste' in typed);
      assert.match(typed.paste, /list_requests \(waiting_on=agent\)/u);
      assert.ok(typed.paste.endsWith(queued[0].line));
      const remaining = await queuedMessages(runtime);
      assert.deepEqual(remaining, echo === 'trimmed lines' ? [] : queued);
      assert.equal(
        alerts(h, 'orchestrator.delivery_uncertain'),
        Number(echo !== 'trimmed lines')
      );
    });
  }

  for (const failure of ['EPIPE', 'exit 1']) {
    it(`keeps an admin message queued after ${failure} on resume`, async () => {
      const { headless, runtime } = h.orchestrator;
      headless.wakeDebounceMs = MIN;
      headless.spawn = (command, args, options) => {
        if (failure === 'exit 1') {
          return spawn(command, ['-e', 'process.exit(1)'], options);
        }
        const child = spawn(command, args, options);
        child.once('spawn', () => {
          child.stdin.emit(
            'error',
            Object.assign(new Error('broken pipe'), { code: 'EPIPE' })
          );
        });
        return child;
      };
      await h.orchestrator.nudge({ by: 'admin', text: 'keep me' });
      await h.orchestrator.tick();
      await finishTurn(h);
      assert.equal(
        runtime.lastError,
        failure === 'EPIPE' ? 'prompt delivery failed: EPIPE' : 'exit code 1'
      );
      const queued = await queuedMessages(runtime);
      assert.equal(queued.length, 1);
      assert.equal(h.countOf('orchestrator.nudged'), 0);
      headless.spawn = undefined;
      h.clock.advance(MIN);
      await h.orchestrator.tick();
      await finishTurn(h);
      assert.match(String(h.provider.turns.at(-1)?.initialPrompt), /keep me/);
      const remaining = await queuedMessages(runtime);
      assert.deepEqual(remaining, []);
      assert.equal(h.countOf('orchestrator.nudged'), 1);
    });
  }

  it('does not acknowledge a failed durable write', async t => {
    t.mock.method(h.services.kv, 'set', async () => {
      throw new Error('store unavailable');
    });
    await assert.rejects(
      h.orchestrator.nudge({ by: 'admin', text: 'keep me' }),
      /store unavailable/
    );
    t.mock.restoreAll();
    assert.equal(h.provider.turns.length, 1);
  });

  it('delivers a queued line after switching to tmux before debounce', async () => {
    h.orchestrator.headless.wakeDebounceMs = MIN;
    await h.orchestrator.nudge({ by: 'admin', text: 'keep me' });
    await h.services.settings.update('orchestrator', { mode: 'tmux' });
    await h.orchestrator.restart({ by: 'admin' });
    await h.orchestrator.tick();
    assert.match(String(h.tmux.typed[0]), /keep me/);
    assert.equal(enters(h), 1);
    const messages = await queuedMessages(h.orchestrator.runtime);
    assert.deepEqual(messages, []);
  });

  for (const outcome of ['restored', 'edited', 'stuck']) {
    it(`tracks a swallowed queued Enter after switching to tmux (${outcome})`, async () => {
      const { runtime } = h.orchestrator;
      h.orchestrator.headless.wakeDebounceMs = MIN;
      await h.orchestrator.nudge({ by: 'admin', text: 'keep me' });
      const queued = await queuedMessages(runtime);
      await h.services.settings.update('orchestrator', { mode: 'tmux' });
      await h.orchestrator.restart({ by: 'admin' });
      const restoreEnter = holdEnter(h.tmux);
      await h.orchestrator.tick();
      assert.equal(h.countOf('orchestrator.nudged'), 0);
      if (outcome !== 'stuck') {
        restoreEnter();
      }
      if (outcome === 'edited') {
        h.tmux.state.pane = `${h.tmux.state.pane.trimEnd()} my edit`;
      }
      const draft = h.tmux.state.pane;
      const attempts = h.tmux.typed.length;
      decide(h, 'A777');
      await advanceThenTick(h, 36, 10_000);
      const remaining = await queuedMessages(runtime);
      const restored = outcome === 'restored';
      assert.deepEqual(remaining, restored ? [] : queued);
      assert.equal(runtime.decidedApprovals.has('A777'), !restored);
      assert.equal(h.countOf('orchestrator.nudged'), restored ? 2 : 0);
      if (outcome === 'edited') {
        assert.equal(h.tmux.typed.length, attempts);
        assert.equal(h.tmux.state.pane, draft);
      } else {
        // Four attempts on the queued line, then the approval gets its own
        // attempts even when the first delivery could not be confirmed.
        assert.equal(enters(h), restored ? 5 : 10);
        assert.equal(
          alerts(h, 'orchestrator.delivery_uncertain'),
          restored ? 0 : 1
        );
        assert.equal(alerts(h, 'orchestrator.nudge_pending'), restored ? 0 : 1);
        assert.equal(
          h.tmux.typed.filter(line => line === queued[0].line).length,
          1
        );
      }
    });
  }

  it('keeps accepted lines when leadership changes during preparation', async () => {
    const build = h.provider.buildHeadlessTurn;
    assert.ok(build);
    h.provider.buildHeadlessTurn = opts => {
      h.leader.value = false;
      return build(opts);
    };
    await h.orchestrator.nudge({ by: 'admin', text: 'keep me' });
    await waitUntil(() => !h.leader.value, { what: 'leadership loss' });
    await finishTurn(h);
    const messages = await queuedMessages(h.orchestrator.runtime);
    assert.equal(messages.length, 1);
    assert.equal(h.countOf('orchestrator.nudged'), 0);
    await h.orchestrator.stop();
    h.leader.value = true;
    h.provider.buildHeadlessTurn = build;
    await h.orchestrator.start();
    await h.orchestrator.tick();
    await finishTurn(h);
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    await finishTurn(h);
    assert.match(String(h.provider.turns.at(-1)?.initialPrompt), /keep me/);
    const remaining = await queuedMessages(h.orchestrator.runtime);
    assert.deepEqual(remaining, []);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
  });

  it('retries the durable batch after a failed provider start', async () => {
    const { headless, runtime } = h.orchestrator;
    headless.wakeDebounceMs = MIN;
    headless.spawn = () => {
      throw new Error('spawn failed');
    };
    for (const text of ['first queued message', 'second queued message']) {
      await h.orchestrator.nudge({ by: 'admin', text });
    }
    await h.orchestrator.tick();
    await finishTurn(h);
    const queued = await queuedMessages(runtime);
    assert.equal(queued.length, 2);
    assert.equal(h.countOf('orchestrator.nudged'), 0);
    headless.spawn = undefined;
    h.clock.advance(MIN);
    for (const text of ['first queued message', 'second queued message']) {
      await h.orchestrator.tick();
      await finishTurn(h);
      assert.ok(h.provider.turns.at(-1)?.initialPrompt?.includes(text));
    }
    const remaining = await queuedMessages(runtime);
    assert.deepEqual(remaining, []);
    assert.equal(h.countOf('orchestrator.nudged'), 2);
  });

  for (const initiallyBatched of [false, true]) {
    it(`isolates rejected headless messages (${initiallyBatched ? 'batch' : 'single'})`, async () => {
      const { headless, runtime } = h.orchestrator;
      headless.wakeDebounceMs = 10 * MIN;
      const build = h.provider.buildHeadlessTurn;
      assert.ok(build);
      h.provider.buildHeadlessTurn = options => {
        const invocation = build(options);
        if (!options.initialPrompt?.includes('poison message')) {
          return invocation;
        }
        return {
          ...invocation,
          args: ['-e', 'process.stderr.write("rejected"); process.exit(1)'],
        };
      };
      await h.orchestrator.nudge({ by: 'admin', text: 'poison message' });
      if (initiallyBatched) {
        await h.orchestrator.nudge({ by: 'admin', text: 'valid batch member' });
      }
      await h.orchestrator.tick();
      await finishTurn(h);
      await h.orchestrator.nudge({ by: 'admin', text: 'valid later message' });
      decide(h, 'A777');
      for (let tick = 0; tick < 2; tick++) {
        await h.orchestrator.tick();
        await finishTurn(h);
      }
      assert.ok(
        h.provider.turns.some(turn =>
          turn.initialPrompt?.includes('valid later message')
        )
      );
      assert.ok(!runtime.decidedApprovals.has('A777'));
      h.clock.advance(MIN);
      await h.orchestrator.tick();
      await finishTurn(h);
      await h.orchestrator.tick();
      await finishTurn(h);
      const remaining = await queuedMessages(runtime);
      assert.equal(remaining.length, 1);
      assert.match(remaining[0].line, /poison message/u);
    });
  }

  it('charges a finished job only after the provider starts', async () => {
    h.orchestrator.headless.wakeDebounceMs = MIN;
    const project = await createProject(h.services);
    const job = await h.services.queue.enqueue(
      { project: project.name, title: 'work', prompt: 'work' },
      { by: 'orch' }
    );
    const leased = await h.services.queue.lease({ nodeId: 'n1' });
    await h.services.queue.complete(job.id, String(leased?.leaseToken), {});
    const build = h.provider.buildHeadlessTurn;
    h.provider.buildHeadlessTurn = () => {
      throw new Error('preparation failed');
    };
    for (let i = 0; i < 3; i++) {
      h.clock.advance(20 * MIN);
      await h.orchestrator.tick();
      await finishTurn(h);
      assert.equal(h.orchestrator.runtime.guard.jobNudges[job.id], undefined);
    }
    assert.equal(h.countOf('orchestrator.nudged'), 0);
    h.provider.buildHeadlessTurn = build;
    await h.orchestrator.tick();
    await finishTurn(h);
    assert.ok(String(h.provider.turns.at(-1)?.initialPrompt).includes(job.id));
    assert.equal(h.orchestrator.runtime.guard.jobNudges[job.id], 1);
  });
});

for (const mode of /** @type {const} */ (['tmux', 'headless'])) {
  it(`records request wakes after delivery (${mode})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    await h.services.settings.update('orchestrator', { mode });
    await h.orchestrator.start();
    await finishTurn(h);
    h.orchestrator.headless.wakeDebounceMs = MIN;
    if (mode === 'tmux') {
      await h.orchestrator.tick();
      h.provider.paneHints = createClaudeAdapter().paneHints;
      h.tmux.state.pane = claude;
    }
    const posted = await request(h);
    const before = await h.services.requests.countBehind();
    assert.equal(before, 0);
    await h.orchestrator.tick();
    await finishTurn(h);
    const prompt =
      mode === 'tmux'
        ? String(h.tmux.typed[0])
        : String(h.provider.turns.at(-1)?.initialPrompt);
    assert.ok(prompt.includes(posted.id));
    assert.match(prompt, /list_requests \(waiting_on=agent\)/u);
    const after = await h.services.requests.countBehind();
    assert.equal(after, 1);
  });

  it(`dispatches one usage probe after failed preflight (${mode})`, async t => {
    const notice = "You've hit your weekly limit · resets Jan 3, 12am (UTC)";
    const h = await createHarness({
      provider: createFakeProvider({
        headlessScript: `process.stderr.write(${JSON.stringify(notice)}); process.exit(1);`,
      }),
    });
    t.after(() => h.close());
    await h.services.settings.update('orchestrator', { mode });
    await h.orchestrator.start();
    await h.orchestrator.tick();
    if (mode === 'headless') {
      await finishTurn(h);
    } else {
      h.tmux.state.pane = `> hi\n  ⎿  ${notice}\n\n> `;
    }
    await h.orchestrator.tick();
    const reset = Date.UTC(2026, 0, 3);
    h.clock.set(reset);
    if (mode === 'headless') {
      const build = h.provider.buildHeadlessTurn;
      h.provider.buildHeadlessTurn = opts => {
        h.provider.buildHeadlessTurn = build;
        throw new Error(`preparation failed for ${opts.model}`);
      };
    } else {
      h.tmux.captures.push(h.tmux.state.pane, 'redrawing');
      h.tmux.sendKeys = async (...keys) => {
        h.tmux.typed.push(keys);
        h.tmux.state.pane = `> ${String(h.tmux.typed[0])}\n  ⎿  ${notice}\n\n> `;
      };
    }
    await h.orchestrator.tick();
    await finishTurn(h);
    assert.equal(h.orchestrator.runtime.guard.usageLimit?.retriedFor, null);
    assert.equal(
      mode === 'headless' ? h.provider.turns.length - 1 : enters(h),
      0
    );
    for (let tick = 0; tick < 3; tick++) {
      await h.orchestrator.tick();
      await finishTurn(h);
      h.clock.advance(MIN);
    }
    assert.equal(h.orchestrator.runtime.guard.usageLimit?.retriedFor, reset);
    assert.equal(
      mode === 'headless' ? h.provider.turns.length - 1 : enters(h),
      1
    );
  });
}
