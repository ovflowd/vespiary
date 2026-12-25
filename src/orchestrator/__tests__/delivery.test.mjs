import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';
import { createProject } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { PANE_LINES } from '../constants.mjs';
import { HEARTBEAT_TEXT, nudgeText } from '../messages.mjs';
import {
  classifyPane,
  emptyPrompt,
  inputReader,
  promptInput,
  submittedLine,
  typedLine,
} from '../pane.mjs';
import { createTmux } from '../tmux/client.mjs';
import { queuedMessages } from '../wake-events.mjs';
import { requestKey } from '../wake.mjs';
import {
  createFakeProvider,
  createFakeTmux,
  createHarness,
  READY_PANE,
} from './fixtures/fakes.mjs';
import { paneFixture as fixture } from './fixtures/pane-fixture.mjs';

/** @typedef {Awaited<ReturnType<typeof createHarness>>} Harness */

const MIN = 60_000;
const claude = fixture('claude-idle-status-line').replace(
  '5h 5% · week 26%',
  '5h 7% · week 1%'
);
const nudge = nudgeText({
  jobs: [],
  requests: [],
  approvals: [{ ref: 'A777', state: 'approved', summary: '' }],
});

/** @param {Harness} h - Test controller */
const request = h =>
  h.services.requests.post({
    source: 'cli',
    text: 'status?',
    fromLabel: 'owner',
  });

/** @param {Harness} h - Test controller */
const finishTurn = h =>
  waitUntil(() => !h.orchestrator.headless.running, {
    what: 'turn completion',
  });

/** @param {Harness} h - Test controller */
const enters = h =>
  h.tmux.typed.filter(key => Array.isArray(key) && key[0] === 'Enter').length;

/** @param {Harness} h - Test controller @param {string} kind - Alert kind */
const alerts = (h, kind) =>
  h.recorded.filter(event => event.type === 'alert' && event.data.kind === kind)
    .length;

it('includes overflow counts for each category', () => {
  const items = Array.from({ length: 7 }, (_, i) => String(i + 2));
  const line = nudgeText({
    requests: items.map(id => ({ id: `r_${id.padStart(22, '0')}`, title: '' })),
    jobs: items.map(id => ({
      id: `j_${id.padStart(22, '0')}`,
      title: '',
      state: 'failed',
    })),
    approvals: items.map(id => ({
      ref: `AAA${id}`,
      state: 'approved',
      summary: '',
    })),
  });
  assert.equal(line.match(/and 2 more/gu)?.length, 3);
});

