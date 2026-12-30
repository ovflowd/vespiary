import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { dropMessage, listMessages } from '../message-queue.mjs';
import { pasteChip } from '../pane-input.mjs';
import { queueMessage } from '../wake-events.mjs';
import { holdEnter } from './delivery-helpers.mjs';
import { createHarness } from './fixtures/fakes.mjs';

/** @import { OrchestratorRuntime } from '../runtime.mjs' */
/** @typedef {Awaited<ReturnType<typeof createHarness>>} Harness */

const LINE = `[message from admin] ${'look at the queue '.repeat(60).trim()}`;

describe('a queued message is typed at most once', () => {
  /** @type {Harness} */
  let h;
  /** @type {OrchestratorRuntime} */
  let runtime;

  beforeEach(async () => {
    h = await createHarness();
    await h.orchestrator.start();
    await h.orchestrator.tick();
    runtime = h.orchestrator.runtime;
    await queueMessage(runtime, { line: LINE });
  });
  afterEach(() => h.close());

  const typed = () => h.tmux.typed.filter(line => line === LINE).length;
  const enters = () =>
    h.tmux.typed.filter(key => Array.isArray(key) && key[0] === 'Enter').length;
  const alerts = () =>
    h.recorded.filter(
      event =>
        event.type === 'alert' &&
        event.data.kind === 'orchestrator.delivery_uncertain'
    ).length;

  /** @param {number} rounds - Guard passes, ten seconds apart */
  const pass = async rounds => {
    for (let round = 0; round < rounds; round++) {
      h.clock.advance(10_000);
      await h.orchestrator.tick();
    }
  };

  it('submits a long line that Claude Code shows as a chip without a count', async () => {
    const send = h.tmux.sendLine;
    h.tmux.sendLine = async text => {
      await send(text);
      h.tmux.state.pane = h.tmux.state.pane.replace(text, '[Pasted text #1]');
    };
    await h.orchestrator.tick();
    assert.equal(typed(), 1);
    assert.ok(enters() > 0);
  });

  it('never presses Enter on a chip a person pasted over a short line', async () => {
    const [first] = await listMessages(runtime);
    assert.ok(first);
    await dropMessage(runtime, first.id);
    await queueMessage(runtime, { line: 'and this' });
    const send = h.tmux.sendLine;
    h.tmux.sendLine = async text => {
      h.tmux.sendLine = send;
      h.tmux.typed.push(text);
    };
    await h.orchestrator.tick();
    await send('[Pasted text #2]');
    await pass(12);
    assert.equal(enters(), 0);
  });

  it('takes a chip without a count only for text without line breaks', () => {
    assert.ok(pasteChip('[Pasted text #1]', LINE));
    assert.ok(!pasteChip('[Pasted text #1]', `${LINE}\nmore`));
    assert.ok(!pasteChip('[Pasted text]', LINE));
  });

  it('holds an unsent message, alerts, and never types it again', async () => {
    holdEnter(h.tmux);
    await h.orchestrator.tick();
    await pass(12);
    assert.equal(typed(), 1);
    assert.equal(enters(), 3);
    assert.equal(alerts(), 1);
    const [entry] = await listMessages(runtime);
    assert.equal(entry?.state, 'unconfirmed');
    assert.equal(entry?.characters, LINE.length);

    await h.orchestrator.restart({ by: 'admin' });
    await pass(12);
    assert.equal(typed(), 1);
    const held = await listMessages(runtime);
    assert.deepEqual(held, [entry]);
  });

  it('records a message a person submits later', async () => {
    const restore = holdEnter(h.tmux);
    await h.orchestrator.tick();
    await pass(12);
    restore();
    await h.tmux.sendKeys('Enter');
    await pass(2);
    const left = await listMessages(runtime);
    assert.deepEqual(left, []);
    assert.equal(typed(), 1);
  });

  it('keeps a message that left the box without proof, and lets the next one go', async () => {
    holdEnter(h.tmux);
    const idle = h.tmux.state.pane;
    await h.orchestrator.tick();
    h.tmux.state.pane = idle;
    await pass(12);
    await queueMessage(runtime, { line: 'and this' });
    await pass(2);
    assert.equal(typed(), 1);
    assert.ok(h.tmux.typed.includes('and this'));
    const [first] = await listMessages(runtime);
    assert.equal(first?.state, 'unconfirmed');
    assert.equal(alerts(), 1);
  });

  it('stays queued when the pane cannot be read before anything is typed', async () => {
    const read = h.tmux.capture;
    let failed = false;
    h.tmux.capture = async options => {
      const [entry] = await listMessages(runtime);
      if (entry?.state === 'unconfirmed' && !failed) {
        failed = true;
        throw new Error('redrawing');
      }
      return read(options);
    };
    await assert.rejects(h.orchestrator.tick(), /redrawing/u);
    assert.equal(typed(), 0);
    const [entry] = await listMessages(runtime);
    assert.equal(entry?.state, 'queued');
    await pass(1);
    assert.equal(typed(), 1);
  });

  it('presses Enter once the box shows a message whose first echo was hidden', async () => {
    const send = h.tmux.sendLine;
    let shown = '';
    h.tmux.sendLine = async text => {
      await send(text);
      shown = h.tmux.state.pane;
      h.tmux.state.pane = `* Thinking (esc to interrupt)\n${shown}`;
      h.tmux.sendLine = send;
    };
    await h.orchestrator.tick();
    assert.equal(enters(), 0);
    h.tmux.state.pane = shown;
    await pass(1);
    assert.equal(enters(), 1);
    assert.equal(typed(), 1);
    const left = await listMessages(runtime);
    assert.deepEqual(left, []);
  });

  it('gives up on text that never reaches the box, and lets the next one go', async () => {
    const send = h.tmux.sendLine;
    h.tmux.sendLine = async text => {
      h.tmux.typed.push(text);
      h.tmux.sendLine = send;
    };
    await h.orchestrator.tick();
    await queueMessage(runtime, { line: 'and this' });
    await pass(14);
    assert.equal(typed(), 1);
    assert.ok(h.tmux.typed.includes('and this'));
    assert.equal(alerts(), 1);
  });

  it('holds a message 0.1.2 typed and left under its queue key', async () => {
    const [entry] = await listMessages(runtime);
    assert.ok(entry);
    await h.tmux.sendLine(LINE);
    await h.orchestrator.stop();
    await h.services.kv.set(
      runtime.kv,
      'guard',
      {
        ...runtime.guard,
        outstanding: { kind: 'queued', messageKey: entry.id, input: LINE },
      },
      { encrypt: true }
    );
    await h.orchestrator.start();
    await pass(2);
    assert.equal(alerts(), 1);
    await h.tmux.sendKeys('Enter');
    await pass(12);
    assert.equal(typed(), 1);
    const [held] = await listMessages(runtime);
    assert.equal(held?.state, 'unconfirmed');
  });

  it('drops a held message and refuses an unknown one', async () => {
    holdEnter(h.tmux);
    await h.orchestrator.tick();
    const [entry] = await listMessages(runtime);
    assert.ok(entry);
    await dropMessage(runtime, entry.id);
    const left = await listMessages(runtime);
    assert.deepEqual(left, []);
    await assert.rejects(dropMessage(runtime, entry.id), /not found/u);
  });
});
