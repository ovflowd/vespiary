import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { waitUntil } from '#test/wait.mjs';
import { SGR } from '#web/lib/pane-lines.mjs';

import { OUTPUT_TAIL_CHARS } from '../../constants.mjs';
import { createOrchestrator } from '../../controller.mjs';
import {
  createFakeProvider,
  createHarness,
  settle,
} from '../fixtures/fakes.mjs';
import { steppedTurns } from '../fixtures/stepped.mjs';
import { postRequest, idle } from './helpers.mjs';

/** @import { Harness } from './helpers.mjs' */

describe('orchestrator controller (headless mode)', () => {
  /** @type {Harness} */
  let h;
  beforeEach(async () => {
    h = await createHarness({
      provider: createFakeProvider({ interactive: false }),
    });
    await h.services.settings.update('orchestrator', { mode: 'headless' });
    await h.orchestrator.start();
  });
  afterEach(async () => {
    await h.close();
  });

  /**
   * Runs scripted turns, and waits for what the console shows.
   *
   * @param {object[][][]} scripts - The steps of each turn
   * @returns {{ turns: { spoke: Promise<unknown>; next: () => void; }[]; shows: (text: string) => Promise<void>; }} The turns so far and a waiter for console text.
   */
  const watchTurns = scripts => {
    const { turns, spawn: spawner } = steppedTurns(scripts);
    h.orchestrator.headless.spawn = spawner;
    /**
     * @param {string} text
     * @returns {Promise<void>} Settles once the console shows the text.
     */
    const shows = text =>
      waitUntil(
        async () => {
          const pane = await h.orchestrator.pane();
          return pane.text === text;
        },
        { what: `the console to show ${JSON.stringify(text)}` }
      );

    return { turns, shows };
  };

  it('shows a turn while it runs, then keeps its text until the next one says something', async () => {
    const { turns, shows } = watchTurns([
      [
        [
          { type: 'text', text: 'Reading the queue' },
          { type: 'tool', name: 'queue_list' },
          { type: 'text', text: '--password hunter42' },
        ],
        [{ type: 'text', text: 'Done' }, { type: 'result' }],
      ],
      [
        [{ type: 'session', sessionId: 'sess-2' }],
        [{ type: 'text', text: 'Second turn' }, { type: 'result' }],
      ],
    ]);
    await shows('');
    await h.orchestrator.tick();
    const running =
      'Reading the queue\n[tool queue_list]\n--password [redacted]';
    await shows(running);
    const status = await h.orchestrator.status();
    assert.equal(status.busy || status.state === 'working', true);
    assert.equal(status.lastTurn, undefined, 'the turn still runs');
    // Observers may read the status, but not the console.
    assert.doesNotMatch(JSON.stringify(status), /Reading the queue/);

    turns[0]?.next();
    await idle(h);
    await shows(`${running}\nDone`);

    await postRequest(h);
    await waitUntil(() => turns.length === 2, { what: 'the second turn' });
    await turns[1]?.spoke;
    await settle();
    await shows(`${running}\nDone`);
    turns[1]?.next();
    await idle(h);
    await shows('Second turn');
  });

  it('keeps what a stopped turn said, and starts empty after a daemon restart', async () => {
    const { shows } = watchTurns([
      [[{ type: 'text', text: 'Half way' }], [{ type: 'result' }]],
    ]);
    await h.orchestrator.tick();
    await shows('Half way');
    await h.orchestrator.stopSession({ by: 'admin' });
    await shows('Half way');

    await h.orchestrator.stop();
    h.orchestrator = createOrchestrator({
      ctx: h.ctx,
      tmux: h.tmux,
      getProvider: () => h.provider,
      tickMs: 0,
    });
    await h.orchestrator.start();
    await shows('');
  });

  it('never shows part of a word that still arrives, which could be half a secret', async () => {
    const { turns, shows } = watchTurns([
      [
        [{ type: 'text', text: 'Cloning https://bot:hunt', chunk: true }],
        [{ type: 'text', text: 'er42@git.test/app now', chunk: true }],
        [{ type: 'result' }],
      ],
    ]);
    await h.orchestrator.tick();
    await shows('Cloning ');
    turns[0]?.next();
    await shows('Cloning https://git.test/app ');
    turns[0]?.next();
    await idle(h);
    await shows('Cloning https://git.test/app now');
  });

  it('lets no control sequence through but colours, and those only where a terminal pane has them', async () => {
    const said =
      '\x1b[31mred\x1b[0m \x1b]8;;https://evil.test\x07link\x1b]8;;\x07\x1b[2J\x1b[1;1H\x9b2J\x07 end';
    const { turns, shows } = watchTurns([
      [[{ type: 'text', text: said }], [{ type: 'result' }]],
    ]);
    await h.orchestrator.tick();
    for (const running of [true, false]) {
      await shows('red link end');
      const pane = await h.orchestrator.pane({ ansi: true });
      assert.match(pane.text, /\p{Cc}/u, 'has its colours');
      assert.doesNotMatch(pane.text.replaceAll(SGR, ''), /\p{Cc}/u);
      if (running) {
        turns[0]?.next();
        await idle(h);
      }
    }
  });

  it('limits what it shows of a long turn, and masks a secret the limit cuts through', async () => {
    const line = 'x'.repeat(99);
    /**
     * @param {number} share - How much of the limit to fill
     * @returns {string} The share of the screen as a shell command.
     */
    const fill = share =>
      `${line}\n`.repeat((share * OUTPUT_TAIL_CHARS) / (line.length + 1));
    const secret = `TOKEN='${fill(0.5)}canary\n${fill(0.2)}end'\n`;
    const text = `${fill(0.8)}${secret}${fill(0.7)}`.trimEnd();
    const { turns } = watchTurns([
      [[{ type: 'text', text }], [{ type: 'result' }]],
    ]);
    await h.orchestrator.tick();
    for (const running of [true, false]) {
      await waitUntil(
        async () => {
          const pane = await h.orchestrator.pane();
          return pane.text;
        },
        { what: 'the long turn' }
      );
      const pane = await h.orchestrator.pane();
      assert.ok(pane.text.length <= OUTPUT_TAIL_CHARS);
      assert.deepEqual(
        new Set(pane.text.split('\n')),
        new Set(['[redacted]', line])
      );
      if (running) {
        turns[0]?.next();
        await idle(h);
      }
    }
  });
});