/** @param {Harness} h - Test controller @param {string} ref - Approval reference */
const decide = (h, ref) =>
  h.orchestrator.runtime.decidedApprovals.set(ref, {
    ref,
    state: 'approved',
    summary: '',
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

for (const [label, text, echo] of [
  [
    'literal footer',
    'first line\n? for shortcuts',
    'first line\n? for shortcuts',
  ],
  [
    'wrapped quote',
    'first line wraps\n> a quote',
    'first line\n  wraps\n> a quote',
  ],
]) {
  it(`matches complete multiline receipts (${label})`, () => {
    const hints = createClaudeAdapter().paneHints;
    const after = `❯ ${echo}\n\n⏺ Done\n\n${claude.slice(claude.indexOf('──'))}`;
    assert.ok(submittedLine(claude, after, text, hints));
    assert.ok(!submittedLine(after, after, text, hints));
    assert.ok(
      !submittedLine(claude, after.replace(echo, `${echo} edited`), text, hints)
    );
  });
}

describe('pane delivery', () => {
  /** @type {Harness} */
  let h;
  beforeEach(async () => {
    h = await createHarness();
    await h.orchestrator.start();
    await h.orchestrator.tick();
  });
  afterEach(async () => {
    await h.close();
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

for (const [offset, expected] of /** @type {const} */ ([
  [undefined, null],
  [1, 'auto'],
  [3, 'human\nextra\n› auto'],
])) {
  it(`checks row zero after Codex scrollback eviction (offset ${offset})`, async () => {
    const tmux = createFakeTmux();
    const hints = createCodexAdapter().paneHints;
    let capture = {
      text: 'header\n› human\nextra\n› \n\n? for shortcuts',
      cursorRow: 3,
      cursorColumn: 2,
      firstRow: offset === undefined ? undefined : 0,
    };
    tmux.captureWithCursor = async () => capture;
    const read = inputReader(tmux);
    const before = await read(hints);
    assert.ok(emptyPrompt(before, hints));
    capture = {
      text: '› human\nextra\n› auto\n\n? for shortcuts',
      cursorRow: 2,
      cursorColumn: 6,
      firstRow: offset,
    };
    const after = await read(hints);
    assert.equal(promptInput(after, hints), expected);
    assert.equal(typedLine(after, 'auto', hints), expected === 'auto');
  });
}

for (const { dropped, mode } of [
  { dropped: 0, mode: 'batched rollover' },
  { dropped: 1, mode: 'numbered' },
  { dropped: 3, mode: 'numbered' },
  ...[0, 1, 3].flatMap(count =>
    ['missing metadata', 'disabled history', 'positioned', 'pasted marker'].map(
      kind => ({
        dropped: count,
        mode: kind,
      })
    )
  ),
]) {
  it(`tracks a wrapped Codex heartbeat after scrolling ${dropped} rows (${mode})`, async () => {
    const tmux = createFakeTmux();
    tmux.state.alive = true;
    let offset = 0;
    const rollover = mode === 'batched rollover';
    if (mode === 'disabled history' || rollover) {
      const metadata = rollover ? '49 50' : '0 0';
      tmux.captureWithCursor = createTmux({
        run: async () => `20 6 9 ${metadata}\n${tmux.state.pane}\n`,
      }).captureWithCursor;
    } else if (mode === 'positioned' || mode === 'pasted marker') {
      tmux.captureWithCursor = createTmux({
        run: async () =>
          `20 0 3 ${PANE_LINES + offset} 2000\n${tmux.state.pane}\n`,
      }).captureWithCursor;
    }
    const read = inputReader(tmux);
    const hints = createCodexAdapter().paneHints;
    const history = Array.from({ length: 52 }, (_, index) => String(index));
    const idle = fixture('codex-idle-composer').trimEnd().split('\n');
    let prefix = [...history.slice(0, dropped), ''];
    if (rollover) {
      // Scrolling five rows can discard one matching turn and leave 49 rows.
      prefix = Array(10).fill(idle.slice(0, 5)).flat();
    } else if (mode === 'numbered') {
      prefix = history;
    }
    const rows = [...prefix, ...idle];
    tmux.state.pane = rows.join('\n');
    const before = await read(hints);
    assert.ok(emptyPrompt(before, hints));
    const wrapped = HEARTBEAT_TEXT.split(' ');
    const input = [
      ...wrapped.slice(0, dropped),
      wrapped.slice(dropped).join(' '),
    ].join('\n  ');
    tmux.state.pane = rows
      .slice(dropped)
      .join('\n')
      .replace(/^› .*Ask Codex.*/mu, `› ${input}`);
    // The same screen can result from pasting the previous turn into
    // the composer. Only the scrollback offset distinguishes the two.
    offset = mode === 'pasted marker' ? rows.length - 4 : dropped;
    const after = await read(hints);
    if (
      mode === 'missing metadata' ||
      mode === 'disabled history' ||
      rollover
    ) {
      assert.ok(!typedLine(after, HEARTBEAT_TEXT, hints));
      assert.equal(promptInput(after, hints), null);
      return;
    }
    if (mode === 'pasted marker') {
      assert.match(
        promptInput(after, hints) ?? '',
        /^what is left in the queue/u
      );
      assert.ok(!typedLine(after, HEARTBEAT_TEXT, hints));
      return;
    }
    assert.equal(promptInput(after, hints), input);
    assert.ok(typedLine(after, HEARTBEAT_TEXT, hints));
  });
}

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

describe('safe tmux input', () => {
  /** @type {Harness} */
  let h;
  beforeEach(async () => {
    h = await createHarness();
    await h.orchestrator.start();
    await h.orchestrator.tick();
  });
  afterEach(async () => {
    await h.close();
  });

  for (const chip of [
    '[Pasted Content 9999 chars]',
    '[Pasted text #1 +8 lines]',
    '[Pasted text]',
  ]) {
    it(`rejects an unrelated paste before Enter (${chip})`, async () => {
      const paste = h.tmux.pasteText;
      h.tmux.pasteText = async text => {
        await paste(text);
        h.tmux.state.pane = h.tmux.state.pane.replace(
          /\[Pasted Content \d+ chars\]/u,
          chip
        );
      };
      const result = await h.orchestrator.tmuxDriver.typeLine('short\nmessage');
      assert.equal(enters(h), 0);
      assert.equal(result, 'uncertain');
    });
  }

  for (const history of [false, true]) {
    it(`delivers at the cursor-verified Codex send footer (history: ${history})`, async () => {
      h.provider.paneHints = createCodexAdapter().paneHints;
      const full = fixture('codex-reply-about-trust');
      h.tmux.state.pane = history
        ? full
        : full.split('\n').slice(-3).join('\n');
      h.tmux.captureWithCursor = async () => {
        const text = await h.tmux.capture({ ansi: true });
        return {
          text,
          cursorRow: history ? 6 : 0,
          cursorColumn: 2,
          firstRow: 0,
        };
      };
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

  for (const extra of ['', '\nSomething else']) {
    it(`checks the full literal multiline Codex owner paste (edited: ${Boolean(extra)})`, async () => {
      h.provider.paneHints = createCodexAdapter().paneHints;
      h.tmux.state.pane = fixture('codex-idle-composer');
      const paste = h.tmux.pasteText;
      const ownerText = 'Please review this\n• Bullet';
      h.tmux.pasteText = async text => {
        await paste(text);
        h.tmux.state.pane = h.tmux.state.pane.replace(
          /\[Pasted Content \d+ chars\]/u,
          () => text + extra
        );
      };
      h.tmux.sendKeys = async (...keys) => {
        h.tmux.typed.push(keys);
        const entry = h.tmux.typed[0];
        assert.ok(typeof entry === 'object' && 'paste' in entry);
        h.tmux.state.pane = fixture('codex-idle-composer').replace(
          /^› .*Ask Codex.*/mu,
          line => `› ${entry.paste}\n\n• Done\n\n${line}`
        );
      };
      const owner = await h.services.people.create({
        name: 'Owner',
        roles: ['owner'],
      });
      const posted = await h.services.requests.post({
        source: 'chat',
        personId: owner.id,
        fromLabel: owner.name,
        text: ownerText,
      });
      await waitUntil(() => h.tmux.typed.length > 0, {
        what: 'literal owner paste',
      });
      await h.orchestrator.tick();
      assert.equal(enters(h), extra ? 0 : 1);
      if (!extra) {
        assert.ok(h.orchestrator.runtime.guard.deliveredAt[requestKey(posted)]);
      }
    });
  }

  for (const footer of [
    '⏎ send   ⇧⏎ newline   ⌃T transcript   ⌃C quit',
    '? for shortcuts      98% context left',
  ]) {
    it(`requires a verified Codex composer boundary (${footer})`, async () => {
      h.provider.paneHints = createCodexAdapter().paneHints;
      for (const ending of ['\n\n› ', '']) {
        const pane = `› Keep this draft\n\n• Done${ending}\n  ${footer}`;
        h.tmux.state.pane = pane;
        assert.equal(promptInput(pane), null);
        decide(h, 'A777');
        await h.orchestrator.tick();
        assert.deepEqual(h.tmux.typed, []);
        assert.equal(h.tmux.state.pane, pane);
      }
    });
  }

  for (const marker of ['❯', '>']) {
    it(`preserves a Codex draft quoting a Claude frame (${marker})`, async () => {
      const hints = createCodexAdapter().paneHints;
      h.provider.paneHints = hints;
      const pane = `› Keep this draft\n\n────────────────────\n${marker} \n────────────────────\n  ? for shortcuts    98% context left`;
      h.tmux.state.pane = pane;
      assert.match(promptInput(pane, hints) ?? '', /Keep this draft/u);
      decide(h, 'A777');
      await h.orchestrator.tick();
      assert.deepEqual(h.tmux.typed, []);
      assert.equal(h.tmux.state.pane, pane);
    });
  }

  for (const ending of ['\n\n› ', '\n\n───\n› \n───']) {
    it(`leaves the first Codex draft alone when it ends in ${JSON.stringify(ending)}`, async () => {
      h.provider.paneHints = createCodexAdapter().paneHints;
      const draft = `Explain this paste:\n\n• Done${ending}`;
      const pane = `› ${draft}\n\n  ? for shortcuts      98% context left`;
      h.tmux.state.pane = pane;
      decide(h, 'A777');
      await h.orchestrator.tick();
      assert.deepEqual(h.tmux.typed, []);
      assert.equal(h.tmux.state.pane, pane);
      assert.ok(h.orchestrator.runtime.decidedApprovals.has('A777'));
    });
  }

  for (const codex of [false, true]) {
    const adapter = (codex ? createCodexAdapter : createClaudeAdapter)();
    const idle = codex ? fixture('codex-idle-composer') : claude;
    const marker = codex ? /› .*Ask Codex.*/u : /^❯ .*$/mu;
    const limit = codex
      ? "■ You've hit your usage limit. Try again in 2 hours."
      : "  ⎿  You've hit your weekly limit · resets Jan 3, 12am (UTC)";

    it(`ignores an editable ${adapter.id} limit notice even after clearing the draft`, async () => {
      h.provider.paneHints = adapter.paneHints;
      h.tmux.state.pane = idle.replace(
        marker,
        `${codex ? '›' : '❯'} Explain this notice:\n\n${limit}`
      );
      await h.orchestrator.tick();
      h.tmux.state.pane = idle;
      decide(h, 'A777');
      await h.orchestrator.tick();
      assert.equal(h.orchestrator.runtime.guard.usageLimit, null);
      assert.equal(enters(h), 1);
      assert.ok(!h.orchestrator.runtime.decidedApprovals.has('A777'));
    });

    it(`ignores a ${adapter.id} usage notice quoted in a reply continuation`, async () => {
      h.provider.paneHints = adapter.paneHints;
      const quoted = `${codex ? '•' : '⏺'} Example notice:\n  ${limit.trimStart()}`;
      h.tmux.state.pane = codex
        ? idle.replace(/• [^]+?\n\n›/u, `${quoted}\n\n›`)
        : idle.replace(/⏺ Nothing waits.*/u, quoted);
      await h.orchestrator.tick();
      h.tmux.state.pane = idle;
      decide(h, 'A777');
      for (let tick = 0; tick < 36; tick++) {
        await h.orchestrator.tick();
        h.clock.advance(10_000);
      }
      assert.equal(h.orchestrator.runtime.guard.usageLimit, null);
      assert.equal(enters(h), 1);
      assert.ok(!h.orchestrator.runtime.decidedApprovals.has('A777'));
    });

    for (const code of [
      '  ```text\n  esc to interrupt\n  ```',
      '  esc to interrupt',
    ]) {
      it(`wakes despite a quoted ${adapter.id} interrupt control in ${JSON.stringify(code)}`, async () => {
        h.provider.paneHints = adapter.paneHints;
        const quoted = `${codex ? '• Done' : '⏺ Done'}\n\n${code}`;
        h.tmux.state.pane = codex
          ? idle.replace(/• [^]+?\n\n›/u, `${quoted}\n\n›`)
          : idle.replace(/⏺ Nothing waits.*/u, quoted);
        decide(h, 'A777');
        await h.orchestrator.tick();
        assert.equal(enters(h), 1);
        assert.ok(!h.orchestrator.runtime.decidedApprovals.has('A777'));
      });
    }
  }

  for (const path of ['owner chat', 'admin nudge']) {
    for (const [failure, edited] of [
      ['dropped', false],
      ['dropped', true],
      ['timed-out', false],
      ['timed-out', true],
    ]) {
      it(`recovers a ${failure} Enter for ${path} only while unchanged (edited: ${edited})`, async () => {
        const send = h.tmux.sendKeys;
        h.tmux.sendKeys = async (...keys) => {
          h.tmux.typed.push(keys);
          if (failure === 'timed-out') {
            throw new Error('tmux send-keys timed out');
          }
        };
        if (path === 'owner chat') {
          const owner = await h.services.people.create({
            name: 'Owner',
            roles: ['owner'],
          });
          await h.services.requests.post({
            text: 'First line\nNext line',
            source: 'chat',
            fromLabel: owner.name,
            personId: owner.id,
          });
          await waitUntil(() => enters(h) === 1, { what: 'the first Enter' });
        } else {
          await assert.rejects(
            h.orchestrator.nudge({ by: 'admin', text: 'keep me' }),
            /Delivery uncertain/
          );
        }
        h.tmux.sendKeys = send;
        if (edited) {
          h.tmux.state.pane = `${h.tmux.state.pane.trimEnd()} my edit`;
        }
        const draft = h.tmux.state.pane;
        decide(h, 'A777');
        for (let tick = 0; tick < 36; tick++) {
          h.clock.advance(10_000);
          await h.orchestrator.tick();
        }
        assert.equal(enters(h), edited ? 1 : 3);
        assert.equal(
          h.orchestrator.runtime.decidedApprovals.has('A777'),
          edited
        );
        if (edited) {
          assert.equal(h.tmux.state.pane, draft);
        }
      });
    }
  }

  it('records an admin nudge when tmux times out after applying Enter', async () => {
    const send = h.tmux.sendKeys;
    h.tmux.sendKeys = async (...keys) => {
      await send(...keys);
      throw new Error('tmux send-keys timed out');
    };
    await h.orchestrator.nudge({ by: 'admin', text: 'keep me' });
    await h.orchestrator.tick();
    assert.equal(enters(h), 1);
    assert.equal(h.countOf('orchestrator.nudged'), 1);
  });
});

describe('durable headless delivery', () => {
  /** @type {Harness} */
  let h;
  beforeEach(async () => {
    h = await createHarness();
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.start();
    await h.orchestrator.tick();
    await finishTurn(h);
  });
  afterEach(async () => {
    await h.close();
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

  /** @param {string} work - Delivery awaiting a provider response */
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
    for (let tick = 0; tick < 36; tick++) {
      h.clock.advance(10_000);
      await h.orchestrator.tick();
    }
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
      for (let tick = 0; tick < 36; tick++) {
        h.clock.advance(10_000);
        await h.orchestrator.tick();
      }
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
      const send = h.tmux.sendKeys;
      h.tmux.sendKeys = async (...keys) => {
        if (keys[0] === 'Enter') {
          h.tmux.typed.push(keys);
          return;
        }
        await send(...keys);
      };
      await h.orchestrator.tick();
      assert.equal(h.countOf('orchestrator.nudged'), 0);
      if (outcome !== 'stuck') {
        h.tmux.sendKeys = send;
      }
      if (outcome === 'edited') {
        h.tmux.state.pane = `${h.tmux.state.pane.trimEnd()} my edit`;
      }
      const draft = h.tmux.state.pane;
      const attempts = h.tmux.typed.length;
      decide(h, 'A777');
      for (let tick = 0; tick < 36; tick++) {
        h.clock.advance(10_000);
        await h.orchestrator.tick();
      }
      const remaining = await queuedMessages(runtime);
      const restored = outcome === 'restored';
      assert.deepEqual(remaining, restored ? [] : queued);
      assert.equal(runtime.decidedApprovals.has('A777'), !restored);
      assert.equal(h.countOf('orchestrator.nudged'), restored ? 2 : 0);
      if (outcome === 'edited') {
        assert.equal(h.tmux.typed.length, attempts);
        assert.equal(h.tmux.state.pane, draft);
      } else {
        assert.equal(enters(h), restored ? 5 : 6);
        assert.equal(alerts(h, 'orchestrator.nudge_pending'), restored ? 0 : 1);
        assert.equal(
          h.tmux.typed.filter(line => line === queued[0].line).length,
          2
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
