import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';
import { waitUntil } from '#test/wait.mjs';

import { nudgeText } from '../messages.mjs';
import {
  classifyPane,
  emptyPrompt,
  promptInput,
  submittedLine,
  typedLine,
} from '../pane.mjs';
import { createTmux } from '../tmux/client.mjs';
import { queuedMessages } from '../wake-events.mjs';
import { requestKey } from '../wake.mjs';
import {
  MIN,
  alerts,
  claude,
  decide,
  enters,
  finishTurn,
  request,
  usePaneHarness,
} from './delivery-fixture.mjs';
/** @import { Harness } from './delivery-fixture.mjs' */
import { createHarness, READY_PANE } from './fixtures/fakes.mjs';
import { paneFixture as fixture } from './fixtures/pane-fixture.mjs';

const nudge = nudgeText({
  jobs: [],
  requests: [],
  approvals: [{ ref: 'A777', state: 'approved', summary: '' }],
});

for (const route of ['admin', 'owner chat']) {
  it(`seals pending direct input (${route})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    await h.orchestrator.start();
    await h.orchestrator.tick();
    const secret = 'private pending input';
    h.tmux.sendKeys = async (...keys) => {
      h.tmux.typed.push(keys);
    };
    if (route === 'admin') {
      await assert.rejects(
        h.orchestrator.nudge({ by: 'admin', text: secret }),
        /Delivery uncertain/u
      );
    } else {
      const paste = h.tmux.pasteText;
      h.tmux.pasteText = async text => {
        await paste(text);
        h.tmux.state.pane = h.tmux.state.pane.replace(
          /\[Pasted Content \d+ chars\]/u,
          () => text
        );
      };
      const owner = await h.services.people.create({
        name: 'Owner',
        roles: ['owner'],
      });
      await h.services.requests.post({
        source: 'chat',
        personId: owner.id,
        fromLabel: owner.name,
        text: secret,
      });
      await waitUntil(() => enters(h) === 1, {
        what: 'pending owner message',
      });
    }
    const { runtime } = h.orchestrator;
    await runtime.serial(() => runtime.saveGuard());
    const row = await h.store.get(
      'SELECT value FROM kv WHERE namespace = ? AND key = ?',
      [runtime.kv, 'guard']
    );
    assert.match(String(row?.value), /^sealed:/u);
    assert.ok(!String(row?.value).includes(secret));
    const saved = await runtime.kvGet('guard');
    assert.ok(saved.outstanding.input.includes(secret));
  });
}

for (const acceptsRetry of [true, false]) {
  it(`releases queued tmux receipts after missed captures (${acceptsRetry ? 'accepted' : 'stuck'})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.start();
    await h.orchestrator.tick();
    await finishTurn(h);
    const { runtime, tmuxDriver } = h.orchestrator;
    h.orchestrator.headless.wakeDebounceMs = MIN;
    await h.orchestrator.nudge({ by: 'admin', text: 'keep me' });
    await h.services.settings.update('orchestrator', { mode: 'tmux' });
    await h.orchestrator.restart({ by: 'admin' });
    const send = h.tmux.sendKeys;
    const capture = h.tmux.capture;
    let missed = 0;
    h.tmux.capture = async options => {
      if (missed > 0) {
        missed--;
        throw new Error('redrawing');
      }
      return capture(options);
    };
    h.tmux.sendKeys = async (...keys) => {
      if (keys[0] === 'Enter' && (!enters(h) || !acceptsRetry)) {
        if (!enters(h)) {
          missed = 2;
        }
        h.tmux.typed.push(keys);
        return;
      }
      await send(...keys);
    };
    await h.orchestrator.tick();
    assert.equal(enters(h), 1);
    assert.ok(tmuxDriver.pendingTurn);
    await h.orchestrator.tick();
    assert.equal(enters(h), 2);
    assert.equal(tmuxDriver.pendingTurn, null);
    const remaining = await queuedMessages(runtime);
    assert.equal(remaining.length, acceptsRetry ? 0 : 1);
    if (!acceptsRetry) {
      h.tmux.state.pane = READY_PANE;
      h.tmux.sendKeys = send;
    }
    decide(h, 'A777');
    h.clock.advance(5 * MIN);
    await h.orchestrator.tick();
    assert.ok(!runtime.decidedApprovals.has('A777'));
  });
}

