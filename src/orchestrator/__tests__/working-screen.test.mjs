import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';

import { chatView } from '../chat-view.mjs';
import { turnEvidence } from '../composer.mjs';
import { classifyPane, promptInput } from '../pane-input.mjs';
import { laterEvidence } from '../turn-watch.mjs';
import {
  claudeScreen,
  DONE,
  EARLIER,
  message,
  MODE,
  MODE_BUSY,
  QUEUED,
  QUEUED_PROMPT,
  SPINNER,
} from './fixtures/claude-screen.mjs';
import { createHarness } from './fixtures/fakes.mjs';

/** @typedef {Awaited<ReturnType<typeof createHarness>>} Harness */

const TICK = 10_000;
const HINTS = createClaudeAdapter().paneHints;
const EXPAND = '  paste again to expand';
const TOOLS = '  Called tracker 5 times (ctrl+o to expand)';
const API_ERROR = '● API Error: 503 Service Unavailable';

/**
 * @param {string} pane
 * @returns {boolean}
 */
const busy = pane => classifyPane(pane, HINTS).busy;

describe('the working screen of Claude Code', () => {
  for (const [spinner, footer] of [
    ['· Percolating…', '  ⏵⏵ auto mode on'],
    ['✻ Percolating… (5s · ↓ 214 tokens · thought for 1s)', EXPAND],
    [SPINNER, MODE],
    ['✢ Percolating… (1m 18s · ↓ 1.8k tokens)', MODE_BUSY],
    ['✶ Running the tests… (12s · esc to interrupt)', MODE],
    ['✶ Running the tests… (running stop hook · 12s)', MODE],
    ['esc to interrupt', MODE],
  ]) {
    it(`is busy with ${JSON.stringify(spinner)}`, () => {
      const pane = claudeScreen(['❯ Go on', '', spinner], { footer });
      assert.equal(busy(pane), true);
      const hanging = `${spinner}\n  ⎿  Tip: Use /memory\n     and more of it`;
      assert.equal(busy(pane.replace(spinner, hanging)), true);
    });
  }

  it('is busy with only the footer hint', () => {
    const agents = `${MODE_BUSY} · ← for agents`;
    assert.equal(promptInput(`❯ \n${agents}`, HINTS), '');
    for (const footer of [MODE_BUSY, agents, '  esc to interrupt']) {
      assert.equal(busy(claudeScreen(['● Half a reply'], { footer })), true);
    }
  });

  it('is busy without rules around the prompt', () => {
    assert.equal(busy(`❯ Go on\n\n${SPINNER}\n\n❯ \n${MODE}`), true);
    const bare = `● Half a reply\n\n❯ \n${MODE_BUSY}`;
    assert.equal(busy(bare), true);
    assert.equal(promptInput(bare, HINTS), '');
    assert.equal(promptInput(`❯ mine\n${EXPAND}`, HINTS), 'mine');
  });

  it('is not busy once the turn is done', () => {
    assert.equal(busy(claudeScreen(['● Fine.', '', DONE])), false);
  });

  for (const [what, rows] of Object.entries({
    'a reply': ['● It shows:', '', `  ${SPINNER}`],
    'a first line': [`● ${SPINNER}`],
    'a code block': ['● It shows:', '  ```', `  ${SPINNER}`, '  ```'],
    'tool output': ['● Bash(cat log)', `  ⎿  ${SPINNER}`, `     ${SPINNER}`],
    'the old hint': ['● It shows:', '', '  esc to interrupt', `  ${MODE_BUSY}`],
    'a message': [
      '❯ Why does it say',
      '  ✻ Thinking… (5s · esc to interrupt)',
      '',
      '● No idea.',
    ],
    'a spinner left above a reply': [SPINNER, '', '● Fine.'],
  })) {
    it(`is not busy when ${what} quotes it`, () => {
      assert.equal(busy(claudeScreen(rows)), false);
      assert.equal(busy(claudeScreen([...rows, '', DONE])), false);
    });
  }

  it('stays out of the chat view', () => {
    const chat = ['❯ Go on', '', TOOLS];
    for (const status of ['· Percolating…', SPINNER, DONE]) {
      for (const footer of [MODE, MODE_BUSY, EXPAND]) {
        const pane = claudeScreen([...chat, '', status], { footer });
        assert.equal(
          chatView(pane, { provider: 'claude', hints: HINTS }),
          chat.join('\n')
        );
      }
    }
  });
});

const TURN = [...EARLIER, '', ...message('one\ntwo')];

