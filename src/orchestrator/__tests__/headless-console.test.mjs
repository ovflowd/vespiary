import assert from 'node:assert/strict';
import { it, mock } from 'node:test';

import * as paneLines from '#web/lib/pane-lines.mjs';

import { OUTPUT_TAIL_CHARS } from '../constants.mjs';

const maskPane = mock.fn(paneLines.maskPane);
mock.module('#web/lib/pane-lines.mjs', {
  namedExports: { ...paneLines, maskPane },
});

const { HeadlessConsole } = await import('../headless-console.mjs');

const LINE = `${'x'.repeat(99)}\n`;

it('masks a text once, however often it is read', () => {
  const shown = new HeadlessConsole();
  let said = 'TOKEN=first';
  shown.follow(() => said);
  maskPane.mock.resetCalls();
  for (const ansi of [true, false, true]) {
    assert.equal(shown.text(ansi), 'TOKEN=[redacted]');
  }
  assert.equal(maskPane.mock.callCount(), 1);
  said += '\nmore';
  assert.equal(shown.text(), 'TOKEN=[redacted]\nmore');
  assert.equal(maskPane.mock.callCount(), 2);
  shown.keep(said);
  assert.equal(shown.text(), 'TOKEN=[redacted]\nmore');
  assert.equal(maskPane.mock.callCount(), 2);
});

it('keeps the last reply when a turn ends without a word', () => {
  const shown = new HeadlessConsole();
  shown.keep('The reply');
  shown.follow(() => '');
  assert.equal(shown.text(), 'The reply');
  shown.keep('');
  assert.equal(shown.text(), 'The reply');
});

it('shows the end of a line that is longer than the limit', () => {
  const shown = new HeadlessConsole();
  for (const end of ['', '\n', '\n\n']) {
    shown.keep(`${'a'.repeat(3 * OUTPUT_TAIL_CHARS)}z${end}`);
    const text = shown.text();
    assert.match(text, /^a{1000,}z\n*$/);
    assert.ok(text.length <= OUTPUT_TAIL_CHARS);
  }
});

it('never shows the rest of a key whose opening the limit cut off', () => {
  const shown = new HeadlessConsole();
  const key = `PRIVATE_KEY='${'canary0123456789\n'.repeat(40)}'\n`;
  // Masking shortens these lines, which would make room for older ones.
  const token = `TOKEN=${'y'.repeat(93)}\n`;
  const room = 2 * OUTPUT_TAIL_CHARS - key.length / 2;
  const tokens = token.repeat(Math.floor(room / token.length));
  shown.keep(`${LINE.repeat(50)}${key}${tokens}`);
  assert.deepEqual(
    new Set(shown.text().trimEnd().split('\n')),
    new Set(['TOKEN=[redacted]'])
  );
});

it('stays inside the limit when masking makes the text longer', () => {
  const shown = new HeadlessConsole();
  shown.keep('key=a\n'.repeat(OUTPUT_TAIL_CHARS));
  const text = shown.text();
  assert.ok(text.length <= OUTPUT_TAIL_CHARS);
  assert.match(text, /^key=\[redacted\]\n/);
});