describe('pane delivery', () => {
  /** @type {Harness} */
  let h;
  usePaneHarness(harness => {
    h = harness;
  });

  for (const stage of [
    'typing into the orchestrator',
    'submitting orchestrator input',
    'clearing a stuck nudge',
  ]) {
    it(`stops when the final capture loses leadership before ${stage}`, async () => {
      decide(h, 'A777');
      const { runtime } = h.orchestrator;
      if (stage === 'clearing a stuck nudge') {
        runtime.guard.outstanding = { kind: 'nudge', input: nudge };
        h.tmux.state.pane = `> ${nudge}`;
        await h.orchestrator.tick();
        h.clock.advance(MIN);
      }
      const check = runtime.stillLeader.bind(runtime);
      const capture = h.tmux.capture;
      let armed = false;
      runtime.stillLeader = reason => {
        armed = reason === stage;
        return check(reason);
      };
      h.tmux.capture = options => {
        if (armed) {
          h.leader.value = false;
        }
        return capture(options);
      };
      await h.orchestrator.tick();
      assert.equal(h.leader.value, false);
      assert.equal(h.tmux.typed.length, Number(stage.startsWith('submitting')));
      assert.equal(h.countOf('orchestrator.nudged'), 0);
      assert.ok(runtime.decidedApprovals.has('A777'));
    });

    it(`preserves a draft started during the leadership check for ${stage}`, async () => {
      await request(h);
      const { runtime } = h.orchestrator;
      if (stage === 'clearing a stuck nudge') {
        const send = h.tmux.sendKeys;
        h.tmux.sendKeys = async () => {};
        await h.orchestrator.tick();
        h.tmux.sendKeys = send;
        h.clock.advance(MIN);
      }
      const draft = '> my unfinished draft';
      let changed = false;
      runtime.stillLeader = async reason => {
        if (reason === stage) {
          changed = true;
          h.tmux.state.pane = draft;
        }
        return true;
      };
      const count = h.tmux.typed.length;
      await h.orchestrator.tick();
      assert.ok(changed);
      assert.equal(h.tmux.state.pane, draft);
      assert.equal(
        h.tmux.typed.length,
        count + Number(stage.startsWith('submitting'))
      );
      assert.equal(h.countOf('orchestrator.nudged'), 0);
    });
  }

  it('discards a loaded paste if the leadership epoch changed', async () => {
    /** @type {string[]} */
    const commands = [];
    let epoch = 1;
    h.orchestrator.runtime.ctx.leaderEpoch = () => epoch;
    h.tmux.pasteText = createTmux({
      run: async args => {
        commands.push(args[0]);
        if (args[0] === 'load-buffer') {
          epoch++;
        }
        return '';
      },
    }).pasteText;
    await h.orchestrator.tmuxDriver.typeLine('one\ntwo');
    assert.deepEqual(commands, ['load-buffer', 'delete-buffer']);
    assert.equal(enters(h), 0);
  });

  for (const echo of ['unchanged', 'wrapped', 'edited then recalled']) {
    it(`handles a redraw after typing when the nudge is ${echo}`, async () => {
      const edit = echo === 'edited then recalled';
      decide(h, 'A777');
      const send = h.tmux.sendLine;
      h.tmux.sendLine = async line => {
        await send(line);
        h.tmux.captures.push('redrawing');
        h.tmux.sendLine = send;
      };
      await h.orchestrator.tick();
      const original = h.tmux.state.pane;
      assert.match(original, /A777/);
      if (echo === 'wrapped') {
        const capture = h.tmux.capture;
        h.tmux.capture = async options => {
          const pane = await capture(options);
          return pane.replace('your loop', 'your\n  loop');
        };
      }
      if (edit) {
        h.tmux.state.pane += '  my edit';
        await h.orchestrator.tick();
        h.tmux.state.pane = original;
      }
      for (let i = 0; i < 6; i++) {
        h.clock.advance(MIN);
        await h.orchestrator.tick();
      }
      assert.equal(enters(h), edit ? 0 : 1);
      assert.equal(h.countOf('orchestrator.nudged'), edit ? 0 : 1);
      if (edit) {
        assert.equal(h.tmux.typed.length, 1);
      }
    });
  }

  for (const [redraw, ...captures] of [
    ['empty composer', claude],
    ['previous transcript', claude.split('──')[0]],
    ['repeated empty composer', claude, claude],
    ['changed footer', claude.replace('5h 7%', '5h 8%')],
  ]) {
    it(`recovers when the first echo still shows the ${redraw}`, async () => {
      h.provider.paneHints = createClaudeAdapter().paneHints;
      h.tmux.state.pane = claude;
      decide(h, 'A777');
      const send = h.tmux.sendLine;
      h.tmux.sendLine = async line => {
        await send(line);
        h.tmux.captures.push(...captures);
        h.tmux.sendLine = send;
      };
      for (let tick = 0; tick < 36; tick++) {
        await h.orchestrator.tick();
        h.clock.advance(10_000);
      }
      assert.equal(enters(h), 1);
      assert.equal(h.tmux.typed.length, 2);
      assert.equal(h.countOf('orchestrator.nudged'), 1);
      assert.ok(!h.orchestrator.runtime.decidedApprovals.has('A777'));
    });
  }

  it('retains ownership when empty redraws outlast inline retries', async () => {
    h.provider.paneHints = createClaudeAdapter().paneHints;
    h.tmux.state.pane = claude;
    decide(h, 'A777');
    const send = h.tmux.sendLine;
    h.tmux.sendLine = async line => {
      await send(line);
      h.tmux.captures.push(...Array(5).fill(claude.replace('5h 7%', '5h 8%')));
      h.tmux.sendLine = send;
    };
    for (let tick = 0; tick < 36; tick++) {
      await h.orchestrator.tick();
      h.clock.advance(10_000);
    }
    assert.equal(enters(h), 1);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
    assert.ok(!h.orchestrator.runtime.decidedApprovals.has('A777'));
  });

  for (const quote of ['\n• Done\n›', '\n\n• Done\n\n›', '\n\n• Done\n\n› ']) {
    it(`protects a Codex draft quoting ${JSON.stringify(quote)}`, async () => {
      h.provider.paneHints = createCodexAdapter().paneHints;
      const draft = `Explain this paste:${quote}`;
      const pane = fixture('codex-idle-composer').replace(
        /› .+Ask Codex.*/u,
        `› ${draft}`
      );
      h.tmux.state.pane = pane;
      decide(h, 'A777');
      await h.orchestrator.tick();
      assert.deepEqual(h.tmux.typed, []);
      assert.equal(promptInput(pane), null);
      assert.ok(h.orchestrator.runtime.decidedApprovals.has('A777'));
    });

    it(`withholds a Codex receipt when the nudge quotes ${JSON.stringify(quote)}`, async () => {
      h.provider.paneHints = createCodexAdapter().paneHints;
      h.tmux.state.pane = fixture('codex-idle-composer');
      decide(h, 'A777');
      h.tmux.sendKeys = async (...keys) => {
        h.tmux.typed.push(keys);
        h.tmux.state.pane = h.tmux.state.pane.replace(
          /› .*A777.*/u,
          `$&${quote}`
        );
      };
      await h.orchestrator.tick();
      assert.equal(enters(h), 1);
      assert.equal(h.countOf('orchestrator.nudged'), 0);
      assert.ok(h.orchestrator.runtime.decidedApprovals.has('A777'));
    });
  }

  for (const style of ['', '\x1b[90m']) {
    it(`leaves a Claude draft ending in a counterfeit frame boundary (${JSON.stringify(style)})`, async () => {
      h.provider.paneHints = createClaudeAdapter().paneHints;
      const rule = /^─+$/mu.exec(claude)?.[0];
      assert.ok(rule);
      const draft = claude.replace(
        '❯ ',
        `❯ Keep this draft\n${style}${rule}\n❯`
      );
      h.tmux.state.pane = draft;
      decide(h, 'A777');
      await h.orchestrator.tick();
      assert.deepEqual(h.tmux.typed, []);
      assert.equal(h.tmux.state.pane, draft);
      assert.ok(h.orchestrator.runtime.decidedApprovals.has('A777'));
    });
  }

  it('uses the styled Codex composer for successive real turns', async () => {
    h.provider.paneHints = createCodexAdapter().paneHints;
    h.tmux.state.pane = fixture('codex-idle-composer');
    for (const ref of ['A777', 'A888', 'A999']) {
      decide(h, ref);
      await h.orchestrator.tick();
      assert.ok(!h.orchestrator.runtime.decidedApprovals.has(ref));
      h.clock.advance(MIN);
    }
    assert.equal(enters(h), 3);
    assert.equal(h.countOf('orchestrator.nudged'), 3);
  });

  for (const [provider, reply] of [
    ['Claude', '⏺ Next steps:\n  Allow this change and rerun the tests.'],
    ['Claude', '⏺ Next steps:\n\n  Allow this change and rerun the tests.'],
    ['Codex', '• Would you like to run the tests now?'],
    ['Codex', '• Next steps:\n\n  Would you like to run the tests now?'],
  ]) {
    it(`wakes despite ${provider} replying ${JSON.stringify(reply)}`, async () => {
      const codex = provider === 'Codex';
      h.provider.paneHints = (
        codex ? createCodexAdapter() : createClaudeAdapter()
      ).paneHints;
      h.tmux.state.pane = codex
        ? fixture('codex-idle-composer').replace(
            /• [^]+?\n\n›/u,
            `${reply}\n\n›`
          )
        : claude.replace(/⏺ Nothing waits.*/u, reply);
      const view = classifyPane(h.tmux.state.pane, h.provider.paneHints);
      assert.ok(view.ready);
      assert.ok(!view.dialog);
      decide(h, 'A777');
      for (let tick = 0; tick < 36; tick++) {
        await h.orchestrator.tick();
        h.clock.advance(10_000);
      }
      assert.equal(enters(h), 1);
      assert.equal(h.countOf('orchestrator.nudged'), 1);
      assert.ok(!h.orchestrator.runtime.decidedApprovals.has('A777'));
    });
  }

  for (const phrase of [
    'Press esc to interrupt me while I work.',
    'Allow this change and rerun the tests.',
  ]) {
    it(`wakes despite Claude replying "${phrase}"`, async () => {
      h.provider.paneHints = createClaudeAdapter().paneHints;
      h.tmux.state.pane = claude.replace(/⏺ Nothing waits.*/u, `⏺ ${phrase}`);
      decide(h, 'A777');
      for (let i = 0; i < 8; i++) {
        await h.orchestrator.tick();
        h.clock.advance(MIN);
      }
      assert.equal(enters(h), 1);
      assert.equal(h.countOf('orchestrator.nudged'), 1);
    });

    it(`submits a manual Claude message containing "${phrase}"`, async () => {
      h.provider.paneHints = createClaudeAdapter().paneHints;
      h.tmux.state.pane = claude;
      await h.orchestrator.nudge({ by: 'admin', text: phrase });
      assert.equal(enters(h), 1);
      assert.equal(h.countOf('orchestrator.nudged'), 1);
    });
  }

  it('protects an edited older automatic turn even when it still looks generated', async () => {
    for (const ref of ['A777', 'A888']) {
      decide(h, ref);
      await h.orchestrator.tick();
      h.clock.advance(MIN);
    }
    assert.equal(enters(h), 2);
    const draft = `> ${String(h.tmux.typed[0]).replace('A777', 'A779')}`;
    assert.match(draft, /A779/);
    h.tmux.state.pane = draft;
    await request(h);
    await h.orchestrator.tick();
    h.clock.advance(61_000);
    await h.orchestrator.tick();
    assert.equal(h.tmux.state.pane, draft);
    assert.equal(h.tmux.typed.length, 4);
  });

  for (const draft of [
    '› Please explain this quote:\n>',
    '› Please explain this quote:\n›',
    '›\n  95% context left',
    '› Ask Codex to do anything',
  ]) {
    it(`preserves Codex input ${JSON.stringify(draft)}`, async () => {
      h.provider.paneHints = createCodexAdapter().paneHints;
      const pane = stripVTControlCharacters(
        fixture('codex-idle-composer')
      ).replace('› Ask Codex to do anything', draft);
      h.tmux.state.pane = pane;
      await request(h);
      await h.orchestrator.tick();
      assert.deepEqual(h.tmux.typed, []);
      assert.equal(h.tmux.state.pane, pane);
    });
  }

  for (const change of ['busy status', 'reply in composer']) {
    it(`retains a decision when Enter produces only a ${change}`, async () => {
      h.provider.paneHints = createClaudeAdapter().paneHints;
      h.tmux.state.pane = claude;
      decide(h, 'A777');
      h.tmux.sendKeys = async (...keys) => {
        h.tmux.typed.push(keys);
        h.tmux.state.pane =
          change === 'busy status'
            ? h.tmux.state.pane.replace(
                /✻ .*/u,
                '✻ Thinking… (esc to interrupt)'
              )
            : h.tmux.state.pane.replace(/❯ .*/u, '$&\n  ⏺ Done');
      };
      await h.orchestrator.tick();
      assert.equal(enters(h), 1);
      assert.match(String(promptInput(h.tmux.state.pane)), /A777/);
      assert.ok(h.orchestrator.runtime.decidedApprovals.has('A777'));
      assert.deepEqual(h.orchestrator.runtime.guard.deliveredAt, {});
      assert.equal(h.countOf('orchestrator.nudged'), 0);
    });
  }

  it('still blocks wakes during live Claude spinners', () => {
    const hints = createClaudeAdapter().paneHints;
    for (const name of ['claude-working-spinner', 'claude-working-todos']) {
      assert.ok(classifyPane(fixture(name), hints).busy);
    }
  });

  it('keeps a live Codex permission menu blocked below a reply', () => {
    const hints = createCodexAdapter().paneHints;
    const pane = [
      '• Checking the tests.',
      '',
      '  Would you like to run the following command?',
      '  $ npm test',
      '› 1. Yes, proceed',
      '  2. No, and tell Codex what to do differently',
    ].join('\n');
    assert.ok(classifyPane(pane, hints).dialog);
  });

  it('still blocks wakes during a live Codex spinner', () => {
    const hints = createCodexAdapter().paneHints;
    assert.ok(classifyPane(fixture('codex-working'), hints).busy);
  });

  for (const provider of ['Claude', 'Codex']) {
    it(`wakes despite ${provider} text resembling a terminal control`, async () => {
      if (provider === 'Claude') {
        h.provider.paneHints = createClaudeAdapter().paneHints;
        h.tmux.state.pane = fixture('claude-ghost').replace(
          /push the refused.*/u,
          'Allow this change and rerun the tests'
        );
      } else {
        h.provider.paneHints = createCodexAdapter().paneHints;
        h.tmux.state.pane =
          '› how do I stop you?\n\n• Press esc to interrupt me while I work.\n\n› \x1b[2mAsk Codex to do anything\x1b[0m\n\n  ? for shortcuts      98% context left';
      }
      await request(h);
      for (let tick = 0; tick < 360; tick++) {
        h.clock.advance(1000);
        await h.orchestrator.tick();
      }
      assert.ok(enters(h) > 0);
      assert.ok(h.countOf('orchestrator.nudged') > 0);
    });
  }

  it('recovers a swallowed heartbeat when an approval arrives', async () => {
    await h.orchestrator.tick();
    const send = h.tmux.sendKeys;
    h.tmux.sendKeys = async (...keys) => {
      h.tmux.typed.push(keys);
    };
    h.clock.advance(120 * MIN);
    await h.orchestrator.tick();
    assert.match(h.tmux.state.pane, /Heartbeat from Vespiary/);
    h.tmux.sendKeys = send;
    decide(h, 'A777');
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.equal(enters(h), 4);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
    for (let tick = 1; tick < 60; tick++) {
      h.clock.advance(MIN);
      await h.orchestrator.tick();
    }
    assert.ok(!h.orchestrator.runtime.decidedApprovals.has('A777'));
    assert.equal(
      h.tmux.typed.filter(line => String(line).includes('A777')).length,
      1
    );
  });

  it('bounds recovery of swallowed usage retries even during a pause', async () => {
    h.tmux.state.pane =
      "> hi\n  ⎿  You've hit your weekly limit · resets Jan 3, 12am (UTC)\n\n> ";
    await h.orchestrator.tick();
    const send = h.tmux.sendKeys;
    h.tmux.sendKeys = async (...keys) => {
      if (keys[0] === 'Enter') {
        h.tmux.typed.push(keys);
        return;
      }
      await send(...keys);
    };
    h.clock.set(Date.UTC(2026, 0, 3));
    await h.orchestrator.tick();
    assert.match(h.tmux.state.pane, /usage limit should have reset/);
    assert.equal(enters(h), 3);
    for (let tick = 0; tick < 4; tick++) {
      h.clock.advance(MIN);
      await h.orchestrator.tick();
    }
    assert.equal(enters(h), 6);
    assert.equal(alerts(h, 'orchestrator.nudge_pending'), 1);
  });

  it('keeps every quoted continuation inside a draft and alerts without typing', async () => {
    h.provider.paneHints = createClaudeAdapter().paneHints;
    await request(h);
    for (const quote of [`> ${nudge}`, '> ', `❯ ${nudge}`, '› ']) {
      const draft = `Explain this quote:\n  ${quote}`;
      const pane = claude.replace('❯ ', `❯ ${draft}`);
      assert.equal(promptInput(pane), draft.trimEnd());
      h.tmux.state.pane = pane;
      await h.orchestrator.tick();
      h.clock.advance(4 * MIN);
      await h.orchestrator.tick();
      assert.equal(h.tmux.state.pane, pane);
    }
    assert.equal(alerts(h, 'orchestrator.stale'), 1);
    assert.deepEqual(h.tmux.typed, []);
  });

  for (const name of ['codex-idle-composer', 'codex-reply-login-options']) {
    it(`wakes ${name} within 360 ticks`, async () => {
      h.provider.paneHints = createCodexAdapter().paneHints;
      h.tmux.state.pane = fixture(name);
      assert.ok(emptyPrompt(h.tmux.state.pane));
      await request(h);
      for (let tick = 0; tick < 360; tick++) {
        h.clock.advance(1000);
        await h.orchestrator.tick();
      }
      assert.ok(enters(h) > 0);
      assert.ok(h.countOf('orchestrator.nudged') > 0);
    });
  }

  it('retains the approval through bounded retries when Enter only clears the input', async () => {
    const { runtime } = h.orchestrator;
    runtime.decidedApprovals.set('A777', {
      ref: 'A777',
      state: 'approved',
      summary: '',
    });
    const send = h.tmux.sendKeys;
    h.tmux.sendKeys = async (...keys) => {
      assert.deepEqual(runtime.guard.deliveredAt, {});
      await send(...keys);
      h.tmux.state.pane = READY_PANE;
    };
    await h.orchestrator.tick();
    assert.equal(enters(h), 3);
    assert.deepEqual(runtime.guard.deliveredAt, {});
    assert.equal(h.countOf('orchestrator.nudged'), 0);
    assert.ok(runtime.decidedApprovals.has('A777'));
    h.tmux.sendKeys = send;
    h.clock.advance(61 * MIN);
    await h.orchestrator.tick();
    assert.equal(enters(h), 4);
    assert.equal(runtime.decidedApprovals.size, 0);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
  });

  for (const delayed of [false, true]) {
    it(`stops on ${delayed ? 'delayed' : 'immediate'} turn evidence despite recalled input`, async () => {
      await request(h);
      const send = h.tmux.sendKeys;
      h.tmux.sendKeys = async (...keys) => {
        const recall = h.tmux.state.pane;
        await send(...keys);
        if (delayed) {
          h.tmux.captures.push('redrawing');
        }
        h.tmux.captures.push(h.tmux.state.pane);
        h.tmux.state.pane = recall;
      };
      for (let i = 0; i < 4; i++) {
        await h.orchestrator.tick();
        h.clock.advance(MIN);
      }
      assert.equal(enters(h), 1);
      assert.equal(h.countOf('orchestrator.nudged'), 1);
    });
  }

  for (const stage of ['typing', 'retry', 'record', 'clear', 'retype']) {
    it(`rechecks leadership at ${stage}`, async () => {
      await request(h);
      const send = h.tmux.sendKeys;
      const type = h.tmux.sendLine;
      if (stage === 'clear' || stage === 'retype') {
        h.orchestrator.runtime.guard.outstanding = {
          kind: 'nudge',
          input: nudge,
        };
        h.tmux.state.pane = `> ${nudge}`;
        await h.orchestrator.tick();
        h.clock.advance(MIN);
      }
      h.tmux.sendLine = async text => {
        await type(text);
        if (stage === 'typing') {
          h.leader.value = false;
        }
      };
      h.tmux.sendKeys = async (...keys) => {
        if (stage === 'retry') {
          h.tmux.typed.push(keys);
        } else {
          await send(...keys);
        }
        h.leader.value = false;
      };
      if (stage === 'clear') {
        h.leader.value = false;
      }
      await h.orchestrator.tick();
      assert.equal(enters(h), ['retry', 'record'].includes(stage) ? 1 : 0);
      if (stage === 'clear' || stage === 'retype') {
        assert.deepEqual(h.tmux.typed, stage === 'clear' ? [] : [['C-u']]);
      }
      assert.deepEqual(h.orchestrator.runtime.guard.deliveredAt, {});
      assert.equal(h.countOf('orchestrator.nudged'), 0);
    });
  }

  it('accepts a literal bracketed paste only when the complete framed body matches', () => {
    const message = 'one\n> quote\n  two';
    const pane = claude.replace('❯ ', `❯ \x1b[200~${message}\x1b[201~`);
    assert.ok(typedLine(pane, message));
    assert.ok(!typedLine(pane.replace('two', 'two extra'), message));
    assert.ok(!typedLine(pane.replace('one\n', 'one extra\n'), message));
    assert.equal(submittedLine(claude, pane, message), false);
    assert.ok(emptyPrompt(`${claude}  account status\n`));
  });

  it('confirms one bracketed owner paste including quoted markers and an indented continuation', async () => {
    h.provider.paneHints = createClaudeAdapter().paneHints;
    h.tmux.state.pane = claude;
    const owner = await h.services.people.create({
      name: 'Alice',
      roles: ['owner'],
    });
    const text = 'First line\n> quote\n  next line';
    const paste = h.tmux.pasteText;
    h.tmux.pasteText = async line => {
      await paste(line);
      h.tmux.state.pane = h.tmux.state.pane.replace(
        /\[Pasted Content \d+ chars\]/u,
        '[Pasted text #1 +7 lines]'
      );
    };
    const posted = await h.services.requests.post({
      source: 'chat',
      personId: owner.id,
      fromLabel: 'Alice',
      text,
    });
    await waitUntil(() => enters(h) > 0, { what: 'owner paste' });
    await h.orchestrator.tick();
    assert.equal(enters(h), 1);
    assert.equal(h.tmux.typed.length, 2);
    assert.ok(h.orchestrator.runtime.guard.deliveredAt[requestKey(posted)]);
    assert.ok(
      submittedLine(
        claude,
        `❯ First line\n  > quote\n    next line\n${claude.slice(claude.indexOf('──'))}`,
        text
      )
    );
  });

  it('preserves the recovery and alert across unreadable redraws', async () => {
    await request(h);
    h.tmux.sendKeys = async (...keys) => {
      h.tmux.typed.push(keys);
    };
    h.orchestrator.runtime.guard.outstanding = { kind: 'nudge', input: nudge };
    for (let i = 0; i < 5; i++) {
      h.tmux.state.pane = `> ${nudge}`;
      await h.orchestrator.tick();
      h.tmux.state.pane = 'redrawing';
      await h.orchestrator.tick();
      h.clock.advance(MIN);
    }
    assert.deepEqual(h.tmux.typed, [['C-u']]);
    assert.equal(alerts(h, 'orchestrator.nudge_pending'), 1);
  });

  it('suppresses stale alerts across automatic restarts until the request revision changes', async () => {
    const item = await request(h);
    h.orchestrator.runtime.guard.outstanding = { kind: 'nudge', input: nudge };
    h.tmux.state.pane = `> ${nudge}`;
    await h.orchestrator.tick();
    h.clock.advance(MIN);
    await h.orchestrator.tick();
    assert.equal(enters(h), 1);
    h.tmux.state.alive = false;
    await h.orchestrator.tick();
    await h.orchestrator.tick();
    h.clock.advance(4 * MIN);
    await h.orchestrator.tick();
    assert.equal(alerts(h, 'orchestrator.stale'), 0);
    await h.services.requests.reply(item.id, 'done', {
      by: 'orch',
      close: true,
    });
    await h.services.requests.reopen(item.id, { by: 'owner' });
    await h.orchestrator.tick();
    h.clock.advance(4 * MIN);
    await h.orchestrator.tick();
    assert.equal(alerts(h, 'orchestrator.stale'), 1);
  });
});