/**
 * @param {string[]} rows - What follows the message
 * @returns {"answered" | "failed" | "history" | "queued" | null}
 */
const evidence = (...rows) =>
  turnEvidence(
    claudeScreen(EARLIER),
    claudeScreen([...TURN, ...rows]),
    'one\ntwo',
    HINTS
  );

describe('the queue of Claude Code', () => {
  it('does not take its placeholder for a draft', () => {
    const box = { input: QUEUED_PROMPT, footer: MODE_BUSY };
    const pane = claudeScreen([...TURN, QUEUED, '', SPINNER], box);
    assert.equal(promptInput(pane, HINTS), '');
    assert.equal(
      promptInput(claudeScreen(TURN, box), HINTS),
      QUEUED_PROMPT,
      'someone typed it: nothing is queued'
    );
  });

  it('is not a reply to the message', () => {
    assert.equal(evidence(QUEUED, '', SPINNER), 'queued');
    assert.equal(evidence('', SPINNER), 'history');
    assert.equal(evidence('', TOOLS, '', DONE), 'answered');
    assert.equal(evidence('', DONE), 'answered');
    assert.equal(evidence('', API_ERROR, '', DONE), 'failed');
  });

  it('identifies an identical submission after the previous prompt scrolls away', () => {
    const prompt = message('one\ntwo');
    const ending = ['● First reply.', '', DONE];
    const before = claudeScreen([...prompt, '', ...ending]);
    const scrolled = claudeScreen(ending, { input: 'one\ntwo' });
    const redrawn = claudeScreen([DONE, '', ...prompt, '', ...ending]);
    const after = claudeScreen([
      ...ending,
      '',
      ...prompt,
      '',
      '● Second reply.',
      '',
      DONE,
    ]);
    assert.equal(turnEvidence(before, scrolled, 'one\ntwo', HINTS), null);
    assert.equal(turnEvidence(before, before, 'one\ntwo', HINTS), null);
    assert.equal(turnEvidence(before, redrawn, 'one\ntwo', HINTS), null);
    assert.equal(turnEvidence(before, after, 'one\ntwo', HINTS), 'answered');
  });

  it('tells a turn that scrolled out from one that was taken back', () => {
    const before = claudeScreen(['  An older reply.', '', DONE]);
    /**
     * @param {string[]} rows - The later transcript
     * @returns {"answered" | "displaced" | "failed" | "history" | "queued" |
     * "scrolled" | null}
     */
    const later = (...rows) =>
      laterEvidence(before, claudeScreen(rows), ['one'], HINTS);
    assert.equal(later('  An older reply.', '', DONE), 'displaced');
    assert.equal(later('  An older', '  reply.', '', DONE), 'displaced');
    assert.equal(
      later('  An older reply.', '', DONE, '', '● Build finished'),
      'displaced'
    );
    assert.equal(later('  The rest of it.', '', DONE), 'scrolled');
    assert.equal(later(), null);
  });
});

