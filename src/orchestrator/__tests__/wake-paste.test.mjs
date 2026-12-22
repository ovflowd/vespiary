import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';

import { createHarness } from './fixtures/fakes.mjs';
import { paneFixture } from './fixtures/pane-fixture.mjs';

const MIN = 60_000;
const NBSP = '\u00a0';
const idle = paneFixture('claude-idle-status-line').replace(
  /^❯[ \u00a0]?/mu,
  `❯${NBSP}`
);

for (const lateBy of [0, 3, 30]) {
  it(`submits four decisions Claude Code shows as a pasted chip (${lateBy} captures late)`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    h.provider.paneHints = createClaudeAdapter().paneHints;
    await h.orchestrator.start();
    await h.orchestrator.tick();
    const { tmux } = h;
    tmux.state.pane = idle;
    let message = '';
    let hidden = 0;
    const capture = tmux.capture.bind(tmux);
    tmux.capture = async options => {
      if (message && hidden-- === 0) {
        const breaks = message.split('\n').length - 1;
        tmux.state.pane = idle.replace(
          `❯${NBSP}`,
          `❯${NBSP}[Pasted text #1 +${breaks} lines]`
        );
      }
      return capture(options);
    };
    tmux.pasteText = async text => {
      hidden = tmux.typed.some(
        entry => !Array.isArray(entry) && typeof entry !== 'string'
      )
        ? 0
        : lateBy;
      tmux.typed.push({ paste: text });
      message = text;
    };
    /** @type {string[]} */
    const accepted = [];
    tmux.sendKeys = async (...keys) => {
      tmux.typed.push(keys);
      if (!tmux.state.pane.includes('[Pasted text')) {
        return;
      }
      if (keys[0] === 'Enter') {
        accepted.push(message);
        const box = idle.lastIndexOf('─\n❯');
        const start = idle.lastIndexOf('\n', box) + 1;
        const turn = `❯${NBSP}${message.replaceAll('\n', '\n  ')}\n\n● Done\n\n`;
        tmux.state.pane = idle.slice(0, start) + turn + idle.slice(start);
      } else {
        tmux.state.pane = idle;
      }
      message = '';
    };
    const { approvals } = h.orchestrator.runtime.services;
    let waiting = ['EWGD', 'VZV4', 'R2DN', 'A777'];
    t.mock.method(approvals, 'decisionAnswers', async () =>
      waiting.map(ref => ({
        ref,
        state: 'approved',
        summary: '',
        decision: true,
        choice: 'land',
      }))
    );
    t.mock.method(
      approvals,
      'recordDecisionWake',
      async (/** @type {string} */ _, /** @type {string[]} */ refs) => {
        waiting = waiting.filter(ref => !refs.includes(ref));
      }
    );
    for (let i = 0; i < 12 && waiting.length; i++) {
      h.clock.advance(MIN);
      await h.orchestrator.tick();
    }
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].split('\n').length, 6);
    assert.deepEqual(waiting, []);
  });
}