for (const mode of [
  'headless',
  'tmux',
  'reopened',
  'closed during paste',
  'closed during paste with edit',
  'reassigned',
]) {
  it(`retires obsolete owner input before delivery (${mode})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.start();
    await h.orchestrator.tick();
    await finishTurn(h);
    const { headless, runtime } = h.orchestrator;
    headless.wakeDebounceMs = MIN;
    const owner = await h.services.people.create({
      name: 'Owner',
      roles: ['owner'],
    });
    const item = await h.services.requests.post({
      source: 'chat',
      personId: owner.id,
      fromLabel: owner.name,
      text: 'obsolete instruction',
    });
    await waitUntil(
      async () => {
        const queued = await queuedMessages(runtime);
        return queued.length === 1;
      },
      { what: 'queued owner instruction' }
    );
    if (mode.startsWith('closed during paste')) {
      const paste = h.tmux.pasteText;
      h.tmux.pasteText = async text => {
        h.tmux.pasteText = paste;
        await paste(text);
        await h.services.requests.close(item.id, { by: 'owner' });
      };
    } else if (mode === 'reassigned') {
      runtime.coordinator.owns = async () => false;
      runtime.coordinator.share = async (member, pending) => ({
        ...pending,
        requests: [],
      });
    } else {
      await h.services.requests.close(item.id, { by: 'owner' });
      if (mode === 'reopened') {
        await h.services.requests.reopen(item.id, { by: 'owner' });
      }
    }
    if (mode === 'tmux' || mode.startsWith('closed during paste')) {
      await h.services.settings.update('orchestrator', { mode: 'tmux' });
      await h.orchestrator.restart({ by: 'admin' });
    }
    await h.orchestrator.tick();
    await finishTurn(h);
    const remaining = await queuedMessages(runtime);
    assert.deepEqual(remaining, []);
    for (const turn of h.provider.turns) {
      assert.doesNotMatch(String(turn.initialPrompt), /obsolete instruction/u);
    }
    assert.equal(enters(h), 0);
    assert.equal(runtime.guard.deliveredAt[requestKey(item)], undefined);
    if (mode.startsWith('closed during paste')) {
      const edited = mode.endsWith('with edit');
      if (edited) {
        h.tmux.state.pane = h.tmux.state.pane.replace(
          'chars]',
          'chars] my draft'
        );
      }
      const pane = h.tmux.state.pane;
      const next = await h.services.requests.post({
        source: 'chat',
        personId: owner.id,
        fromLabel: owner.name,
        text: 'next instruction',
      });
      for (let tick = 0; tick < 10; tick++) {
        h.clock.advance(MIN);
        await h.orchestrator.tick();
      }
      assert.equal(enters(h) > 0, !edited);
      if (edited) {
        assert.equal(h.tmux.state.pane, pane);
      } else {
        assert.ok(h.tmux.state.pane.includes(next.id));
        assert.doesNotMatch(h.tmux.state.pane, /obsolete instruction/u);
      }
    }
  });
}

for (const edited of [false, true]) {
  it(`retires a direct owner paste after closure (edited: ${edited})`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    await h.orchestrator.start();
    await h.orchestrator.tick();
    const owner = await h.services.people.create({
      name: 'Owner',
      roles: ['owner'],
    });
    const paste = h.tmux.pasteText;
    h.tmux.pasteText = async text => {
      h.tmux.pasteText = paste;
      await paste(text);
      await h.services.requests.close(item.id, { by: 'owner' });
    };
    const item = await h.services.requests.post({
      source: 'chat',
      personId: owner.id,
      fromLabel: owner.name,
      text: 'obsolete instruction',
    });
    await waitUntil(() => Boolean(h.orchestrator.tmuxDriver.pendingTurn), {
      what: 'direct paste awaiting confirmation',
    });
    if (edited) {
      h.tmux.state.pane = h.tmux.state.pane.replace(
        'chars]',
        'chars] my draft'
      );
      assert.match(h.tmux.state.pane, /my draft/u);
    }
    const pane = h.tmux.state.pane;
    const next = await request(h);
    for (let tick = 0; tick < 10; tick++) {
      h.clock.advance(MIN);
      await h.orchestrator.tick();
    }
    assert.equal(enters(h), edited ? 0 : 1);
    if (edited) {
      assert.equal(h.tmux.state.pane, pane);
    } else {
      assert.ok(h.tmux.state.pane.includes(next.id));
      assert.doesNotMatch(h.tmux.state.pane, /obsolete instruction/u);
    }
  });
}