describe('delivery to a working Claude Code', () => {
  /** @type {Harness} */
  let h;
  let sent = '';
  /** @type {(rows: string[]) => string} The screen after Enter */
  let accept;
  const long = Array.from({ length: 130 }, (_, i) => `  Finding ${i}.`);
  const working = { footer: MODE_BUSY };

  beforeEach(async () => {
    h = await createHarness();
    h.provider.paneHints = HINTS;
    await h.orchestrator.start();
    await h.orchestrator.tick();
    h.tmux.state.pane = claudeScreen(EARLIER);
    accept = rows => claudeScreen([...rows, '', SPINNER], working);
    h.tmux.sendLine = async text => {
      h.tmux.typed.push(text);
      sent = text;
      h.tmux.state.pane = claudeScreen(EARLIER, { input: text });
    };
    h.tmux.sendKeys = async (...keys) => {
      h.tmux.typed.push(keys);
      h.tmux.state.pane = accept([...EARLIER, '', ...message(sent)]);
    };
  });
  afterEach(async () => {
    await h.close();
  });

  const decide = () =>
    h.orchestrator.runtime.decidedApprovals.set('K7QX', {
      ref: 'K7QX',
      state: 'approved',
      summary: '',
    });
  const pending = () => h.orchestrator.runtime.decidedApprovals.has('K7QX');
  const uncertain = () =>
    h.recorded.filter(
      event =>
        event.type === 'alert' &&
        event.data.kind === 'orchestrator.delivery_uncertain'
    ).length;
  /** @param {string} pane - Screen to hold @param {number} count - Guard passes */
  const show = async (pane, count) => {
    h.tmux.state.pane = pane;
    for (let i = 0; i < count; i++) {
      h.clock.advance(TICK);
      await h.orchestrator.tick();
    }
  };
  const turn = () => [...EARLIER, '', ...message(sent)];
  const start = async () => {
    decide();
    await show(claudeScreen(EARLIER), 1);
    assert.match(sent, /K7QX/u);
  };

  it('types nothing over a running turn', async () => {
    decide();
    await show(claudeScreen(['❯ Go on', '', SPINNER], working), 30);
    assert.deepEqual(h.tmux.typed, []);
    const status = await h.orchestrator.status();
    assert.equal(status.state, 'working');
    assert.equal(status.wakeReason, 'agent busy');
    assert.equal(h.orchestrator.runtime.lastObservation?.idleMs, 0);
  });

  for (const [end, rows] of Object.entries({
    visible: () => [...turn(), '', '● Queued both.', '', DONE],
    'scrolled out': () => [...long, '', DONE],
  })) {
    it(`confirms a turn of several minutes when it ends (${end})`, async () => {
      await start();
      await show(claudeScreen([...turn(), '', SPINNER], working), 20);
      if (end === 'scrolled out') {
        await show(claudeScreen([...long, '', SPINNER], working), 20);
      }
      assert.equal(uncertain(), 0);
      assert.equal(pending(), true);
      await show(claudeScreen(rows()), 3);
      assert.equal(pending(), false);
      assert.equal(uncertain(), 0);
      assert.equal(h.countOf('orchestrator.nudged'), 1);
      assert.equal(h.tmux.typed.length, 2);
    });
  }

  it('confirms a turn that ends over a draft without touching it', async () => {
    await start();
    const draft = { input: 'my own words' };
    await show(claudeScreen([...turn(), '', SPINNER], draft), 20);
    const rows = [...turn(), '', '● Queued both.', '', DONE];
    await show(claudeScreen(rows, draft), 1);
    const pane = claudeScreen(rows, { input: 'my own words and more' });
    await show(pane, 3);
    assert.equal(pending(), false);
    assert.equal(uncertain(), 0);
    assert.equal(h.tmux.state.pane, pane);
    assert.equal(h.tmux.typed.length, 2);
  });

  it('confirms a scrolled-out turn that stopped at a dialog', async () => {
    await start();
    const dialog = [...long, '', 'Do you want to proceed?', '❯ 1. Yes'];
    await show([...dialog, '  2. No'].join('\n'), 20);
    await show(claudeScreen([...long, '', SPINNER], working), 2);
    await show(claudeScreen([...long, '', DONE]), 3);
    assert.equal(pending(), false);
    assert.equal(uncertain(), 0);
  });

  it('confirms a turn when an equal older message scrolled out', async () => {
    await start();
    await show(claudeScreen([...turn(), '', '● Noted.', '', DONE]), 3);
    assert.equal(pending(), false);
    const first = h.tmux.state.pane.split('\n').slice(0, -7);
    decide();
    h.orchestrator.runtime.guard.deliveredAt = {};
    h.tmux.sendLine = async text => {
      h.tmux.typed.push(text);
      assert.equal(text, sent);
      h.tmux.state.pane = claudeScreen(first, { input: text });
    };
    accept = () =>
      claudeScreen([...first, '', ...message(sent), '', SPINNER], working);
    await show(h.tmux.state.pane, 8);
    assert.equal(h.tmux.typed.length, 4);
    const second = [
      ...message(sent),
      '',
      '● Done again.',
      '',
      '✻ Baked for 9s',
    ];
    await show(claudeScreen(second), 3);
    assert.equal(pending(), false);
    assert.equal(uncertain(), 0);
  });

  it('keeps a queued message pending until its own turn is answered', async () => {
    const queued = { input: QUEUED_PROMPT, footer: MODE_BUSY };
    accept = rows => claudeScreen([...rows, QUEUED, '', SPINNER], queued);
    await start();
    await show(h.tmux.state.pane, 20);
    assert.equal(pending(), true);
    assert.equal(uncertain(), 0);
    await show(claudeScreen([...turn(), '', SPINNER], working), 2);
    assert.equal(pending(), true);
    await show(claudeScreen([...turn(), '', '● Read it.', '', DONE]), 3);
    assert.equal(pending(), false);
  });

  it('leaves alone a queued message someone took back to edit', async () => {
    accept = rows => claudeScreen([...rows, QUEUED, '', SPINNER], working);
    await start();
    const pane = claudeScreen([...EARLIER, '', ...long], { input: sent });
    await show(pane, 20);
    assert.equal(pending(), true);
    assert.equal(h.tmux.state.pane, pane);
    assert.equal(h.tmux.typed.length, 2);
  });

  for (const [what, during, after] of /** @type {const} */ ([
    ['failed', long, [...long, '', API_ERROR, '', DONE]],
    [
      'hit the usage limit',
      long,
      [...long, "  ⎿  You've hit your weekly limit · resets Jan 3, 12am (UTC)"],
    ],
    ['gave way to another', ['❯ Stop', '', '● Fine.'], [...long, '', DONE]],
    ['went back to the box', long, EARLIER],
  ])) {
    it(`does not count a scrolled-out turn that ${what}`, async () => {
      await start();
      await show(claudeScreen([...during, '', SPINNER], working), 2);
      await show(claudeScreen([...after]), 20);
      assert.equal(pending(), true);
      assert.equal(uncertain(), 1);
      assert.equal(h.tmux.typed.length, 2);
    });
  }

  describe('of a message taken back before any reply', () => {
    const words = 'Everything that was planned for today is finished.';
    const idle = [`  ${words} ${words}`, '', DONE];
    const wrapped = [`  ${words}`, `  ${words}`, '', DONE];
    const notice = ['', '● Background command "Watch" completed (exit code 0)'];

    beforeEach(() => {
      h.tmux.sendLine = async text => {
        h.tmux.typed.push(text);
        sent = text;
        h.tmux.state.pane = claudeScreen(idle, { input: text });
      };
      accept = () =>
        claudeScreen([...idle, '', ...message(sent), '', SPINNER], working);
    });

    /** @type {[string, () => string[], boolean][]} */
    const cases = [
      ['at the same size', () => idle, true],
      ['after a resize', () => wrapped, true],
      ['after a resize, then cleared', () => wrapped, false],
      ['with a notice below', () => [...idle, ...notice], true],
      ['with a notice below, then cleared', () => [...idle, ...notice], false],
      ['with its earlier rows redrawn', () => ['  Finished…', '', DONE], false],
      [
        'with an equal older turn back in view',
        () => [...message(sent), '', ...idle],
        true,
      ],
    ];
    for (const [what, rows, held] of cases) {
      it(`does not count it ${what}`, async () => {
        decide();
        await show(claudeScreen(idle), 1);
        assert.match(sent, /K7QX/u);
        const input = held ? sent : '';
        await show(claudeScreen(rows(), { input }), 20);
        assert.equal(pending(), true);
        // With the box still full it is free to go again once that clears.
        assert.equal(uncertain(), held ? 0 : 1);
        assert.equal(h.countOf('orchestrator.nudged'), 0);
        assert.equal(h.tmux.typed.length, 2);
      });
    }

    it('does not count a later turn that scrolled everything out', async () => {
      decide();
      await show(claudeScreen(idle), 1);
      await show(claudeScreen(wrapped), 1);
      await show(claudeScreen([...long, '', SPINNER], working), 1);
      await show(claudeScreen([...long, '', '✻ Baked for 9s']), 20);
      assert.equal(pending(), true);
      assert.equal(uncertain(), 1);
    });

    it('counts it once someone sends it again', async () => {
      decide();
      await show(claudeScreen(idle), 1);
      await show(claudeScreen(wrapped), 1);
      const again = [...wrapped, '', ...message(sent), ''];
      await show(claudeScreen([...again, SPINNER], working), 2);
      await show(claudeScreen([...again, '● Read it.', '', DONE]), 3);
      assert.equal(pending(), false);
      assert.equal(uncertain(), 0);
    });
  });

  it('waits out an error Claude Code is still retrying', async () => {
    await start();
    const retry = '  ⎿  API Error (503) · Retrying in 4 seconds…';
    const pane = claudeScreen([...turn(), '', SPINNER, retry], working);
    await show(pane, 20);
    assert.equal(uncertain(), 0);
    await show(claudeScreen([...turn(), '', '● Done.', '', DONE]), 3);
    assert.equal(pending(), false);
  });

  it('does not count a message that was never accepted', async () => {
    accept = () => claudeScreen(long);
    await start();
    await show(claudeScreen([...long, '', DONE]), 20);
    assert.equal(pending(), true);
    assert.equal(h.countOf('orchestrator.nudged'), 0);
  });
});
