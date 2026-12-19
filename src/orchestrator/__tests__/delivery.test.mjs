import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';
import { createProject } from '#test/services.mjs';
import { waitUntil } from '#test/wait.mjs';

import { nudgeText, pendingNudge } from '../messages.mjs';
import {
  classifyPane,
  emptyPrompt,
  promptInput,
  submittedLine,
  typedLine,
} from '../pane.mjs';
import { createTmux } from '../tmux.mjs';
import { queuedMessages } from '../wake-events.mjs';
import { requestKey } from '../wake.mjs';
import { createHarness, READY_PANE } from './fixtures/fakes.mjs';

/** @typedef {Awaited<ReturnType<typeof createHarness>>} Harness */

const MIN = 60_000;
/** @param {string} name - Provider snapshot */
const fixture = name =>
  readFileSync(new URL(`fixtures/panes/${name}.txt`, import.meta.url), 'utf8');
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

it('recognizes complete overflow lists through wraps and rejects edits', () => {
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
  assert.ok(pendingNudge(line.replaceAll('and 2 more', 'and 2\n  more')));
  assert.ok(!pendingNudge(line.replace('your loop', 'your  loop')));
  assert.ok(!pendingNudge(line.replace('and 2 more', 'and my draft')));
});

/** @param {Harness} h - Test controller @param {string} ref - Approval reference */
const decide = (h, ref) =>
  h.orchestrator.runtime.decidedApprovals.set(ref, {
    ref,
    state: 'approved',
    summary: '',
  });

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

  for (const redraw of ['empty composer', 'previous transcript']) {
    it(`recovers when the first echo still shows the ${redraw}`, async () => {
      h.provider.paneHints = createClaudeAdapter().paneHints;
      h.tmux.state.pane = claude;
      decide(h, 'A777');
      const send = h.tmux.sendLine;
      h.tmux.sendLine = async line => {
        await send(line);
        h.tmux.captures.push(
          redraw === 'empty composer' ? claude : claude.split('──')[0]
        );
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

  for (const gap of ['\n', '\n\n']) {
    const quote = `${gap}• Done${gap}›`;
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
      assert.equal(promptInput(pane), draft);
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

  it('wakes despite a Claude reply continuation resembling a permission dialog', async () => {
    h.provider.paneHints = createClaudeAdapter().paneHints;
    h.tmux.state.pane = claude.replace(
      /⏺ Nothing waits.*/u,
      '⏺ Next steps:\n  Allow this change and rerun the tests.'
    );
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
          '› how do I stop you?\n\n• Press esc to interrupt me while I work.\n\n› \n\n  ? for shortcuts      98% context left';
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
        '[Pasted text]',
        '[Pasted text #1 +4 lines]'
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

  for (const work of ['message', 'approval']) {
    it(`keeps the ${work} when a tmux refusal follows the submitted turn`, async () => {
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
      const send = h.tmux.sendKeys;
      h.tmux.sendKeys = async (...keys) => {
        await send(...keys);
        h.tmux.captures.push(h.tmux.state.pane);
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
    await h.orchestrator.tick();
    await finishTurn(h);
    const prompt = String(h.provider.turns.at(-1)?.initialPrompt);
    assert.match(prompt, /first queued message[\s\S]*second queued message/u);
    const remaining = await queuedMessages(runtime);
    assert.deepEqual(remaining, []);
    assert.equal(h.countOf('orchestrator.nudged'), 2);
  });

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
