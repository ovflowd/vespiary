import assert from 'node:assert/strict';
import { it } from 'node:test';

import { consoleSize } from '#web/lib/console-size.mjs';

import { promptInput } from '../pane-input.mjs';
import { createTmux } from '../tmux/client.mjs';

it('fits whole cells and limits both dimensions', () => {
  assert.deepEqual(consoleSize(853 / 8, 600 / 19), { columns: 106, rows: 31 });
  assert.deepEqual(consoleSize(12, 10), { columns: 80, rows: 24 });
  assert.deepEqual(consoleSize(300, 90), { columns: 240, rows: 80 });
});

it('leaves attached clients alone and bounds detached resize commands', async () => {
  /** @type {string[][]} */
  const calls = [];
  let clients = 1;
  const tmux = createTmux({
    session: 'orch',
    run: async args => {
      calls.push(args);
      return `${clients} 160 50 0`;
    },
  });
  assert.ok(tmux.resize);
  const size = { columns: 400, rows: 1 };
  const attached = await tmux.resize(size);
  assert.ok(attached);
  assert.equal(calls.length, 1);
  clients = 0;
  await tmux.resize({ columns: 160, rows: 50 });
  assert.equal(calls.length, 2);
  await tmux.resize(size);
  assert.deepEqual(calls.at(-1), [
    'resize-window',
    '-t',
    '=orch:',
    '-x',
    '240',
    '-y',
    '24',
    ';',
    'set-option',
    '-w',
    '-t',
    '=orch:',
    'window-size',
    'smallest',
  ]);
});

it('waits for the resized prompt before reading the cursor or the pane', async () => {
  let resized = false;
  const tmux = createTmux({
    run: async args => {
      if (args.includes('capture-pane')) {
        assert.ok(resized);
        const cursor = args.includes('display-message')
          ? '2 23 24 0 2000\n'
          : '';
        return `${cursor}${'\n'.repeat(23)}❯ draft\n`;
      }
      if (args.includes('resize-window')) {
        resized = true;
        return '';
      }
      return '0 160 50 0';
    },
  });
  assert.ok(tmux.resize && tmux.captureWithCursor);
  const resizing = tmux.resize({ columns: 80, rows: 24 });
  const positioned = tmux.captureWithCursor();
  const plain = tmux.capture();
  await resizing;
  const capture = await positioned;
  const text = await plain;
  assert.equal(capture.cursorRow, 23);
  assert.equal(promptInput(capture.text), 'draft');
  assert.equal(text, capture.text);
});
